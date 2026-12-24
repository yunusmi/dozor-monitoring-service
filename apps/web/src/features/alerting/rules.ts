// G2 pure logic: the draft of the alert rules (strings, as typed), its checks and the request body. The numbers come from
// @dozor/core (validateThresholds) and the contract; nothing is mirrored here except the table of metrics and the shape of the form.
import { THRESHOLD_METRICS, thresholdDirection, validateThresholds, type ThresholdMetric } from '@dozor/core/checks';
import { isKnownKind, rulesBodyIsValid, type RuleSet, type RulesRecord } from './contract';

export type MetricUnit = 'percent' | 'days' | 'count' | 'ms';

/**
 * ASSUMPTION (Q-25 is open): which check kind carries which metric in `thresholds[kind][metric]` of the contract. The mockup lists the
 * eight metrics of core/checks; the kind is the one that produces the value. One place to change.
 */
export type MetricKind = 'node' | 'ssl' | 'rabbitmq' | 'http' | 'kafka';
export const METRICS: readonly { readonly metric: ThresholdMetric; readonly kind: MetricKind; readonly unit: MetricUnit }[] = [
  { metric: 'disk', kind: 'node', unit: 'percent' },
  { metric: 'memory', kind: 'node', unit: 'percent' },
  { metric: 'cpu', kind: 'node', unit: 'percent' },
  { metric: 'ssl_days', kind: 'ssl', unit: 'days' },
  { metric: 'queue', kind: 'rabbitmq', unit: 'count' },
  { metric: 'p95', kind: 'http', unit: 'ms' },
  { metric: 'errors_5xx', kind: 'http', unit: 'percent' },
  { metric: 'lag', kind: 'kafka', unit: 'count' },
];

if (METRICS.length !== THRESHOLD_METRICS.length) throw new Error('alerting: METRICS must cover THRESHOLD_METRICS');

export interface ThresholdDraft {
  warning: string;
  critical: string;
}

export const SCALAR_FIELDS = ['flapN', 'flapM', 'minLocations', 'cooldownWarning', 'cooldownCritical', 'orphanDays', 'maxOpenDays'] as const;
export type ScalarField = (typeof SCALAR_FIELDS)[number];

export interface RulesDraft {
  thresholds: Record<ThresholdMetric, ThresholdDraft>;
  flapN: string;
  flapM: string;
  minLocations: string;
  cooldownWarning: string;
  cooldownCritical: string;
  orphanDays: string;
  /** empty = never (the contract's null) */
  maxOpenDays: string;
}

/** Ranges of the contract (alerting/index.ts); the contract is the judge, the last gate below asks it. */
const SCALAR_RANGE: Record<ScalarField, { min: number; max: number; optional?: true }> = {
  flapN: { min: 1, max: 20 },
  flapM: { min: 1, max: 20 },
  minLocations: { min: 1, max: 10 },
  cooldownWarning: { min: 0, max: 10_080 },
  cooldownCritical: { min: 0, max: 10_080 },
  orphanDays: { min: 1, max: 400 },
  maxOpenDays: { min: 1, max: 3650, optional: true },
};

export type ErrorCode = 'required' | 'notNumber' | 'notInteger' | 'outOfRange' | 'notStricter' | 'criticalRequired' | 'flapOrder';
export interface FieldError {
  readonly code: ErrorCode;
  readonly min?: number;
  readonly max?: number;
}

export interface RulesErrors {
  readonly thresholds: Partial<Record<ThresholdMetric, { warning?: FieldError; critical?: FieldError }>>;
  readonly scalars: Partial<Record<ScalarField, FieldError>>;
  readonly count: number;
}

/** A number as typed text without loss: no exponent (`1e-7` would not be read back), no grouping. */
export function formatNumber(n: number | null | undefined): string {
  if (n === null || n === undefined) return '';
  const plain = String(n);
  return /e/i.test(plain) ? n.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 }) : plain;
}
const str = formatNumber;

/** G2 reads effective values for a limited member. Each override replaces a metric pair, not its siblings. */
export function draftFromRules(rules: RuleSet, override?: RulesRecord['overrides'][number]['rules']): RulesDraft {
  const thresholds = {} as Record<ThresholdMetric, ThresholdDraft>;
  for (const { metric, kind } of METRICS) {
    const t = override?.thresholds?.[kind]?.[metric] ?? rules.thresholds[kind]?.[metric];
    thresholds[metric] = { warning: str(t?.warning), critical: str(t?.critical) };
  }
  return {
    thresholds,
    flapN: str(override?.flap_n ?? rules.flap_n),
    flapM: str(override?.flap_m ?? rules.flap_m),
    minLocations: str(override?.min_locations ?? rules.min_locations),
    cooldownWarning: str(override?.cooldown_warning_min ?? rules.cooldown_warning_min),
    cooldownCritical: str(override?.cooldown_critical_min ?? rules.cooldown_critical_min),
    orphanDays: str(override?.orphan_close_days ?? rules.orphan_close_days),
    maxOpenDays: str(override?.max_open_days === undefined ? rules.max_open_days : override.max_open_days),
  };
}

const norm = (v: string): string => v.trim();

export function sameDraft(a: RulesDraft, b: RulesDraft): boolean {
  if (SCALAR_FIELDS.some((f) => norm(a[f]) !== norm(b[f]))) return false;
  return METRICS.every(({ metric }) => norm(a.thresholds[metric].warning) === norm(b.thresholds[metric].warning) && norm(a.thresholds[metric].critical) === norm(b.thresholds[metric].critical));
}

const DECIMAL = /^(\d{1,10}([.,]\d{1,30})?|[.,]\d{1,30})$/;
/** The contract's bound of a level (alerting/index.ts `Level`). */
const LEVEL_MAX = 1_000_000_000;
const INTEGER = /^\d{1,10}$/;

/** A typed number: digits with an optional decimal part (a comma is read as a point). No sign, no exponent, no spaces inside. */
export function parseDecimal(raw: string): number | null {
  const v = raw.trim();
  if (!DECIMAL.test(v)) return null;
  const n = Number(v.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
export function parseInteger(raw: string): number | null {
  const v = raw.trim();
  return INTEGER.test(v) ? Number(v) : null;
}

const PERCENT: ReadonlySet<ThresholdMetric> = new Set<ThresholdMetric>(['disk', 'memory', 'cpu']);
const NO_ERRORS: RulesErrors = { thresholds: {}, scalars: {}, count: 0 };

/** `original` is the saved set: a metric that was never configured may stay empty; one that had a critical level may not lose it silently. */
export function checkDraft(draft: RulesDraft, original: RulesDraft): RulesErrors {
  const thresholds: { -readonly [K in ThresholdMetric]?: { warning?: FieldError; critical?: FieldError } } = {};
  const scalars: { -readonly [K in ScalarField]?: FieldError } = {};
  let count = 0;

  for (const { metric } of METRICS) {
    const row = draft.thresholds[metric];
    const was = original.thresholds[metric];
    // a row the user did not touch is what the server holds: valid by definition, even a level the form would not ask for
    if (norm(row.warning) === norm(was.warning) && norm(row.critical) === norm(was.critical)) continue;
    const errors: { warning?: FieldError; critical?: FieldError } = {};
    const warnEmpty = norm(row.warning) === '';
    const critEmpty = norm(row.critical) === '';
    const warning = parseDecimal(row.warning);
    const critical = critEmpty ? null : parseDecimal(row.critical);
    // an edited row needs a warning: without one the threshold never fires (core: no_data). An untouched stored null stays as it is (skipped above)
    if (warnEmpty ? true : warning === null) errors.warning = { code: warnEmpty ? 'required' : 'notNumber' };
    if (!critEmpty && critical === null) errors.critical = { code: 'notNumber' };
    for (const [field, v] of [['warning', warning], ['critical', critical]] as const) {
      if (v !== null && v > LEVEL_MAX) errors[field] = { code: 'outOfRange', min: 0, max: LEVEL_MAX };
    }
    if (errors.warning === undefined && errors.critical === undefined && warning !== null && (critEmpty || critical !== null)) {
      // Q-08 (assumption): a missing critical level is allowed for CPU (the mockup) and for a metric that has none saved; the rule is core's
      const optional = metric === 'cpu' || norm(was.critical) === '';
      const v = validateThresholds(metric, { warning, critical }, { criticalOptional: optional });
      if (!v.ok) {
        for (const issue of v.issues) {
          const bounds = { min: typeof issue.params['min'] === 'number' ? issue.params['min'] : 0, ...(typeof issue.params['max'] === 'number' ? { max: issue.params['max'] } : {}) };
          if (issue.key === 'checks.thresholds.out_of_range') {
            const field = issue.params['field'] === 'critical' ? 'critical' : 'warning';
            errors[field] = { code: 'outOfRange', ...bounds };
          } else if (issue.key === 'checks.thresholds.critical_not_stricter') errors.critical = { code: 'notStricter' };
          else if (issue.key === 'checks.thresholds.critical_required') errors.critical = { code: 'criticalRequired' };
        }
      }
    } else if (errors.critical === undefined && critical !== null && warning === null && PERCENT.has(metric) && critical > 100) {
      errors.critical = { code: 'outOfRange', min: 0, max: 100 };
    }
    if (errors.warning !== undefined || errors.critical !== undefined) {
      thresholds[metric] = errors;
      count += (errors.warning === undefined ? 0 : 1) + (errors.critical === undefined ? 0 : 1);
    }
  }

  const values: Partial<Record<ScalarField, number>> = {};
  for (const f of SCALAR_FIELDS) {
    const range = SCALAR_RANGE[f];
    const raw = draft[f];
    if (norm(raw) === '') {
      if (range.optional !== true) { scalars[f] = { code: 'required' }; count++; }
      continue;
    }
    const n = parseInteger(raw);
    if (n === null) { scalars[f] = { code: DECIMAL.test(norm(raw)) ? 'notInteger' : 'notNumber' }; count++; continue; }
    if (n < range.min || n > range.max) { scalars[f] = { code: 'outOfRange', min: range.min, max: range.max }; count++; continue; }
    values[f] = n;
  }
  if (scalars.flapN === undefined && scalars.flapM === undefined && values.flapN !== undefined && values.flapM !== undefined && values.flapN > values.flapM) {
    scalars.flapN = { code: 'flapOrder' };
    count++;
  }
  return count === 0 ? NO_ERRORS : { thresholds, scalars, count };
}

/** The new rule set for the PUT: the saved one with the form's fields replaced; kinds and metrics the form does not show are kept. */
type Thresholds = RuleSet['thresholds'];

/**
 * Unknown check kinds (a newer server) are NOT sent back: the strict request of the contract would refuse the whole document, and a
 * form that can never be saved is worse. The screen says how many were left out (`unknownKindCount`).
 */
function knownOnly(thresholds: Thresholds): Thresholds {
  return Object.fromEntries(Object.entries(thresholds).filter(([kind]) => isKnownKind(kind)));
}

export function unknownKindCount(saved: RulesRecord): number {
  const kinds = new Set<string>();
  for (const k of Object.keys(saved.defaults.thresholds)) if (!isKnownKind(k)) kinds.add(k);
  for (const o of saved.overrides) for (const k of Object.keys(o.rules.thresholds ?? {})) if (!isKnownKind(k)) kinds.add(k);
  return kinds.size;
}

export function buildRuleSet(saved: RuleSet, draft: RulesDraft, original: RulesDraft = draftFromRules(saved)): RuleSet {
  const thresholds: Record<string, Record<string, { warning: number | null; critical: number | null }>> = {};
  for (const [kind, byMetric] of Object.entries(knownOnly(saved.thresholds))) {
    if (byMetric !== undefined) thresholds[kind] = { ...byMetric };
  }
  for (const { metric, kind } of METRICS) {
    const row = draft.thresholds[metric];
    const was = original.thresholds[metric];
    if (norm(row.warning) === norm(was.warning) && norm(row.critical) === norm(was.critical)) continue; // what the server holds stays as it is
    if (norm(row.warning) === '' && norm(row.critical) === '') continue;
    (thresholds[kind] ??= {})[metric] = { warning: parseDecimal(row.warning), critical: parseDecimal(row.critical) };
  }
  const int = (v: string): number => parseInteger(v) ?? 0;
  return {
    ...saved,
    flap_n: int(draft.flapN),
    flap_m: int(draft.flapM),
    min_locations: int(draft.minLocations),
    cooldown_warning_min: int(draft.cooldownWarning),
    cooldown_critical_min: int(draft.cooldownCritical),
    orphan_close_days: int(draft.orphanDays),
    max_open_days: norm(draft.maxOpenDays) === '' ? null : int(draft.maxOpenDays),
    thresholds,
  };
}

export function buildRequest(saved: RulesRecord, draft: RulesDraft): { defaults: RuleSet; overrides: RulesRecord['overrides'] } {
  // the per-environment overrides are not edited here (features/environments); they go back as they were read, minus unknown kinds
  const overrides = saved.overrides.map((o) => (o.rules.thresholds === undefined ? o : { ...o, rules: { ...o.rules, thresholds: knownOnly(o.rules.thresholds) } }));
  return { defaults: buildRuleSet(saved.defaults, draft, draftFromRules(saved.defaults)), overrides };
}

/** Final gate: no errors in the fields AND the body passes the contract. */
export function canSave(saved: RulesRecord, draft: RulesDraft, errors: RulesErrors): boolean {
  return errors.count === 0 && rulesBodyIsValid(buildRequest(saved, draft));
}

export const directionOf = thresholdDirection;
