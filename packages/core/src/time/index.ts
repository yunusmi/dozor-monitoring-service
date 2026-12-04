// Time zone primitives shared by the domains (checks, notify, oncall): the only domain others may import.
// Built on Intl only: no Date.now, no Temporal. All instants are epoch milliseconds.

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/** Longest zone name accepted; the longest IANA name is about 30 characters. */
const MAX_ZONE_NAME = 64;
const CACHE_LIMIT = 128;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** Intl ignores the case of ASCII letters only; anything else (U+212A KELVIN SIGN lowercases to `k`) must not share a cache entry. */
const ZONE_NAME = /^[!-~]+$/;

/**
 * One Intl formatter per zone, bounded (LRU). Zone names are case-insensitive, so the cache is keyed by the lower-cased name:
 * the number of spellings must not let a caller fill it.
 * Throws RangeError for a non-string, an empty, a non-printable-ASCII or an unknown zone
 * (Intl would silently take the zone of the host for undefined).
 */
export function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  if (typeof timeZone !== 'string' || timeZone.length === 0 || timeZone.length > MAX_ZONE_NAME || !ZONE_NAME.test(timeZone)) {
    throw new RangeError('time zone must be a non-empty name');
  }
  const key = timeZone.toLowerCase();
  let f = formatters.get(key);
  if (f !== undefined) {
    formatters.delete(key); // a hit becomes the newest entry
    formatters.set(key, f);
  } else {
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
    formatters.set(key, f);
  }
  return f;
}

/** The name Intl resolves a zone to (the form to store), or null when it is not a zone. */
export function canonicalTimeZone(timeZone: unknown): string | null {
  if (typeof timeZone !== 'string') return null;
  try {
    return zoneFormatter(timeZone).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** A missing zone is invalid: Intl would silently take the zone of the host. */
export function isValidTimeZone(timeZone: unknown): timeZone is string {
  return canonicalTimeZone(timeZone) !== null;
}

/** Local wall clock of an instant as if it were UTC (ms). Throws RangeError for an unknown zone or an instant outside the Date range. */
export function wallClockMs(ms: number, timeZone: string): number {
  const v: Record<string, number> = {};
  for (const p of zoneFormatter(timeZone).formatToParts(ms)) {
    if (p.type !== 'literal') v[p.type] = Number(p.value);
  }
  // not Date.UTC: it reads years 0-99 as 1900-1999
  const d = new Date(0);
  d.setUTCFullYear(v['year'] ?? 0, (v['month'] ?? 1) - 1, v['day'] ?? 1);
  return d.setUTCHours((v['hour'] ?? 0) % 24, v['minute'] ?? 0, v['second'] ?? 0, 0);
}

/** Offset of the zone from UTC at an instant, in ms (positive east of Greenwich). */
export function zoneOffsetMs(ms: number, timeZone: string): number {
  return wallClockMs(ms, timeZone) - Math.floor(ms / 1000) * 1000;
}

/** A safe integer within [min, max]; false for NaN, infinities, fractions and everything that is not a number. */
export function isIntIn(x: unknown, min: number, max: number): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= min && x <= max;
}

export function floorDiv(a: number, b: number): number {
  return Math.floor(a / b);
}

export function mod(a: number, b: number): number {
  return ((a % b) + b) % b;
}
