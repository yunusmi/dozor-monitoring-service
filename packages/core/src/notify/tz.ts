// Time zone helpers on top of Intl (no Date.now, no Temporal). All instants are epoch milliseconds.

export interface LocalParts {
  readonly year: number;
  readonly month: number; // 1..12
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

export interface CalendarDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** Largest instant a JS Date can hold. */
export const MAX_INSTANT_MS = 8.64e15;

export function isValidInstant(ms: unknown): ms is number {
  return typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= MAX_INSTANT_MS;
}

const CACHE_LIMIT = 64;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  // Intl falls back to the host zone for undefined: never allow that.
  if (typeof timeZone !== 'string' || timeZone === '') throw new RangeError('time zone must be a non-empty string');
  let f = formatters.get(timeZone);
  if (!f) {
    // throws RangeError for an unknown zone
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    if (formatters.size >= CACHE_LIMIT) {
      const oldest = formatters.keys().next();
      if (!oldest.done) formatters.delete(oldest.value);
    }
    formatters.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string' || timeZone === '') return false;
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** Throws RangeError for an unknown zone or an instant outside the Date range. */
export function localParts(ms: number, timeZone: string): LocalParts {
  if (!isValidInstant(ms)) throw new RangeError('instant out of range');
  const out: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(ms)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out['year'] ?? 0,
    month: out['month'] ?? 0,
    day: out['day'] ?? 0,
    hour: (out['hour'] ?? 0) % 24,
    minute: out['minute'] ?? 0,
    second: out['second'] ?? 0,
  };
}

/** Offset of the zone from UTC at the instant, in ms (local - utc). */
export function offsetMs(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

const DAY = 86_400_000;
const MINUTE = 60_000;

/**
 * Every instant at which the wall clock of the zone shows the date and time, ascending.
 * Two in a DST overlap (clocks go back), one normally. In a gap (clocks go forward, the time does not exist)
 * the single result is the end of the gap: the first valid wall time after it (02:30 -> 03:00).
 */
export function zonedInstants(date: CalendarDate, hour: number, minute: number, timeZone: string): number[] {
  const wall = Date.UTC(date.year, date.month - 1, date.day, hour, minute, 0);
  if (!isValidInstant(wall - 2 * DAY) || !isValidInstant(wall + 2 * DAY)) throw new RangeError('date out of range');
  const before = offsetMs(wall - DAY, timeZone);
  const after = offsetMs(wall + DAY, timeZone);
  const valid: number[] = [];
  for (const off of new Set([before, after])) {
    const t = wall - off;
    if (offsetMs(t, timeZone) === off) valid.push(t);
  }
  if (valid.length) return valid.sort((a, b) => a - b);
  // Gap: find the minute at which the offset changes.
  let lo = wall - before - DAY;
  let hi = wall - after + DAY;
  while (hi - lo > MINUTE) {
    const mid = lo + Math.max(1, Math.floor((hi - lo) / MINUTE / 2)) * MINUTE;
    if (offsetMs(mid, timeZone) === before) lo = mid;
    else hi = mid;
  }
  return [hi];
}

/** The first instant of zonedInstants (the first occurrence in an overlap). */
export function zonedToUtc(date: CalendarDate, hour: number, minute: number, timeZone: string): number {
  return zonedInstants(date, hour, minute, timeZone)[0] ?? Number.NaN;
}

/** No zone changes its offset there and back within this time. */
const PROBE_STEP = 3 * 3_600_000;

/** The first instant in (fromMs, toMs] at which the offset of the zone differs from the offset at fromMs; null: no change. */
export function nextOffsetChange(fromMs: number, toMs: number, timeZone: string): number | null {
  const before = offsetMs(fromMs, timeZone);
  for (let lo = fromMs; lo < toMs; lo = Math.min(lo + PROBE_STEP, toMs)) {
    let hi = Math.min(lo + PROBE_STEP, toMs);
    if (offsetMs(hi, timeZone) === before) continue;
    let left = lo;
    while (hi - left > 1) {
      const mid = left + Math.floor((hi - left) / 2);
      if (offsetMs(mid, timeZone) === before) left = mid;
      else hi = mid;
    }
    return hi;
  }
  return null;
}

/** Calendar date shifted by whole days (pure calendar arithmetic). */
export function addDays(date: CalendarDate, days: number): CalendarDate {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export interface TimeOfDay {
  readonly hour: number;
  readonly minute: number;
}

/** Parses "HH:MM" or the Postgres form "HH:MM:00". Anything else (seconds other than 00, "9:00") is null. */
export function parseTimeOfDay(value: unknown): TimeOfDay | null {
  if (typeof value !== 'string') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)(?::00)?$/.exec(value);
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}
