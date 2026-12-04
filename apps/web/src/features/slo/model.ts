import {
  budgetMsFor, burnDownSeries, burnRate, DEFAULT_BURN_RULES, errorBudget, evaluateBurnAlerts, forecastExhaustion, parseTargetMilli,
  type BurnAlert, type BurnDownPoint, type ErrorBudget, type Forecast,
} from '@dozor/core/slo';
import { floorPercent } from './shared';
import type { SloRow, SloSeries } from './source';

const DAY_MS = 86_400_000;
/** Fewer events than this never fire a burn alert (a shown rate is marked "few events"). Q-37 has no default; one place to change. */
export const MIN_BURN_EVENTS = 10;

export interface SloDetail {
  readonly windowStartMs: number;
  readonly windowMs: number;
  readonly budget: ErrorBudget;
  readonly points: readonly BurnDownPoint[];
  readonly alerts: readonly BurnAlert[];
  readonly forecast: Forecast;
  /** Burn rate of the last hour; null without data. */
  readonly rate1h: number | null;
  /** Current SLI in percent (truncated), null without data. */
  readonly sli: number | null;
}

/** All domain arithmetic is in `@dozor/core/slo`; this only feeds it. A malformed series throws (the screen shows "unreadable"). */
export function buildDetail(row: SloRow, series: SloSeries): SloDetail {
  const targetMilli = parseTargetMilli(row.target.toFixed(3));
  const windowMs = row.windowDays * DAY_MS;
  const windowStartMs = series.nowMs - windowMs;
  let down = 0;
  let observed = 0;
  for (const b of series.buckets) { down += b.downMs; observed += b.observedMs; }
  const budget = errorBudget({ targetMilli, windowDays: row.windowDays, usedMs: down, observedMs: observed });
  const budgetMs = budgetMsFor(targetMilli, row.windowDays);
  const points = burnDownSeries({ budgetMs, windowStartMs, windowMs, buckets: series.buckets });
  const alerts = evaluateBurnAlerts(targetMilli, DEFAULT_BURN_RULES, series.windows, MIN_BURN_EVENTS);
  const hour = series.windows.find((w) => w.windowMs === 3_600_000);
  const rate = hour === undefined ? null : burnRate(targetMilli, hour.bad, hour.total);
  const rate1h = rate?.status === 'ok' ? rate.rate : null;
  // a total outage burns windowMs / budgetMs: a larger rate is a rounding error of the source, never more than that
  const maxRate = windowMs / budgetMs;
  const forecast = forecastExhaustion({ budgetMs, windowMs, rate: Math.min(rate1h ?? 0, maxRate), nowMs: series.nowMs, horizonMs: windowMs, buckets: series.buckets });
  return { windowStartMs, windowMs, budget, points, alerts, forecast, rate1h, sli: observed === 0 ? null : floorPercent(1 - down / observed, 3) };
}

export type RowVerdict = 'normal' | 'warning' | 'exhausted' | 'unknown';

const MIN_MS = 60_000;

/**
 * The budget of a list row through core (`errorBudget`), on the OBSERVED time like the detail page. The server counts events:
 * `used_min` is the failed share of them over the whole window, so the spent time is that share of `observed_min` (hours with an event,
 * the same hours the series has): the detail sums observed time x failed share per bucket, and both give one verdict. `no_data`
 * (no event at all) stays no data, never a full budget.
 */
function rowBudget(row: SloRow): ErrorBudget | null {
  if (row.budget === null) return null;
  if (row.budget.noData || row.budget.usedMin === null || row.budget.observedMin <= 0) return { status: 'no_data' };
  const windowMin = row.windowDays * 1440;
  const observedMin = Math.min(row.budget.observedMin, windowMin);
  const usedMin = (Math.min(row.budget.usedMin, windowMin) * observedMin) / windowMin;
  try {
    return errorBudget({ targetMilli: parseTargetMilli(row.target.toFixed(3)), windowDays: row.windowDays, usedMs: usedMin * MIN_MS, observedMs: observedMin * MIN_MS });
  } catch {
    return null;
  }
}

/** Verdict of a list row: the one of core, so the 20% edge is core's and not a copy. */
export function rowVerdict(row: SloRow): RowVerdict {
  const b = rowBudget(row);
  return b === null || b.status === 'no_data' ? 'unknown' : b.verdict;
}

/** Share of the budget left (0..1) of a list row, from core; null without a reading. */
export function rowLeftShare(row: SloRow): number | null {
  const b = rowBudget(row);
  return b === null || b.status === 'no_data' ? null : b.leftShare;
}

/** SLI of a list row: the good share of the window's events (`used_min` over the whole window); none without an observed minute. */
export function rowSliPercent(row: SloRow): number | null {
  const b = row.budget;
  if (b === null || b.noData || b.usedMin === null || b.observedMin <= 0) return null;
  const windowMin = row.windowDays * 1440;
  return floorPercent(Math.max(0, 1 - Math.min(b.usedMin, windowMin) / windowMin), 2);
}

/** Even rows for the table alternative of the chart: at most `max`, always the first and the last point. */
export function sampleRows<T>(rows: readonly T[], max: number): T[] {
  if (rows.length <= max) return [...rows];
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(rows[Math.round((i * (rows.length - 1)) / (max - 1))] as T);
  return out;
}
