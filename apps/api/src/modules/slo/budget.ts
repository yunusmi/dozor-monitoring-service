// The numbers of GET /slos/{id}/budget and GET /slos/{id}/series. Every budget and rate is made by @dozor/core/slo from counts of
// events; this file only chooses the windows and buckets the counts are read for and maps the answers of core to the contract.
// The one estimate of its own is the downtime of a bucket of the series (`downOf`): its observed time times the failed share of its
// events, so that the chart of the web (core burnDownSeries) can draw it.
import { budgetMinutes, budgetMsFor, burnRate, errorBudget, formatTargetMilli, parseTargetMilli, SloError, TARGET_SCALE } from '@dozor/core/slo';
import type { SloBudget, SloSeries } from '@dozor/contracts/slo';
import type { z } from 'zod';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
/** The look-back windows of the two burn rates of the budget (BUSINESS_LOGIC 8: x14 in 1 h, x6 in 6 h). */
export const BUDGET_BURN_WINDOWS_MS = [HOUR_MS, 6 * HOUR_MS] as const;
/** The look-back windows of the series: those of the budget and x1 in 3 days (the warning of the digest). */
export const SERIES_BURN_WINDOWS_MS = [HOUR_MS, 6 * HOUR_MS, 72 * HOUR_MS] as const;
/** A window up to this many days is drawn by hours, a longer one by UTC days. */
export const HOURLY_SERIES_MAX_DAYS = 7;

/** Events of an SLI in a window: `good` of `total`. Availability: ok of ok + fail (no_data is neither); latency: fast of measured. */
export interface Counts {
  readonly good: number;
  readonly total: number;
}

/**
 * Counts of one bucket and its observed minutes, at HOUR precision (T-153 review): a whole hour with an event of the SLI counts as 60
 * observed minutes, the hour in progress with an event as its elapsed minutes. So the observed time does not depend on how often a
 * check runs, and a check of every 5 minutes is as observed as one of every second.
 */
export interface BucketCounts extends Counts {
  readonly observedMin: number;
}

/**
 * Where the counts of one budget are read. The SLO window ends at the last whole minute and starts at the first whole hour inside
 * `window_days` (so at most one hour shorter): whole hours come from the hourly aggregate (kept 400 days), the hour in progress
 * from the minute aggregate or the raw results (kept 30 days). The burn windows end at the same minute.
 */
export interface BudgetWindows {
  readonly fromMs: number;
  /** End of the whole hours, start of the part read at minute precision. */
  readonly hourlyToMs: number;
  readonly toMs: number;
}

export function budgetWindows(nowMs: number, windowDays: number): BudgetWindows {
  if (!Number.isFinite(nowMs) || !Number.isInteger(windowDays) || windowDays < 1) throw new RangeError('budget windows: bad input');
  const toMs = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  const fromMs = Math.ceil((toMs - windowDays * DAY_MS) / HOUR_MS) * HOUR_MS;
  const hourlyToMs = Math.floor(toMs / HOUR_MS) * HOUR_MS;
  return { fromMs, hourlyToMs, toMs };
}

/** Edges of the buckets the window is counted in: whole hours or UTC days from `fromMs` to `hourlyToMs`, then the hour in progress. */
export function bucketEdges(w: BudgetWindows, gridMs: number): number[] {
  const edges = [w.fromMs];
  for (let at = (Math.floor(w.fromMs / gridMs) + 1) * gridMs; at < w.hourlyToMs; at += gridMs) edges.push(at);
  edges.push(w.hourlyToMs);
  if (w.toMs > w.hourlyToMs) edges.push(w.toMs);
  return edges;
}

/** The edges of the budget: whole hours as one bucket, the hour in progress as another. */
export function budgetEdges(w: BudgetWindows): number[] {
  return w.toMs > w.hourlyToMs ? [w.fromMs, w.hourlyToMs, w.toMs] : [w.fromMs, w.hourlyToMs];
}

export function seriesGridMs(windowDays: number): number {
  return windowDays <= HOURLY_SERIES_MAX_DAYS ? HOUR_MS : DAY_MS;
}

/** Units of 0.001% of a target of the contract (a number with at most 3 decimals). Throws SloError for 100% and anything else core refuses. */
export function targetMilliOf(target: number): number {
  const milli = Math.round(target * 1000);
  if (!Number.isFinite(target) || Math.abs(target * 1000 - milli) > 1e-6) throw new SloError('invalid_input', 'target has more than 3 decimals');
  if (milli === TARGET_SCALE) throw new SloError('target_without_budget', 'a 100% target has no error budget');
  return parseTargetMilli(formatTargetMilli(milli));
}

/** Units of 0.001% as the numeric text of the column ("99.500"). */
export function formatTarget(targetMilli: number): string {
  return formatTargetMilli(targetMilli);
}

/** numeric text of the column ("99.500") as units of 0.001%; SloError for a stored value core refuses (100.000, Q-37). */
export function storedTargetMilli(text: string): number {
  return parseTargetMilli(text);
}

/** A window without events has no rate (core: no_data): null, never 0. */
function rateOf(targetMilli: number, counts: Counts): number | null {
  const rate = burnRate(targetMilli, counts.total - counts.good, counts.total);
  return rate.status === 'ok' ? rate.rate : null;
}

export function sumCounts(buckets: readonly BucketCounts[]): BucketCounts {
  let good = 0;
  let total = 0;
  let observedMin = 0;
  for (const b of buckets) {
    good += b.good;
    total += b.total;
    observedMin += b.observedMin;
  }
  return { good, total, observedMin };
}

/**
 * The answer of the budget endpoint. No event in the window is `status: no_data` (core), never a full budget: `used_min` and
 * `left_pct` are null then. `burn` holds the counts of BUDGET_BURN_WINDOWS_MS in that order.
 */
export function sloBudget(targetMilli: number, windowDays: number, window: BucketCounts, burn: readonly [Counts, Counts]): z.input<typeof SloBudget> {
  // Judged on the OBSERVED time (T-185), like the series of the web: the spent time is the failed share of the events times the
  // observed time, so an SLO observed half of its window is not charged as if the failed share lasted the whole window. Events
  // without observed time cannot be judged: no data, never a full budget.
  const observedMs = Math.min(window.observedMin * MINUTE_MS, windowDays * DAY_MS);
  const usedMs = window.total > 0 && observedMs > 0 ? (observedMs * (window.total - window.good)) / window.total : 0;
  const minutes = budgetMinutes(errorBudget({ targetMilli, windowDays, usedMs, observedMs: window.total > 0 ? observedMs : 0 }));
  const rates = { burn_rate_1h: rateOf(targetMilli, burn[0]), burn_rate_6h: rateOf(targetMilli, burn[1]) };
  const target = targetMilli / 1000;
  if (minutes.status === 'no_data') {
    return { target, status: 'no_data', budget_min: budgetMsFor(targetMilli, windowDays) / MINUTE_MS, used_min: null, left_pct: null, observed_min: window.observedMin, ...rates };
  }
  return { target, status: 'ok', budget_min: minutes.budgetMin, used_min: minutes.usedMin, left_pct: minutes.leftPct, observed_min: window.observedMin, ...rates };
}

/** Downtime of a bucket: its observed time times the failed share of its events (0 without events); never above the observed time. */
export function downOf(observedMs: number, counts: Counts): number {
  if (counts.total === 0 || observedMs === 0) return 0;
  return Math.min(observedMs, (observedMs * (counts.total - counts.good)) / counts.total);
}

/**
 * The answer of the series endpoint. `edges` are those the counts were read for (`bucketEdges`), `buckets` their counts in order;
 * the part of [now - window_days, now) before the first whole hour is a bucket without observed time (it is not counted, like in the
 * budget). `burn` holds the counts of `windowsMs` in that order.
 */
export function sloSeries(
  targetMilli: number,
  windowDays: number,
  w: BudgetWindows,
  edges: readonly number[],
  buckets: readonly BucketCounts[],
  windowsMs: readonly number[],
  burn: readonly Counts[],
): z.input<typeof SloSeries> {
  if (buckets.length !== edges.length - 1 || burn.length !== windowsMs.length) throw new RangeError('slo series: counts do not match');
  const iso = (ms: number): string => new Date(ms).toISOString();
  const out: z.input<typeof SloSeries>['buckets'] = [];
  const startMs = w.toMs - windowDays * DAY_MS;
  if (startMs < w.fromMs) out.push({ start: iso(startMs), end: iso(w.fromMs), down_ms: 0, observed_ms: 0 });
  buckets.forEach((counts, i) => {
    const from = edges[i] as number;
    const to = edges[i + 1] as number;
    // Observed hours never exceed the bucket; the clamp keeps a malformed count of the store from drawing more than the bucket.
    const observedMs = Math.min(to - from, counts.observedMin * MINUTE_MS);
    out.push({ start: iso(from), end: iso(to), down_ms: downOf(observedMs, counts), observed_ms: observedMs });
  });
  const windows = windowsMs.map((windowMs, i) => {
    const counts = burn[i] as Counts;
    return { window_ms: windowMs, bad: counts.total - counts.good, total: counts.total, burn_rate: rateOf(targetMilli, counts) };
  });
  return { now: iso(w.toMs), buckets: out, windows };
}
