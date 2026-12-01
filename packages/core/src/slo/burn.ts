// Burn rate, multi-window burn alerts, exhaustion forecast and the burn-down series.
// Burn rate 1 = the budget would be spent exactly over the whole SLO window.

import { assertTarget, TARGET_SCALE } from './budget.ts';
import { assertCounts } from './sli.ts';

export interface WindowCounts {
  /** Length of the look-back window in ms. */
  readonly windowMs: number;
  readonly bad: number;
  readonly total: number;
}

export type BurnRate =
  | { readonly status: 'no_data' }
  // rate is Infinity when the target is 100% (no budget) and something failed
  | { readonly status: 'ok'; readonly rate: number };

/** (bad / total) / (1 - target). No events is "no data", not a burn rate of 0. */
export function burnRate(targetMilli: number, bad: number, total: number): BurnRate {
  assertTarget(targetMilli);
  assertCounts(bad, total);
  if (total === 0) return { status: 'no_data' };
  const allowed = total * (TARGET_SCALE - targetMilli);
  if (allowed === 0) return { status: 'ok', rate: bad === 0 ? 0 : Number.POSITIVE_INFINITY };
  return { status: 'ok', rate: (bad * TARGET_SCALE) / allowed };
}

export type AlertSeverity = 'critical' | 'warning';

export interface BurnRule {
  readonly id: string;
  readonly windowMs: number;
  /** Alert when the burn rate is at least this multiple. */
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

export interface BurnAlert {
  readonly ruleId: string;
  readonly severity: AlertSeverity;
  readonly windowMs: number;
  readonly factor: number;
  /** null when the window has no data. */
  readonly rate: number | null;
  readonly firing: boolean;
}

/** Evaluates every rule against the counts of the window of the same length. A missing or empty window never fires. */
export function evaluateBurnAlerts(
  targetMilli: number,
  rules: readonly BurnRule[],
  windows: readonly WindowCounts[],
): BurnAlert[] {
  return rules.map((rule) => {
    if (!(rule.factor > 0) || !(rule.windowMs > 0)) throw new RangeError(`rule ${rule.id}: factor and windowMs must be > 0`);
    const w = windows.find((x) => x.windowMs === rule.windowMs);
    const base = { ruleId: rule.id, severity: rule.severity, windowMs: rule.windowMs, factor: rule.factor };
    if (!w) return { ...base, rate: null, firing: false };
    const r = burnRate(targetMilli, w.bad, w.total);
    if (r.status === 'no_data') return { ...base, rate: null, firing: false };
    // compared as bad * SCALE >= factor * total * (SCALE - target): exact for integer factors
    const firing = w.bad * TARGET_SCALE >= rule.factor * w.total * (TARGET_SCALE - targetMilli) && w.bad > 0;
    return { ...base, rate: r.rate, firing };
  });
}

export type Forecast =
  | { readonly status: 'exhausted'; readonly atMs: number }
  | { readonly status: 'will_not_exhaust' }
  | { readonly status: 'at'; readonly atMs: number };

/**
 * When the budget runs out if the burn rate stays as it is. At rate r the budget is spent at r * budget / window
 * per ms. `atMs` is a timestamp in the same epoch as `nowMs`. Already spent: exhausted at nowMs.
 */
export function forecastExhaustion(input: {
  budgetMs: number;
  usedMs: number;
  windowMs: number;
  rate: number;
  nowMs: number;
}): Forecast {
  const { budgetMs, usedMs, windowMs, rate, nowMs } = input;
  if (!(windowMs > 0) || !(budgetMs >= 0) || !(usedMs >= 0) || !(rate >= 0)) {
    throw new RangeError('windowMs must be > 0; budgetMs, usedMs and rate must be >= 0');
  }
  if (usedMs >= budgetMs) return { status: 'exhausted', atMs: nowMs };
  if (rate === 0) return { status: 'will_not_exhaust' };
  if (rate === Number.POSITIVE_INFINITY) return { status: 'at', atMs: nowMs };
  return { status: 'at', atMs: nowMs + ((budgetMs - usedMs) * windowMs) / (rate * budgetMs) };
}

export interface BurnDownPoint {
  readonly atMs: number;
  readonly usedMs: number;
  readonly leftMs: number;
  /** 0..1, 0 once exhausted. */
  readonly leftShare: number;
  /** Budget left if it were spent evenly across the window. */
  readonly idealLeftMs: number;
}

/**
 * Burn-down for the chart: one point at the window start and one at the end of every bucket, with cumulative
 * downtime. Buckets are consecutive and must not run past the window.
 */
export function burnDownSeries(input: {
  budgetMs: number;
  windowStartMs: number;
  windowMs: number;
  buckets: readonly { readonly startMs: number; readonly endMs: number; readonly downMs: number }[];
}): BurnDownPoint[] {
  const { budgetMs, windowStartMs, windowMs, buckets } = input;
  if (!(windowMs > 0) || !(budgetMs >= 0)) throw new RangeError('windowMs must be > 0 and budgetMs >= 0');
  const point = (atMs: number, usedMs: number): BurnDownPoint => ({
    atMs,
    usedMs,
    leftMs: Math.max(0, budgetMs - usedMs),
    leftShare: usedMs >= budgetMs ? 0 : (budgetMs - usedMs) / budgetMs,
    idealLeftMs: budgetMs * (1 - (atMs - windowStartMs) / windowMs),
  });
  const points = [point(windowStartMs, 0)];
  let used = 0;
  let cursor = windowStartMs;
  for (const b of buckets) {
    if (b.startMs !== cursor || b.endMs <= b.startMs || b.endMs > windowStartMs + windowMs) {
      throw new RangeError('buckets must be consecutive, non-empty and inside the window');
    }
    if (!(b.downMs >= 0)) throw new RangeError('downMs must be >= 0');
    used += b.downMs;
    cursor = b.endMs;
    points.push(point(b.endMs, used));
  }
  return points;
}
