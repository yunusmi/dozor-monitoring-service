// Calendar days as plain 'YYYY-MM-DD' strings and integer day numbers (days since 1970-01-01).
// Civil-date arithmetic is done by hand: no Date objects, so no clock and no local-zone surprises.

import { invalid, SloError } from './errors.ts';

export type DayKey = string;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HOUR_MS = 3_600_000;

// Howard Hinnant's days_from_civil.
function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(z0: number): { y: number; m: number; d: number } {
  const z = z0 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d };
}

export function dayNumber(day: DayKey): number {
  const match = DAY_RE.exec(day);
  if (!match) throw invalid(`invalid day "${day}", expected YYYY-MM-DD`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const n = daysFromCivil(y, m, d);
  const back = civilFromDays(n);
  if (back.y !== y || back.m !== m || back.d !== d) throw invalid(`invalid day "${day}"`);
  return n;
}

export function dayKey(n: number): DayKey {
  const { y, m, d } = civilFromDays(n);
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function addDays(day: DayKey, delta: number): DayKey {
  return dayKey(dayNumber(day) + delta);
}

/** 0 = Sunday ... 6 = Saturday. */
export function weekdayOf(day: DayKey): number {
  return (((dayNumber(day) + 4) % 7) + 7) % 7;
}

/** Months since year 0 (year * 12 + month - 1) of a day. */
export function monthIndex(day: DayKey): number {
  const { y, m } = civilFromDays(dayNumber(day));
  return y * 12 + m - 1;
}

/** First day of the month with the given month index. */
export function firstDayOfMonthIndex(index: number): DayKey {
  const y = Math.floor(index / 12);
  const m = index - y * 12 + 1;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    // throws RangeError on an unknown zone
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export interface LocalTime {
  readonly day: DayKey;
  readonly hour: number;
  readonly minute: number;
  readonly minuteOfDay: number;
}

/** Local calendar day and time of an instant in an IANA time zone (half-hour and 45-minute offsets included). */
export function localTime(ms: number, timeZone: string): LocalTime {
  if (!Number.isFinite(ms)) throw invalid('timestamp must be finite');
  const parts = formatterFor(timeZone).formatToParts(ms);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  const hour = get('hour') % 24;
  const minute = get('minute');
  return { day: dayKey(daysFromCivil(get('year'), get('month'), get('day'))), hour, minute, minuteOfDay: hour * 60 + minute };
}

/**
 * The first instant of a local calendar day. When local midnight does not exist (a DST gap at midnight) it is the
 * first instant after the gap. A day that does not exist at all (Samoa skipped 2011-12-30) is a typed error.
 */
export function startOfLocalDay(day: DayKey, timeZone: string): number {
  const n = dayNumber(day);
  const utcMidnight = n * 86_400_000;
  // offsets are within +-14h: at lo the local day is before `day`, at hi it is `day` or later
  let lo = utcMidnight - 15 * HOUR_MS;
  let hi = utcMidnight + 15 * HOUR_MS;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (dayNumber(localTime(mid, timeZone).day) >= n) hi = mid;
    else lo = mid;
  }
  if (localTime(hi, timeZone).day !== day) throw new SloError('nonexistent_local_day', `${day} does not exist in ${timeZone}`);
  return hi;
}

export function localDayExists(day: DayKey, timeZone: string): boolean {
  try {
    startOfLocalDay(day, timeZone);
    return true;
  } catch (e) {
    if (e instanceof SloError && e.code === 'nonexistent_local_day') return false;
    throw e;
  }
}
