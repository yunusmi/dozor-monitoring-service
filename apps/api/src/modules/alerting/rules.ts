// Alert rules (G2, API.md `GET/PUT /alert-rules`): company defaults and per-environment overrides. Pure rules of the document:
// the interim defaults, threshold validation, the effective rules of an environment, and what a PUT changes (for canChange).
//
// Threshold validation (server side, the same core rule the web G2 form asks, @dozor/core/checks validateThresholds):
//  - a metric is one of core THRESHOLD_METRICS under the check kind that produces it (METRIC_KIND, INTERIM Q-25, the same table as
//    web features/alerting/rules.ts METRICS);
//  - a level pair needs a warning; a critical level is optional (Q-08 INTERIM: core `criticalOptional`); values in range (percentages
//    at most 100) and the critical level stricter than the warning (below for ssl_days, above for the rest);
//  - a pair that is exactly what is stored at the same place passes unchanged (a stored `{warning: null, critical: 5}` stays valid until
//    it is edited, web source.ts note 5).
// Overrides: each one is checked on its own, and the EFFECTIVE rules of its environment (defaults with the override on top, thresholds
// replaced per metric) must hold flap_n <= flap_m.
import { THRESHOLD_METRICS, type ThresholdMetric, validateThresholds } from '@dozor/core/checks';
import { ApiError } from '../../app/index.ts';

type Level = number | null;
type Pair = { readonly warning: Level; readonly critical: Level };
export type Thresholds = Readonly<Partial<Record<string, Readonly<Record<string, Pair>>>>>;

export interface RuleSet {
  readonly flap_n: number;
  readonly flap_m: number;
  readonly min_locations: number;
  readonly cooldown_warning_min: number;
  readonly cooldown_critical_min: number;
  readonly orphan_close_days: number;
  readonly max_open_days: number | null;
  readonly thresholds: Thresholds;
}
export type RuleOverride = Partial<RuleSet>;
export interface RulesDocument {
  readonly defaults: RuleSet;
  readonly overrides: readonly { readonly env_id: string; readonly rules: RuleOverride }[];
}

/**
 * INTERIM defaults of a company that never saved its rules: BUSINESS_LOGIC 4 (flapping 2 of 3, two locations, cooldowns 15 / 5 min,
 * orphans closed after 7 days) and DATA_MODEL checks.config (node disk 80/95, memory 85/95, cpu 90/98; ssl 14/3 days). The incident
 * engine falls back to the same values field by field (apps/worker/src/incidents/alert-rules.ts INTERIM_ALERT_RULES; both tests pin them).
 */
export const INTERIM_RULES: RulesDocument = Object.freeze({
  defaults: Object.freeze({
    flap_n: 2,
    flap_m: 3,
    min_locations: 2,
    cooldown_warning_min: 15,
    cooldown_critical_min: 5,
    orphan_close_days: 7,
    max_open_days: null,
    thresholds: Object.freeze({
      node: Object.freeze({ disk: { warning: 80, critical: 95 }, memory: { warning: 85, critical: 95 }, cpu: { warning: 90, critical: 98 } }),
      ssl: Object.freeze({ ssl_days: { warning: 14, critical: 3 } }),
    }),
  }),
  overrides: Object.freeze([]),
});

/** INTERIM Q-25: the check kind whose results carry each metric. The same table as the web form (features/alerting/rules.ts). */
export const METRIC_KIND: Readonly<Record<ThresholdMetric, string>> = Object.freeze({
  disk: 'node',
  memory: 'node',
  cpu: 'node',
  ssl_days: 'ssl',
  queue: 'rabbitmq',
  p95: 'http',
  errors_5xx: 'http',
  lag: 'kafka',
});

const isMetric = (value: string): value is ThresholdMetric => (THRESHOLD_METRICS as readonly string[]).includes(value);
const samePair = (a: Pair | undefined, b: Pair | undefined): boolean => a !== undefined && b !== undefined && a.warning === b.warning && a.critical === b.critical;

/** Refuses the first threshold that cannot be used (see the top of this file); `stored` are the thresholds at the same place. */
export function checkThresholds(thresholds: Thresholds, stored: Thresholds | undefined, path: string): void {
  for (const [kind, metrics] of Object.entries(thresholds)) {
    for (const [metric, pair] of Object.entries(metrics ?? {})) {
      const at = `${path}.${kind}.${metric}`;
      if (samePair(pair, stored?.[kind]?.[metric])) continue;
      if (!isMetric(metric)) throw new ApiError('validation_failed', 'not a metric with thresholds', { field: at });
      if (METRIC_KIND[metric] !== kind) throw new ApiError('validation_failed', `this metric belongs to checks of the kind ${METRIC_KIND[metric]}`, { field: at });
      if (pair.warning === null) throw new ApiError('validation_failed', 'a threshold needs a warning level', { field: `${at}.warning` });
      const result = validateThresholds(metric, { warning: pair.warning, critical: pair.critical }, { criticalOptional: true });
      if (result.ok) continue;
      const [issue] = result.issues;
      if (issue?.key === 'checks.thresholds.critical_not_stricter') {
        throw new ApiError('validation_failed', metric === 'ssl_days' ? 'the critical level must be below the warning level' : 'the critical level must be above the warning level', { field: `${at}.critical` });
      }
      const field = issue?.params['field'] === 'critical' ? 'critical' : 'warning';
      const max = issue?.params['max'];
      throw new ApiError('validation_failed', typeof max === 'number' ? `a level is between 0 and ${String(max)}` : 'a level is 0 or more', { field: `${at}.${field}` });
    }
  }
}

/** Thresholds of an environment: those of the defaults with the override's metrics on top. */
export function mergeThresholds(base: Thresholds, top: Thresholds | undefined): Thresholds {
  if (top === undefined) return base;
  const out: Record<string, Record<string, Pair>> = {};
  for (const [kind, metrics] of Object.entries(base)) out[kind] = { ...metrics };
  for (const [kind, metrics] of Object.entries(top)) out[kind] = { ...out[kind], ...metrics };
  return out;
}

export function effectiveRules(defaults: RuleSet, override: RuleOverride | undefined): RuleSet {
  if (override === undefined) return defaults;
  const scalars = Object.fromEntries(Object.entries(override).filter(([key, value]) => key !== 'thresholds' && value !== undefined));
  return { ...defaults, ...scalars, thresholds: mergeThresholds(defaults.thresholds, override.thresholds) };
}

/** JSON with sorted keys: two documents that mean the same compare equal. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface RulesChange {
  readonly defaultsChanged: boolean;
  /** Environments whose override is added, changed or removed, with the side it is on. */
  readonly envs: readonly { readonly envId: string; readonly before: boolean; readonly after: boolean }[];
}

/** What a PUT changes: the defaults (every environment) and the overrides by environment. */
export function rulesChange(before: RulesDocument, after: RulesDocument): RulesChange {
  const was = new Map(before.overrides.map((o) => [o.env_id, canonical(o.rules)]));
  const now = new Map(after.overrides.map((o) => [o.env_id, canonical(o.rules)]));
  const envs = [...new Set([...was.keys(), ...now.keys()])]
    .sort()
    .filter((envId) => was.get(envId) !== now.get(envId))
    .map((envId) => ({ envId, before: was.has(envId), after: now.has(envId) }));
  return { defaultsChanged: canonical(before.defaults) !== canonical(after.defaults), envs };
}

/**
 * The whole request checked: the thresholds of the defaults and of each override (against what is stored at the same place), the
 * environment of each changed override (`liveEnvIds`: existing, not archived), and the effective flapping window of each environment.
 */
export function checkRules(next: RulesDocument, stored: RulesDocument, liveEnvIds: ReadonlySet<string>): void {
  checkThresholds(next.defaults.thresholds, stored.defaults.thresholds, 'body.defaults.thresholds');
  const storedOverride = new Map(stored.overrides.map((o) => [o.env_id, o.rules]));
  next.overrides.forEach((override, index) => {
    const at = `body.overrides.${String(index)}`;
    const was = storedOverride.get(override.env_id);
    const unchanged = was !== undefined && canonical(was) === canonical(override.rules);
    if (!unchanged && !liveEnvIds.has(override.env_id)) throw new ApiError('validation_failed', 'no such environment', { field: `${at}.env_id` });
    if (override.rules.thresholds !== undefined) checkThresholds(override.rules.thresholds, was?.thresholds, `${at}.rules.thresholds`);
    const effective = effectiveRules(next.defaults, override.rules);
    if (effective.flap_n > effective.flap_m) throw new ApiError('validation_failed', 'flap_n must not exceed flap_m in this environment', { field: `${at}.rules.flap_n` });
  });
}

/**
 * The request with every override's env_id in lower case, as the database writes a uuid (the contract takes either case; requestedRoutes
 * of documents.ts does the same with channel ids): `0190…AB` and `0190…ab` are one environment. Two overrides of one environment that
 * differ only by case are refused like the contract refuses an exact repeat.
 */
export function normaliseRules(doc: RulesDocument): RulesDocument {
  const seen = new Set<string>();
  const overrides = doc.overrides.map((o, index) => {
    const envId = o.env_id.toLowerCase();
    if (seen.has(envId)) throw new ApiError('validation_failed', 'one override per environment', { field: `body.overrides.${String(index)}.env_id` });
    seen.add(envId);
    return { env_id: envId, rules: o.rules };
  });
  return { defaults: doc.defaults, overrides };
}

/** A stored document, or the interim defaults when it cannot be read as one (the answer then stays inside the contract). */
export function storedRules(defaults: unknown, overrides: readonly { readonly envId: string; readonly rules: unknown }[]): RulesDocument {
  const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  return {
    defaults: isRecord(defaults) ? (defaults as unknown as RuleSet) : INTERIM_RULES.defaults,
    overrides: overrides.filter((o) => isRecord(o.rules)).map((o) => ({ env_id: o.envId, rules: o.rules as RuleOverride })),
  };
}

export const rulesAnswer = (doc: RulesDocument): RulesDocument => ({ defaults: doc.defaults, overrides: [...doc.overrides].sort((a, b) => (a.env_id < b.env_id ? -1 : 1)) });
