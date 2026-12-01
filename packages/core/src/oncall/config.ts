import { DAY, isValidTimeZone, parseClock, parseDate, weekdayOfDay } from './time.ts';
import type { Schedule, ScheduleRules } from './types.ts';

// Upper bounds. The spec gives none; these keep every computation finite and are exported so the owner can change them.
export const MAX_RANGE_MS = 731 * DAY;
export const MAX_ROTATION_DAYS = 366;
export const MAX_MEMBERS = 100;
export const MAX_LEVELS = 20;
export const MAX_TARGETS_PER_LEVEL = 20;
export const MAX_REPEAT_TIMES = 20;

/** Weekday number of a day under the numbering the schedule declares. */
export function weekdayNumber(day: number, numbering: ScheduleRules['dowNumbering']): number {
  const w = weekdayOfDay(day);
  return numbering === 'iso' && w === 0 ? 7 : w;
}

/**
 * Problems of the schedule-level fields that make the rotation impossible to compute.
 * The engine answers "nobody (invalid_schedule)" for those instead of guessing.
 */
export function scheduleConfigProblems(s: Schedule): { path: string; code: string }[] {
  const out: { path: string; code: string }[] = [];
  if (!isValidTimeZone(s.timezone)) out.push({ path: 'timezone', code: 'bad_timezone' });
  const iso = s.rules.dowNumbering === 'iso';
  const [lo, hi] = iso ? [1, 7] : [0, 6];
  const dowOk = Number.isInteger(s.handoffDow) && s.handoffDow >= lo && s.handoffDow <= hi;
  if (!dowOk) out.push({ path: 'handoffDow', code: 'bad_handoff_day' });
  const time = parseClock(s.handoffTime);
  if (time === null) out.push({ path: 'handoffTime', code: 'bad_handoff_time' });
  const anchor = parseDate(s.anchorDate);
  if (anchor === null) out.push({ path: 'anchorDate', code: 'bad_anchor_date' });
  else if (dowOk && weekdayNumber(anchor, s.rules.dowNumbering) !== s.handoffDow) out.push({ path: 'anchorDate', code: 'anchor_dow_mismatch' });
  return out;
}
