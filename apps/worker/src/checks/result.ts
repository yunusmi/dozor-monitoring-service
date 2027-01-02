// THE mapping of a checker result to the result row of the worker (RunResult): outcome, latency, status, error text and payload.
// The same readings as the agent (apps/agent/src/results/map.ts), so a check means the same from the cloud and from an agent:
//   outcome   ok | fail | no_data; no_data never alerts and is what every code that does not judge the target becomes
//   payload   { v, kind, outcome, judges_target, subject, code, params, level?, phases?, assertions?, details? }, bounded
// Intentional differences from the agent's map.ts: a refused port or address and an address_refused are 'policy' (the cloud's own
// rule; for the agent they are its settings, 'agent'); the runner has its own codes (RunnerCode) instead of the agent's; the HTTP
// status is a column of its own (status); the payload has no 'at' and no dropped-results counter (the row has its time, there is no
// buffer); a refusal without a text is rendered with its params (which rule refused).
// The error text is what a person reads (`HTTP 503`, `timeout 5000 ms`, `code (key=value)`); it never carries a secret: the checkers
// do not put header values, passwords or bodies into their errors, and the bodies are not kept (previewMaxChars 0).
import { localizedComparison, UPDATE_AGENT, UPDATE_AGENT_TEXT } from '@dozor/core/checks';
import type { HttpCheckResult, DnsCheckResult, Phases, SslCheckResult, TcpCheckResult } from '@dozor/checkers/cloud';
import type { CodeSubject, CodeSubjects, Params } from '@dozor/checkers/data-shared';
import { type CheckRun, type FailureCode, NOT_ABOUT_TARGET } from '@dozor/checkers/node';
import { MAX_CERT_SAN } from '@dozor/contracts/checks';
import { type TextLocale, textLocaleOf } from '@dozor/core/notify';
import type { RunResult } from '../runner/runner.ts';
import type { DialReason } from './network.ts';
import type { CloudKind } from './task.ts';

export type Outcome = RunResult['outcome'];

/** A result of the data checkers (postgres, redis, rabbitmq). */
export interface DataResult {
  readonly ok: boolean;
  readonly latency_ms: number;
  readonly error: { readonly code: string; readonly params: Params } | null;
  readonly payload: unknown;
}

/** Codes of the runner itself, for a run that never reached a checker or that the checker could not finish. */
export type RunnerCode =
  | 'base_url_missing'
  | 'secret_missing'
  | 'config_invalid'
  | 'cleartext_credentials'
  | 'check_not_runnable'
  | 'internal_error'
  | 'check_crashed'
  | 'check_memory_limit'
  | 'check_stuck';

export const RUNNER_CODE_SUBJECTS: Readonly<Record<RunnerCode, CodeSubject>> = Object.freeze({
  base_url_missing: 'configuration',
  secret_missing: 'configuration',
  config_invalid: 'configuration',
  cleartext_credentials: 'configuration',
  check_not_runnable: 'configuration',
  internal_error: 'agent',
  check_crashed: 'agent',
  check_memory_limit: 'own_limit',
  check_stuck: 'agent',
});

export type RawRun =
  | { readonly family: 'cloud'; readonly kind: 'http'; readonly result: HttpCheckResult }
  | { readonly family: 'cloud'; readonly kind: 'ssl'; readonly result: SslCheckResult }
  | { readonly family: 'cloud'; readonly kind: 'dns'; readonly result: DnsCheckResult }
  | { readonly family: 'cloud'; readonly kind: 'tcp'; readonly result: TcpCheckResult }
  | { readonly family: 'data'; readonly kind: 'postgres' | 'redis' | 'rabbitmq'; readonly result: DataResult; readonly subjects: CodeSubjects<string> }
  | { readonly family: 'infra'; readonly kind: 'kafka' | 'k8s' | 'node'; readonly result: CheckRun<unknown> }
  | { readonly family: 'runner'; readonly kind: CloudKind | null; readonly code: RunnerCode; readonly params: Params };

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

interface Assertion {
  readonly name: string;
  readonly ok: boolean | null;
  readonly level?: string;
  readonly expected?: string | number | null;
  readonly actual?: string | number | null;
  readonly reason?: string | null;
  readonly params?: Params;
}

interface Reading {
  readonly outcome: Outcome;
  readonly subject: CodeSubject | null;
  readonly code: string | null;
  readonly errorText: string | null;
  readonly params: Params;
  readonly latencyMs: number | null;
  readonly status?: number | null;
  readonly level?: string;
  readonly phases?: Phases;
  readonly assertions?: readonly Assertion[];
  readonly details?: unknown;
}

const DETAIL_DEPTH = 5;
const MAX_ITEMS = 50;
const MAX_KEYS = 100;
const MAX_STRING = 2000;
const MAX_NODES = 2000;
const MAX_ERROR = 1000;

/** Longest subject alternative name kept (the checker cuts names at 256 too; the API's `san` items are at most 256). */
const MAX_SAN_NAME = 256;
/** Items of a list of names looked at, at most: a malformed list never costs more than this. */
const MAX_SAN_SCAN = MAX_CERT_SAN * 4;
/**
 * Bytes the stored names take at most, as JSON text (quotes and escapes included). 50 names of 256 characters outside ASCII would be
 * ~38 KB: with a long chain that passes the 40 000 bytes of a stored payload (worker results/writer.ts), and the whole payload (expiry,
 * phases, assertions) would be dropped for the sake of the names. The budget keeps them a small part of it.
 */
export const MAX_SAN_BYTES = 4096;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A name a person can read as it is: 1-256 characters, not blank, no control character, no lone surrogate. */
function readableName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_SAN_NAME || value.trim() === '') return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return !LONE_SURROGATE.test(value);
}

/**
 * K4 (T-352): the subject alternative names of the server's certificate as stored (`details.chain[0].alt_names`, read by the API
 * as `san`): at most MAX_CERT_SAN names and MAX_SAN_BYTES bytes, each as the checker read it. A name that is not readable as it is (too long, blank, control
 * characters) is dropped, never cut or repaired, so a stored name is always a real one; the API refuses the whole reading for one
 * such name. Not a list: null (the key is left out, the API says "not stored"); an empty list stays empty (no names).
 */
export function sanList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names: string[] = [];
  const items = value as readonly unknown[];
  // exactly the JSON text of the stored list: its brackets, each name with its quotes and escapes, a comma between two names
  let bytes = 2;
  for (let i = 0; i < items.length && i < MAX_SAN_SCAN && names.length < MAX_CERT_SAN; i++) {
    const item = items[i];
    if (!readableName(item)) continue;
    // the first names that fit: once the next one would pass the budget, the list ends (a later, shorter one is not picked instead)
    const cost = Buffer.byteLength(JSON.stringify(item), 'utf8') + (names.length === 0 ? 0 : 1);
    if (bytes + cost > MAX_SAN_BYTES) break;
    bytes += cost;
    names.push(item);
  }
  return names;
}

/** No NUL and no lone surrogate, at most `max` characters. */
export function cleanText(value: string, max: number): string {
  const cut = value.length > max ? value.slice(0, max) : value;
  return cut.replace(/\u0000/g, '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
}

/** A copy of `value` within the bounds of a stored payload: deeper parts, longer lists and texts are cut, the rest dropped. */
export function boundedJson(value: unknown): Json {
  let nodes = 0;
  const copy = (v: unknown, depth: number): Json => {
    nodes += 1;
    if (nodes > MAX_NODES) return null;
    if (v === null || v === undefined) return null;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'string') return cleanText(v, MAX_STRING);
    if (depth >= DETAIL_DEPTH || typeof v !== 'object') return null;
    if (Array.isArray(v)) return (v as unknown[]).slice(0, MAX_ITEMS).map((item) => copy(item, depth + 1));
    const out: { [key: string]: Json } = {};
    let keys = 0;
    for (const key of Object.keys(v)) {
      if (keys >= MAX_KEYS) break;
      const clean = cleanText(key, 100);
      if (clean === '__proto__' || clean.length === 0 || key.length > 100) continue;
      const item = (v as Record<string, unknown>)[key];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
      out[clean] = copy(item, depth + 1);
      keys += 1;
    }
    return out;
  };
  return copy(value, 0);
}

function paramsOf(params: Params | undefined): Params {
  const out: Record<string, string | number | boolean | null> = {};
  let keys = 0;
  for (const [key, value] of Object.entries(params ?? {})) {
    if (keys >= 20 || key.length > 64 || key === '__proto__') continue;
    out[cleanText(key, 64)] = typeof value === 'string' ? cleanText(value, 200) : typeof value === 'number' && !Number.isFinite(value) ? null : value;
    keys += 1;
  }
  return out;
}

const latencyOf = (ms: number | null | undefined): number | null =>
  typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, Math.min(600_000, Math.round(ms))) : null;

function renderError(code: string, params: Params): string {
  const parts = Object.entries(params)
    .filter(([, value]) => value !== null)
    .map(([key, value]) => `${key}=${String(value)}`);
  return cleanText(parts.length === 0 ? code : `${code} (${parts.join(', ')})`, MAX_ERROR);
}

const outcomeOfSubject = (subject: CodeSubject): Outcome => (subject === 'target' ? 'fail' : 'no_data');

// ---- cloud: http, ssl, dns, tcp ----

const REFUSAL_SUBJECT: Readonly<Record<string, CodeSubject>> = {
  config_invalid: 'configuration',
  url_invalid: 'configuration',
  scheme_forbidden: 'configuration',
  credentials_in_url: 'configuration',
  host_invalid: 'configuration',
  // the cloud does not probe private networks: a setting of the cloud, never a failure of the target
  port_forbidden: 'policy',
  address_forbidden: 'policy',
  redirect_downgrade: 'policy',
};

function cloudReading(raw: Extract<RawRun, { family: 'cloud' }>): Reading | null {
  const { result } = raw;
  if (result.kind === 'cancelled') return null;
  if (result.kind === 'refused') {
    const conditions = raw.kind === 'http' && 'conditions' in result ? result.conditions : [];
    const params = paramsOf(result.error.params);
    return {
      outcome: 'no_data',
      subject: REFUSAL_SUBJECT[result.reason] ?? 'configuration',
      code: result.reason,
      // which rule refused is in the params (`issue=checks.config.secret_unusable_in_header`): a person must learn what to change
      errorText: result.error.text === null ? renderError(result.error.key, params) : cleanText(result.error.text, MAX_ERROR),
      params,
      latencyMs: null,
      assertions: conditions.map((c) => ({ name: c.kind, ok: c.ok, expected: c.expected, actual: c.actual })),
    };
  }
  if (result.kind === 'failed') {
    // judgesTarget false: the probe failed, not the target (PROBE_FAULT_CODES of the checkers)
    const subject: CodeSubject = result.judgesTarget ? 'target' : 'agent';
    const conditions = raw.kind === 'http' && 'conditions' in result ? result.conditions : [];
    const hops = raw.kind === 'http' && 'hops' in result ? result.hops : [];
    return {
      outcome: outcomeOfSubject(subject),
      subject,
      code: result.code ?? result.cause,
      errorText: cleanText(result.error.text ?? result.error.key, MAX_ERROR),
      params: paramsOf(result.error.params),
      latencyMs: result.latencyMs,
      phases: result.phases,
      assertions: conditions.map((c) => ({ name: c.kind, ok: c.ok, expected: c.expected, actual: c.actual })),
      details: hops.length > 0 ? { hops: hops.map((h) => ({ status: h.status, phases: h.phases })) } : undefined,
    };
  }
  const base = {
    outcome: (result.ok ? 'ok' : 'fail') as Outcome,
    subject: result.ok ? null : ('target' as const),
    code: result.error === null ? null : result.error.key,
    errorText: result.error === null ? null : cleanText(result.error.text ?? result.error.key, MAX_ERROR),
    params: paramsOf(result.error?.params),
    latencyMs: result.latencyMs,
    phases: result.phases,
  };
  switch (result.kind) {
    case 'response':
      return {
        ...base,
        status: result.status,
        assertions: result.conditions.map((c) => ({ name: c.kind, ok: c.ok, expected: c.expected, actual: c.actual })),
        details: {
          status: result.status,
          tls_version: result.tlsVersion,
          body: { state: result.body.state, wire_bytes: result.body.wireBytes },
          hops: result.hops.map((h) => ({ status: h.status, phases: h.phases })),
        },
      };
    case 'certificate':
      return {
        ...base,
        level: result.level,
        assertions: [
          { name: 'days_left', ok: result.level === 'ok', level: result.level, actual: result.daysLeft },
          ...result.issues.map((issue) => ({ name: issue.kind, ok: false, reason: issue.code, params: { certificate: issue.certificate } })),
        ],
        details: {
          days_left: result.daysLeft,
          host_matches: result.hostMatches,
          trusted: result.trusted,
          tls_version: result.tlsVersion,
          chain: result.chain.map((c, i) => {
            const san = i === 0 ? sanList(c.altNames) : null;
            return {
              subject: c.subject,
              issuer: c.issuer,
              valid_to: c.validToMs === null ? null : new Date(c.validToMs).toISOString(),
              days_left: c.daysLeft,
              self_signed: c.selfSigned,
              // the server's own certificate only: the names of the issuers say nothing about the host
              ...(san === null ? {} : { alt_names: san }),
            };
          }),
        },
      };
    case 'answer':
      return {
        ...base,
        assertions: result.conditions.map((c) => ({ name: c.kind, ok: c.ok })),
        details: { answers: result.answers, answers_total: result.answersTotal },
      };
    case 'connected':
      return {
        ...base,
        assertions: result.banner === null ? [] : [{ name: 'banner', ok: result.banner.ok }],
        details: result.banner === null ? undefined : { banner: cleanText(result.banner.received, 512) },
      };
  }
}

// ---- data: postgres, redis, rabbitmq ----

function dataReading(raw: Extract<RawRun, { family: 'data' }>, dial: DialReason | null): Reading | null {
  const { result, subjects } = raw;
  const payload = result.payload as { violations?: unknown } | null;
  const violations = Array.isArray(payload?.violations) ? (payload.violations as unknown[]).filter((v): v is string => typeof v === 'string') : [];
  const assertions = violations.map((name) => ({ name, ok: false }));
  if (result.error === null) {
    return { outcome: 'ok', subject: null, code: null, errorText: null, params: {}, latencyMs: result.latency_ms, assertions, details: result.payload };
  }
  const { code } = result.error;
  if (code === 'aborted') return null;
  // when in doubt it is the target: an unknown code never hides an outage
  const subject: CodeSubject = subjects[code] ?? 'target';
  const params = paramsOf({ ...result.error.params, ...(dial !== null && code === 'dial_failed' ? { dial_reason: dial } : {}) });
  return {
    outcome: outcomeOfSubject(subject),
    subject,
    code,
    errorText: renderError(code, params),
    params,
    latencyMs: result.latency_ms,
    assertions,
    details: result.payload ?? undefined,
  };
}

// ---- infra: kafka, k8s, node ----

const NOT_TARGET_SUBJECT: Readonly<Partial<Record<FailureCode, CodeSubject>>> = {
  aborted: 'agent',
  address_refused: 'policy',
  options_invalid: 'agent',
  plaintext_refused: 'configuration',
  config_invalid: 'configuration',
  secret_missing: 'configuration',
  too_large: 'own_limit',
  unsupported: 'own_limit',
  internal_error: 'agent',
};

function infraReading(raw: Extract<RawRun, { family: 'infra' }>, dial: DialReason | null): Reading | null {
  const { result } = raw;
  const assertions = result.conditions.map((c) => ({ name: c.name, ok: c.level === 'ok', level: c.level, reason: c.reason, params: paramsOf(c.params) }));
  if (result.error === null) {
    return {
      outcome: result.outcome,
      subject: result.outcome === 'ok' ? null : result.outcome === 'fail' ? 'target' : 'policy',
      code: result.outcome === 'ok' ? null : (result.conditions.find((c) => c.level !== 'ok')?.reason ?? result.level),
      errorText:
        result.outcome === 'ok'
          ? null
          : cleanText(
              result.conditions
                .filter((c) => c.level !== 'ok')
                .map((c) => `${c.name}: ${c.level}${c.reason === null ? '' : ` (${c.reason})`}`)
                .join('; '),
              MAX_ERROR,
            ),
      params: {},
      latencyMs: result.latencyMs,
      level: result.level,
      assertions,
      details: result.payload ?? undefined,
    };
  }
  const { code } = result.error;
  if (code === 'aborted') return null;
  const subject: CodeSubject =
    NOT_ABOUT_TARGET.has(code) || code === 'unsupported' || code === 'internal_error' ? (NOT_TARGET_SUBJECT[code] ?? 'agent') : 'target';
  const params = paramsOf({ ...result.error.params, ...(dial !== null && code === 'address_unavailable' ? { dial_reason: dial } : {}) });
  return {
    outcome: subject === 'target' ? result.outcome : 'no_data',
    subject,
    code,
    errorText: renderError(code, params),
    params,
    latencyMs: result.latencyMs,
    level: result.level,
    assertions,
  };
}

function runnerReading(raw: Extract<RawRun, { family: 'runner' }>): Reading {
  const params = paramsOf(raw.params);
  return { outcome: 'no_data', subject: RUNNER_CODE_SUBJECTS[raw.code], code: raw.code, errorText: renderError(raw.code, params), params, latencyMs: null };
}

function readingOf(raw: RawRun, dial: DialReason | null): Reading | null {
  switch (raw.family) {
    case 'cloud':
      return cloudReading(raw);
    case 'data':
      return dataReading(raw, dial);
    case 'infra':
      return infraReading(raw, dial);
    case 'runner':
      return runnerReading(raw);
  }
}

/** The result row of a run, or null when the checker reports that it was cancelled (nothing was measured). */
export function toRunResult(raw: RawRun, dial: DialReason | null = null): RunResult | null {
  const reading = readingOf(raw, dial);
  if (reading === null) return null;
  const payload: { [key: string]: Json } = {
    v: 1,
    kind: raw.kind,
    outcome: reading.outcome,
    judges_target: reading.outcome !== 'no_data',
    subject: reading.subject,
    code: reading.code === null ? null : cleanText(reading.code, 100),
    params: boundedJson(reading.params),
  };
  if (reading.level !== undefined) payload['level'] = reading.level;
  if (reading.phases !== undefined) payload['phases'] = boundedJson(reading.phases);
  if (reading.assertions !== undefined && reading.assertions.length > 0) payload['assertions'] = boundedJson(reading.assertions.slice(0, MAX_ITEMS));
  if (reading.details !== undefined && reading.details !== null) payload['details'] = boundedJson(reading.details);
  if (dial !== null) payload['dial_reason'] = dial;
  return {
    outcome: reading.outcome,
    latencyMs: latencyOf(reading.latencyMs),
    status: reading.status ?? null,
    error: reading.outcome === 'ok' ? null : (reading.errorText ?? reading.code ?? 'failed'),
    payload,
  };
}

// ---- the error as a person reads it in a message ({{check.error}}) ----

/**
 * Kinds that log in with a user and a password (RabbitMQ's management API answers 401/403 to them too). The others, Kubernetes
 * (bearer token) and the node exporter, answer 401/403 to a token.
 */
const LOGIN_KINDS: ReadonlySet<string> = new Set(['postgres', 'redis', 'rabbitmq', 'kafka']);

type DenialCode = 'auth_failed' | 'forbidden';

/**
 * T-426 (Q-59, T-422: a denial alerts, an expired token must not go unnoticed): the words for `auth_failed` (401, or refused
 * credentials) and `forbidden` (403 to everything the check asked). The same texts as the web (apps/web features/checks messages.ts,
 * `failureAuthToken` and the rest). The stored error stays the code: the agent stores the same text (apps/agent results/map.ts), the
 * web and the API read it as data, and the language is the reader's, not the worker's.
 */
const DENIAL_WORDS: Readonly<Record<TextLocale, Readonly<Record<DenialCode, { readonly token: string; readonly login: string }>>>> = {
  ru: {
    auth_failed: { token: 'доступ запрещён (401): проверьте или обновите токен', login: 'доступ запрещён: проверьте или обновите учётные данные' },
    forbidden: { token: 'доступ запрещён (403): у токена нет прав', login: 'доступ запрещён: у учётной записи нет прав' },
  },
  en: {
    auth_failed: { token: 'access denied (401): check or renew the token', login: 'access denied: check or renew the credentials' },
    forbidden: { token: 'access denied (403): the token has no permission', login: 'access denied: the account has no permission' },
  },
};

/**
 * The stored error of a result (`check_results.error`, as toRunResult writes it) as a person reads it in `locale`: a denial
 * (`auth_failed`, `forbidden`, alone or with its params `auth_failed (host=db.example.com)`) becomes its words, the params kept as
 * data; anything else, a code inside a longer text included, is returned as it is. A kind this module does not know (or none) gets
 * the words of the 401/403 kinds. `locale` is read as the notifier reads a recipient's (core textLocaleOf: not 'en' is Russian).
 * Never longer than MAX_ERROR.
 */
export function personErrorText(error: string | null, kind: string | null, locale: string | null | undefined): string | null {
  if (error === null || error.length > MAX_ERROR) return error;
  if (error === UPDATE_AGENT) return UPDATE_AGENT_TEXT[textLocaleOf(locale)];
  if (kind === 'http') return localizedComparison(error, locale);
  const words = DENIAL_WORDS[textLocaleOf(locale)];
  const family = kind !== null && LOGIN_KINDS.has(kind) ? 'login' : 'token';
  for (const code of ['auth_failed', 'forbidden'] as const) {
    const text = words[code][family];
    if (error === code) return text;
    if (error.startsWith(`${code} (`) && error.endsWith(')') && error.length > code.length + 3) {
      return cleanText(`${text} (${error.slice(code.length + 2, -1)})`, MAX_ERROR);
    }
  }
  return error;
}

/** A result of the runner itself (no checker ran, or it could not finish). */
export function runnerResult(kind: CloudKind | null, code: RunnerCode, params: Params = {}): RunResult {
  // a runner reading is never null
  return toRunResult({ family: 'runner', kind, code, params }) as RunResult;
}
