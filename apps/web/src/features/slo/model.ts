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

/** left < 20% of the budget is a warning (core: strictly under, exactly 20% is normal). */
const WARNING_LEFT_PCT = 20;

/** Share of the budget left (0..1) of a list row: `left_pct` of the server, judged on observed time; null without a reading. */
export function rowLeftShare(row: SloRow): number | null {
  const b = row.budget;
  if (b === null || b.noData || b.leftPct === null || b.observedMin <= 0 || !Number.isFinite(b.leftPct)) return null;
  return Math.min(100, Math.max(0, b.leftPct)) / 100;
}

/** Verdict of a list row from `left_pct` (0 is exhausted, under 20 a warning); the server computed it with core on observed time. */
export function rowVerdict(row: SloRow): RowVerdict {
  const share = rowLeftShare(row);
  if (share === null) return 'unknown';
  const pct = share * 100;
  return pct <= 0 ? 'exhausted' : pct < WARNING_LEFT_PCT ? 'warning' : 'normal';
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
