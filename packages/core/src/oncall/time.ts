// Wall-clock arithmetic in an IANA time zone, built on Intl only. All instants are epoch milliseconds.
import { DAY, HOUR, MINUTE, floorDiv, isIntIn, isValidTimeZone, mod, zoneOffsetMs } from '../time/index.ts';
import { OnCallError } from './errors.ts';

export { DAY, HOUR, MINUTE, floorDiv, isIntIn, isValidTimeZone, mod, zoneOffsetMs };

/** Days (since 1970-01-01) for which wall-clock arithmetic is defined: 1970..9999 and a margin for shifts that straddle the ends. */
const MIN_DAY = -10_000;
const MAX_DAY = 2_950_000;

/** Offsets of one zone, remembered for the duration of one computation: many instants of a year cost a lookup per day. */
export interface Zone {
  offsetAt(ms: number): number;
}

/**
 * Samples the zone at UTC midnights. Between two equal samples the offset is taken as constant (no zone changes its clocks
 * twice within a day and back), between different ones the zone is asked for the exact instant.
 */
export function zoneView(timeZone: string): Zone {
  const samples = new Map<number, number>();
  const sample = (day: number): number => {
    const found = samples.get(day) ?? zoneOffsetMs(day * DAY, timeZone);
    samples.set(day, found);
    return found;
  };
  return {
    offsetAt: (ms) => {
      const day = floorDiv(ms, DAY);
      const offset = sample(day);
      return offset === sample(day + 1) ? offset : zoneOffsetMs(ms, timeZone);
    },
  };
}

/** Zone views shared by the schedules of one computation. */
export type ZoneCache = Map<string, Zone>;

export function zoneOf(timeZone: string, cache: ZoneCache): Zone {
  const found = cache.get(timeZone) ?? zoneView(timeZone);
  cache.set(timeZone, found);
  return found;
}

/** Local calendar day as a number of days since 1970-01-01. */
export function localDayNumber(ms: number, zone: Zone): number {
  return floorDiv(ms + zone.offsetAt(ms), DAY);
}

/** ISO weekday of a day number: 1 = Monday .. 7 = Sunday. */
export function isoWeekdayOfDay(day: number): number {
  return mod(day + 3, 7) + 1; // 1970-01-01 was a Thursday
}

/**
 * The instant at which the wall clock of the zone shows `msOfDay` (ms since local midnight) on local day `day`.
 * A time that happens twice (clocks go back) resolves to the first occurrence;
 * a time that does not exist (clocks go forward) resolves to the same offset as before the jump,
 * i.e. the first instant after the gap shifted by the gap length (02:30 becomes 03:30).
 */
export function localToUtc(day: number, msOfDay: number, timeZone: string): number {
  if (!isIntIn(day, MIN_DAY, MAX_DAY)) throw new OnCallError('bad_day', 'day');
  if (!isIntIn(msOfDay, 0, DAY)) throw new OnCallError('bad_duration', 'msOfDay');
  if (!isValidTimeZone(timeZone)) throw new OnCallError('bad_zone', 'timeZone');
  return localToUtcIn({ offsetAt: (ms) => zoneOffsetMs(ms, timeZone) }, day, msOfDay);
}

/** The same for validated arguments and a zone view. */
export function localToUtcIn(zone: Zone, day: number, msOfDay: number): number {
  const guess = day * DAY + msOfDay;
  const before = zone.offsetAt(guess - DAY);
  const after = zone.offsetAt(guess + DAY);
  let best: number | null = null;
  for (const offset of new Set([before, after])) {
    const t = guess - offset;
    if (zone.offsetAt(t) === offset && (best === null || t < best)) best = t;
  }
  return best ?? guess - before;
}

/**
 * "HH:MM" or "HH:MM:SS" (what a SQL `time` column prints) to ms since midnight; "24:00" only with allowEndOfDay.
 * Null when malformed: callers must treat that as an error, never as midnight.
 */
export function parseClock(text: unknown, allowEndOfDay = false): number | null {
  if (typeof text !== 'string') return null;
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3] ?? '0');
  if (min > 59 || sec > 59) return null;
  const ms = ((h * 60 + min) * 60 + sec) * 1000;
  if (h === 24) return allowEndOfDay && min === 0 && sec === 0 ? DAY : null;
  return h <= 23 ? ms : null;
}

/** "YYYY-MM-DD" to a day number, null when malformed, not a real date or before 1970 (Date.UTC reads years 0..99 as 19xx). */
export function parseDate(text: unknown): number | null {
  if (typeof text !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1970 || mo < 1 || mo > 12 || d < 1) return null;
  const daysInMonth = (Date.UTC(y, mo, 1) - Date.UTC(y, mo - 1, 1)) / DAY;
  return d <= daysInMonth ? Date.UTC(y, mo - 1, d) / DAY : null;
}
