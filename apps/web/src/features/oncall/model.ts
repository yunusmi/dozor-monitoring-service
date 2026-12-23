// R1 view model: everything about WHO is on call and WHEN comes from @dozor/core/oncall (rotation maths, overrides, vacations,
// the same-person rule). This file only (a) builds the core Schedule from what the source gave, (b) lays the result out on a grid
// of 14 LOCAL days of a chosen zone (a day is 23 or 25 hours on a DST change; positions follow the real day edges),
// and (c) answers "may this override / this new order be saved" with the core rules before anything is sent.
import {
  DAY,
  HOUR,
  MAX_OVERRIDES,
  MAX_RANGE_MS,
  effectiveTimeline,
  finalTimeline,
  layerTimeline,
  localToUtc,
  overrideTimeline,
  sameInBothLayers,
  scheduleConfigProblems,
} from '@dozor/core/oncall';
import type { LayerKind, NobodyReason, Override, Schedule, Vacation } from '@dozor/core/oncall';
import type { LayerSettingsInput, OverrideRow, ScheduleRow, ServerSegment, VacationRow } from './source';

export const DAYS_SHOWN = 14;

/** Q-40 (answered): one person is never primary and reserve at the same moment. */
export const RULES = { samePersonBothLayers: 'forbid' } as const;

const mod = (a: number, n: number): number => ((a % n) + n) % n;

/** Local calendar day of an instant in a zone, as days since 1970-01-01. */
export function localDay(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(ms);
  const n = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return Date.UTC(n('year'), n('month') - 1, n('day')) / DAY;
}

/** ISO weekday of a day number, 1 = Monday .. 7 = Sunday. */
export const isoWeekday = (day: number): number => mod(day + 3, 7) + 1;

/** The Monday on or before the local day of `ms`. */
export function weekStart(ms: number, timeZone: string): number {
  const today = localDay(ms, timeZone);
  return today - (isoWeekday(today) - 1);
}

/** 14 local days of one zone: `bounds[i]` is the instant of local midnight of day `firstDay + i`; `bounds[14]` ends the window. */
export interface Grid {
  readonly timeZone: string;
  readonly firstDay: number;
  readonly bounds: readonly number[];
}

export function makeGrid(timeZone: string, firstDay: number): Grid {
  const bounds: number[] = [];
  for (let i = 0; i <= DAYS_SHOWN; i++) {
    const edge = localToUtc(firstDay + i, 0, timeZone);
    // a zone whose midnight does not exist must still give a non-decreasing edge; never let a column go backwards
    bounds.push(Math.max(edge, bounds[i - 1] ?? edge));
  }
  return { timeZone, firstDay, bounds };
}

export const gridFrom = (g: Grid): number => g.bounds[0] ?? 0;
export const gridTo = (g: Grid): number => g.bounds[DAYS_SHOWN] ?? 0;

/** Where an instant is on the grid, in days (0..14); inside a day it is proportional to the real length of that day. */
export function positionOf(g: Grid, t: number): number {
  if (t <= gridFrom(g)) return 0;
  if (t >= gridTo(g)) return DAYS_SHOWN;
  for (let i = 0; i < DAYS_SHOWN; i++) {
    const a = g.bounds[i] ?? 0;
    const b = g.bounds[i + 1] ?? a;
    if (t >= a && t < b) return i + (b > a ? (t - a) / (b - a) : 0);
  }
  return DAYS_SHOWN;
}

/** Length of grid day `i` in hours (23 / 25 on a DST change). */
export const dayHours = (g: Grid, i: number): number => ((g.bounds[i + 1] ?? 0) - (g.bounds[i] ?? 0)) / HOUR;

/** A change of one layer the screen is about to send: a new order (`members`) or new settings (T-387). */
export interface LayerPatch {
  readonly kind: LayerKind;
  readonly members?: readonly string[];
  readonly settings?: LayerSettingsInput;
}

export function toCoreSchedule(row: ScheduleRow, overrides: readonly OverrideRow[], vacations: readonly VacationRow[], patch?: LayerPatch): Schedule {
  return {
    id: row.id,
    timezone: row.timezone,
    handoffDow: row.handoffDow,
    handoffTime: row.handoffTime,
    anchorDate: row.anchorDate,
    rules: RULES,
    layers: row.layers.map((l) => {
      const p = patch !== undefined && patch.kind === l.kind ? patch : undefined;
      const s = p?.settings;
      const restrictions = s === undefined ? l.restrictions : s.restrictions.length === 0 ? undefined : s.restrictions;
      return {
        kind: l.kind,
        rotationDays: s?.rotationDays ?? l.rotationDays,
        members: p?.members ?? l.members,
        offsetDays: s?.offsetDays ?? l.offsetDays,
        ...(restrictions === undefined ? {} : { restrictions }),
      };
    }),
    overrides: overrides.map<Override>((o) => ({ id: o.id, kind: o.kind, createdAt: o.createdAt, userId: o.userId, startsAt: o.startsAt, endsAt: o.endsAt, ...(o.createdBy === undefined ? {} : { createdBy: o.createdBy }) })),
    vacations: vacations.map<Vacation>((v) => ({ userId: v.userId, startsAt: v.startsAt, endsAt: v.endsAt })),
  };
}

export interface Block {
  readonly key: string;
  readonly start: number;
  readonly end: number;
  readonly userId: string | null;
  readonly nobody: NobodyReason | undefined;
  /** Percent of the whole row. */
  readonly left: number;
  readonly width: number;
}

export interface Rows {
  readonly primary: readonly Block[];
  /** Null when the schedule has no reserve layer. */
  readonly reserve: readonly Block[] | null;
  readonly overrides: readonly Block[];
  readonly final: readonly Block[];
}

type Piece = { readonly start: number; readonly end: number; readonly userId: string | null; readonly nobody?: NobodyReason | undefined };

/** Pieces clipped to [from, to), gapless neighbours of the same person merged. */
function clipped(pieces: readonly ServerSegment[], from: number, to: number): Piece[] {
  const out: Piece[] = [];
  for (const p of [...pieces].sort((a, b) => a.start - b.start)) {
    const start = Math.max(p.start, from);
    const end = Math.min(p.end, to);
    if (end <= start || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    const last = out[out.length - 1];
    if (last && last.end === start && last.userId === p.userId && last.nobody === p.nobody) out[out.length - 1] = { ...last, end };
    else out.push({ start, end, userId: p.userId, nobody: p.nobody });
  }
  return out;
}

function blocks(g: Grid, row: string, segments: readonly Piece[]): Block[] {
  return segments.map((s, i) => {
    const a = (positionOf(g, s.start) / DAYS_SHOWN) * 100;
    const b = (positionOf(g, s.end) / DAYS_SHOWN) * 100;
    return { key: `${row}:${String(i)}:${String(s.start)}`, start: s.start, end: s.end, userId: s.userId, nobody: s.nobody, left: a, width: Math.max(b - a, 0) };
  });
}

/**
 * Rows of R1 over the grid. Throws OnCallError only for a window the engine refuses; the caller checks `problemsOf` first.
 * With `server` (HTTP source: vacations unknown to the client) the Result and Reserve rows are the server's resolved segments;
 * only the planned Primary row and the Overrides row are computed here.
 */
export function computeRows(schedule: Schedule, g: Grid, server?: { readonly primary: readonly ServerSegment[]; readonly reserve: readonly ServerSegment[] | null }): Rows {
  const from = gridFrom(g);
  const to = gridTo(g);
  const hasReserve = schedule.layers.some((l) => l.kind === 'secondary');
  const reserve = server === undefined ? (hasReserve ? blocks(g, 'reserve', effectiveTimeline(schedule, 'secondary', from, to)) : null) : server.reserve === null ? null : blocks(g, 'reserve', clipped(server.reserve, from, to));
  return {
    primary: blocks(g, 'primary', layerTimeline(schedule, 'primary', from, to)),
    reserve,
    overrides: blocks(g, 'overrides', overrideTimeline(schedule, from, to)),
    final: blocks(g, 'final', server === undefined ? finalTimeline(schedule, from, to) : clipped(server.primary, from, to)),
  };
}

/** The whole shift a block belongs to (the block may be cut by the grid edges): [start, end) of the person's uninterrupted time. */
export function shiftSpan(schedule: Schedule, block: { readonly start: number; readonly end: number; readonly userId: string | null }): { readonly start: number; readonly end: number } {
  const SPAN = 60 * DAY;
  try {
    const segs = finalTimeline(schedule, Math.max(0, block.start - SPAN), block.end + SPAN);
    const found = segs.find((s) => s.start <= block.start && block.start < s.end && s.userId === block.userId);
    return found === undefined ? { start: block.start, end: block.end } : { start: found.start, end: found.end };
  } catch {
    return { start: block.start, end: block.end };
  }
}

/** The next full hour of the local clock of a zone (zones with :30 / :45 offsets included). */
export function nextLocalHour(ms: number, timeZone: string): number {
  const minutes = Number(zonedParts(ms, timeZone).time.slice(3, 5));
  const floored = Math.floor(ms / 60_000) * 60_000 - minutes * 60_000;
  return floored + HOUR;
}

/** Codes of core `scheduleConfigProblems`; non-empty means the schedule cannot be computed (show a message, not a grid). */
export function problemsOf(schedule: Schedule): readonly string[] {
  return scheduleConfigProblems(schedule).map((p) => p.code);
}

// ---- who is on call now / next -------------------------------------------------------------------------------------------------

/** The block of `row` that holds instant `t`, if any. */
export const blockAt = (row: readonly Block[], t: number): Block | undefined => row.find((b) => b.start <= t && t < b.end);

// ---- an override ---------------------------------------------------------------------------------------------------------------

export interface OverrideDraft {
  readonly userId: string;
  readonly startsAt: number;
  readonly endsAt: number;
}

export type OverrideProblem = 'person' | 'range' | 'past' | 'tooLong' | 'tooMany' | 'invalidSchedule' | 'onVacation' | 'noEffect' | 'samePerson';

export type OverrideCheck = { readonly ok: true; readonly replaces: number } | { readonly ok: false; readonly problem: OverrideProblem };

/**
 * May this override be saved? The same rules the server applies (core): the schedule must be computable, the person must not be on
 * vacation, the override must change who is on call, and (Q-40) it must not put one person on both layers at once.
 * A newer override wins over an older one (Q-44), so overlapping existing ones are not a problem; `replaces` counts them.
 * With `complete = false` (HTTP: the list of overrides and the vacations are unknown) the too-many check is skipped and `replaces` is 0;
 * the vacation, no-effect and same-person checks then only see what the screen knows, and the server decides.
 */
export function checkOverride(schedule: Schedule, draft: OverrideDraft | null, now: number, knownPeople: ReadonlySet<string>, complete = true): OverrideCheck {
  if (draft === null || draft.userId === '' || !knownPeople.has(draft.userId)) return { ok: false, problem: 'person' };
  if (!Number.isSafeInteger(draft.startsAt) || !Number.isSafeInteger(draft.endsAt) || draft.endsAt <= draft.startsAt) return { ok: false, problem: 'range' };
  if (draft.endsAt <= now) return { ok: false, problem: 'past' };
  if (draft.endsAt - draft.startsAt > MAX_RANGE_MS) return { ok: false, problem: 'tooLong' };
  if (complete && schedule.overrides.length >= MAX_OVERRIDES) return { ok: false, problem: 'tooMany' };
  if (scheduleConfigProblems(schedule).length > 0) return { ok: false, problem: 'invalidSchedule' };
  if (schedule.vacations.some((v) => v.userId === draft.userId && v.startsAt < draft.endsAt && draft.startsAt < v.endsAt)) return { ok: false, problem: 'onVacation' };
  const candidate: Override = { id: 'draft', kind: 'manual', createdAt: Math.max(now, ...schedule.overrides.map((o) => o.createdAt + 1)), userId: draft.userId, startsAt: draft.startsAt, endsAt: draft.endsAt };
  const after: Schedule = { ...schedule, overrides: [...schedule.overrides, candidate] };
  if (finalTimeline(schedule, draft.startsAt, draft.endsAt).every((s) => s.userId === draft.userId)) return { ok: false, problem: 'noEffect' };
  if (sameInBothLayers(after, draft.startsAt, draft.endsAt).length > 0) return { ok: false, problem: 'samePerson' };
  const replaces = !complete ? 0 : schedule.overrides.filter((o) => o.startsAt < draft.endsAt && draft.startsAt < o.endsAt).length;
  return { ok: true, replaces };
}

/** Wall-clock date ("YYYY-MM-DD") and time ("HH:MM") of a zone to an instant; null when malformed. A time that does not exist (DST gap) moves forward. */
export function zonedInstant(date: string, time: string, timeZone: string): number | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!d || !t) return null;
  const [y, mo, da] = [Number(d[1]), Number(d[2]), Number(d[3])];
  const [h, mi] = [Number(t[1]), Number(t[2])];
  if (y < 1970 || h > 23 || mi > 59) return null;
  const ms = Date.UTC(y, mo - 1, da);
  if (new Date(ms).getUTCMonth() !== mo - 1 || new Date(ms).getUTCDate() !== da) return null;
  try {
    return localToUtc(ms / DAY, (h * 60 + mi) * 60_000, timeZone);
  } catch {
    return null;
  }
}

/** The inverse, for filling the form: date and time of an instant on the wall clock of a zone. */
export function zonedParts(ms: number, timeZone: string): { readonly date: string; readonly time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(ms);
  const p = (type: string): string => parts.find((x) => x.type === type)?.value ?? '00';
  return { date: `${p('year')}-${p('month')}-${p('day')}`, time: `${p('hour')}:${p('minute')}` };
}

// ---- a new rotation order ------------------------------------------------------------------------------------------------------

/** How far ahead a new order is checked for the same-person rule (several rotations of any layer). */
export const ORDER_CHECK_DAYS = 120;

/** Would this change of a layer put one person on both layers at once (Q-40)? Checked ahead of `now`, as the server checks it. */
export function patchProblem(row: ScheduleRow, overrides: readonly OverrideRow[], vacations: readonly VacationRow[], patch: LayerPatch, now: number): 'samePerson' | 'invalidSchedule' | null {
  const draft = toCoreSchedule(row, overrides, vacations, patch);
  if (scheduleConfigProblems(draft).length > 0) return 'invalidSchedule';
  return sameInBothLayers(draft, now, now + ORDER_CHECK_DAYS * DAY).length > 0 ? 'samePerson' : null;
}

/** Would this order of a layer put one person on both layers at once (Q-40)? Checked ahead of `now`. */
export function orderProblem(row: ScheduleRow, overrides: readonly OverrideRow[], vacations: readonly VacationRow[], kind: LayerKind, members: readonly string[], now: number): 'samePerson' | 'invalidSchedule' | null {
  return patchProblem(row, overrides, vacations, { kind, members }, now);
}

/** Moves one item; out-of-range indexes leave the list as it was. */
export function move<T>(list: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return [...list];
  const next = [...list];
  const [item] = next.splice(from, 1);
  if (item !== undefined) next.splice(to, 0, item);
  return next;
}

/** Two letters for an avatar: first letters of the first two words, upper case. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => w !== '');
  return (words.length === 1 ? Array.from(words[0] ?? '').slice(0, 2) : words.slice(0, 2).map((w) => Array.from(w)[0] ?? '')).join('').toUpperCase();
}
