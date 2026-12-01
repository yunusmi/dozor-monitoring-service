// Uptime strips (90-day bars) and the 91-day heat map, built from daily aggregates (uptime_daily).

import { addDays, dayNumber, weekdayOf } from './day.ts';
import type { DayKey } from './day.ts';
import { TARGET_SCALE } from './budget.ts';
import { assertCounts, uptimePercent } from './sli.ts';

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

/**
 * State of a period from its counts: none = no results; up = no failure at all; down = the good share is below
 * `downBelowMilli` (units of 0.001%); degraded = some failures, but not down.
 * `downBelowMilli` has no default: where "down" starts is a product decision.
 */
export function classify(good: number, total: number, downBelowMilli: number): StripState {
  assertCounts(good, total);
  assertDownBelow(downBelowMilli);
  if (total === 0) return 'none';
  if (good === total) return 'up';
  return good * TARGET_SCALE < downBelowMilli * total ? 'down' : 'degraded';
}

function assertDownBelow(v: number): void {
  if (!Number.isInteger(v) || v < 0 || v > TARGET_SCALE) throw new RangeError('downBelowMilli must be an integer in 0..100000');
}

/** Exactly `count` consecutive days ending at `endDay` (inclusive); days without data become total = 0. */
export function fillDays(days: readonly DayAggregate[], endDay: DayKey, count: number): DayCell[] {
  if (!Number.isInteger(count) || count <= 0) throw new RangeError('count must be a positive integer');
  const byDay = new Map<DayKey, DayAggregate>();
  for (const d of days) {
    dayNumber(d.day);
    assertCounts(d.good, d.total);
    if (byDay.has(d.day)) throw new RangeError(`duplicate day ${d.day}`);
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
  readonly good: number;
  readonly total: number;
  readonly state: StripState;
  /** Truncated, never rounded up; null when the bar has no data. */
  readonly uptimePercent: number | null;
}

export interface UptimeStrip {
  readonly bars: StripBar[];
  readonly good: number;
  readonly total: number;
  readonly uptimePercent: number | null;
}

const SEVERITY: Record<StripState, number> = { none: 0, up: 1, degraded: 2, down: 3 };

/**
 * Bars of `daysPerBar` days each, `barCount` bars, the last one ending at `endDay` (90 bars x 1 day, 45 x 2,
 * 30 x 3 ...). The state of a bar is the worst state of its days (no-data days are ignored unless all are); its
 * percentage is pooled from the counts of its days. `daysPerBar` has no default (open question Q-09).
 */
export function buildUptimeStrip(input: {
  days: readonly DayAggregate[];
  endDay: DayKey;
  barCount: number;
  daysPerBar: number;
  downBelowMilli: number;
}): UptimeStrip {
  const { barCount, daysPerBar, downBelowMilli } = input;
  if (!Number.isInteger(barCount) || barCount <= 0) throw new RangeError('barCount must be a positive integer');
  if (!Number.isInteger(daysPerBar) || daysPerBar <= 0) throw new RangeError('daysPerBar must be a positive integer');
  assertDownBelow(downBelowMilli);
  const cells = fillDays(input.days, input.endDay, barCount * daysPerBar);
  const bars: StripBar[] = [];
  let allGood = 0;
  let allTotal = 0;
  for (let i = 0; i < cells.length; i += daysPerBar) {
    const chunk = cells.slice(i, i + daysPerBar);
    let good = 0;
    let total = 0;
    let state: StripState = 'none';
    for (const c of chunk) {
      good += c.good;
      total += c.total;
      const s = classify(c.good, c.total, downBelowMilli);
      if (SEVERITY[s] > SEVERITY[state]) state = s;
    }
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    if (!first || !last) throw new RangeError('empty bar');
    bars.push({ fromDay: first.day, toDay: last.day, good, total, state, uptimePercent: uptimePercent(good, total) });
    allGood += good;
    allTotal += total;
  }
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
}

/** One cell per day for the last `count` days (HEATMAP_DAYS for K6), oldest first. */
export function buildHeatmap(input: {
  days: readonly DayAggregate[];
  endDay: DayKey;
  count: number;
  downBelowMilli: number;
}): HeatmapCell[] {
  return fillDays(input.days, input.endDay, input.count).map((c) => ({
    day: c.day,
    weekday: weekdayOf(c.day),
    state: classify(c.good, c.total, input.downBelowMilli),
    good: c.good,
    total: c.total,
    uptimePercent: uptimePercent(c.good, c.total),
  }));
}
