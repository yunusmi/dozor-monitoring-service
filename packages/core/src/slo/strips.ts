// Uptime strips (bars of days) and the 91-day heat map, built from daily aggregates (uptime_daily).
// Everything the product has not decided (Q-09: days per bar, bar anchoring, how a bar gets its state, whether the
// last day is complete; Q-33: where "down" starts) is an explicit parameter without a default.

import { addDays, dayNumber, weekdayOf } from './day.ts';
import type { DayKey } from './day.ts';
import { TARGET_SCALE } from './budget.ts';
import { assertArray, assertBoolean, assertCounts, assertObject, invalid } from './errors.ts';
import { uptimePercent } from './sli.ts';

export type StripState = 'none' | 'up' | 'degraded' | 'down';

/** One day of check results: `good` successful out of `total`. Days with no results are simply absent. */
export interface DayAggregate {
  readonly day: DayKey;
  readonly good: number;
  readonly total: number;
}

export interface DayCell {
  readonly day: DayKey;
  readonly good: number;
  readonly total: number;
}

/** Heat map length of mockup K6. */
export const HEATMAP_DAYS = 91;
/** Longest strip or heat map. */
export const MAX_STRIP_DAYS = 3660;

function assertDownBelow(v: number): void {
  if (!Number.isInteger(v) || v < 1 || v > TARGET_SCALE) throw invalid('downBelowMilli must be an integer in 1..100000');
}

/**
 * State of a period from its counts: none = no results; up = no failure at all; down = the good share is below
 * `downBelowMilli` (units of 0.001%, 1..100000); degraded = some failures, but not down.
 */
export function classify(good: number, total: number, downBelowMilli: number): StripState {
  assertCounts(good, total);
  assertDownBelow(downBelowMilli);
  if (total === 0) return 'none';
  if (good === total) return 'up';
  return BigInt(good) * BigInt(TARGET_SCALE) < BigInt(downBelowMilli) * BigInt(total) ? 'down' : 'degraded';
}

/**
 * Exactly `count` consecutive days ending at `endDay` (inclusive); days without data become total = 0.
 * A day after `endDay` or a duplicate day is an error; days older than the range are ignored.
 */
export function fillDays(days: readonly DayAggregate[], endDay: DayKey, count: number): DayCell[] {
  if (!Number.isInteger(count) || count <= 0 || count > MAX_STRIP_DAYS) throw invalid(`count must be an integer in 1..${MAX_STRIP_DAYS}`);
  assertArray(days, 'days');
  const end = dayNumber(endDay);
  const byDay = new Map<DayKey, DayAggregate>();
  for (const d of days) {
    assertObject(d, 'day');
    if (dayNumber(d.day) > end) throw invalid(`day ${d.day} is after endDay ${endDay}`);
    assertCounts(d.good, d.total);
    if (byDay.has(d.day)) throw invalid(`duplicate day ${d.day}`);
    byDay.set(d.day, d);
  }
  const cells: DayCell[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const day = addDays(endDay, -i);
    const a = byDay.get(day);
    cells.push({ day, good: a?.good ?? 0, total: a?.total ?? 0 });
  }
  return cells;
}

export interface StripBar {
  readonly fromDay: DayKey;
  readonly toDay: DayKey;
  /** Days in the bar; the oldest (anchor 'end'), the newest (anchor 'start') or both (epoch) may be shorter. */
  readonly days: number;
  readonly good: number;
  readonly total: number;
  readonly state: StripState;
  /** Truncated, never rounded up; null when the bar has no data. */
  readonly uptimePercent: number | null;
  /** The bar contains an `endDay` that is still running. */
  readonly partial: boolean;
}

export interface UptimeStrip {
  readonly bars: StripBar[];
  readonly good: number;
  readonly total: number;
  readonly uptimePercent: number | null;
}

const SEVERITY: Record<StripState, number> = { none: 0, up: 1, degraded: 2, down: 3 };

/**
 * Where bars begin (Q-09). 'end': the newest bar ends at endDay and the oldest may be short. 'start': the oldest bar is
 * full and the newest may be short. Both regroup the days into other bars every day. An epoch keeps them: a bar begins
 * on every daysPerBar-th day from (and before) `epochDay`, whatever endDay is.
 */
export type StripAnchor = 'end' | 'start' | { readonly epochDay: DayKey };

export interface StripParams {
  readonly days: readonly DayAggregate[];
  readonly endDay: DayKey;
  /** Length of the strip in days (90 for the 90-day strip). */
  readonly windowDays: number;
  /** Q-09. */
  readonly daysPerBar: number;
  /** Q-09. */
  readonly anchor: StripAnchor;
  /** Q-09. 'worst_day': the worst state of the bar's days; 'pooled': classified from the pooled counts (agrees with the percentage). */
  readonly barState: 'worst_day' | 'pooled';
  /** false while `endDay` is still running: the bar holding it is marked partial. */
  readonly endDayComplete: boolean;
  readonly downBelowMilli: number;
}

/** Length of the first bar when it is short, otherwise 0. */
function headDays(anchor: StripAnchor, firstDay: number, windowDays: number, daysPerBar: number): number {
  if (anchor === 'start') return 0;
  if (anchor === 'end') return windowDays % daysPerBar;
  if (typeof anchor !== 'object' || anchor === null || typeof anchor.epochDay !== 'string') {
    throw invalid('anchor must be end, start or an epoch day');
  }
  const ahead = (dayNumber(anchor.epochDay) - firstDay) % daysPerBar;
  return ahead < 0 ? ahead + daysPerBar : ahead;
}

/** Bars of up to `daysPerBar` days over the last `windowDays` days. */
export function buildUptimeStrip(input: StripParams): UptimeStrip {
  const { windowDays, daysPerBar, downBelowMilli } = input;
  if (!Number.isInteger(daysPerBar) || daysPerBar <= 0) throw invalid('daysPerBar must be a positive integer');
  if (input.barState !== 'worst_day' && input.barState !== 'pooled') throw invalid('barState must be worst_day or pooled');
  assertBoolean(input.endDayComplete, 'endDayComplete');
  assertDownBelow(downBelowMilli);
  const cells = fillDays(input.days, input.endDay, windowDays);
  const first = headDays(input.anchor, dayNumber(input.endDay) - windowDays + 1, windowDays, daysPerBar);
  const cuts: number[] = [];
  if (first > 0) cuts.push(0);
  for (let i = first; i < cells.length; i += daysPerBar) cuts.push(i);
  const bars: StripBar[] = [];
  let allGood = 0;
  let allTotal = 0;
  cuts.forEach((from, k) => {
    const chunk = cells.slice(from, cuts[k + 1] ?? cells.length);
    let good = 0;
    let total = 0;
    let worst: StripState = 'none';
    for (const c of chunk) {
      good += c.good;
      total += c.total;
      const s = classify(c.good, c.total, downBelowMilli);
      if (SEVERITY[s] > SEVERITY[worst]) worst = s;
    }
    const head = chunk[0];
    const last = chunk[chunk.length - 1];
    if (!head || !last) throw invalid('empty bar');
    bars.push({
      fromDay: head.day,
      toDay: last.day,
      days: chunk.length,
      good,
      total,
      state: input.barState === 'pooled' ? classify(good, total, downBelowMilli) : worst,
      uptimePercent: uptimePercent(good, total),
      partial: !input.endDayComplete && last.day === input.endDay,
    });
    allGood += good;
    allTotal += total;
  });
  return { bars, good: allGood, total: allTotal, uptimePercent: uptimePercent(allGood, allTotal) };
}

export interface HeatmapCell {
  readonly day: DayKey;
  /** 0 = Sunday ... 6 = Saturday, for laying the cells out in week columns. */
  readonly weekday: number;
  readonly state: StripState;
  readonly good: number;
  readonly total: number;
  readonly uptimePercent: number | null;
  /** The day is still running. */
  readonly partial: boolean;
}

/** One cell per day for the last `count` days (HEATMAP_DAYS for K6), oldest first. */
export function buildHeatmap(input: {
  days: readonly DayAggregate[];
  endDay: DayKey;
  count: number;
  endDayComplete: boolean;
  downBelowMilli: number;
}): HeatmapCell[] {
  assertBoolean(input.endDayComplete, 'endDayComplete');
  return fillDays(input.days, input.endDay, input.count).map((c) => ({
    day: c.day,
    weekday: weekdayOf(c.day),
    state: classify(c.good, c.total, input.downBelowMilli),
    good: c.good,
    total: c.total,
    uptimePercent: uptimePercent(c.good, c.total),
    partial: !input.endDayComplete && c.day === input.endDay,
  }));
}
