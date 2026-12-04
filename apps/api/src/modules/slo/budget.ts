// The numbers of GET /slos/{id}/budget. Every number is made by @dozor/core/slo from counts of events; this file only chooses the
// windows the counts are read for and maps the answer of core to the contract. Nothing here computes a budget or a rate itself.
import { budgetMinutes, burnRate, errorBudgetFromCounts, formatTargetMilli, parseTargetMilli, SloError, TARGET_SCALE } from '@dozor/core/slo';
import type { SloBudget } from '@dozor/contracts/slo';
import type { z } from 'zod';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
/** The look-back windows of the two burn rates of the contract (BUSINESS_LOGIC 8: x14 in 1 h, x6 in 6 h). */
export const BURN_WINDOWS_MS = [HOUR_MS, 6 * HOUR_MS] as const;

/** Events of an SLI in a window: `good` of `total`. Availability: ok of ok + fail (no_data is neither); latency: fast of measured. */
export interface Counts {
  readonly good: number;
  readonly total: number;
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

const rateOf = (targetMilli: number, counts: Counts): number => {
  const rate = burnRate(targetMilli, counts.total - counts.good, counts.total);
  // A window without events has no rate (core: no_data). The contract has a number only: 0, see the report of T-149.
  return rate.status === 'ok' ? rate.rate : 0;
};

/**
 * The answer of the budget endpoint, or null when the window has no event at all (core: no_data, never a full budget).
 * `burn` holds the counts of BURN_WINDOWS_MS in that order.
 */
export function sloBudget(targetMilli: number, windowDays: number, window: Counts, burn: readonly [Counts, Counts]): z.output<typeof SloBudget> | null {
  const minutes = budgetMinutes(errorBudgetFromCounts({ targetMilli, windowDays, good: window.good, total: window.total }));
  if (minutes.status === 'no_data') return null;
  return {
    target: targetMilli / 1000,
    budget_min: minutes.budgetMin,
    used_min: minutes.usedMin,
    left_pct: minutes.leftPct,
    burn_rate_1h: rateOf(targetMilli, burn[0]),
    burn_rate_6h: rateOf(targetMilli, burn[1]),
  };
}
