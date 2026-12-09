// The alert rules of a company in the incident engine (T-339, API.md `GET/PUT /alert-rules`, BUSINESS_LOGIC 4): the company defaults
// (`alert_rules.defaults`) merged with the override of the check's environment (`alert_rule_overrides.rules`), field by field. A field
// the company never set falls back to the INTERIM value (INTERIM_ALERT_RULES, the values the API answers for a company that never saved
// its rules: apps/api/src/modules/alerting/rules.ts INTERIM_RULES).
//
// Stored documents are read again here, never trusted: the API validated them with the contract, but a row written by hand, by an older
// API or a defect must not fail open. A document that is not an object, a known field of the wrong type or out of the contract's range,
// or an effective flap_n above flap_m makes the WHOLE rule set of that environment the interim one (fail closed); the caller logs the
// part and the top-level field name, never the content. Unknown fields are ignored (a newer API may add some).
//
// What the engine takes from the rules (applyRules): flap_n / flap_m / min_locations (with the check's own columns, CheckColumnsVsRules)
// and the cooldowns of the repeats. The lifecycle (orphan_close_days, max_open_days) and the thresholds are resolved here too, but their
// readers are elsewhere: the janitor (jobs/janitor, orphanCloseDays) and the result evaluation (Q-25 open) do not read them yet.
//
// No I/O here; the cache and the read are in rules-cache.ts and store.ts.
import { CHECK_KINDS } from '@dozor/contracts/common';
import { THRESHOLD_METRICS } from '@dozor/core/checks';
import type { Severity } from '@dozor/core/incidents';

export interface ThresholdPair {
  readonly warning: number | null;
  readonly critical: number | null;
}
/** Thresholds by check kind and metric (`{node: {disk: {warning, critical}}}`), as the contract stores them. */
export type Thresholds = Readonly<Record<string, Readonly<Record<string, ThresholdPair>>>>;

/** The effective rules of one environment. */
export interface AlertRules {
  readonly flapN: number;
  readonly flapM: number;
  readonly minLocations: number;
  readonly cooldownWarningMin: number;
  readonly cooldownCriticalMin: number;
  readonly orphanCloseDays: number;
  /** null: an incident is never closed for its age. */
  readonly maxOpenDays: number | null;
  readonly thresholds: Thresholds;
}

/** The fields one stored document sets. */
export type RulesPart = Partial<AlertRules>;

/**
 * INTERIM: the rules of a company that never set them, field by field. The same values as the API's INTERIM_RULES (BUSINESS_LOGIC 4:
 * flapping 2 of 3, two locations, cooldowns 15 / 5 min, orphans after 7 days; DATA_MODEL checks.config thresholds); rules.test.ts pins
 * them. Changing one is a product decision.
 */
export const INTERIM_ALERT_RULES: AlertRules = Object.freeze({
  flapN: 2,
  flapM: 3,
  minLocations: 2,
  cooldownWarningMin: 15,
  cooldownCriticalMin: 5,
  orphanCloseDays: 7,
  maxOpenDays: null,
  thresholds: Object.freeze({
    node: Object.freeze({
      disk: Object.freeze({ warning: 80, critical: 95 }),
      memory: Object.freeze({ warning: 85, critical: 95 }),
      cpu: Object.freeze({ warning: 90, critical: 98 }),
    }),
    ssl: Object.freeze({ ssl_days: Object.freeze({ warning: 14, critical: 3 }) }),
  }),
});

/** The ranges of the contract (packages/contracts/src/alerting); rules.test.ts checks the contract agrees at every bound. */
export const RULE_BOUNDS = Object.freeze({
  flap: [1, 20],
  minLocations: [1, 10],
  cooldownMin: [0, 10_080],
  orphanCloseDays: [1, 400],
  maxOpenDays: [1, 3650],
  level: [0, 1_000_000_000],
  metricsPerKind: 20,
  /** A metric name is a record key of the contract (boundedRecord: 1..100 characters); it is also one of core THRESHOLD_METRICS. */
  metricName: 100,
} as const);

/** Where a stored document is unusable: the part and the top-level field (a fixed name, never content). */
export interface RulesProblem {
  readonly part: 'defaults' | 'override' | 'effective';
  readonly field: string;
}

export type ParsedPart = { readonly ok: true; readonly part: RulesPart } | { readonly ok: false; readonly field: string };

type Bounds = readonly [number, number];
const isInt = (value: unknown, [min, max]: Bounds): value is number => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const KINDS: ReadonlySet<string> = new Set(CHECK_KINDS);
const METRICS: ReadonlySet<string> = new Set(THRESHOLD_METRICS);

/** The integer fields of a document: stored name, engine name, range. */
const INT_FIELDS = [
  ['flap_n', 'flapN', RULE_BOUNDS.flap],
  ['flap_m', 'flapM', RULE_BOUNDS.flap],
  ['min_locations', 'minLocations', RULE_BOUNDS.minLocations],
  ['cooldown_warning_min', 'cooldownWarningMin', RULE_BOUNDS.cooldownMin],
  ['cooldown_critical_min', 'cooldownCriticalMin', RULE_BOUNDS.cooldownMin],
  ['orphan_close_days', 'orphanCloseDays', RULE_BOUNDS.orphanCloseDays],
] as const;

function level(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= RULE_BOUNDS.level[0] && value <= RULE_BOUNDS.level[1]);
}

/**
 * Thresholds as the contract allows them, or null. Bounded: known kinds only, RULE_BOUNDS.metricsPerKind metrics per kind, metric names
 * of core THRESHOLD_METRICS only (the API refuses any other name on save; a stored one is unusable, fail closed like any bad field).
 */
function thresholdsOf(value: unknown): Thresholds | null {
  if (!isRecord(value)) return null;
  const out: Record<string, Record<string, ThresholdPair>> = {};
  for (const [kind, metrics] of Object.entries(value)) {
    if (!KINDS.has(kind) || !isRecord(metrics)) return null;
    const entries = Object.entries(metrics);
    if (entries.length > RULE_BOUNDS.metricsPerKind) return null;
    const pairs: [string, ThresholdPair][] = [];
    for (const [metric, pair] of entries) {
      if (metric.length === 0 || metric.length > RULE_BOUNDS.metricName || !METRICS.has(metric) || !isRecord(pair)) return null;
      const { warning, critical } = pair;
      if (!level(warning) || !level(critical)) return null;
      pairs.push([metric, Object.freeze({ warning, critical })]);
    }
    // fromEntries defines own properties: a metric named "__proto__" stays a key and never becomes the prototype.
    out[kind] = Object.freeze(Object.fromEntries(pairs));
  }
  return Object.freeze(out);
}

/**
 * The fields a stored document sets, or the first known field that cannot be used (its stored name). `undefined` (absent) means "not
 * set"; `null` is a value only for max_open_days ("never").
 */
export function parseRulesPart(value: unknown): ParsedPart {
  if (!isRecord(value)) return { ok: false, field: '(document)' };
  const part: Record<string, unknown> = {};
  for (const [stored, name, bounds] of INT_FIELDS) {
    const v = value[stored];
    if (v === undefined) continue;
    if (!isInt(v, bounds)) return { ok: false, field: stored };
    part[name] = v;
  }
  const maxOpen = value['max_open_days'];
  if (maxOpen !== undefined) {
    if (maxOpen !== null && !isInt(maxOpen, RULE_BOUNDS.maxOpenDays)) return { ok: false, field: 'max_open_days' };
    part['maxOpenDays'] = maxOpen;
  }
  if (value['thresholds'] !== undefined) {
    const thresholds = thresholdsOf(value['thresholds']);
    if (thresholds === null) return { ok: false, field: 'thresholds' };
    part['thresholds'] = thresholds;
  }
  const parsed = part as RulesPart;
  if (parsed.flapN !== undefined && parsed.flapM !== undefined && parsed.flapN > parsed.flapM) return { ok: false, field: 'flap_n' };
  return { ok: true, part: Object.freeze(parsed) };
}

/** Thresholds of an environment: those of the base with the override's metrics on top (the API's mergeThresholds). */
export function mergeThresholds(base: Thresholds, top: Thresholds | undefined): Thresholds {
  if (top === undefined) return base;
  const out: Record<string, Record<string, ThresholdPair>> = {};
  for (const [kind, metrics] of Object.entries(base)) out[kind] = { ...metrics };
  for (const [kind, metrics] of Object.entries(top)) out[kind] = { ...out[kind], ...metrics };
  return out;
}

/**
 * The effective rules of an environment: INTERIM, then the company defaults, then the override of the environment, field by field; the
 * thresholds of the defaults replace the interim ones as a whole (what the company saved is its list), the override's metrics go on
 * top. `null` = no row. Any unusable part, or an effective flap_n above flap_m, gives the interim rules and the problem. `interim` is
 * INTERIM_ALERT_RULES unless the caller has its own answered fallback (the janitor's orphanCloseDays).
 */
export function resolveRules(
  defaults: ParsedPart | null,
  override: ParsedPart | null,
  interim: AlertRules = INTERIM_ALERT_RULES,
): { readonly rules: AlertRules; readonly problem: RulesProblem | null } {
  if (defaults !== null && !defaults.ok) return { rules: interim, problem: { part: 'defaults', field: defaults.field } };
  if (override !== null && !override.ok) return { rules: interim, problem: { part: 'override', field: override.field } };
  const base = defaults?.part ?? {};
  const top = override?.part ?? {};
  /** The override's value, else the defaults', else the interim one (`null` of max_open_days is a value). */
  const pick = <K extends keyof AlertRules>(key: K): AlertRules[K] => top[key] ?? base[key] ?? interim[key];
  const rules: AlertRules = {
    flapN: pick('flapN'),
    flapM: pick('flapM'),
    minLocations: pick('minLocations'),
    cooldownWarningMin: pick('cooldownWarningMin'),
    cooldownCriticalMin: pick('cooldownCriticalMin'),
    orphanCloseDays: pick('orphanCloseDays'),
    maxOpenDays: top.maxOpenDays !== undefined ? top.maxOpenDays : base.maxOpenDays !== undefined ? base.maxOpenDays : interim.maxOpenDays,
    thresholds: mergeThresholds(base.thresholds ?? interim.thresholds, top.thresholds),
  };
  if (rules.flapN > rules.flapM) return { rules: interim, problem: { part: 'effective', field: 'flap_n' } };
  return { rules: Object.freeze(rules), problem: null };
}

// ---- what the engine takes ----

/**
 * OPEN (found by T-339, for the owner): a check has its own `flap_n`, `flap_m`, `min_locations` columns (DATA_MODEL, defaults 2 / 3 /
 * 2) and the company has alert rules for the same thing per environment. Which one wins?
 *  - `rules`: the rules always (the columns of the check are ignored);
 *  - `check`: the columns always (the rules set no flapping and no quorum);
 *  - `check_when_changed`: a column that differs from its DATA_MODEL default was chosen for this check and wins, otherwise the rules.
 *    flap_n and flap_m are one pair (either one changed: both from the check), so the pair always comes from one validated source;
 *    min_locations on its own (the web form writes min(2, locations), so a one-location check keeps its 1).
 */
export type CheckColumnsVsRules = 'rules' | 'check' | 'check_when_changed';
export const CHECK_COLUMN_MODES: readonly CheckColumnsVsRules[] = ['rules', 'check', 'check_when_changed'];

/** DATA_MODEL `checks`: flap_n int default 2, flap_m int default 3, min_locations int default 2. */
export const CHECK_COLUMN_DEFAULTS = Object.freeze({ flapN: 2, flapM: 3, minLocations: 2 });

export interface CheckColumns {
  readonly flapN: number;
  readonly flapM: number;
  readonly minLocations: number;
}

/** effectiveColumns: the values, and whether min_locations came from the rules (only a rules quorum is clamped, see clampQuorum). */
export interface EffectiveColumns extends CheckColumns {
  readonly quorumFromRules: boolean;
}

/** The flapping pair and the quorum the engine uses for a check in an environment with `rules`. */
export function effectiveColumns(check: CheckColumns, rules: AlertRules, mode: CheckColumnsVsRules): EffectiveColumns {
  switch (mode) {
    case 'check':
      return { flapN: check.flapN, flapM: check.flapM, minLocations: check.minLocations, quorumFromRules: false };
    case 'rules':
      return { flapN: rules.flapN, flapM: rules.flapM, minLocations: rules.minLocations, quorumFromRules: true };
    case 'check_when_changed': {
      const d = CHECK_COLUMN_DEFAULTS;
      const ownPair = check.flapN !== d.flapN || check.flapM !== d.flapM;
      const ownQuorum = check.minLocations !== d.minLocations;
      return {
        flapN: ownPair ? check.flapN : rules.flapN,
        flapM: ownPair ? check.flapM : rules.flapM,
        minLocations: ownQuorum ? check.minLocations : rules.minLocations,
        quorumFromRules: !ownQuorum,
      };
    }
    default:
      // A mode outside the type (a broken params object): the check, which is what the engine did before the rules.
      return { flapN: check.flapN, flapM: check.flapM, minLocations: check.minLocations, quorumFromRules: false };
  }
}

/**
 * INTERIM (T-339 review I1, owner question next to Q-20): a company-wide min_locations above the locations a check can count would make
 * that check never confirm a failure (core quorum, underProvisioned 'block'): one setting of the company would silence it.
 *  - `clamp`: when the RULES raise the quorum above the check's own min_locations column, it is lowered to max(locations counted, the
 *    check's column), never below the column: whatever the column alone did (Q-20 interim 'block', a one-location check at the default
 *    2 stays blocked and logs incident.quorum_misconfigured) is kept, the rules only never make it worse;
 *  - `block`: as set (core blocks and the engine logs incident.quorum_misconfigured).
 * A check without cloud locations (agent only, heartbeat) has no quorum (core: any agent confirms): nothing is clamped.
 */
export type QuorumAboveLocations = 'clamp' | 'block';
export const QUORUM_ABOVE_LOCATIONS_MODES: readonly QuorumAboveLocations[] = ['clamp', 'block'];

/**
 * The quorum after the clamp; `clamped` when it was lowered. `checkMinLocations`: the check's own column; `locations`: what the check
 * counts (engine.ts countedLocations), null when it has no quorum.
 */
export function clampQuorum(
  columns: EffectiveColumns,
  checkMinLocations: number,
  locations: number | null,
  mode: QuorumAboveLocations,
): { readonly minLocations: number; readonly clamped: boolean } {
  const kept = { minLocations: columns.minLocations, clamped: false };
  if (mode !== 'clamp' || !columns.quorumFromRules || locations === null || !Number.isSafeInteger(locations) || locations < 1) return kept;
  if (!Number.isSafeInteger(checkMinLocations) || checkMinLocations < 1 || columns.minLocations <= checkMinLocations) return kept;
  const floor = Math.max(locations, checkMinLocations);
  return columns.minLocations <= floor ? kept : { minLocations: floor, clamped: true };
}

const MINUTE_MS = 60_000;

/**
 * The cooldowns of the repeats in milliseconds. The contract allows 0 minutes ("no cooldown"); core needs a positive cooldown, so 0 is
 * `zeroCooldownMs` (EngineParams.rules): with 1 ms every failing round of an open incident may repeat.
 */
export function cooldownsMs(rules: Pick<AlertRules, 'cooldownWarningMin' | 'cooldownCriticalMin'>, zeroCooldownMs: number): Readonly<Record<Severity, number>> {
  const of = (min: number): number => (min === 0 ? zeroCooldownMs : min * MINUTE_MS);
  return Object.freeze({ warning: of(rules.cooldownWarningMin), critical: of(rules.cooldownCriticalMin) });
}
