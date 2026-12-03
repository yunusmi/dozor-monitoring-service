import { toClient } from '@dozor/contracts/common';
import { Override as OverrideContract, Schedule as ScheduleContract, Timeline } from '@dozor/contracts/oncall';
import { Member } from '@dozor/contracts/orgs';
import type { LayerKind, NobodyReason, Restriction } from '@dozor/core/oncall';
import type { useApi } from '../../app/public';

/**
 * API of R1 = `packages/contracts/src/oncall` (GET /schedules, GET /schedules/{id}/timeline, POST /schedules/{id}/overrides) and
 * `orgs` (GET /orgs/{org}/members); paths are relative to the api base.
 * ASSUMPTIONS and CONTRACT GAPS, one place to change:
 *  - The screen computes the rows itself with @dozor/core/oncall (rotation, overrides, vacations), which needs the overrides and
 *    vacations of the window. The contract has no list of them (gap: `GET /schedules/{id}/vacations` and a list of overrides).
 *    The HTTP source therefore returns `server`: the resolved segments of the timeline endpoint (overrides, vacations and the
 *    same-person rule already applied by the server; a vacation cover has `source: "layer"`). The screen draws the Result row,
 *    the Reserve row and "who is on call now" FROM THOSE, never from its own recomputation. Its own computation (core) serves
 *    the planned "Primary" row, the fake source, and the checks of the override dialog / new order, which in HTTP mode cannot see
 *    vacations or the full list of overrides (`complete: false`; the dialog says so and the server decides on save).
 *    The overrides of an HTTP window are rebuilt from override segments of the primary layer (newer wins already - Q-44).
 *  - Reordering the members of a layer has no endpoint (gap). Assumed: `PATCH /schedules/{id}/layers/{kind}` {members: uuid[]}
 *    answering the Schedule.
 *  - Removing an override has no endpoint (gap): the screen does not offer it.
 *  - A restriction of a layer is a free-form record in the contract; only {type:"critical_only", from, to} is understood.
 *  - Schedule rules: Q-40 says one person is never primary and reserve at the same time; the screen applies that rule.
 */
export interface LayerRow {
  readonly kind: LayerKind;
  readonly rotationDays: number;
  /** In rotation order, user ids. */
  readonly members: readonly string[];
  readonly offsetDays: number;
  readonly restrictions?: readonly Restriction[];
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

export interface OnCallSource {
  list(signal: AbortSignal): Promise<readonly ScheduleRow[]>;
  people(signal: AbortSignal): Promise<readonly PersonRow[]>;
  /** Overrides and vacations that touch [from, to). */
  window(scheduleId: string, from: number, to: number, signal: AbortSignal): Promise<WindowData>;
  /** The Idempotency-Key belongs to the user action (kept across retries of it). */
  createOverride(scheduleId: string, input: OverrideInput, idempotencyKey: string): Promise<OverrideRow>;
  /** Replaces the order of the members of one layer. A PATCH that sets a state: repeating it is harmless, so it needs no key. */
  reorderMembers(scheduleId: string, kind: LayerKind, members: readonly string[]): Promise<void>;
}

const CLIENT_SCHEDULE = toClient(ScheduleContract);
const CLIENT_TIMELINE = toClient(Timeline);
const CLIENT_OVERRIDE = toClient(OverrideContract);
const CLIENT_MEMBER = toClient(Member);

const NOBODY: readonly string[] = ['no_layer', 'invalid_layer', 'invalid_schedule', 'all_on_vacation', 'same_as_primary'];
/** A reason of a newer server is drawn as the generic "nobody on call". */
const nobodyOf = (raw: string): NobodyReason => (NOBODY.includes(raw) ? (raw as NobodyReason) : 'invalid_layer');

function restrictionOf(raw: unknown): Restriction | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  return r['type'] === 'critical_only' && typeof r['from'] === 'string' && typeof r['to'] === 'string' ? { type: 'critical_only', from: r['from'], to: r['to'] } : null;
}

export function parseSchedule(raw: unknown): ScheduleRow | null {
  const parsed = CLIENT_SCHEDULE.safeParse(raw);
  if (!parsed.success) return null;
  const s = parsed.data;
  const layers: LayerRow[] = [];
  for (const l of s.layers) {
    if (l.kind !== 'primary' && l.kind !== 'secondary') continue; // a kind of a newer server: not drawn
    const restriction = restrictionOf(l.restrictions);
    layers.push({ kind: l.kind, rotationDays: l.rotation_days, members: [...l.members], offsetDays: l.offset_days, ...(restriction === null ? {} : { restrictions: [restriction] }) });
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

function parseOverride(raw: unknown): OverrideRow {
  const parsed = CLIENT_OVERRIDE.safeParse(raw);
  if (!parsed.success) throw new TypeError('override: unreadable answer');
  const o = parsed.data;
  return { id: o.id, kind: 'manual', createdAt: Date.now(), userId: o.user_id, startsAt: Date.parse(o.starts_at), endsAt: Date.parse(o.ends_at), createdBy: o.created_by };
}

const iso = (ms: number): string => new Date(ms).toISOString();

export function createHttpOnCallSource(api: ReturnType<typeof useApi>, orgId: string): OnCallSource {
  const id = encodeURIComponent;
  return {
    list: (signal) => api.request({ path: '/schedules', signal, parse: parseScheduleList }),
    people: (signal) => api.request({ path: `/orgs/${id(orgId)}/members`, signal, parse: parsePeople }),
    window: (scheduleId, from, to, signal) => api.request({ path: `/schedules/${id(scheduleId)}/timeline`, query: { from: iso(from), to: iso(to) }, signal, parse: parseWindow }),
    createOverride: (scheduleId, input, idempotencyKey) =>
      api.request({ method: 'POST', path: `/schedules/${id(scheduleId)}/overrides`, idempotencyKey, body: { user_id: input.userId, starts_at: iso(input.startsAt), ends_at: iso(input.endsAt) }, parse: parseOverride }),
    reorderMembers: (scheduleId, kind, members) => api.request({ method: 'PATCH', path: `/schedules/${id(scheduleId)}/layers/${kind}`, body: { members }, parse: () => undefined }),
  };
}
