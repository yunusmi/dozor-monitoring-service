// Burn rate, multi-window burn alerts, exhaustion forecast and the burn-down series.
// Burn rate 1 = the budget would be spent exactly over the whole SLO window.

import { assertTarget, TARGET_SCALE } from './budget.ts';
import { assertCounts, assertFinite, invalid } from './errors.ts';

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
  assertTarget(targetMilli);
  if (!Number.isSafeInteger(minEvents) || minEvents < 1) throw invalid('minEvents must be an integer >= 1');
  const seenWindows = new Set<number>();
  for (const w of windows) {
    assertFinite(w.windowMs, 'windowMs');
    if (w.windowMs <= 0) throw invalid('windowMs must be > 0');
    if (seenWindows.has(w.windowMs)) throw invalid(`duplicate window ${w.windowMs}`);
    seenWindows.add(w.windowMs);
  }
  const seenRules = new Set<string>();
  return rules.map((rule): BurnAlert => {
    assertFinite(rule.factor, 'factor');
    assertFinite(rule.windowMs, 'windowMs');
    if (rule.factor <= 0 || rule.windowMs <= 0) throw invalid(`rule ${rule.id}: factor and windowMs must be > 0`);
    const factorMilli = Math.round(rule.factor * 1000);
    if (Math.abs(rule.factor * 1000 - factorMilli) > 1e-6) throw invalid(`rule ${rule.id}: factor has more than 3 decimals`);
    if (seenRules.has(rule.id)) throw invalid(`duplicate rule id ${rule.id}`);
    seenRules.add(rule.id);
    const base = { ruleId: rule.id, severity: rule.severity, windowMs: rule.windowMs, factor: rule.factor };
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

export type Forecast =
  | { readonly status: 'exhausted'; readonly atMs: number }
  | { readonly status: 'will_not_exhaust' }
  | { readonly status: 'at'; readonly atMs: number };

/**
 * When the budget runs out if the burn rate stays as it is, for a rolling window. A rolling window forgets old
 * failures, so at a rate of 1 or below the budget never runs out; above 1, at rate r the budget is spent at
 * r * budget / window per ms. An end beyond `nowMs + horizonMs` is reported as will_not_exhaust (the horizon has no
 * default: open question Q-37). Already spent: exhausted at nowMs.
 */
export function forecastExhaustion(input: {
  budgetMs: number;
  usedMs: number;
  windowMs: number;
  rate: number;
  nowMs: number;
  horizonMs: number;
}): Forecast {
  const { budgetMs, usedMs, windowMs, rate, nowMs, horizonMs } = input;
  for (const [name, v] of Object.entries({ budgetMs, usedMs, windowMs, rate, nowMs, horizonMs })) assertFinite(v, name);
  if (windowMs <= 0 || budgetMs <= 0 || horizonMs <= 0 || usedMs < 0 || rate < 0) {
    throw invalid('windowMs, budgetMs and horizonMs must be > 0; usedMs and rate >= 0');
  }
  if (usedMs >= budgetMs) return { status: 'exhausted', atMs: nowMs };
  if (rate <= 1) return { status: 'will_not_exhaust' };
  const atMs = nowMs + ((budgetMs - usedMs) * windowMs) / (rate * budgetMs);
  if (atMs - nowMs > horizonMs) return { status: 'will_not_exhaust' };
  return { status: 'at', atMs };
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
  buckets: readonly {
    readonly startMs: number;
    readonly endMs: number;
    readonly downMs: number;
    readonly observedMs: number;
  }[];
}): BurnDownPoint[] {
  const { budgetMs, windowStartMs, windowMs, buckets } = input;
  assertFinite(budgetMs, 'budgetMs');
  assertFinite(windowStartMs, 'windowStartMs');
  assertFinite(windowMs, 'windowMs');
  if (windowMs <= 0 || budgetMs <= 0) throw invalid('windowMs and budgetMs must be > 0');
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
    for (const [name, v] of Object.entries(b)) assertFinite(v, name);
    if (b.startMs !== cursor || b.endMs <= b.startMs || b.endMs > windowStartMs + windowMs) {
      throw invalid('buckets must be consecutive from the window start, non-empty and inside the window');
    }
    if (b.observedMs < 0 || b.observedMs > b.endMs - b.startMs) throw invalid('observedMs must be within 0..bucket length');
    if (b.downMs < 0 || b.downMs > b.observedMs) throw invalid('downMs must be within 0..observedMs');
    used += b.downMs;
    observed += b.observedMs;
    cursor = b.endMs;
    points.push(b.observedMs === 0 ? { status: 'no_data', atMs: b.endMs } : ok(b.endMs, used, observed));
  }
  return points;
}
