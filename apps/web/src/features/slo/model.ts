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

/** Row of the list: verdict from the server's left_pct with the same 20% edge as core (strictly less than 20% is a warning). */
export function rowVerdict(row: SloRow): RowVerdict {
  if (row.budget === null || !Number.isFinite(row.budget.leftPct)) return 'unknown';
  if (row.budget.leftPct <= 0) return 'exhausted';
  return row.budget.leftPct < 20 ? 'warning' : 'normal';
}

export function rowSliPercent(row: SloRow): number | null {
  if (row.budget === null) return null;
  const windowMin = row.windowDays * 1440;
  return floorPercent(Math.max(0, 1 - row.budget.usedMin / windowMin), 2);
}

/** Even rows for the table alternative of the chart: at most `max`, always the first and the last point. */
export function sampleRows<T>(rows: readonly T[], max: number): T[] {
  if (rows.length <= max) return [...rows];
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(rows[Math.round((i * (rows.length - 1)) / (max - 1))] as T);
  return out;
}
