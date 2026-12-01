import type { Issue } from './types.ts';

// 5-field cron (minute hour day-of-month month day-of-week): lists, ranges, steps, month and weekday names.
export interface CronSchedule {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>; // 0..6, Sunday = 0
  // Vixie rule: when both day fields are restricted a day matches if either matches.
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

const SPECS = {
  minute: { name: 'minute', min: 0, max: 59 },
  hour: { name: 'hour', min: 0, max: 23 },
  dom: { name: 'day_of_month', min: 1, max: 31 },
  month: { name: 'month', min: 1, max: 12, names: MONTH_NAMES, namesBase: 1 },
  dow: { name: 'day_of_week', min: 0, max: 7, names: DOW_NAMES, namesBase: 0 },
} as const satisfies Record<string, FieldSpec>;

function fail(key: string, params: Issue['params']): { ok: false; error: Issue } {
  return { ok: false, error: { key: `checks.cron.${key}`, params } };
}

function parseValue(text: string, spec: FieldSpec): number | null {
  if (/^\d{1,3}$/.test(text)) return Number(text);
  const idx = spec.names?.indexOf(text.toLowerCase()) ?? -1;
  return idx >= 0 ? idx + (spec.namesBase ?? 0) : null;
}

function parseField(text: string, spec: FieldSpec): ReadonlySet<number> | Issue {
  const values = new Set<number>();
  const bad = (key: string, extra: Issue['params'] = {}): Issue => ({
    key: `checks.cron.${key}`,
    params: { field: spec.name, value: text, ...extra },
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
      to = spec.max;
      if (spec.name === 'day_of_week') to = 6; // `*` must not include the alias 7
    } else {
      const [a, b, ...more] = rangeText.split('-');
      if (a === undefined || more.length > 0) return bad('bad_field');
      const lo = parseValue(a, spec);
      if (lo === null) return bad('bad_field');
      from = lo;
      if (b !== undefined) {
        const hi = parseValue(b, spec);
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
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || fields[0] === '') return fail('fields_count', { expected: 5, got: fields[0] === '' ? 0 : fields.length });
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
  return {
    ok: true,
    schedule: {
      minutes: sorted(minutes),
      hours: sorted(hours),
      daysOfMonth: dom,
      months,
      daysOfWeek: dow,
      domRestricted: !dm.startsWith('*'),
      dowRestricted: !dw.startsWith('*'),
    },
  };
}

// ---- time zones (Intl only) ----

const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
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
    formatters.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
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

// Overlap (clock goes back): the first occurrence. Gap (clock jumps forward): the same wall time shifted
// by the jump, i.e. the first instant after the gap, so a job at 02:30 still fires on the spring-forward day.
function resolveLocal(timeZone: string, wallMs: number): number {
  const before = offsetAt(timeZone, wallMs - DAY_MS);
  const after = offsetAt(timeZone, wallMs + DAY_MS);
  let best: number | null = null;
  for (const o of before === after ? [before] : [before, after]) {
    const t = wallMs - o;
    if (offsetAt(timeZone, t) === o && (best === null || t < best)) best = t;
  }
  return best ?? wallMs - before;
}

function dayMatches(s: CronSchedule, dayStartWall: number): boolean {
  const d = new Date(dayStartWall);
  if (!s.months.has(d.getUTCMonth() + 1)) return false;
  const dom = s.daysOfMonth.has(d.getUTCDate());
  const dow = s.daysOfWeek.has(d.getUTCDay());
  return s.domRestricted && s.dowRestricted ? dom || dow : dom && dow;
}

function instantsOfDay(s: CronSchedule, timeZone: string, dayStartWall: number): number[] {
  const out: number[] = [];
  for (const h of s.hours) {
    for (const m of s.minutes) out.push(resolveLocal(timeZone, dayStartWall + (h * 60 + m) * 60_000));
  }
  return out;
}

// 9 years: covers Feb 29 across the non-leap century year; an impossible date (31 Feb) ends in null.
const MAX_DAYS = 366 * 9;

function startOfLocalDay(timeZone: string, ms: number): number {
  return Math.floor(wallClock(timeZone, ms) / DAY_MS) * DAY_MS;
}

// First fire strictly after `afterMs` (epoch ms), or null if the schedule never fires.
export function nextFire(schedule: CronSchedule, timeZone: string, afterMs: number): number | null {
  const day0 = startOfLocalDay(timeZone, afterMs);
  for (let i = 0; i < MAX_DAYS; i++) {
    const day = day0 + i * DAY_MS;
    if (!dayMatches(schedule, day)) continue;
    let best: number | null = null;
    for (const t of instantsOfDay(schedule, timeZone, day)) {
      if (t > afterMs && (best === null || t < best)) best = t;
    }
    if (best !== null) return best;
  }
  return null;
}

// Last fire at or before `atOrBeforeMs`, or null.
export function previousFire(schedule: CronSchedule, timeZone: string, atOrBeforeMs: number): number | null {
  const day0 = startOfLocalDay(timeZone, atOrBeforeMs);
  for (let i = 0; i < MAX_DAYS; i++) {
    const day = day0 - i * DAY_MS;
    if (!dayMatches(schedule, day)) continue;
    let best: number | null = null;
    for (const t of instantsOfDay(schedule, timeZone, day)) {
      if (t <= atOrBeforeMs && (best === null || t > best)) best = t;
    }
    if (best !== null) return best;
  }
  return null;
}
