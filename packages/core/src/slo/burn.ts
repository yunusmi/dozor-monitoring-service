// Burn rate, multi-window burn alerts and the burn-down series.
// Burn rate 1 = the budget would be spent exactly over the whole SLO window.

import { assertTarget, TARGET_SCALE } from './budget.ts';
import { assertArray, assertCounts, assertFinite, assertObject, invalid } from './errors.ts';

export interface WindowCounts {
  /** Length of the look-back window in ms. */
  readonly windowMs: number;
  readonly bad: number;
  readonly total: number;
}

export type BurnRate =
  | { readonly status: 'no_data' }
  | { readonly status: 'ok'; readonly rate: number };

/** (bad / total) / (1 - target). No events is "no data", not a burn rate of 0. */
export function burnRate(targetMilli: number, bad: number, total: number): BurnRate {
  assertTarget(targetMilli);
  assertCounts(bad, total);
  if (total === 0) return { status: 'no_data' };
  return { status: 'ok', rate: Number(BigInt(bad) * BigInt(TARGET_SCALE)) / Number(BigInt(total) * BigInt(TARGET_SCALE - targetMilli)) };
}

export type AlertSeverity = 'critical' | 'warning';

export interface BurnRule {
  readonly id: string;
  readonly windowMs: number;
  /** Alert when the burn rate is at least this multiple. At most 3 decimals. */
  readonly factor: number;
  readonly severity: AlertSeverity;
}

const HOUR = 3_600_000;

/** The rules of BUSINESS_LOGIC section 8. Callers pass their own list; this is the documented starting set. */
export const DEFAULT_BURN_RULES: readonly BurnRule[] = [
  { id: 'x14-1h', windowMs: HOUR, factor: 14, severity: 'critical' },
  { id: 'x6-6h', windowMs: 6 * HOUR, factor: 6, severity: 'critical' },
  { id: 'x1-3d', windowMs: 72 * HOUR, factor: 1, severity: 'warning' },
];

/** A problem of a rule set that is not an error: the rules work, but not as their author may expect. */
export interface BurnRuleIssue {
  readonly ruleId: string;
  /** The factor is above the burn rate of a total outage (`maxRate`), so the rule can never fire for this target. */
  readonly code: 'unreachable';
  readonly factor: number;
  readonly maxRate: number;
}

const MAX_RULES = 100;

/** The factor in units of 0.001. */
function factorMilliOf(rule: BurnRule): number {
  assertFinite(rule.factor, 'factor');
  const milli = Math.round(rule.factor * 1000);
  // below 0.001 the factor would round to 0 and fire without a single failure
  if (milli < 1) throw invalid(`rule ${rule.id}: factor must be at least 0.001`);
  if (Math.abs(rule.factor * 1000 - milli) > 1e-6) throw invalid(`rule ${rule.id}: factor has more than 3 decimals`);
  return milli;
}

/** A total outage burns SCALE / (SCALE - target); the rule is reachable when that is at least its factor. */
function isReachable(targetMilli: number, factorMilli: number): boolean {
  return BigInt(factorMilli) * BigInt(TARGET_SCALE - targetMilli) <= BigInt(TARGET_SCALE) * 1000n;
}

/**
 * Checks a rule set against a target. Malformed rules are typed errors; rules that can never fire are returned
 * (x14 below a target of about 92.86%: whether such an SLO is accepted is open, Q-37).
 */
export function validateBurnRules(targetMilli: number, rules: readonly BurnRule[]): BurnRuleIssue[] {
  assertTarget(targetMilli);
  assertArray(rules, 'rules');
  if (rules.length > MAX_RULES) throw invalid(`at most ${MAX_RULES} rules`);
  const seen = new Set<string>();
  const issues: BurnRuleIssue[] = [];
  for (const rule of rules) {
    assertObject(rule, 'rule');
    if (typeof rule.id !== 'string' || rule.id === '') throw invalid('rule id must be a non-empty string');
    if (seen.has(rule.id)) throw invalid(`duplicate rule id ${rule.id}`);
    seen.add(rule.id);
    if (rule.severity !== 'critical' && rule.severity !== 'warning') throw invalid(`rule ${rule.id}: unknown severity`);
    assertFinite(rule.windowMs, 'windowMs');
    if (rule.windowMs <= 0) throw invalid(`rule ${rule.id}: windowMs must be > 0`);
    if (!isReachable(targetMilli, factorMilliOf(rule))) {
      issues.push({ ruleId: rule.id, code: 'unreachable', factor: rule.factor, maxRate: TARGET_SCALE / (TARGET_SCALE - targetMilli) });
    }
  }
  return issues;
}

export type SampleState = 'no_data' | 'insufficient' | 'enough';

export interface BurnAlert {
  readonly ruleId: string;
  readonly severity: AlertSeverity;
  readonly windowMs: number;
  readonly factor: number;
  /** null when the window has no data. */
  readonly rate: number | null;
  /** insufficient: fewer events than `minEvents`, so the rate is shown but never fires. */
  readonly sample: SampleState;
  readonly firing: boolean;
  /** false: even a total outage does not reach the factor at this target (see validateBurnRules). */
  readonly reachable: boolean;
}

/**
 * Evaluates every rule against the counts of the window of the same length. A missing or empty window never fires;
 * neither does one with fewer than `minEvents` events (no default: open question Q-37).
 * The comparison is exact (BigInt), so counters up to 2^53 do not overflow.
 */
export function evaluateBurnAlerts(
  targetMilli: number,
  rules: readonly BurnRule[],
  windows: readonly WindowCounts[],
  minEvents: number,
): BurnAlert[] {
  const unreachable = new Set(validateBurnRules(targetMilli, rules).map((i) => i.ruleId));
  assertArray(windows, 'windows');
  if (!Number.isSafeInteger(minEvents) || minEvents < 1) throw invalid('minEvents must be an integer >= 1');
  const seenWindows = new Set<number>();
  for (const w of windows) {
    assertObject(w, 'window');
    assertFinite(w.windowMs, 'windowMs');
    if (w.windowMs <= 0) throw invalid('windowMs must be > 0');
    if (seenWindows.has(w.windowMs)) throw invalid(`duplicate window ${w.windowMs}`);
    seenWindows.add(w.windowMs);
  }
  return rules.map((rule): BurnAlert => {
    const factorMilli = factorMilliOf(rule);
    const base = {
      ruleId: rule.id, severity: rule.severity, windowMs: rule.windowMs, factor: rule.factor, reachable: !unreachable.has(rule.id),
    };
    const w = windows.find((x) => x.windowMs === rule.windowMs);
    if (!w) return { ...base, rate: null, sample: 'no_data', firing: false };
    const r = burnRate(targetMilli, w.bad, w.total);
    if (r.status === 'no_data') return { ...base, rate: null, sample: 'no_data', firing: false };
    if (w.total < minEvents) return { ...base, rate: r.rate, sample: 'insufficient', firing: false };
    // bad/total >= factor * (1 - target)  <=>  bad * SCALE * 1000 >= factorMilli * total * (SCALE - target)
    const firing =
      BigInt(w.bad) * BigInt(TARGET_SCALE) * 1000n >= BigInt(factorMilli) * BigInt(w.total) * BigInt(TARGET_SCALE - targetMilli);
    return { ...base, rate: r.rate, sample: 'enough', firing };
  });
}

/** Downtime of a stretch of time [startMs, endMs). observedMs = 0 means "no data". */
export interface DowntimeBucket {
  readonly startMs: number;
  readonly endMs: number;
  readonly downMs: number;
  readonly observedMs: number;
}

/** Minutes of 90 days fit; more is a caller's mistake. */
export const MAX_BUCKETS = 150_000;

// every field by name: a missing one must not slip through
export function assertBucket(b: DowntimeBucket): void {
  assertObject(b, 'bucket');
  assertFinite(b.startMs, 'startMs');
  assertFinite(b.endMs, 'endMs');
  assertFinite(b.downMs, 'downMs');
  assertFinite(b.observedMs, 'observedMs');
  if (b.endMs <= b.startMs) throw invalid('a bucket must not be empty');
  if (b.observedMs < 0 || b.observedMs > b.endMs - b.startMs) throw invalid('observedMs must be within 0..bucket length');
  if (b.downMs < 0 || b.downMs > b.observedMs) throw invalid('downMs must be within 0..observedMs');
}

export type BurnDownPoint =
  | { readonly status: 'no_data'; readonly atMs: number }
  | {
      readonly status: 'ok';
      readonly atMs: number;
      readonly usedMs: number;
      readonly leftMs: number;
      /** 0..1, 0 once exhausted. */
      readonly leftShare: number;
      /** Budget left if it were spent evenly across the window. */
      readonly idealLeftMs: number;
      /** Observed time / elapsed time of the window so far; null at the window start. */
      readonly coverageShare: number | null;
    };

/**
 * Burn-down for the chart: one point at the window start and one at the end of every bucket, with cumulative
 * downtime. A bucket with no observed time is a `no_data` point (a gap in the line), never a full budget. Buckets
 * are consecutive from the window start and inside the window; downMs <= observedMs <= bucket length.
 */
export function burnDownSeries(input: {
  budgetMs: number;
  windowStartMs: number;
  windowMs: number;
  buckets: readonly DowntimeBucket[];
}): BurnDownPoint[] {
  const { budgetMs, windowStartMs, windowMs, buckets } = input;
  assertFinite(budgetMs, 'budgetMs');
  assertFinite(windowStartMs, 'windowStartMs');
  assertFinite(windowMs, 'windowMs');
  if (windowMs <= 0 || budgetMs <= 0) throw invalid('windowMs and budgetMs must be > 0');
  assertArray(buckets, 'buckets');
  if (buckets.length > MAX_BUCKETS) throw invalid(`at most ${MAX_BUCKETS} buckets`);
  const ok = (atMs: number, usedMs: number, observedMs: number | null): BurnDownPoint => ({
    status: 'ok',
    atMs,
    usedMs,
    leftMs: Math.max(0, budgetMs - usedMs),
    leftShare: usedMs >= budgetMs ? 0 : (budgetMs - usedMs) / budgetMs,
    idealLeftMs: budgetMs * (1 - (atMs - windowStartMs) / windowMs),
    coverageShare: observedMs === null ? null : observedMs / (atMs - windowStartMs),
  });
  const points: BurnDownPoint[] = [ok(windowStartMs, 0, null)];
  let used = 0;
  let observed = 0;
  let cursor = windowStartMs;
  for (const b of buckets) {
    assertBucket(b);
    if (b.startMs !== cursor || b.endMs > windowStartMs + windowMs) {
      throw invalid('buckets must be consecutive from the window start and inside the window');
    }
    used += b.downMs;
    observed += b.observedMs;
    cursor = b.endMs;
    points.push(b.observedMs === 0 ? { status: 'no_data', atMs: b.endMs } : ok(b.endMs, used, observed));
  }
  return points;
}
