// The form as data: what each kind of check asks, how a draft becomes the body of the contract and where it is wrong.
// Pure functions, no React; the rules of core (`@dozor/core/checks`) are called, not copied.
import {
  validateHeartbeatConfig,
  validateHttpExpect,
  validateHttpPath,
  validateInterval,
  validateThresholds,
  type HttpRules,
  type Issue,
} from '@dozor/core/checks';
import {
  DEFAULT_MIN_LOCATIONS,
  DNS_TYPES,
  HTTP_CHECK_METHODS,
  MAX_INTERVAL_S,
  MIN_INTERVAL_S,
  KAFKA_SASL,
  isSensitiveHeaderName,
  createBodyIsValid,
  firstIssuePath,
  jsonEqual,
  testBodyIsValid,
  type CheckKind,
  type CreateBody,
  type SecretType,
  type ServiceInfo,
  type StoredCheck,
  updateBodyIsValid,
} from './contract';
import type { messages } from './messages';

export type MessageKey = Parameters<ReturnType<typeof messages.useT>>[0];
export type Values = Readonly<Record<string, string>>;
export interface Problem {
  readonly key: MessageKey;
  readonly params?: Readonly<Record<string, string | number>>;
}
export type Errors = Readonly<Record<string, Problem>>;

/** Open product question Q-36: status as 200 / 2xx / a list, a JSON path without a value only has to exist. The contract allows all of it. */
const HTTP_RULES: HttpRules = { statusForms: 'single_list_class', looseTextEquality: true, jsonPathWithoutEquals: 'exists', maxMsBound: 'inclusive' };
/** Open product question Q-35: the DST policy is not stored with a check yet. It is used only to see that a schedule can fire at all. */
const DST_FOR_VALIDATION = { overlap: 'both', gap: 'shift' } as const;

export { MIN_INTERVAL_S, MAX_INTERVAL_S };
/** The contract's `TimeoutMs` (packages/contracts checks) is a schema, not an exported number: keep this equal to its `.max()`. */
export const MAX_TIMEOUT_MS = 600_000;
export const DEFAULT_COMMON = { interval: '30', timeout: '5000', severity: 'critical' } as const;
export const SEVERITIES = ['critical', 'warning'] as const;

export interface HeaderRow {
  readonly id: string;
  readonly name: string;
  readonly mode: 'secret' | 'literal';
  readonly value: string;
  readonly secret: string;
  readonly prefix: string;
  /** A literal header saved with an empty value (the contract allows `v: ""`): it may stay empty. A new row needs a value. */
  readonly emptyAllowed?: boolean;
}

export interface Draft {
  readonly kind: CheckKind;
  readonly values: Values;
  readonly headers: readonly HeaderRow[];
  /** `fra`, `hel`, `msk` or `agent:<id>`. */
  readonly runFrom: readonly string[];
  readonly envIds: readonly string[];
  /**
   * The JSON value a saved HTTP check compares with, when it is a number or a boolean: the field shows it as text, and as long as the text
   * is unchanged the saved value goes back with its type (`5` stays `5`, never `"5"`).
   */
  readonly equalsTyped?: number | boolean;
  /** The config of the saved check (edit mode): a field the form hides keeps its saved value (`keepWhenHidden`). */
  readonly saved?: Readonly<Record<string, unknown>>;
}

// ---- the fields of the kinds ----

export interface FieldOption {
  readonly value: string;
  readonly label?: string;
  readonly labelKey?: MessageKey;
}

export interface FieldDef {
  /** The key in the values; also the key in the config unless `virtual`. */
  readonly id: string;
  readonly label: MessageKey;
  readonly type: 'text' | 'int' | 'select' | 'secret' | 'bool';
  /** `conn`: "Подключение"; `rules`: "Сбой, если" (a label and a small input in one row). */
  readonly group: 'conn' | 'rules';
  readonly required?: boolean;
  readonly wide?: boolean;
  readonly def?: string;
  readonly secret?: SecretType;
  readonly min?: number;
  readonly max?: number;
  readonly unit?: MessageKey;
  readonly hint?: MessageKey;
  readonly mono?: boolean;
  readonly options?: readonly FieldOption[];
  readonly when?: (v: Values) => boolean;
  /** Not copied to the config by the generic collector (the kind assembles it). */
  readonly virtual?: boolean;
  /** A boolean the contract requires even when `when` hides it: it is sent as `false` (nothing is verified without SSL). */
  readonly falseWhenHidden?: boolean;
  /**
   * The contract accepts this field while `when` hides it: a saved check keeps its saved value (the form cannot show it, so it must not
   * change it). A new check gets `falseWhenHidden` or nothing (the default of the contract).
   */
  readonly keepWhenHidden?: boolean;
}

const on = (v: Values, id: string): boolean => v[id] === '1';
const isHttps = (v: Values, id: string): boolean => (v[id] ?? '').trim().toLowerCase().startsWith('https://');

const text = (id: string, label: MessageKey, o: Partial<FieldDef> = {}): FieldDef => ({ id, label, type: 'text', group: 'conn', ...o });
const int = (id: string, label: MessageKey, o: Partial<FieldDef> = {}): FieldDef => ({ id, label, type: 'int', group: 'conn', ...o });
const bool = (id: string, label: MessageKey, o: Partial<FieldDef> = {}): FieldDef => ({ id, label, type: 'bool', group: 'conn', ...o });
const secret = (id: string, label: MessageKey, type: SecretType, o: Partial<FieldDef> = {}): FieldDef => ({ id, label, type: 'secret', group: 'conn', secret: type, ...o });
const rule = (id: string, label: MessageKey, o: Partial<FieldDef> = {}): FieldDef => int(id, label, { group: 'rules', ...o });

export interface KindSpec {
  readonly id: CheckKind;
  readonly fields: readonly FieldDef[];
  /** Kinds that the mockups show as running from a customer network by default (a hint only). */
  readonly agentHint?: boolean;
}

const PCT = { min: 0, max: 100 } as const;

export const SPECS: Readonly<Record<CheckKind, KindSpec>> = {
  http: { id: 'http', fields: [] },
  ssl: {
    id: 'ssl',
    fields: [
      text('host', 'fHost', { required: true, wide: true, mono: true }),
      int('port', 'fPort', { required: true, def: '443', min: 1, max: 65535 }),
      rule('warn_days', 'fWarnDays', { required: true, def: '14', min: 0, max: 3650, unit: 'unitDays' }),
      rule('crit_days', 'fCritDays', { required: true, def: '3', min: 0, max: 3650, unit: 'unitDays' }),
    ],
  },
  dns: {
    id: 'dns',
    fields: [
      text('name', 'fDnsName', { required: true, wide: true, mono: true }),
      { id: 'type', label: 'fDnsType', type: 'select', group: 'conn', def: 'A', options: DNS_TYPES.map((t) => ({ value: t, label: t })) },
      text('resolver', 'fResolver', { mono: true, hint: 'hResolver' }),
      text('expect_cidr', 'fCidr', { mono: true, hint: 'hCidr', when: (v) => v['type'] === 'A' || v['type'] === 'AAAA' }),
      rule('max_ms', 'fMaxMs', { min: 1, max: 600000, unit: 'unitMs' }),
    ],
  },
  tcp: {
    id: 'tcp',
    fields: [
      text('host', 'fHost', { required: true, mono: true }),
      int('port', 'fPort', { required: true, min: 1, max: 65535 }),
      text('banner', 'fBanner', { wide: true, hint: 'hBanner' }),
    ],
  },
  postgres: {
    id: 'postgres',
    fields: [
      text('host', 'fHost', { required: true, mono: true }),
      int('port', 'fPort', { required: true, def: '5432', min: 1, max: 65535 }),
      text('db', 'fDb', { required: true }),
      text('user', 'fUser', { required: true }),
      secret('password', 'fPassword', 'password', { required: true, wide: true }),
      bool('ssl', 'fSsl', { def: '1' }),
      bool('reject_unauthorized', 'fVerify', { def: '1', when: (v) => on(v, 'ssl'), falseWhenHidden: true, keepWhenHidden: true }),
      secret('ca', 'fCa', 'ca_cert', { wide: true, hint: 'hCa', when: (v) => on(v, 'ssl'), keepWhenHidden: true }),
    ],
    agentHint: true,
  },
  redis: {
    id: 'redis',
    fields: [
      text('host', 'fHost', { required: true, mono: true }),
      int('port', 'fPort', { required: true, def: '6379', min: 1, max: 65535 }),
      text('username', 'fUsername', { hint: 'hUsername' }),
      secret('password', 'fPassword', 'password'),
      bool('tls', 'fTls'),
      bool('reject_unauthorized', 'fVerify', { def: '1', when: (v) => on(v, 'tls'), keepWhenHidden: true }),
      secret('ca', 'fCa', 'ca_cert', { wide: true, hint: 'hCa', when: (v) => on(v, 'tls') }),
      rule('min_hit_rate', 'fMinHit', { ...PCT, unit: 'unitPct' }),
      rule('max_mem_pct', 'fMaxMem', { ...PCT, unit: 'unitPct' }),
    ],
    agentHint: true,
  },
  rabbitmq: {
    id: 'rabbitmq',
    fields: [
      text('mgmt_url', 'fMgmtUrl', { required: true, wide: true, mono: true, hint: 'hMgmtUrl' }),
      secret('auth', 'fAuthLogin', 'login', { required: true, wide: true }),
      text('vhost', 'fVhost', { required: true, def: '/' }),
      text('queues', 'fQueues', { required: true, def: '*', hint: 'hQueues' }),
      bool('reject_unauthorized', 'fVerify', { def: '1', when: (v) => isHttps(v, 'mgmt_url'), keepWhenHidden: true }),
      secret('ca', 'fCa', 'ca_cert', { wide: true, hint: 'hCa', when: (v) => isHttps(v, 'mgmt_url') }),
      rule('max_ready', 'fMaxReady', { required: true, def: '1000', min: 0, max: 100_000_000 }),
      rule('no_consumers_s', 'fNoConsumers', { required: true, def: '120', min: 0, max: 604_800, unit: 'unitSec' }),
    ],
    agentHint: true,
  },
  kafka: {
    id: 'kafka',
    fields: [
      text('brokers', 'fBrokers', { required: true, wide: true, mono: true, hint: 'hBrokers' }),
      bool('tls', 'fTls'),
      secret('ca', 'fCa', 'ca_cert', { wide: true, hint: 'hCa', when: (v) => on(v, 'tls') }),
      {
        id: 'sasl',
        label: 'fSasl',
        type: 'select',
        group: 'conn',
        def: '',
        options: [{ value: '', labelKey: 'saslNone' }, ...KAFKA_SASL.map((s) => ({ value: s, label: s }))],
      },
      secret('auth', 'fAuthLogin', 'login', { required: true, when: (v) => (v['sasl'] ?? '') !== '' }),
      text('groups', 'fGroups', { required: true, def: '*', wide: true, hint: 'hGroups' }),
      rule('min_brokers', 'fMinBrokers', { required: true, def: '1', min: 1, max: 50 }),
      rule('max_lag', 'fMaxLag', { required: true, def: '5000', min: 0, max: 1_000_000_000 }),
      rule('crit_lag', 'fCritLag', { min: 0, max: 1_000_000_000, hint: 'hCritLag' }),
    ],
    agentHint: true,
  },
  k8s: {
    id: 'k8s',
    fields: [
      text('api_url', 'fApiUrl', { required: true, wide: true, mono: true, hint: 'hApiUrl' }),
      secret('token', 'fToken', 'token', { required: true, wide: true }),
      secret('ca', 'fCa', 'ca_cert', { wide: true, hint: 'hCa' }),
      text('namespace', 'fNamespace', { required: true }),
      text('selector', 'fSelector', { required: true, mono: true, hint: 'hSelector' }),
      rule('min_ready_pct', 'fMinReady', { required: true, def: '100', min: 1, max: 100, unit: 'unitPct' }),
      rule('max_restarts_10m', 'fMaxRestarts', { required: true, def: '3', min: 0, max: 1000 }),
    ],
    agentHint: true,
  },
  node: {
    id: 'node',
    fields: [
      text('url', 'fUrl', { required: true, wide: true, mono: true, hint: 'hNodeUrl' }),
      secret('ca', 'fCa', 'ca_cert', { wide: true, hint: 'hCa', when: (v) => isHttps(v, 'url') }),
      rule('disk_w', 'fDiskW', { required: true, def: '80', ...PCT, unit: 'unitPct', virtual: true }),
      rule('disk_c', 'fDiskC', { required: true, def: '95', ...PCT, unit: 'unitPct', virtual: true }),
      rule('mem_w', 'fMemW', { required: true, def: '85', ...PCT, unit: 'unitPct', virtual: true }),
      rule('mem_c', 'fMemC', { required: true, def: '95', ...PCT, unit: 'unitPct', virtual: true }),
      rule('cpu_w', 'fCpuW', { required: true, def: '90', ...PCT, unit: 'unitPct', virtual: true }),
      rule('cpu_c', 'fCpuC', { def: '98', ...PCT, unit: 'unitPct', virtual: true, hint: 'hCpuC' }),
    ],
    agentHint: true,
  },
  heartbeat: {
    id: 'heartbeat',
    fields: [
      text('cron', 'fCron', { required: true, wide: true, mono: true, hint: 'hCron', def: '0 3 * * *' }),
      text('tz', 'fTz', { required: true, mono: true }),
      int('grace_min', 'fGrace', { required: true, def: '15', min: 0, max: 1440, unit: 'unitMin' }),
    ],
  },
};

// ---- drafts ----

export interface BuildContext {
  readonly nowMs: number;
  /** The time zone a new heartbeat starts with (the company's). */
  readonly timezone: string;
}

export function initialValues(kind: CheckKind, ctx: Pick<BuildContext, 'timezone'>): Values {
  const out: Record<string, string> = { ...DEFAULT_COMMON };
  for (const f of SPECS[kind].fields) out[f.id] = f.def ?? '';
  if (kind === 'http') Object.assign(out, { method: 'GET', path: '/', status: '200', jsonOn: '', jsonPath: '', jsonEquals: '', timeOn: '', maxMs: '' });
  if (kind === 'heartbeat') out['tz'] = ctx.timezone;
  return out;
}

export function newDraft(kind: CheckKind, service: ServiceInfo | null, ctx: Pick<BuildContext, 'timezone'>, runFrom: readonly string[] = []): Draft {
  const envIds = (service?.envs ?? []).filter((e) => e.enabled).map((e) => e.envId);
  return { kind, values: initialValues(kind, ctx), headers: [], runFrom, envIds };
}

// ---- reading values ----

const INT = /^\d+$/;
const trim = (v: Values, id: string): string => (v[id] ?? '').trim();
const problem = (key: MessageKey, params?: Problem['params']): Problem => (params === undefined ? { key } : { key, params });

type Config = Record<string, unknown>;

/** Core reports an issue by key; every key it can report has a text here, anything else reads as "check the value". */
function textOf(issue: Issue): Problem {
  const p = issue.params;
  switch (issue.key) {
    case 'checks.config.path_must_start_with_slash': return problem('pathSlash');
    case 'checks.config.path_double_slash': return problem('pathDoubleSlash');
    case 'checks.config.path_too_long': return problem('pathTooLong', { max: Number(p['max']) });
    case 'checks.config.path_bad_characters': return problem('pathBadChars');
    case 'checks.config.interval_too_short': return problem('intervalRange', { min: MIN_INTERVAL_S, max: MAX_INTERVAL_S });
    case 'checks.config.expect_status_invalid': return problem('statusInvalid');
    case 'checks.config.json_path_invalid': return problem('jsonPathInvalid');
    case 'checks.config.equals_invalid': return problem('equalsInvalid');
    case 'checks.config.max_ms_invalid': return problem('intRange', { min: 1, max: MAX_TIMEOUT_MS });
    case 'checks.config.time_zone_invalid': return problem('tzInvalid');
    case 'checks.config.grace_invalid': return problem('intRange', { min: 0, max: 1440 });
    case 'checks.cron.never_fires': return problem('cronNever');
    case 'checks.cron.fields_count': return problem('cronFields', { expected: Number(p['expected']) });
    case 'checks.thresholds.critical_not_stricter': return problem('critNotStricter');
    case 'checks.thresholds.critical_required': return problem('required');
    case 'checks.thresholds.out_of_range': return problem('intRange', { min: 0, max: 100 });
    default: return problem('fieldInvalid');
  }
}
const firstIssue = (v: { readonly ok: boolean; readonly issues?: readonly Issue[] }): Issue | null => (v.ok ? null : (v.issues?.[0] ?? null));

function readInt(def: FieldDef, raw: string, errors: Record<string, Problem>): number | null {
  if (!INT.test(raw) || raw.length > 12) {
    errors[def.id] = problem('intInvalid');
    return null;
  }
  const n = Number(raw);
  if ((def.min !== undefined && n < def.min) || (def.max !== undefined && n > def.max)) {
    errors[def.id] = problem('intRange', { min: def.min ?? 0, max: def.max ?? Number.MAX_SAFE_INTEGER });
    return null;
  }
  return n;
}

/** The saved value of a hidden field in the form the contract takes, or undefined when there is none (or it is not of the field's type). */
function keptValue(def: FieldDef, saved: Readonly<Record<string, unknown>> | undefined): unknown {
  if (def.keepWhenHidden !== true || saved === undefined) return undefined;
  const raw = saved[def.id];
  if (def.type === 'bool') return typeof raw === 'boolean' ? raw : undefined;
  if (def.type === 'secret') {
    const name: unknown = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? Reflect.get(raw, 'secret') : undefined;
    return typeof name === 'string' && name !== '' ? { secret: name } : undefined;
  }
  return undefined;
}

function collect(kind: CheckKind, v: Values, errors: Record<string, Problem>, saved: Readonly<Record<string, unknown>> | undefined): Config {
  const config: Config = {};
  for (const def of SPECS[kind].fields) {
    if (def.when !== undefined && !def.when(v)) {
      const kept = keptValue(def, saved);
      if (kept !== undefined) config[def.id] = kept;
      else if (def.falseWhenHidden === true) config[def.id] = false;
      continue;
    }
    const raw = trim(v, def.id);
    let value: unknown;
    if (def.type === 'bool') value = on(v, def.id);
    else if (raw === '') {
      if (def.required === true) errors[def.id] = problem(def.type === 'secret' ? 'secretRequired' : 'required');
      continue;
    } else if (def.type === 'int') {
      const n = readInt(def, raw, errors);
      if (n === null) continue;
      value = n;
    } else if (def.type === 'secret') value = { secret: raw };
    else value = raw;
    if (def.virtual !== true) config[def.id] = value;
  }
  return config;
}

const pairOf = (v: Values, id: string): [number, number | null] => [Number(trim(v, `${id}_w`)), trim(v, `${id}_c`) === '' ? null : Number(trim(v, `${id}_c`))];

function finishKind(kind: CheckKind, v: Values, config: Config, errors: Record<string, Problem>, ctx: BuildContext): void {
  const has = (id: string): boolean => Object.hasOwn(config, id) && errors[id] === undefined;
  const num = (id: string): number => Number(config[id]);
  if (kind === 'ssl' && has('warn_days') && has('crit_days') && num('crit_days') > num('warn_days')) errors['crit_days'] = problem('critAboveWarn');
  if (kind === 'redis' && trim(v, 'username') !== '' && !has('password')) errors['password'] = errors['password'] ?? problem('passwordForUser');
  if (kind === 'kafka') {
    if (has('brokers')) {
      const list = String(config['brokers']).split(/[\s,]+/).filter((b) => b !== '');
      config['brokers'] = list;
      if (has('min_brokers') && num('min_brokers') > list.length) errors['min_brokers'] = problem('minBrokersAbove', { count: list.length });
    }
    if ((v['sasl'] ?? '') === '') delete config['sasl'];
    if (has('crit_lag') && has('max_lag') && num('crit_lag') < num('max_lag')) errors['crit_lag'] = problem('critLagBelow');
  }
  if (kind === 'node') {
    for (const [metric, id, optional] of [['disk', 'disk', false], ['memory', 'mem', false], ['cpu', 'cpu', true]] as const) {
      const [w, c] = pairOf(v, id);
      const wId = `${id}_w`;
      const cId = `${id}_c`;
      if (errors[wId] !== undefined || errors[cId] !== undefined) continue;
      const issue = firstIssue(validateThresholds(metric, { warning: w, critical: c }, { criticalOptional: optional }));
      if (issue !== null) errors[cId] = textOf(issue);
      else config[id] = [w, c];
    }
  }
  if (kind === 'heartbeat') {
    const cron = trim(v, 'cron');
    const tz = trim(v, 'tz');
    const grace = Number(trim(v, 'grace_min'));
    if (cron !== '' && tz !== '' && errors['grace_min'] === undefined) {
      const result = validateHeartbeatConfig({ cron, tz, grace_min: grace }, DST_FOR_VALIDATION, ctx.nowMs);
      if (!result.ok) {
        for (const issue of result.issues) {
          const field = issue.key === 'checks.config.time_zone_invalid' ? 'tz' : issue.key === 'checks.config.grace_invalid' ? 'grace_min' : 'cron';
          errors[field] ??= textOf(issue);
        }
      }
    }
  }
}

// ---- http ----

function isSensitive(name: string): boolean {
  // T-435: the same rule as the server (contracts), so new credential header names are refused here too.
  return isSensitiveHeaderName(name.trim());
}

/** Headers go to the config as `{k, v}` or `{k, secret, prefix?}`; a header that would be a credential only takes a secret. */
function buildHeaders(rows: readonly HeaderRow[], errors: Record<string, Problem>): Config[] {
  const out: Config[] = [];
  for (const row of rows) {
    const k = row.name.trim();
    const key = `header:${row.id}`;
    if (k === '') {
      errors[`${key}:name`] = problem('headerNameRequired');
    } else if (row.mode === 'secret') {
      if (row.secret.trim() === '') errors[key] = problem('secretRequired');
      else out.push({ k, secret: row.secret.trim(), ...(row.prefix === '' ? {} : { prefix: row.prefix }) });
    } else if (isSensitive(k)) {
      errors[key] = problem('headerNeedsSecret');
    } else if (row.value === '' && row.emptyAllowed !== true) {
      errors[key] = problem('required');
    } else {
      out.push({ k, v: row.value });
    }
  }
  return out;
}

function buildHttp(draft: Draft, errors: Record<string, Problem>): Config {
  const v = draft.values;
  const method = trim(v, 'method');
  const path = trim(v, 'path');
  const issue = firstIssue(validateHttpPath(path));
  if (issue !== null) errors['path'] = textOf(issue);
  if (!(HTTP_CHECK_METHODS as readonly string[]).includes(method)) errors['method'] = problem('fieldInvalid');

  const expect: Record<string, unknown> = {};
  const statusRaw = trim(v, 'status');
  if (statusRaw === '') errors['status'] = problem('required');
  else if (/^[1-5]xx$/i.test(statusRaw)) expect['status'] = statusRaw.toLowerCase();
  else {
    const codes = statusRaw.split(/[\s,]+/).filter((c) => c !== '');
    if (codes.length === 0 || !codes.every((c) => INT.test(c))) errors['status'] = problem('statusInvalid');
    else expect['status'] = codes.length === 1 ? Number(codes[0]) : codes.map(Number);
  }
  if (on(v, 'jsonOn')) {
    if (trim(v, 'jsonPath') === '') errors['jsonPath'] = problem('required');
    else expect['json_path'] = trim(v, 'jsonPath');
    const equals = v['jsonEquals'];
    if (equals !== undefined && equals !== '') expect['equals'] = draft.equalsTyped !== undefined && String(draft.equalsTyped) === equals ? draft.equalsTyped : equals;
  }
  if (on(v, 'timeOn')) {
    const raw = trim(v, 'maxMs');
    if (!INT.test(raw) || Number(raw) < 1 || Number(raw) > MAX_TIMEOUT_MS) errors['maxMs'] = problem('intRange', { min: 1, max: MAX_TIMEOUT_MS });
    else expect['max_ms'] = Number(raw);
  }
  if (errors['status'] === undefined && errors['jsonPath'] === undefined && errors['maxMs'] === undefined) {
    const result = firstIssue(validateHttpExpect(expect as never, HTTP_RULES));
    if (result !== null) errors[result.key.includes('json_path') ? 'jsonPath' : result.key.includes('max_ms') ? 'maxMs' : 'status'] = textOf(result);
  }
  const headers = buildHeaders(draft.headers, errors);
  return { method, path, ...(headers.length === 0 ? {} : { headers }), expect };
}

// ---- the whole body ----

const OWN_FIELD: Readonly<Record<string, string>> = {
  interval_s: 'interval',
  timeout_ms: 'timeout',
  run_from: 'runFrom',
  env_ids: 'envIds',
  severity: 'severity',
};
const HTTP_EXPECT_FIELD: Readonly<Record<string, string>> = { status: 'status', json_path: 'jsonPath', equals: 'jsonEquals', max_ms: 'maxMs' };


/** Fields that are on the screen for this draft (an error on any other field is not at a control: it goes to the form). */
function renderedFields(draft: Draft): ReadonlySet<string> {
  const own = ['severity', 'envIds', ...(draft.kind === 'heartbeat' ? [] : ['interval', 'timeout', 'runFrom'])];
  const kind = draft.kind === 'http'
    ? ['method', 'path', 'status', 'jsonPath', 'jsonEquals', 'maxMs', ...draft.headers.flatMap((h) => [`header:${h.id}`, `header:${h.id}:name`])]
    : SPECS[draft.kind].fields.filter((f) => f.when === undefined || f.when(draft.values)).map((f) => f.id);
  return new Set([...own, ...kind]);
}

/** The field of the screen a path of the contract (`config.port`, `interval_s`) names, or undefined when no control shows it. */
function fieldOfPath(draft: Draft, path: readonly (string | number)[]): string | undefined {
  let field: string | undefined;
  if (path[0] === 'config') {
    const key = String(path[1] ?? '');
    if (key === 'expect') field = HTTP_EXPECT_FIELD[String(path[2] ?? '')];
    else if (key === 'headers') {
      const id = draft.headers[Number(path[2])]?.id;
      field = id === undefined ? undefined : path[3] === 'k' ? `header:${id}:name` : `header:${id}`;
    } else field = key;
  } else field = OWN_FIELD[String(path[0] ?? '')];
  return field !== undefined && renderedFields(draft).has(field) ? field : undefined;
}

/**
 * A field name the SERVER blames as a field of this screen, or null. The API names a field of the request body `body.config.path`,
 * `body.run_from.0` (apps/api errors: `body.`, `query.`, `header.`); a bare `config.path` is read the same way. Only the body has fields here.
 */
export function fieldFromApi(draft: Draft, name: string | undefined): string | null {
  if (name === undefined || name === '') return null;
  const path = name.split('.');
  if (path[0] === 'query' || path[0] === 'header' || path[0] === 'params') return null;
  return fieldOfPath(draft, path[0] === 'body' ? path.slice(1) : path) ?? null;
}

/** A test location that is an agent (`agent:<id>`), not a cloud region. */
export const isAgentLocation = (from: string): boolean => from.startsWith('agent:');

/**
 * T-419: the `error` codes of a test answered for an agent run (apps/api checks/probe.ts agentTestAnswer, and `secret_missing` of the
 * agent itself) and their texts. The cloud uses some of the same codes (`timeout`, `unsupported`) for other reasons, so these texts
 * apply only to a run through an agent.
 */
const AGENT_TEST_ERRORS: ReadonlyMap<string, MessageKey> = new Map<string, MessageKey>([
  ['agent_offline', 'testAgentOffline'],
  ['timeout', 'testAgentTimeout'],
  ['busy', 'testAgentBusy'],
  ['unsupported', 'testAgentUnsupported'],
  ['agent_error', 'testAgentError'],
  // the agent's own failure as it may name it (apps/agent results/test-answer.ts TestFailure)
  ['internal_error', 'testAgentError'],
  ['secret_missing', 'testAgentSecretMissing'],
]);

/** The text of the `error` of a test that ran through an agent, or null (an unknown code, or none): the caller shows the code as data. */
export function agentTestError(error: string | null): MessageKey | null {
  return error === null ? null : (AGENT_TEST_ERRORS.get(error) ?? null);
}

/**
 * T-426 (Q-59, T-422): the target refused the check's credentials. `auth_failed` is a 401 (or refused credentials), `forbidden` a 403
 * to everything the check asked. Kubernetes and the node exporter answer with an HTTP status to a token, so their texts name the status
 * and the token; Postgres, Redis, RabbitMQ and Kafka log in with a user and a password (RabbitMQ's 401/403 too), so theirs name the
 * credentials. The same texts as the worker's `{{check.error}}` (apps/worker/src/checks/result.ts personErrorText).
 */
const DENIAL_TEXTS: Readonly<Record<'auth_failed' | 'forbidden', { readonly token: MessageKey; readonly login: MessageKey }>> = {
  auth_failed: { token: 'failureAuthToken', login: 'failureAuthLogin' },
  forbidden: { token: 'failureForbiddenToken', login: 'failureForbiddenLogin' },
};

const LOGIN_KINDS: ReadonlySet<CheckKind> = new Set<CheckKind>(['postgres', 'redis', 'rabbitmq', 'kafka']);

/** A failure text is never longer than the stored one (apps/worker MAX_ERROR); a longer one is not read as a code. */
const MAX_FAILURE_TEXT = 1000;

/**
 * The text of a denial in the `error` of a test answer or a result, or null: the code alone (`forbidden`, the cloud's test answer) or
 * the code and its params (`auth_failed (host=db.example.com)`, the text the worker and the agent store). The params are data: they
 * stay as they are (`detail`). Anything else, a longer text or a code inside a text, is not a denial: the caller shows it as data.
 */
export function denialText(error: string | null, kind: CheckKind): { readonly key: MessageKey; readonly detail: string | null } | null {
  if (error === null || error.length > MAX_FAILURE_TEXT) return null;
  for (const code of ['auth_failed', 'forbidden'] as const) {
    const texts = DENIAL_TEXTS[code];
    const key = LOGIN_KINDS.has(kind) ? texts.login : texts.token;
    if (error === code) return { key, detail: null };
    if (error.startsWith(`${code} (`) && error.endsWith(')') && error.length > code.length + 3) return { key, detail: error.slice(code.length + 2, -1) };
  }
  return null;
}

/** What the form says about a refused test (`POST /checks/test` answered 4xx): in the panel, and at a field when the screen has it. */
export interface TestRefusal {
  readonly message: Problem;
  readonly field: { readonly id: string; readonly problem: Problem } | null;
}

/**
 * T-419: a definite refusal of a test (not 403, 404 or 429, which the caller says itself) as the form shows it. The API (checks.controller
 * runTestOf / agentTestOf) refuses with 400 `validation_failed` on:
 * - `body.run_from` of an agent run: the agent is not of this company;
 * - `body.env_id` of an agent run: the agent is not registered in the environment of the test (or an HTTP service has no address there);
 * - `body.config.….secret`, cloud and agent runs alike (checks/secrets.ts, agentTestOf): no such secret, a secret of the wrong type for
 *   the field, no value for the environment, a stored value that cannot be read, or one that cannot go into an HTTP header;
 * and with 409 `invalid_state` on `body.run_from` of a cloud run (an address only an agent may use) or `body.kind` (not from the cloud).
 * Anything else names its field (when the screen has it) with the generic text.
 */
export function testRefusal(draft: Draft, error: { readonly code: string; readonly field: string | undefined }, run: { readonly from: string; readonly envName: string; readonly noAddress: boolean }): TestRefusal {
  const agent = isAgentLocation(run.from);
  const at = (name: string, problem: Problem): TestRefusal => {
    const id = fieldFromApi(draft, name);
    return { message: problem, field: id === null ? null : { id, problem } };
  };
  if (error.code === 'invalid_state') {
    if (error.field === 'body.kind') return { message: { key: 'testErrorKind' }, field: null };
    if (error.field === 'body.run_from' && !agent) return { message: { key: 'testErrorCloudAddress' }, field: null };
  }
  if (error.code === 'validation_failed' && error.field !== undefined) {
    if (agent && error.field === 'body.run_from') return at('body.run_from', { key: 'testAgentForeign' });
    if (agent && error.field === 'body.env_id' && !run.noAddress) return at('body.run_from', { key: 'testAgentEnv', params: { env: run.envName } });
    if (/^body\.config\.[^.]+(\.\d+)?\.secret$/.test(error.field)) return at(error.field, { key: 'testSecretRefused', params: { env: run.envName } });
  }
  const id = fieldFromApi(draft, error.field);
  return { message: { key: 'testErrorRejected' }, field: id === null ? null : { id, problem: { key: 'serverRefusedField' } } };
}

export interface Built {
  /** The body to POST, or null while anything is wrong. */
  readonly body: CreateBody | null;
  readonly errors: Errors;
  /** The config (valid or not) for the preview of the test. */
  readonly config: Config;
}

/** Everything a draft says, checked: the rules of core first (specific texts), the contract schema last (it has the last word). */
export function build(draft: Draft, service: ServiceInfo | null, ctx: BuildContext): Built {
  const errors: Record<string, Problem> = {};
  const v = draft.values;
  const heartbeat = draft.kind === 'heartbeat';
  const config = draft.kind === 'http' ? buildHttp(draft, errors) : collect(draft.kind, v, errors, draft.saved);
  if (draft.kind !== 'http') finishKind(draft.kind, v, config, errors, ctx);

  const body: Record<string, unknown> = { kind: draft.kind, config, severity: trim(v, 'severity') };
  if (!(SEVERITIES as readonly string[]).includes(trim(v, 'severity'))) errors['severity'] = problem('fieldInvalid');

  if (!heartbeat) {
    const interval = trim(v, 'interval');
    if (!INT.test(interval) || interval.length > 7) errors['interval'] = problem('intInvalid');
    else {
      const issue = firstIssue(validateInterval(Number(interval)));
      if (issue !== null) errors['interval'] = textOf(issue);
      else if (Number(interval) > MAX_INTERVAL_S) errors['interval'] = problem('intervalRange', { min: MIN_INTERVAL_S, max: MAX_INTERVAL_S });
      else body['interval_s'] = Number(interval);
    }
    const timeout = trim(v, 'timeout');
    if (!INT.test(timeout) || timeout.length > 7 || Number(timeout) < 1 || Number(timeout) > MAX_TIMEOUT_MS) {
      errors['timeout'] = problem('intRange', { min: 1, max: MAX_TIMEOUT_MS });
    } else body['timeout_ms'] = Number(timeout);
    if (draft.runFrom.length === 0) errors['runFrom'] = problem('runFromRequired');
    body['run_from'] = [...draft.runFrom];
    // Q-20 (T-423): the contract default, whatever the number of locations (the form has no field for it)
    body['min_locations'] = DEFAULT_MIN_LOCATIONS;
  }

  const all = (service?.envs ?? []).filter((e) => e.enabled).map((e) => e.envId);
  if (draft.envIds.length === 0) errors['envIds'] = problem('envRequired');
  else body['env_ids'] = draft.envIds.length === all.length && all.every((id) => draft.envIds.includes(id)) ? null : [...draft.envIds];

  if (Object.keys(errors).length === 0 && !createBodyIsValid(body)) {
    // the contract refused what core let through: show it at the field when that field is on the screen, otherwise on the form
    const path = firstIssuePath(body) ?? [];
    const field = fieldOfPath(draft, path);
    errors[field ?? '_form'] = field === undefined ? problem('formInvalidField', { field: path.map(String).join('.') }) : problem('fieldInvalid');
  }
  return { body: Object.keys(errors).length === 0 ? (body as CreateBody) : null, errors, config };
}

/**
 * The body of `POST /checks/test`: the same config, the service, one environment and one location. `service_id` is always sent (the
 * form belongs to a service): the API refuses an HTTP test without it (`validation_failed`, `body.service_id`, T-166) and judges the
 * rights of any test by the environments of that service.
 */
export function testBody(body: CreateBody, serviceId: string, envId: string, from: string): unknown {
  const base = { kind: body.kind, config: body.config, service_id: serviceId, env_id: envId };
  const test = body.kind === 'heartbeat' ? base : { ...base, run_from: from };
  return testBodyIsValid(test) ? test : null;
}

/**
 * A list of ids that is a set (the locations, the environments) in one order: a box unticked and ticked again moves to the end, which is
 * no edit (T-454, T-455). Nothing the client sends or the API and the worker do depends on the order of `run_from` or `env_ids`.
 */
const asSet = (ids: readonly string[]): string[] => [...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));

/**
 * Everything that decides what a test proved: any edit changes it, so any edit resets the test. The location and the environment of the
 * run are their own entries, so a reorder that changes the default location of the test still resets it.
 */
export function signature(draft: Draft, envId: string, from: string, service: ServiceInfo | null): string {
  const enabled = (service?.envs ?? []).filter((e) => e.enabled).map((e) => e.envId);
  const base = service?.envs.find((e) => e.envId === envId)?.baseUrl ?? null;
  return JSON.stringify([draft.kind, draft.values, draft.headers, asSet(draft.runFrom), asSet(draft.envIds), envId, from, base, enabled]);
}

export const newHeader = (id: string): HeaderRow => ({ id, name: '', mode: 'secret', value: '', secret: '', prefix: '' });

// ---- a saved check (K1 in edit mode) ----

const isObj = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === 'object' && v !== null && !Array.isArray(v);
const asText = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const secretName = (v: unknown): string => (isObj(v) && typeof v['secret'] === 'string' ? v['secret'] : '');

function statusText(v: unknown): string {
  if (typeof v === 'number' || typeof v === 'string') return String(v);
  if (Array.isArray(v) && v.every((x) => typeof x === 'number')) return v.join(', ');
  return '';
}

function httpValues(config: Readonly<Record<string, unknown>>, values: Record<string, string>): { headers: HeaderRow[]; equalsTyped?: number | boolean } {
  values['method'] = asText(config['method']);
  values['path'] = asText(config['path']);
  const expect = isObj(config['expect']) ? config['expect'] : {};
  values['status'] = statusText(expect['status']);
  let equalsTyped: number | boolean | undefined;
  if (typeof expect['json_path'] === 'string') {
    values['jsonOn'] = '1';
    values['jsonPath'] = expect['json_path'];
    const equals = expect['equals'];
    if (typeof equals === 'string') values['jsonEquals'] = equals;
    else if (typeof equals === 'number' || typeof equals === 'boolean') {
      values['jsonEquals'] = String(equals);
      equalsTyped = equals;
    }
  }
  if (typeof expect['max_ms'] === 'number') {
    values['timeOn'] = '1';
    values['maxMs'] = String(expect['max_ms']);
  }
  const rows: unknown[] = Array.isArray(config['headers']) ? config['headers'] : [];
  const headers = rows.flatMap((h, i): HeaderRow[] => {
    if (!isObj(h) || typeof h['k'] !== 'string') return [];
    // ids of saved rows never meet the ids of new rows (`h1`, `h2` of the form)
    const id = `s${String(i)}`;
    if (typeof h['secret'] === 'string') return [{ id, name: h['k'], mode: 'secret', value: '', secret: h['secret'], prefix: typeof h['prefix'] === 'string' ? h['prefix'] : '' }];
    const value = asText(h['v']);
    return [{ id, name: h['k'], mode: 'literal', value, secret: '', prefix: '', ...(h['v'] === '' ? { emptyAllowed: true } : {}) }];
  });
  return equalsTyped === undefined ? { headers } : { headers, equalsTyped };
}

/** The value of one field of a kind as the form holds it (text, `'1'` for on); a field the saved config does not have is empty. */
function fieldValue(def: FieldDef, raw: unknown): string {
  if (raw === undefined || raw === null) return def.type === 'bool' || def.type === 'select' ? (def.def ?? '') : '';
  if (def.type === 'bool') return raw === true ? '1' : '';
  if (def.type === 'secret') return secretName(raw);
  if (Array.isArray(raw)) return raw.map(asText).join(', ');
  return asText(raw);
}

/**
 * A saved check as a draft of the form: the inverse of `build`. The kind is passed checked (a kind this client does not know has no form).
 * `env_ids: null` (every environment) shows as all the enabled environments of the service; a saved list is kept as it is, also an
 * environment the form does not show (switched off), so saving never drops it silently.
 */
export function draftFromCheck(check: StoredCheck, kind: CheckKind, service: ServiceInfo | null, ctx: Pick<BuildContext, 'timezone'>): Draft {
  const config = check.config;
  const values: Record<string, string> = { ...initialValues(kind, ctx), severity: check.severity };
  if (check.intervalS !== null) values['interval'] = String(check.intervalS);
  if (check.timeoutMs !== null) values['timeout'] = String(check.timeoutMs);
  let headers: HeaderRow[] = [];
  let equalsTyped: number | boolean | undefined;
  if (kind === 'http') ({ headers, equalsTyped } = httpValues(config, values));
  else {
    for (const def of SPECS[kind].fields) {
      if (def.virtual !== true) values[def.id] = fieldValue(def, config[def.id]);
    }
    if (kind === 'node') {
      for (const id of ['disk', 'mem', 'cpu'] as const) {
        const pair = config[id];
        if (!Array.isArray(pair)) continue;
        values[`${id}_w`] = asText(pair[0]);
        values[`${id}_c`] = pair[1] === null ? '' : asText(pair[1]);
      }
    }
  }
  const envIds = check.envIds === null ? (service?.envs ?? []).filter((e) => e.enabled).map((e) => e.envId) : [...check.envIds];
  const draft: Draft = { kind, values, headers, runFrom: kind === 'heartbeat' ? [] : [...check.runFrom], envIds, saved: config };
  return equalsTyped === undefined ? draft : { ...draft, equalsTyped };
}

/** What a save of a saved check sends: a PATCH body, or why nothing can be sent. */
export type UpdatePlan =
  | { readonly kind: 'send'; readonly body: Readonly<Record<string, unknown>> }
  /** The contract would refuse the body (a client error: nothing is sent, and it is said). */
  | { readonly kind: 'invalid' }
  /** The config changed, but the saved one holds settings this client cannot read: replacing it would drop them. */
  | { readonly kind: 'foreign' };

const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
};

/** The saved config as a request would carry it: the heartbeat token is issued by the server and never sent. */
function sentPartOf(stored: StoredCheck): Readonly<Record<string, unknown>> {
  if (stored.kind !== 'heartbeat' || !Object.hasOwn(stored.config, 'token')) return stored.config;
  return Object.fromEntries(Object.entries(stored.config).filter(([k]) => k !== 'token'));
}

/**
 * The body of `PATCH /checks/{id}` from a valid create body and the environments chosen in the form. An omitted field stays as saved:
 *  - `config` is sent only when it differs from the saved one (it replaces the whole config); a saved config with settings this client
 *    cannot read (`foreignConfig`) is never replaced, the plan is `foreign`;
 *  - `env_ids` is sent only when the chosen set differs from the saved one. A saved list stays a list, also when every environment of
 *    the service is ticked now: open question for the owner (Q in the report of T-337), until then an edit never widens a check to
 *    "every environment", which would also take in environments added later. `null` stays null when every enabled environment is chosen;
 *  - `min_locations` has no field on the screen: it stays as saved, unless fewer locations are chosen now than it asks for (it could never
 *    be met), then it is the number of chosen locations. The flapping window (`flap_n`, `flap_m`) is never sent.
 */
export function updateBody(body: CreateBody, stored: StoredCheck, chosenEnvIds: readonly string[]): UpdatePlan {
  const out: Record<string, unknown> = { ...body };
  delete out['min_locations'];
  delete out['env_ids'];
  if (stored.envIds === null) {
    // build sends null exactly when every enabled environment is chosen
    const built = body['env_ids'];
    if (built !== null && built !== undefined) out['env_ids'] = built;
  } else if (!sameSet(chosenEnvIds, stored.envIds)) out['env_ids'] = [...chosenEnvIds];
  if (jsonEqual(body.config, sentPartOf(stored))) delete out['config'];
  else if (stored.foreignConfig === true) return { kind: 'foreign' };
  const runFrom = body['run_from'];
  if (body.kind !== 'heartbeat' && Array.isArray(runFrom) && stored.minLocations !== null && stored.minLocations > runFrom.length) out['min_locations'] = runFrom.length;
  return updateBodyIsValid(out) ? { kind: 'send', body: out } : { kind: 'invalid' };
}

/**
 * What a test run can prove about a draft: everything except the severity and the interval. A saved check whose probe is unchanged may be
 * saved without a new test run (only how loud and how often changed); any other edit needs a passed test, as a new check does.
 */
export function probeSignature(draft: Draft): string {
  const probe: Record<string, string> = { ...draft.values };
  delete probe['severity'];
  delete probe['interval'];
  return JSON.stringify([draft.kind, probe, draft.headers, asSet(draft.runFrom), asSet(draft.envIds), draft.equalsTyped ?? null]);
}

/** Everything the person can change in a draft (to tell "nothing changed" from an edit). */
export function draftSignature(draft: Draft): string {
  return JSON.stringify([probeSignature(draft), draft.values['severity'] ?? '', draft.values['interval'] ?? '']);
}
