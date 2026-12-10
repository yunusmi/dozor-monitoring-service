// The calendar of a status page (T-274): its days are the days of a time zone, not of UTC. A day is a calendar date of the zone and
// runs from the first instant that date is shown in the zone to the first instant of the next date, so a day of a clock change has
// 23 or 25 hours (or 23.5, Lord Howe), and a day whose midnight does not exist (the clock jumps over 00:00) starts when it is first shown.
// The bounds are computed here (Intl, the zone data of Node) and handed to the database as instants, so Postgres never has to know the
// zone. The hourly aggregates (check_results_1h) are cut by them: an hour counts to the day its start falls in (in a zone with a
// half-hour offset the hour across midnight counts to the day before).
import { MAX_UPTIME_DAYS } from '@dozor/contracts/public';
import { FoundationError } from '../../app/index.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Real offsets lie within -12 h and +14 h: a local midnight is within this distance of the UTC midnight of the same date. */
const SEARCH_MS = 16 * HOUR_MS;

export interface Calendar {
  /** The IANA name the days follow. */
  readonly zone: string;
  /** Calendar dates of the zone (YYYY-MM-DD), oldest first; the last one is today. */
  readonly dates: readonly string[];
  /** The first instant of each date and, last, of the day after today: `dates.length + 1` instants, never decreasing. */
  readonly bounds: readonly Date[];
}

/** One formatter per zone (bounded: only names Intl accepts get one). */
const FORMATS = new Map<string, Intl.DateTimeFormat>();
const MAX_FORMATS = 1000;

function format(zone: string): Intl.DateTimeFormat {
  const known = FORMATS.get(zone);
  if (known !== undefined) return known;
  const made = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  if (FORMATS.size >= MAX_FORMATS) FORMATS.clear();
  FORMATS.set(zone, made);
  return made;
}

/**
 * The canonical name of an IANA zone, or null for anything Intl does not know (null, empty, too long, malformed). Offsets such as
 * `+03:00` are refused: a page follows a place, whose offset changes with the seasons.
 */
export function zoneOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || /^[+-]/.test(value)) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
  } catch (error: unknown) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

interface Wall {
  readonly date: string;
  /** The wall clock read as if it were UTC, in milliseconds. */
  readonly wallMs: number;
}

function wall(ms: number, zone: string): Wall {
  const parts: Record<string, number> = {};
  for (const part of format(zone).formatToParts(new Date(ms))) {
    if (part.type === 'year' || part.type === 'month' || part.type === 'day' || part.type === 'hour' || part.type === 'minute' || part.type === 'second') {
      parts[part.type] = Number(part.value);
    }
  }
  const { year, month, day, hour, minute, second } = parts;
  if (year === undefined || month === undefined || day === undefined || hour === undefined || minute === undefined || second === undefined) {
    throw new FoundationError('the time zone data gave no date');
  }
  const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { date, wallMs: Date.UTC(year, month - 1, day, hour, minute, second) };
}

/** The calendar date (YYYY-MM-DD) an instant shows in a zone. */
export function localDate(ms: number, zone: string): string {
  return wall(ms, zone).date;
}

function parseDate(date: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match === null) throw new FoundationError('not a calendar date');
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (new Date(ms).toISOString().slice(0, 10) !== date) throw new FoundationError('not a calendar date');
  return ms;
}

/** The date `days` calendar days after `date` (before it when negative); no time zone is involved. */
export function addDays(date: string, days: number): string {
  return new Date(parseDate(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The start of `date` in a zone (ms, on a whole minute): the instant its clock reaches 00:00 of that date, or, when the clock jumps over
 * that midnight (or over the whole date), the first instant it shows that date or a later one.
 */
export function dayStart(date: string, zone: string): number {
  const utcMidnight = parseDate(date);
  // Usual case: the offset of the zone near that midnight, checked (one or two corrections for a change of offset around it).
  let guess = utcMidnight;
  for (let i = 0; i < 2; i += 1) {
    const offset = wall(guess, zone).wallMs - Math.floor(guess / 1000) * 1000;
    guess = utcMidnight - offset;
  }
  if (wall(guess, zone).date >= date && wall(guess - MINUTE_MS, zone).date < date) return guess;
  // A midnight the clock jumps over, or a date that is skipped: search by minutes for the first instant at or after the date.
  let lo = Math.floor((utcMidnight - SEARCH_MS) / MINUTE_MS);
  let hi = Math.floor((utcMidnight + SEARCH_MS) / MINUTE_MS);
  if (wall(lo * MINUTE_MS, zone).date >= date || wall(hi * MINUTE_MS, zone).date < date) throw new FoundationError('the time zone has no start for this date');
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (wall(mid * MINUTE_MS, zone).date >= date) hi = mid;
    else lo = mid;
  }
  return hi * MINUTE_MS;
}

/**
 * The last `days` days of a zone up to the one `now` falls in, with their bounds. `days` is bounded by the contract (MAX_UPTIME_DAYS);
 * a zone Intl does not know is refused (the caller resolves it first, `zoneOrNull`).
 */
export function calendarOf(now: Date, zone: string, days: number): Calendar {
  if (!Number.isInteger(days) || days < 1 || days > MAX_UPTIME_DAYS) throw new FoundationError('days of history out of bounds');
  const at = now.getTime();
  if (!Number.isFinite(at)) throw new FoundationError('no time');
  if (zoneOrNull(zone) === null) throw new FoundationError('unknown time zone');
  const today = localDate(at, zone);
  const dates = Array.from({ length: days }, (_, i) => addDays(today, i - (days - 1)));
  const bounds = [...dates, addDays(today, 1)].map((date) => dayStart(date, zone));
  for (let i = 1; i < bounds.length; i += 1) {
    if ((bounds[i] ?? 0) < (bounds[i - 1] ?? 0)) throw new FoundationError('the days of the time zone go backwards');
  }
  return { zone, dates, bounds: bounds.map((ms) => new Date(ms)) };
}
