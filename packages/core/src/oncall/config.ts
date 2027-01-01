import { OnCallError } from './errors.ts';
import { DAY, MINUTE, isIntIn, isValidTimeZone, parseClock, parseDate, isoWeekdayOfDay } from './time.ts';
import type { Layer, LayerKind, Override, Restriction, Schedule, ScheduleRules, Severity, Vacation } from './types.ts';

// Limits. The spec gives none; they keep every computation finite. The owner may change each of them (all are in LIMITS).
/** Longest range of one timeline, calendar, next-shift or swap request. */
export const MAX_RANGE_MS = 731 * DAY;
/** Last usable instant: the end of the year 9999. The first one is 0 (1970). */
export const MAX_INSTANT = Date.UTC(10_000, 0, 1) - 1;
export const MAX_ROTATION_DAYS = 366;
/** Layer offset, in either direction. */
export const MAX_OFFSET_DAYS = 366;
export const MAX_MEMBERS = 100;
export const MAX_RESTRICTIONS = 10;
export const MAX_OVERRIDES = 2000;
export const MAX_VACATIONS = 10_000;
export const MAX_LEVELS = 20;
export const MAX_TARGETS_PER_LEVEL = 20;
export const MAX_REPEAT_TIMES = 20;
export const MIN_DELAY_MIN = 1;
export const MAX_DELAY_MIN = 1440;
export const MAX_REPEAT_PAUSE_MIN = 1440;
/** Q-19 (owner, 2026-12-03): the pause before a repeat cycle is set per policy, 0..MAX_REPEAT_PAUSE_MIN, and a new policy gets 15.
 * The default of a new policy (contracts, storage); the engine itself never assumes it: `PlanOptions.repeatPauseMin` is required. */
export const DEFAULT_REPEAT_PAUSE_MIN = 15;
export const MAX_SNOOZE_MIN = 1440;
/** Company admins paged when nobody is on call (Q-40, `onNobody: 'notify_admins'`): as many as `notify_members` may page. */
export const MAX_ADMINS = 2 * MAX_MEMBERS;
/** Longest id kept in the policy copy of an incident; ids are [A-Za-z0-9_-] only (uuids are 36).
 * API contracts (zod) that carry these ids (policy, schedule, user ids in targets) must stay in that alphabet and length. */
export const MAX_SNAPSHOT_ID_LENGTH = 64;
/** Bytes of the policy copy as `jsonb::text` (UTF-8): enforced when the copy is made, mirrored by the CHECK of the column (T-023: `octet_length(col::text) <= 65536`). */
export const MAX_SNAPSHOT_JSON_BYTES = 65_536;
/** Shift reminders: the spec's lead is 24 h. */
export const MIN_REMINDER_LEAD_MS = MINUTE;
export const MAX_REMINDER_LEAD_MS = 30 * DAY;
/** How many paths of ignored entries a warning lists. */
export const MAX_REPORTED_PATHS = 20;

/** Every limit in one place, for the owner. */
export const LIMITS = {
  MAX_RANGE_MS,
  MAX_INSTANT,
  MAX_ROTATION_DAYS,
  MAX_OFFSET_DAYS,
  MAX_MEMBERS,
  MAX_RESTRICTIONS,
  MAX_OVERRIDES,
  MAX_VACATIONS,
  MAX_LEVELS,
  MAX_TARGETS_PER_LEVEL,
  MAX_REPEAT_TIMES,
  MIN_DELAY_MIN,
  MAX_DELAY_MIN,
  MAX_REPEAT_PAUSE_MIN,
  MAX_SNOOZE_MIN,
  MAX_ADMINS,
  MAX_SNAPSHOT_ID_LENGTH,
  MAX_SNAPSHOT_JSON_BYTES,
  MIN_REMINDER_LEAD_MS,
  MAX_REMINDER_LEAD_MS,
  MAX_REPORTED_PATHS,
} as const;

export function isInstant(x: unknown): x is number {
  return isIntIn(x, 0, MAX_INSTANT);
}

export function assertInstant(x: unknown, field: string): void {
  if (!isInstant(x)) throw new OnCallError('bad_instant', field);
}

/** Ranges are bounded so that no call can be asked to produce an unbounded list. A longer range is a caller bug. */
export function assertRange(from: number, to: number): void {
  assertInstant(from, 'from');
  assertInstant(to, 'to');
  if (to - from > MAX_RANGE_MS) throw new OnCallError('range_too_long', 'to');
}

export function isId(x: unknown): x is string {
  return typeof x === 'string' && x !== '';
}

function isList(x: unknown): boolean {
  return Array.isArray(x);
}

/** Data from outside may lack a list; validation reports it, the engine treats it as empty. */
export function list<T>(x: readonly T[] | undefined): readonly T[] {
  return x !== undefined && isList(x) ? x : [];
}

export function isLayerKind(x: unknown): x is LayerKind {
  return x === 'primary' || x === 'secondary';
}

export function isSeverity(x: unknown): x is Severity {
  return x === 'warning' || x === 'critical';
}

export function isSpan(x: { readonly startsAt: number; readonly endsAt: number }): boolean {
  return isInstant(x.startsAt) && isInstant(x.endsAt) && x.endsAt > x.startsAt;
}

/** The engine uses only such overrides; validation reports the others and `ignoredEntries` lists them at run time. */
export function usableOverride(o: Override): boolean {
  return isId(o.id) && isId(o.userId) && (o.kind === 'manual' || o.kind === 'swap') && isInstant(o.createdAt) && isSpan(o);
}

/** A vacation of zero length is no vacation, everywhere. */
export function usableVacation(v: Vacation): boolean {
  return isId(v.userId) && isSpan(v);
}

/** Restrictions come from a JSON column, so an element may be anything. */
export function usableRestriction(r: Restriction | null): boolean {
  if (r === null || typeof r !== 'object') return false;
  const from = parseClock(r.from);
  const to = parseClock(r.to, true);
  return r.type === 'critical_only' && from !== null && to !== null && from !== to;
}

export function validRotationDays(l: Layer): boolean {
  return isIntIn(l.rotationDays, 1, MAX_ROTATION_DAYS);
}

export function validOffsetDays(l: Layer): boolean {
  return isIntIn(l.offsetDays, -MAX_OFFSET_DAYS, MAX_OFFSET_DAYS);
}

/** The engine computes only such layers; any other one is an explicit nobody (invalid_layer). */
export function usableLayer(l: Layer): boolean {
  const members = list(l.members);
  return members.length > 0 && members.length <= MAX_MEMBERS && members.every(isId) && validRotationDays(l) && validOffsetDays(l);
}

/**
 * Paths of overrides, vacations and restrictions the engine skips because they are malformed (at most MAX_REPORTED_PATHS).
 * Skipping always errs towards paging somebody; the report is there so that it is never silent.
 */
export function ignoredEntries(s: Schedule): string[] {
  const out: string[] = [];
  const add = (path: string): void => {
    if (out.length < MAX_REPORTED_PATHS) out.push(path);
  };
  list(s.overrides).forEach((o, i) => {
    if (!usableOverride(o)) add(`overrides[${i}]`);
  });
  list(s.vacations).forEach((v, i) => {
    if (!usableVacation(v)) add(`vacations[${i}]`);
  });
  list(s.layers).forEach((l, i) => {
    list(l.restrictions).forEach((r, j) => {
      if (j >= MAX_RESTRICTIONS || !usableRestriction(r)) add(`layers[${i}].restrictions[${j}]`);
    });
  });
  return out;
}

/** Missing and unknown rule values are problems: there is no default. */
function rulesProblems(rules: Partial<ScheduleRules> | null | undefined): { path: string; code: string }[] {
  const out: { path: string; code: string }[] = [];
  const same = rules?.samePersonBothLayers;
  if (same !== 'allow' && same !== 'forbid') out.push({ path: 'rules.samePersonBothLayers', code: 'bad_rule' });
  return out;
}

/**
 * Problems of the schedule-level fields that make the rotation impossible to compute.
 * The engine answers "nobody (invalid_schedule)" for those instead of guessing.
 */
export function scheduleConfigProblems(s: Schedule): { path: string; code: string }[] {
  const out = rulesProblems(s.rules);
  for (const key of ['layers', 'overrides', 'vacations'] as const) {
    if (!isList(s[key])) out.push({ path: key, code: 'not_a_list' });
  }
  if (!isValidTimeZone(s.timezone)) out.push({ path: 'timezone', code: 'bad_timezone' });
  const dowOk = isIntIn(s.handoffDow, 1, 7);
  if (!dowOk) out.push({ path: 'handoffDow', code: 'bad_handoff_day' });
  if (parseClock(s.handoffTime) === null) out.push({ path: 'handoffTime', code: 'bad_handoff_time' });
  const anchor = parseDate(s.anchorDate);
  if (anchor === null) out.push({ path: 'anchorDate', code: 'bad_anchor_date' });
  else if (dowOk && isoWeekdayOfDay(anchor) !== s.handoffDow) out.push({ path: 'anchorDate', code: 'anchor_dow_mismatch' });
  return out;
}
