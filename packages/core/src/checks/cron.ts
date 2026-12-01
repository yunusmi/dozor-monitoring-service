import type { Issue } from './types.ts';

// 5-field cron (minute hour day-of-month month day-of-week): lists, ranges, steps, month and weekday names.
export interface CronSchedule {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  // minute-of-day of every fire time, ascending
  readonly timesOfDay: readonly number[];
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>; // 0..6, Sunday = 0
  // Vixie rule: a field that starts with `*` (also `*/2`) is "unrestricted". When both day fields are
  // restricted a day matches if either matches, otherwise both must match.
  readonly domRestricted: boolean;
  readonly dowRestricted: boolean;
}

export type CronParseResult =
  | { readonly ok: true; readonly schedule: CronSchedule }
  | { readonly ok: false; readonly error: Issue };

interface FieldSpec {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly names?: readonly string[]; // name i has value `namesBase + i`
  readonly namesBase?: number;
}

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DOW_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// Every value of every field listed one by one fits in (about 360 characters).
const MAX_CRON_LENGTH = 512;
const MAX_SHOWN = 64;

const SPECS = {
  minute: { name: 'minute', min: 0, max: 59 },
  hour: { name: 'hour', min: 0, max: 23 },
  dom: { name: 'day_of_month', min: 1, max: 31 },
  month: { name: 'month', min: 1, max: 12, names: MONTH_NAMES, namesBase: 1 },
  dow: { name: 'day_of_week', min: 0, max: 7, names: DOW_NAMES, namesBase: 0 },
} as const satisfies Record<string, FieldSpec>;

function parseValue(text: string, spec: FieldSpec, rangeStart: number | null): number | null {
  if (/^\d{1,3}$/.test(text)) return Number(text);
  const idx = spec.names?.indexOf(text.toLowerCase()) ?? -1;
  if (idx < 0) return null;
  // `fri-sun`: the name `sun` closes a range as 7, except a range that starts on Sunday: `sun-sun` is one day
  if (spec.name === 'day_of_week' && idx === 0 && rangeStart !== null && rangeStart !== 0) return 7;
  return idx + (spec.namesBase ?? 0);
}

function parseField(text: string, spec: FieldSpec): ReadonlySet<number> | Issue {
  const values = new Set<number>();
  const bad = (key: string, extra: Issue['params'] = {}): Issue => ({
    key: `checks.cron.${key}`,
    params: { field: spec.name, value: text.slice(0, MAX_SHOWN), ...extra },
  });
  for (const part of text.split(',')) {
    const [rangeText, stepText, ...extra] = part.split('/');
    if (rangeText === undefined || rangeText === '' || extra.length > 0) return bad('bad_field');
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d{1,3}$/.test(stepText) || Number(stepText) < 1) return bad('bad_step');
      step = Number(stepText);
    }
    let from: number;
    let to: number;
    if (rangeText === '*') {
      from = spec.min;
      to = spec.name === 'day_of_week' ? 6 : spec.max; // `*` must not include the alias 7
    } else {
      const [a, b, ...more] = rangeText.split('-');
      if (a === undefined || more.length > 0) return bad('bad_field');
      const lo = parseValue(a, spec, null);
      if (lo === null) return bad('bad_field');
      from = lo;
      if (b !== undefined) {
        const hi = parseValue(b, spec, lo);
        if (hi === null) return bad('bad_field');
        to = hi;
      } else {
        to = stepText !== undefined ? spec.max : lo; // `5/15` means 5-max step 15
      }
      if (from < spec.min || from > spec.max || to < spec.min || to > spec.max) {
        return bad('out_of_range', { min: spec.min, max: spec.max });
      }
      if (from > to) return bad('bad_range');
    }
    for (let v = from; v <= to; v += step) values.add(v === 7 && spec.name === 'day_of_week' ? 0 : v);
  }
  return values;
}

function sorted(set: ReadonlySet<number>): number[] {
  return [...set].sort((a, b) => a - b);
}

export function parseCron(expression: string): CronParseResult {
  // runtime data from JSON: may be missing or of another type
  if (typeof expression !== 'string') return { ok: false, error: { key: 'checks.cron.not_a_string', params: {} } };
  if (expression.length > MAX_CRON_LENGTH) {
    return { ok: false, error: { key: 'checks.cron.too_long', params: { max: MAX_CRON_LENGTH } } };
  }
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || fields[0] === '') {
    return { ok: false, error: { key: 'checks.cron.fields_count', params: { expected: 5, got: fields[0] === '' ? 0 : fields.length } } };
  }
  const [mi, ho, dm, mo, dw] = fields as [string, string, string, string, string];
  const minutes = parseField(mi, SPECS.minute);
  if ('key' in minutes) return { ok: false, error: minutes };
  const hours = parseField(ho, SPECS.hour);
  if ('key' in hours) return { ok: false, error: hours };
  const dom = parseField(dm, SPECS.dom);
  if ('key' in dom) return { ok: false, error: dom };
  const months = parseField(mo, SPECS.month);
  if ('key' in months) return { ok: false, error: months };
  const dow = parseField(dw, SPECS.dow);
  if ('key' in dow) return { ok: false, error: dow };
  const minuteList = sorted(minutes);
  const hourList = sorted(hours);
  const timesOfDay: number[] = [];
  for (const h of hourList) for (const m of minuteList) timesOfDay.push(h * 60 + m);
  return {
    ok: true,
    schedule: {
      minutes: minuteList,
      hours: hourList,
      timesOfDay,
      daysOfMonth: dom,
      months,
      daysOfWeek: dow,
      domRestricted: !dm.startsWith('*'),
      dowRestricted: !dw.startsWith('*'),
    },
  };
}

// False for schedules that match no calendar day (`0 0 31 2 *`); such a check would never alert. A schedule may also never
// fire in its zone under its policy: firesInZone.
export function canEverFire(s: CronSchedule): boolean {
  if (s.domRestricted && s.dowRestricted) return s.months.size > 0; // either day field is enough
  const maxDays = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  for (const m of s.months) {
    const limit = maxDays[m - 1] ?? 0;
    for (const d of s.daysOfMonth) if (d <= limit) return true;
  }
  return false;
}

// ---- time zones (Intl only) ----

// What to do with local times that exist twice (clock goes back) or not at all (clock jumps forward).
// The policy belongs to a schedule, not to the installation, because no single value is right for every job: with overlap
// "first" a `*/5` job is blind for the whole repeated hour, with "both" a daily 01:30 job that runs once gets a false
// alert for the second 01:30. Open product question Q-35: there is no default, the caller passes the policy of the
// schedule; how it is chosen (stored with the check or derived from the cron text) is the owner's decision.
export interface DstPolicy {
  // first: a repeated wall time fires once, at its first occurrence;
  // both: it fires at both occurrences, so sub-daily schedules keep their rhythm
  readonly overlap: 'first' | 'both';
  // shift: the wall time moved by the length of the jump (02:30 becomes 03:30); gap_end: the first instant after
  // the gap (02:30 fires at 03:00); skip: the time does not fire that day
  readonly gap: 'shift' | 'gap_end' | 'skip';
}

export function isDstPolicy(value: unknown): value is DstPolicy {
  if (typeof value !== 'object' || value === null || !('overlap' in value) || !('gap' in value)) return false;
  const overlapOk = value.overlap === 'first' || value.overlap === 'both';
  return overlapOk && (value.gap === 'shift' || value.gap === 'gap_end' || value.gap === 'skip');
}

const DAY_MS = 86_400_000;
const MAX_CACHED_ZONES = 32;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  if (typeof timeZone !== 'string' || timeZone.length === 0 || timeZone.length > 64) {
    throw new RangeError('time zone must be a non-empty name');
  }
  // Intl names are case-insensitive: one cache entry per spelling would let callers fill the cache
  const key = timeZone.toLowerCase();
  let f = formatters.get(key);
  if (f === undefined) {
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
    if (formatters.size >= MAX_CACHED_ZONES) {
      const oldest = formatters.keys().next();
      if (!oldest.done) formatters.delete(oldest.value);
    }
    formatters.set(key, f);
  }
  return f;
}

// The name Intl resolves a zone to (the form to store), or null when it is not a zone.
export function canonicalTimeZone(timeZone: unknown): string | null {
  if (typeof timeZone !== 'string') return null;
  try {
    return formatterFor(timeZone).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export function isValidTimeZone(timeZone: unknown): boolean {
  return canonicalTimeZone(timeZone) !== null;
}

// Local wall clock of an instant, as if it were UTC.
function wallClock(timeZone: string, ms: number): number {
  const v: Record<string, number> = {};
  for (const p of formatterFor(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') v[p.type] = Number(p.value);
  }
  return Date.UTC(v['year'] ?? 0, (v['month'] ?? 1) - 1, v['day'] ?? 1, (v['hour'] ?? 0) % 24, v['minute'] ?? 0, v['second'] ?? 0);
}

function offsetAt(timeZone: string, ms: number): number {
  return wallClock(timeZone, ms) - Math.floor(ms / 1000) * 1000;
}

// The UTC offsets of a local day. `at` is the first instant with the offset `after`; on a day without a transition
// before === after and `at` is null. Offsets are within +-14 h, so two probes bracket every instant of the day.
interface LocalDay {
  readonly wall: number; // local midnight as if it were UTC
  readonly before: number;
  readonly after: number;
  readonly at: number | null;
}

const BEFORE_DAY_MS = 15 * 3_600_000;
const AFTER_DAY_MS = 39 * 3_600_000;

// Days of one zone for one search. A transition is searched for once (a binary search, ~18 Intl calls) and then reused:
// the windows of the neighbouring days contain the same instant, and the rules of a zone mostly repeat at the same local
// time every year, which two probes confirm. All fire times of the day are then plain arithmetic.
// Assumes at most one transition within one window (54 h).
function localDays(timeZone: string): (dayWall: number) => LocalDay {
  let known: number | null = null;
  return (wall) => {
    const lo = wall - BEFORE_DAY_MS;
    const hi = wall + AFTER_DAY_MS;
    const before = offsetAt(timeZone, lo);
    const after = offsetAt(timeZone, hi);
    if (before === after) return { wall, before, after, at: null };
    if (known === null || known <= lo || known > hi) {
      const guess: number | null = known === null ? null : wall + ((known + before) % DAY_MS) - before;
      const confirmed = guess !== null && offsetAt(timeZone, guess - 1000) === before && offsetAt(timeZone, guess) === after;
      known = confirmed ? guess : transitionInstant(timeZone, lo, hi, before);
    }
    return { wall, before, after, at: known };
  };
}

// The first instant in (lo, hi] with an offset other than `before` (second resolution).
function transitionInstant(timeZone: string, lo: number, hi: number, before: number): number {
  let low = lo;
  let high = hi;
  while (high - low > 1000) {
    const mid = low + Math.floor((high - low) / 2000) * 1000;
    if (offsetAt(timeZone, mid) === before) low = mid;
    else high = mid;
  }
  return high;
}

// All fire instants of one local time (minute of the day) under the policy: 0, 1 or 2 of them, ascending.
function firesAt(day: LocalDay, minute: number, dst: DstPolicy): number[] {
  const early = day.wall + minute * 60_000 - day.before;
  if (day.at === null) return [early];
  const late = day.wall + minute * 60_000 - day.after;
  const existsBefore = early < day.at;
  const existsAfter = late >= day.at;
  if (existsBefore) return existsAfter && dst.overlap === 'both' ? [early, late] : [early];
  if (existsAfter) return [late];
  if (dst.gap === 'skip') return [];
  return dst.gap === 'shift' ? [early] : [day.at];
}

function startOfLocalDay(timeZone: string, ms: number): number {
  return Math.floor(wallClock(timeZone, ms) / DAY_MS) * DAY_MS;
}

function dayMatches(s: CronSchedule, dayWall: number): boolean {
  const d = new Date(dayWall);
  const dom = s.daysOfMonth.has(d.getUTCDate());
  const dow = s.daysOfWeek.has(d.getUTCDay());
  return s.domRestricted && s.dowRestricted ? dom || dow : dom && dow;
}

// The longest wait for a calendar date is 40 years: 29 February on a given weekday, across a year like 2100 (every other
// date and weekday repeat within 12). A schedule with nothing in this horizon is treated as one that never fires.
const HORIZON_DAYS = 41 * 366;

// First matching local day at or after `dayWall` (jumping over whole months), or beyond `limit`.
function matchingDayForward(s: CronSchedule, dayWall: number, limit: number): number {
  let w = dayWall;
  while (w <= limit) {
    const d = new Date(w);
    if (!s.months.has(d.getUTCMonth() + 1)) w = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    else if (dayMatches(s, w)) return w;
    else w += DAY_MS;
  }
  return limit + 1;
}

function matchingDayBackward(s: CronSchedule, dayWall: number, limit: number): number {
  let w = dayWall;
  while (w >= limit) {
    const d = new Date(w);
    if (!s.months.has(d.getUTCMonth() + 1)) w = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - DAY_MS;
    else if (dayMatches(s, w)) return w;
    else w -= DAY_MS;
  }
  return limit - 1;
}

// Fires of neighbouring local days can interleave: a gap moves a fire past midnight (by at most a day, so one more day
// is enough), and a clock that goes back over midnight shows the end of a day again after the next one has begun.
const EXTRA_DAYS = 1;

function assertPolicy(dst: DstPolicy): void {
  if (!isDstPolicy(dst)) throw new RangeError('unknown DST policy');
}

// First fire strictly after `afterMs` (epoch ms), or null if the schedule never fires.
export function nextFire(schedule: CronSchedule, timeZone: string, afterMs: number, dst: DstPolicy): number | null {
  assertPolicy(dst);
  if (!canEverFire(schedule)) return null;
  const day0 = startOfLocalDay(timeZone, afterMs);
  const limit = day0 + HORIZON_DAYS * DAY_MS;
  const dayOf = localDays(timeZone);
  let best: number | null = null;
  let foundAt = 0;
  let w = day0 - DAY_MS;
  for (;;) {
    w = matchingDayForward(schedule, w, limit);
    if (w > limit || (best !== null && w > foundAt + EXTRA_DAYS * DAY_MS)) break;
    const day = dayOf(w);
    let cand: number | null = null;
    for (const m of schedule.timesOfDay) {
      for (const t of firesAt(day, m, dst)) if (t > afterMs && (cand === null || t < cand)) cand = t;
      if (cand !== null && day.at === null) break; // the fires of a day without a transition are ascending
    }
    if (cand !== null && (best === null || cand < best)) {
      if (best === null) foundAt = w;
      best = cand;
    }
    w += DAY_MS;
  }
  return best;
}

// Last fire at or before `atOrBeforeMs`, or null.
export function previousFire(schedule: CronSchedule, timeZone: string, atOrBeforeMs: number, dst: DstPolicy): number | null {
  assertPolicy(dst);
  if (!canEverFire(schedule)) return null;
  const day0 = startOfLocalDay(timeZone, atOrBeforeMs);
  const limit = day0 - HORIZON_DAYS * DAY_MS;
  const dayOf = localDays(timeZone);
  let best: number | null = null;
  let foundAt = 0;
  // from the next day: the clock may have gone back over midnight after that day had begun
  let w = day0 + DAY_MS;
  for (;;) {
    w = matchingDayBackward(schedule, w, limit);
    if (w < limit || (best !== null && w < foundAt - EXTRA_DAYS * DAY_MS)) break;
    const day = dayOf(w);
    let cand: number | null = null;
    for (const m of schedule.timesOfDay.toReversed()) {
      for (const t of firesAt(day, m, dst)) if (t <= atOrBeforeMs && (cand === null || t > cand)) cand = t;
      if (cand !== null && day.at === null) break;
    }
    if (cand !== null && (best === null || cand > best)) {
      if (best === null) foundAt = w;
      best = cand;
    }
    w -= DAY_MS;
  }
  return best;
}

// False when the schedule has no fire after `fromMs` in its zone under its policy: no calendar day matches, or every
// matching time falls into the gap under `skip` (`* 2 8-14 3 */7` in America/New_York).
export function firesInZone(schedule: CronSchedule, timeZone: string, fromMs: number, dst: DstPolicy): boolean {
  return nextFire(schedule, timeZone, fromMs, dst) !== null;
}
