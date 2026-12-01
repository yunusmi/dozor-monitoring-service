// Wall-clock arithmetic in an IANA time zone, built on Intl only. All instants are epoch milliseconds.
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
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
    formatters.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** Offset of the zone from UTC at an instant, in ms (positive east of Greenwich). */
export function zoneOffsetMs(ms: number, timeZone: string): number {
  const p: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(ms)) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(p['year'] ?? 1970, (p['month'] ?? 1) - 1, p['day'] ?? 1, p['hour'] ?? 0, p['minute'] ?? 0, p['second'] ?? 0);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

export function floorDiv(a: number, b: number): number {
  return Math.floor(a / b);
}

export function mod(a: number, b: number): number {
  return ((a % b) + b) % b;
}

/** Local calendar day as a number of days since 1970-01-01. */
export function localDayNumber(ms: number, timeZone: string): number {
  return floorDiv(ms + zoneOffsetMs(ms, timeZone), DAY);
}

/** Local weekday of a day number, 0 = Sunday. */
export function weekdayOfDay(day: number): number {
  return mod(day + 4, 7); // 1970-01-01 was a Thursday
}

/**
 * The instant at which the wall clock of the zone shows `msOfDay` (ms since local midnight) on local day `day`.
 * A time that happens twice (clocks go back) resolves to the first occurrence;
 * a time that does not exist (clocks go forward) resolves to the same offset as before the jump,
 * i.e. the first instant after the gap shifted by the gap length (02:30 becomes 03:30).
 */
export function localToUtc(day: number, msOfDay: number, timeZone: string): number {
  const guess = day * DAY + msOfDay;
  const before = zoneOffsetMs(guess - DAY, timeZone);
  const after = zoneOffsetMs(guess + DAY, timeZone);
  let best: number | null = null;
  for (const offset of new Set([before, after])) {
    const t = guess - offset;
    if (zoneOffsetMs(t, timeZone) === offset && (best === null || t < best)) best = t;
  }
  return best ?? guess - before;
}

/**
 * "HH:MM" or "HH:MM:SS" (what a SQL `time` column prints) to ms since midnight; "24:00" only with allowEndOfDay.
 * Null when malformed: callers must treat that as an error, never as midnight.
 */
export function parseClock(text: string, allowEndOfDay = false): number | null {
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

/** "YYYY-MM-DD" to a day number, null when malformed or not a real date. */
export function parseDate(text: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1) return null;
  const daysInMonth = (Date.UTC(y, mo, 1) - Date.UTC(y, mo - 1, 1)) / DAY;
  return d <= daysInMonth ? Date.UTC(y, mo - 1, d) / DAY : null;
}
