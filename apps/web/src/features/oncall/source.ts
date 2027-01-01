import { toClient } from '@dozor/contracts/common';
import { Override as OverrideContract, Schedule as ScheduleContract, Timeline } from '@dozor/contracts/oncall';
import { Member } from '@dozor/contracts/orgs';
import type { LayerKind, NobodyReason, Restriction } from '@dozor/core/oncall';
import type { useApi } from '../../app/public';
import { MAX_LISTED_OVERRIDES, MAX_RESTRICTIONS, OverrideItem, Vacation, MAX_LISTED_VACATIONS, MAX_CALENDAR_VACATIONS } from './contract';

/**
 * API of R1 = `packages/contracts/src/oncall` (GET and POST /schedules, GET /schedules/{id}/timeline, GET, POST and DELETE
 * /schedules/{id}/overrides, PATCH /schedules/{id}/layers/{kind}, GET /schedules/{id}/vacations) and `orgs` (GET /orgs/{org}/members);
 * paths are relative to the api base.
 *  - `PATCH /schedules/{id}/layers/{kind}` (LayerMembersRequest) {members: uuid[] (1..100, a person may repeat), expected_members} ->
 *    200 Schedule. schedules.manage, engineer and above without an environment limit. `expected_members` is the version of the order
 *    (T-367): the layer's members exactly as this screen last read them; this client always sends it. Refusals: 409 `conflict` (`field`
 *    `body.expected_members`: somebody saved another order meanwhile, nothing written; checked first), 400 `validation_failed` (`field`
 *    `body.members[i]`: a person who is not a member of the company and was not in the layer before), 409 `invalid_state` (`field`
 *    `body.members`: Q-40, one person on both layers within the next 120 days), 404 `not_found` (the schedule, or `field` `params.kind`:
 *    the layer), 403. See `reorderFailureKey`.
 *  - `PUT /schedules/{id}/layers/{kind}/settings` (LayerSettingsRequest, T-387) {rotation_days, offset_days, restrictions, expected} ->
 *    200 Schedule; the same rights as a new order. `expected` is the version: the three settings exactly as this screen last read them
 *    (`restrictions` = the layer's `restriction_list`). Refusals: 409 `conflict` (`field` `body.expected`: somebody changed them
 *    meanwhile, nothing written; checked first), 400 `validation_failed` (`field` `body.rotation_days`, `body.offset_days`,
 *    `body.restrictions[j]`: a value core cannot use), 409 `invalid_state` (Q-40 within the next 120 days, more than 2000 overrides
 *    there, or a schedule core cannot compute), 404 `not_found`, 403. See `settingsFailure` (layerSettings.ts).
 *  - `PATCH /schedules/{id}` (ScheduleUpdateRequest, T-429) {handoff_dow, handoff_time, expected} -> 200 Schedule; the same rights.
 *    The handoff day and time of the whole schedule, from the next handover after now (owner answers Q-139, Q-142): the server moves
 *    `anchor_date` and turns each layer's `members` so that the person on call now stays on; past shifts redraw. `expected` is the
 *    version (the day and time as read). Refusals: 409 `conflict` (`field` `body.expected`, checked first), 409 `invalid_state` (Q-40
 *    within the next 120 days, more than 2000 overrides there, or a schedule core cannot compute), 400, 404, 403. See `handoffFailure`
 *    (handoff.ts). This client does not pre-check Q-40 for it: the plan of the new rotation is the server's.
 *  - `GET /schedules/{id}/vacations?from=&to=` -> [{user_id, starts_at, ends_at, reason}] (vacation or left_company).
 *    Only the company calendar at GET /vacations returns the original unclipped intervals and editable ids.
 *  - `GET /schedules/{id}/overrides?from=&to=` -> OverrideItem[] (at most 2000, winning order): the list of overrides of the shown days,
 *    the only place that knows their ids. `DELETE /schedules/{id}/overrides/{override_id}` (T-367, engineer and above without an
 *    environment limit, as creating one) -> 204. Refusals: 404 `not_found` (gone, also deleted by somebody else), 409 `invalid_state`
 *    (`field` `params.override_id`: it has ended, Q-40 without it, or more than 2000 overrides in its range). See `deleteOutcomeOf` (Overrides.tsx).
 * ASSUMPTIONS and GAPS, one place to change:
 *  - The screen computes the planned rows itself with @dozor/core/oncall (rotation, overrides, vacations). The HTTP window returns
 *    `server`: the resolved segments of the timeline endpoint (overrides, vacations and the same-person rule already applied by the
 *    server; a vacation cover has `source: "layer"`). The screen draws the Result row, the Reserve row and "who is on call now" FROM
 *    THOSE, never from its own recomputation. Its own computation (core) serves the planned "Primary" row, the fake source, and the
 *    checks of the override dialog / new order; those get the vacations of `GET .../vacations`, but the overrides of an HTTP window
 *    are rebuilt from override segments of the primary layer (newer wins already - Q-44), so `complete` stays false and the server
 *    decides on save.
 *  - A vacation reason this client does not know (a newer server) is shown as `other`; the row still counts as a vacation.
 *  - Deleting an override is not in the mockup; the list of overrides with its Delete action is this client's own (T-367).
 *  - A restriction of a layer is a free-form record in the contract; only {type:"critical_only", from, to} is understood. The layer's
 *    `restriction_list` (every restriction the engine applies, T-261) is read when the answer has it, else the one `restrictions` record.
 *    A layer with a restriction this client cannot read is marked `restrictionsUnread`: its settings are not editable here.
 *  - Schedule rules: Q-40 says one person is never primary and reserve at the same time; the screen applies that rule.
 */
export interface LayerRow {
  readonly kind: LayerKind;
  readonly rotationDays: number;
  /** In rotation order, user ids. */
  readonly members: readonly string[];
  readonly offsetDays: number;
  /** Every restriction the engine applies, in stored order; absent for none. */
  readonly restrictions?: readonly Restriction[];
  /**
   * The answer has a restriction this client cannot read (a type of a newer server, or more than MAX_RESTRICTIONS): `restrictions`
   * lacks it, so they are not the stored version and the settings of the layer cannot be changed from this client.
   */
  readonly restrictionsUnread?: true;
}

/** The settings of one layer (`PUT .../layers/{kind}/settings`, T-387); also their version, as read. */
export interface LayerSettingsInput {
  readonly rotationDays: number;
  readonly offsetDays: number;
  /** Empty: none. */
  readonly restrictions: readonly Restriction[];
}

/** The settings of a layer as this screen read them: the version of a change of them. */
export const settingsOf = (l: LayerRow): LayerSettingsInput => ({ rotationDays: l.rotationDays, offsetDays: l.offsetDays, restrictions: l.restrictions ?? [] });

const restrictionsBody = (list: readonly Restriction[]) => list.map((r) => ({ type: r.type, from: r.from, to: r.to }));

/** The body of `PUT .../layers/{kind}/settings` as the contract has it (snake_case); no restriction is sent as null. */
export function layerSettingsBody(next: LayerSettingsInput, expected: LayerSettingsInput): Record<string, unknown> {
  return {
    rotation_days: next.rotationDays,
    offset_days: next.offsetDays,
    restrictions: next.restrictions.length === 0 ? null : restrictionsBody(next.restrictions),
    expected: { rotation_days: expected.rotationDays, offset_days: expected.offsetDays, restrictions: restrictionsBody(expected.restrictions) },
  };
}

/** The handover of a schedule (`PATCH /schedules/{id}`, T-429); also its version, as read. */
export interface HandoffInput {
  /** ISO weekday 1..7. */
  readonly handoffDow: number;
  /** `HH:MM`. */
  readonly handoffTime: string;
}

/** The handover of a schedule as this screen read it: the version of a change of it (the answer has whole minutes). */
export const handoffOf = (row: ScheduleRow): HandoffInput => ({ handoffDow: row.handoffDow, handoffTime: row.handoffTime.slice(0, 5) });

/** The body of `PATCH /schedules/{id}` as the contract has it (snake_case). */
export function scheduleHandoffBody(next: HandoffInput, expected: HandoffInput): Record<string, unknown> {
  return {
    handoff_dow: next.handoffDow,
    handoff_time: next.handoffTime,
    expected: { handoff_dow: expected.handoffDow, handoff_time: expected.handoffTime },
  };
}

export interface ScheduleRow {
  readonly id: string;
  readonly name: string;
  readonly team: string | null;
  readonly timezone: string;
  /** Local date `YYYY-MM-DD` of the first shift (Q-32). */
  readonly anchorDate: string;
  /** ISO weekday 1..7 (Q-32). */
  readonly handoffDow: number;
  readonly handoffTime: string;
  readonly layers: readonly LayerRow[];
}

export interface OverrideRow {
  readonly id: string;
  readonly kind: 'manual' | 'swap';
  /** Order of creation: of two overlapping overrides the later wins (Q-44). */
  readonly createdAt: number;
  readonly userId: string;
  readonly startsAt: number;
  readonly endsAt: number;
  readonly createdBy?: string;
}

export interface VacationRow {
  readonly userId: string;
  readonly startsAt: number;
  readonly endsAt: number;
}

/** Reasons of `GET .../vacations` this client knows; anything else from a newer server reads as `other`. */
export const VACATION_REASONS = ['left_company', 'vacation'] as const;
export type VacationReason = (typeof VACATION_REASONS)[number] | 'other';

/** A vacation as `GET /schedules/{id}/vacations` lists it. */
export interface VacationItem extends VacationRow {
  readonly reason: VacationReason;
}

export const MAX_VACATIONS = MAX_LISTED_VACATIONS;

export interface CalendarEntry extends VacationRow {
  readonly id: string;
}

function calendarEntry(raw: unknown): CalendarEntry {
  const item = Vacation.parse(raw);
  const startsAt = Date.parse(item.starts_at);
  const endsAt = Date.parse(item.ends_at);
  if (!(endsAt > startsAt)) throw new TypeError('invalid vacation interval');
  return { id: item.id, userId: item.user_id, startsAt, endsAt };
}

/** `GET /vacations`: at most MAX_CALENDAR_VACATIONS rows (the contract); a longer answer is not read. */
export function calendarList(raw: unknown): CalendarEntry[] {
  if (!Array.isArray(raw) || raw.length > MAX_CALENDAR_VACATIONS) throw new TypeError('invalid vacation list');
  return raw.map(calendarEntry).sort((a, b) => a.startsAt - b.startsAt);
}

const calendarBody = (row: VacationRow) => ({ user_id: row.userId, starts_at: iso(row.startsAt), ends_at: iso(row.endsAt) });

export interface PersonRow {
  readonly id: string;
  readonly name: string;
}

/** A resolved piece of time of the server timeline: half-open [start, end), epoch ms. */
export interface ServerSegment {
  readonly start: number;
  readonly end: number;
  readonly userId: string | null;
  readonly nobody?: NobodyReason;
}

export interface WindowData {
  readonly overrides: readonly OverrideRow[];
  readonly vacations: readonly VacationRow[];
  /** false: `overrides` and `vacations` are not the full truth (HTTP source); checks that need them are advisory. */
  readonly complete: boolean;
  /** Resolved rows from the server (HTTP source); absent for a source whose data is complete (the fake). */
  readonly server?: { readonly primary: readonly ServerSegment[]; readonly reserve: readonly ServerSegment[] | null };
}

export interface OverrideInput {
  readonly userId: string;
  readonly startsAt: number;
  readonly endsAt: number;
}

/** A layer of a new schedule (`POST /schedules`, contract LayerInput). */
export interface NewLayerInput {
  readonly kind: LayerKind;
  readonly rotationDays: number;
  /** In rotation order, user ids. */
  readonly members: readonly string[];
  readonly offsetDays: number;
  /** null: none. */
  readonly restrictions: readonly Restriction[] | null;
}

/** A new schedule (`POST /schedules`, contract CreateScheduleRequest). */
export interface NewScheduleInput {
  readonly name: string;
  readonly team: string | null;
  readonly timezone: string;
  /** Local date `YYYY-MM-DD` of the first shift, on the handoff weekday (Q-32). */
  readonly anchorDate: string;
  readonly handoffDow: number;
  /** `HH:MM`. */
  readonly handoffTime: string;
  readonly layers: readonly NewLayerInput[];
}

/** The body of `POST /schedules` as the contract has it (snake_case). */
export function createScheduleBody(input: NewScheduleInput): Record<string, unknown> {
  return {
    name: input.name,
    team: input.team,
    timezone: input.timezone,
    anchor_date: input.anchorDate,
    handoff_dow: input.handoffDow,
    handoff_time: input.handoffTime,
    layers: input.layers.map((l) => ({
      kind: l.kind,
      rotation_days: l.rotationDays,
      members: [...l.members],
      offset_days: l.offsetDays,
      restrictions: l.restrictions === null ? null : l.restrictions.map((r) => ({ type: r.type, from: r.from, to: r.to })),
    })),
  };
}

export interface OnCallSource {
  calendar(from: number, to: number, signal: AbortSignal): Promise<readonly CalendarEntry[]>;
  addVacation(row: VacationRow, key: string): Promise<CalendarEntry>;
  updateVacation(id: string, row: VacationRow): Promise<CalendarEntry>;
  removeVacation(id: string): Promise<void>;
  list(signal: AbortSignal): Promise<readonly ScheduleRow[]>;
  /**
   * `POST /schedules` (engineer and above without an environment limit, schedules.manage); answers the schedule as stored. The
   * Idempotency-Key belongs to the user action (kept across retries of it), so a retry after a lost answer does not create a second one.
   */
  createSchedule(input: NewScheduleInput, idempotencyKey: string): Promise<ScheduleRow>;
  people(signal: AbortSignal): Promise<readonly PersonRow[]>;
  /** Overrides and vacations that touch [from, to). */
  window(scheduleId: string, from: number, to: number, signal: AbortSignal): Promise<WindowData>;
  /** The Idempotency-Key belongs to the user action (kept across retries of it). */
  createOverride(scheduleId: string, input: OverrideInput, idempotencyKey: string): Promise<OverrideRow>;
  /**
   * Replaces the order of the members of one layer and answers the schedule as stored. `expected` is the version: the layer's members
   * exactly as last read; when the stored order differs the server refuses with 409 `conflict` and writes nothing. A PATCH that sets a
   * state: repeating it is harmless, so it needs no key.
   */
  reorderMembers(scheduleId: string, kind: LayerKind, members: readonly string[], expected: readonly string[]): Promise<ScheduleRow>;
  /**
   * Replaces the settings of one layer (shift length, lag, restrictions) and answers the schedule as stored. `expected` is the version:
   * the settings exactly as last read; when the stored ones differ the server refuses with 409 `conflict` and writes nothing. A PUT
   * that sets a state: repeating it is harmless (a repeat after an unknown outcome meets its own version and is refused, never doubled).
   */
  updateLayerSettings(scheduleId: string, kind: LayerKind, next: LayerSettingsInput, expected: LayerSettingsInput): Promise<ScheduleRow>;
  /**
   * Moves the handover of the schedule (day and time, T-429) and answers the schedule as stored: the anchor moved and the member lists
   * turned by the server so that the person on call now stays on. `expected` is the version: the handover exactly as last read; when the
   * stored one differs the server refuses with 409 `conflict` and writes nothing. A PATCH that sets a state, so it needs no key.
   */
  updateHandoff(scheduleId: string, next: HandoffInput, expected: HandoffInput): Promise<ScheduleRow>;
  /** The overrides that touch [from, to), in the order of their start. */
  overrides(scheduleId: string, from: number, to: number, signal: AbortSignal): Promise<readonly OverrideRow[]>;
  /** Deletes one override (204). Deleting the same one twice is refused with 404, so a DELETE needs no key. */
  deleteOverride(scheduleId: string, overrideId: string): Promise<void>;
  /** Vacations of the members of the schedule that touch [from, to), in time order. */
  vacations(scheduleId: string, from: number, to: number, signal: AbortSignal): Promise<readonly VacationItem[]>;
}

const CLIENT_SCHEDULE = toClient(ScheduleContract);
const CLIENT_TIMELINE = toClient(Timeline);
const CLIENT_OVERRIDE = toClient(OverrideContract);
const CLIENT_OVERRIDE_ITEM = toClient(OverrideItem);
const CLIENT_MEMBER = toClient(Member);

const NOBODY: readonly string[] = ['no_layer', 'invalid_layer', 'invalid_schedule', 'all_on_vacation', 'same_as_primary'];
/** A reason of a newer server is drawn as the generic "nobody on call". */
const nobodyOf = (raw: string): NobodyReason => (NOBODY.includes(raw) ? (raw as NobodyReason) : 'invalid_layer');

function restrictionOf(raw: unknown): Restriction | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  return r['type'] === 'critical_only' && typeof r['from'] === 'string' && typeof r['to'] === 'string' ? { type: 'critical_only', from: r['from'], to: r['to'] } : null;
}

/**
 * The restrictions of a layer of the answer: its `restriction_list` (T-261, every one the engine applies, in stored order) when it has
 * one, else the one `restrictions` record of before. An element this client cannot read (a type of a newer server) is left out of
 * the drawing and `unread` says so (the settings form then saves nothing: the list it would send as the version is not the stored one).
 */
function restrictionsOf(rawLayer: unknown, record: unknown): { readonly list: Restriction[]; readonly unread: boolean } {
  const listed: unknown = isRecord(rawLayer) ? rawLayer['restriction_list'] : undefined;
  if (Array.isArray(listed)) {
    const items: readonly unknown[] = listed;
    const list = items.slice(0, MAX_RESTRICTIONS).map(restrictionOf).filter((r): r is Restriction => r !== null);
    return { list, unread: list.length !== items.length };
  }
  const one = restrictionOf(record);
  return { list: one === null ? [] : [one], unread: one === null && record !== null && record !== undefined };
}

export function parseSchedule(raw: unknown): ScheduleRow | null {
  const parsed = CLIENT_SCHEDULE.safeParse(raw);
  if (!parsed.success) return null;
  const s = parsed.data;
  // the parse keeps the order of the layers: the raw layer of the same index carries the restriction_list the contract of Schedule has not
  const listed: unknown = isRecord(raw) ? raw['layers'] : undefined;
  const rawLayers: readonly unknown[] = Array.isArray(listed) ? listed : [];
  const layers: LayerRow[] = [];
  for (const [i, l] of s.layers.entries()) {
    if (l.kind !== 'primary' && l.kind !== 'secondary') continue; // a kind of a newer server: not drawn
    const { list: restrictions, unread } = restrictionsOf(rawLayers[i], l.restrictions);
    layers.push({
      kind: l.kind,
      rotationDays: l.rotation_days,
      members: [...l.members],
      offsetDays: l.offset_days,
      ...(restrictions.length === 0 ? {} : { restrictions }),
      ...(unread ? { restrictionsUnread: true as const } : {}),
    });
  }
  return { id: s.id, name: s.name, team: s.team, timezone: s.timezone, anchorDate: s.anchor_date, handoffDow: s.handoff_dow, handoffTime: s.handoff_time, layers };
}

export function parseScheduleList(raw: unknown): ScheduleRow[] {
  if (!Array.isArray(raw)) throw new TypeError('schedules: the answer is not a list');
  const rows: ScheduleRow[] = [];
  for (const item of raw as unknown[]) {
    const row = parseSchedule(item);
    if (row !== null) rows.push(row);
  }
  return rows;
}

export function parsePeople(raw: unknown): PersonRow[] {
  if (!Array.isArray(raw)) throw new TypeError('members: the answer is not a list');
  const rows: PersonRow[] = [];
  for (const item of raw as unknown[]) {
    const m = CLIENT_MEMBER.safeParse(item);
    if (m.success) rows.push({ id: m.data.user_id, name: m.data.name ?? m.data.email });
  }
  return rows;
}

/** Override segments of the primary layer of a timeline become overrides; segments come in time order and never overlap. */
export function parseWindow(raw: unknown): WindowData {
  const parsed = CLIENT_TIMELINE.safeParse(raw);
  if (!parsed.success) throw new TypeError('timeline: unreadable answer');
  const primary = parsed.data.layers.find((l) => l.kind === 'primary');
  const secondary = parsed.data.layers.find((l) => l.kind === 'secondary');
  const seg = (l: typeof primary): ServerSegment[] =>
    (l?.segments ?? []).map((x) => ({ start: Date.parse(x.starts_at), end: Date.parse(x.ends_at), userId: x.user_id, ...(x.nobody === undefined ? {} : { nobody: nobodyOf(x.nobody) }) }));
  const overrides: OverrideRow[] = [];
  for (const s of primary?.segments ?? []) {
    if (s.source !== 'override' || s.user_id === null) continue;
    overrides.push({ id: `seg:${String(overrides.length)}`, kind: 'manual', createdAt: overrides.length, userId: s.user_id, startsAt: Date.parse(s.starts_at), endsAt: Date.parse(s.ends_at) });
  }
  return { overrides, vacations: [], complete: false, server: { primary: seg(primary), reserve: secondary === undefined ? null : seg(secondary) } };
}

/**
 * The answer of the PATCH of a layer and of `POST /schedules`: a schedule this client cannot read is an unreadable answer (the change
 * may be stored).
 */
export function parseReorderAnswer(raw: unknown): ScheduleRow {
  const row = parseSchedule(raw);
  if (row === null) throw new TypeError('schedule: unreadable answer');
  return row;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** An ISO instant of the answer to epoch ms; null when it is not a bounded string or not a date. */
function instantOf(v: unknown): number | null {
  if (typeof v !== 'string' || v.length > 40) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * `GET .../vacations`. Every row must be readable (a person, a range whose end is after its start, a reason): one that is not makes the
 * whole answer unreadable, so the screen never shows a shortened list as if it were complete. Sorted by start, then person.
 */
export function parseVacations(raw: unknown): VacationItem[] {
  if (!Array.isArray(raw)) throw new TypeError('vacations: the answer is not a list');
  if (raw.length > MAX_VACATIONS) throw new TypeError('vacations: the answer is longer than the contract allows');
  const rows: VacationItem[] = [];
  for (const item of raw as unknown[]) {
    if (!isRecord(item)) throw new TypeError('vacations: a row is not an object');
    const userId = item['user_id'];
    const startsAt = instantOf(item['starts_at']);
    const endsAt = instantOf(item['ends_at']);
    const reason = item['reason'];
    if (typeof userId !== 'string' || userId === '' || userId.length > 64) throw new TypeError('vacations: a row has no person');
    if (startsAt === null || endsAt === null || endsAt <= startsAt) throw new TypeError('vacations: a row has no usable range');
    if (typeof reason !== 'string') throw new TypeError('vacations: a row has no reason');
    const known = VACATION_REASONS.find((r) => r === reason);
    rows.push({ userId, startsAt, endsAt, reason: known ?? 'other' });
  }
  return rows.sort((a, b) => a.startsAt - b.startsAt || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
}

function parseOverride(raw: unknown): OverrideRow {
  const parsed = CLIENT_OVERRIDE.safeParse(raw);
  if (!parsed.success) throw new TypeError('override: unreadable answer');
  const o = parsed.data;
  return { id: o.id, kind: 'manual', createdAt: Date.now(), userId: o.user_id, startsAt: Date.parse(o.starts_at), endsAt: Date.parse(o.ends_at), createdBy: o.created_by };
}

/** The API answers at most this many overrides (`list(OverrideItem, MAX_LISTED_OVERRIDES)`); a longer answer is not read. */
export const MAX_OVERRIDES_LISTED = MAX_LISTED_OVERRIDES;

/**
 * `GET .../overrides`. Every row must be readable: one that is not makes the whole answer unreadable (never a shortened list shown as
 * complete, never a Delete aimed at a row read wrong). Sorted by start, then id.
 */
export function parseOverrideList(raw: unknown): OverrideRow[] {
  if (!Array.isArray(raw)) throw new TypeError('overrides: the answer is not a list');
  if (raw.length > MAX_OVERRIDES_LISTED) throw new TypeError('overrides: the answer is longer than the contract allows');
  const rows: OverrideRow[] = [];
  for (const item of raw as unknown[]) {
    const parsed = CLIENT_OVERRIDE_ITEM.safeParse(item);
    if (!parsed.success) throw new TypeError('overrides: a row is unreadable');
    const o = parsed.data;
    const startsAt = Date.parse(o.starts_at);
    const endsAt = Date.parse(o.ends_at);
    const createdAt = Date.parse(o.created_at);
    if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || !Number.isFinite(createdAt) || endsAt <= startsAt) throw new TypeError('overrides: a row has no usable range');
    // a kind of a newer server reads as a plain (manual) override: it is still an override, and still deletable
    rows.push({ id: o.id, kind: o.kind === 'swap' ? 'swap' : 'manual', createdAt, userId: o.user_id, startsAt, endsAt, ...(o.created_by === null ? {} : { createdBy: o.created_by }) });
  }
  return rows.sort((a, b) => a.startsAt - b.startsAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const iso = (ms: number): string => new Date(ms).toISOString();

export function createHttpOnCallSource(api: ReturnType<typeof useApi>, orgId: string): OnCallSource {
  const id = encodeURIComponent;
  return {
    list: (signal) => api.request({ path: '/schedules', signal, parse: parseScheduleList }),
    createSchedule: (input, idempotencyKey) => api.request({ method: 'POST', path: '/schedules', idempotencyKey, body: createScheduleBody(input), parse: parseReorderAnswer }),
    people: (signal) => api.request({ path: `/orgs/${id(orgId)}/members`, signal, parse: parsePeople }),
    window: (scheduleId, from, to, signal) => api.request({ path: `/schedules/${id(scheduleId)}/timeline`, query: { from: iso(from), to: iso(to) }, signal, parse: parseWindow }),
    createOverride: (scheduleId, input, idempotencyKey) =>
      api.request({ method: 'POST', path: `/schedules/${id(scheduleId)}/overrides`, idempotencyKey, body: { user_id: input.userId, starts_at: iso(input.startsAt), ends_at: iso(input.endsAt) }, parse: parseOverride }),
    reorderMembers: (scheduleId, kind, members, expected) =>
      api.request({ method: 'PATCH', path: `/schedules/${id(scheduleId)}/layers/${id(kind)}`, body: { members: [...members], expected_members: [...expected] }, parse: parseReorderAnswer }),
    updateLayerSettings: (scheduleId, kind, next, expected) =>
      api.request({ method: 'PUT', path: `/schedules/${id(scheduleId)}/layers/${id(kind)}/settings`, body: layerSettingsBody(next, expected), parse: parseReorderAnswer }),
    updateHandoff: (scheduleId, next, expected) =>
      api.request({ method: 'PATCH', path: `/schedules/${id(scheduleId)}`, body: scheduleHandoffBody(next, expected), parse: parseReorderAnswer }),
    overrides: (scheduleId, from, to, signal) =>
      api.request({ path: `/schedules/${id(scheduleId)}/overrides`, query: { from: iso(from), to: iso(to) }, signal, parse: parseOverrideList }),
    deleteOverride: (scheduleId, overrideId) =>
      api.request({ method: 'DELETE', path: `/schedules/${id(scheduleId)}/overrides/${id(overrideId)}`, parse: () => undefined }),
    calendar: (from, to, signal) => api.request({ path: '/vacations', query: { from: iso(from), to: iso(to) }, signal, parse: calendarList }),
    addVacation: (row, idempotencyKey) => api.request({ method: 'POST', path: '/vacations', body: calendarBody(row), idempotencyKey, parse: calendarEntry }),
    updateVacation: (entryId, row) => api.request({ method: 'PATCH', path: `/vacations/${id(entryId)}`, body: calendarBody(row), parse: calendarEntry }),
    removeVacation: (entryId) => api.request({ method: 'DELETE', path: `/vacations/${id(entryId)}`, parse: () => undefined }),
    vacations: (scheduleId, from, to, signal) =>
      api.request({ path: `/schedules/${id(scheduleId)}/vacations`, query: { from: iso(from), to: iso(to) }, signal, parse: parseVacations }),
  };
}
