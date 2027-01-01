// Schedules (R1, API.md "Дежурства"): list, create, the handover of a schedule (with its version, T-429), the resolved timeline, overrides and their deletion (T-367), vacations, the rotation
// order of a layer (with its version, T-367), the settings of a layer (with their version, T-387), swap requests and their accept. Who is on call when is always core/oncall (rotation, overrides newer-wins Q-44, vacations, Q-40).
import { Controller, Inject, Optional } from '@nestjs/common';
import {
  MAX_OVERRIDES,
  MAX_RANGE_MS,
  OnCallError,
  acceptSwap,
  createSwapRequest,
  effectiveTimeline,
  finalTimeline,
  sameInBothLayers,
  scheduleConfigProblems,
  validateSchedule,
  type Override as CoreOverride,
  type Schedule as CoreSchedule,
  type Segment,
} from '@dozor/core/oncall';
import {
  type TimelineWarning,
  schedulesCreate,
  schedulesLayersSettings,
  schedulesLayersUpdate,
  schedulesList,
  schedulesOverridesCreate,
  schedulesOverridesDelete,
  schedulesOverridesList,
  schedulesSwapRequestsCreate,
  schedulesTimeline,
  schedulesUpdate,
  MAX_CALENDAR_VACATIONS,
  vacationsList,
  vacationsCreate,
  vacationsUpdate,
  vacationsDelete,
  schedulesVacations,
  swapRequestsAccept,
} from '@dozor/contracts/oncall';
import { uuidv7 } from '@dozor/database/client';
import type { z } from 'zod';
import { ApiError, Ctx, FoundationError, LOGGER, type Logger, type RequestContext, Route } from '../../app/index.ts';
import { REALTIME, type Realtime } from '../ws/publisher.ts';
import { memberOf, notFound, refuseLimitedOutsider, tenantOf, viewed } from './access.ts';
import { planHandoff } from './handoff.ts';
import {
  SAME_PERSON_CHECK_DAYS,
  capped,
  coreScheduleOf,
  departedOf,
  ignoredWarning,
  inWinningOrder,
  instantOf,
  issueError,
  overrideItem,
  refuseLongTimeline,
  refuseTruncated,
  requestField,
  sameSettings,
  scheduleAnswer,
  segmentAnswer,
  settingsField,
  storedRestrictions,
  swapAnswer,
  truncatedWarning,
  type CoreScheduleOf,
  type Window,
} from './rules.ts';
import { ONCALL_STORE } from './tokens.ts';
import type { VacationRecord, LayerRecord, LayerSettings, NewLayer, OnCallStore, OverrideRecord, ScheduleRecord, Tenant } from './store.ts';
import { coreSwapOf, swapOutboxPayload, swapRefusal } from './swaps.ts';

type TimelineWarningAnswer = z.input<typeof TimelineWarning>;

/** The contract lists at most 200 schedules (`list(Schedule, 200)`): a company has at most that many. */
export const MAX_SCHEDULES = 200;
/** Segments of one layer in a timeline answer (contract `list(TimelineSegment, 5000)`). */
export const MAX_SEGMENTS = 5000;
/** Pending swap requests of one schedule whose shift has not started: bounds what every new request is checked against. */
export const MAX_PENDING_SWAPS = 200;

const DAY_MS = 86_400_000;

interface Loaded {
  readonly rec: ScheduleRecord;
  readonly members: ReadonlySet<string>;
  readonly overrides: readonly OverrideRecord[];
  /** More than MAX_OVERRIDES overrides touch the window: only the newest were read. */
  readonly truncated: boolean;
  readonly calendar: readonly VacationRecord[];
  readonly converted: CoreScheduleOf;
}

/**
 * Q-44 under concurrency: created_at is the start of the transaction, so a request that began earlier but got the schedule lock later
 * stores an OLDER override than one committed meanwhile. After the insert the stored row decides: the person must now hold the whole
 * range, else the request is refused (409, the transaction rolls back) and the client retries.
 */
function refuseOutranked(loaded: Loaded, stored: OverrideRecord): void {
  const from = stored.startsAt.getTime();
  const to = stored.endsAt.getTime();
  const { schedule } = coreScheduleOf(loaded.rec, [...loaded.overrides, stored], departedOf(loaded.rec, loaded.members), { from, to }, loaded.calendar);
  if (!finalTimeline(schedule, from, to).every((seg) => seg.userId === stored.userId)) {
    throw new ApiError('conflict', 'a concurrent override of this schedule is newer; try again');
  }
}

/** The same people in the same order (the version of a rotation order, T-367). */
function sameOrder(stored: readonly string[], expected: readonly string[]): boolean {
  return stored.length === expected.length && stored.every((m, i) => m === expected[i]);
}

function scheduleAudit(rec: ScheduleRecord): Record<string, unknown> {
  return {
    ...scheduleAnswer(rec),
    layers: rec.layers.map((l) => ({ kind: l.kind, rotation_days: l.rotationDays, members: [...l.members], offset_days: l.offsetDays, restrictions: l.restrictions ?? null })),
  };
}

/** The handover time as answered (scheduleAnswer): whole minutes. */
const handoffAnswer = (rec: ScheduleRecord): string => rec.handoffTime.slice(0, 5);

/** What a new handover changes (T-429): the day, the time, the anchor, and the members of each layer by kind (the diff keeps the changed). */
function handoffAudit(rec: ScheduleRecord): Record<string, unknown> {
  return {
    handoff_dow: rec.handoffDow,
    handoff_time: handoffAnswer(rec),
    anchor_date: rec.anchorDate,
    ...Object.fromEntries(rec.layers.map((l) => [l.kind, { members: [...l.members] }])),
  };
}

/** Q-40: one person is never on both layers at once; checked over the next SAME_PERSON_CHECK_DAYS, as the web R1 checks it. */
function refuseSamePerson(s: CoreSchedule, from: number, to: number, field: string): void {
  if (s.rules.samePersonBothLayers !== 'forbid') return;
  if (sameInBothLayers(s, from, to).length > 0) throw new ApiError('invalid_state', 'one person would be on both layers at once (Q-40)', { field });
}

/** Who is really on call in each layer of the schedule over `range` (core; the primary with the overrides applied, Q-32). */
function timelineLayers(layers: readonly LayerRecord[], s: CoreSchedule, range: Window): { layer_id: string; kind: LayerRecord['kind']; segments: Segment[] }[] {
  try {
    return layers.map((l) => ({ layer_id: l.id, kind: l.kind, segments: effectiveTimeline(s, l.kind, range.from, range.to) }));
  } catch (error) {
    if (error instanceof OnCallError) throw new ApiError('validation_failed', `the range is not accepted: ${error.code}`, { field: 'query.to' });
    throw error;
  }
}

/** A range of the contract (TimelineQuery, at most 731 days) to epoch ms, inside the instants core computes. */
function rangeOf(query: { readonly from: string; readonly to: string }): Window {
  return { from: instantOf(query.from, 'query.from'), to: instantOf(query.to, 'query.to') };
}

function vacationAnswer(v: VacationRecord) {
  return { id: v.id, user_id: v.userId, starts_at: new Date(v.startsAt).toISOString(), ends_at: new Date(v.endsAt).toISOString() };
}

@Controller()
export class SchedulesController {
  constructor(
    @Inject(ONCALL_STORE) private readonly store: OnCallStore,
    @Inject(LOGGER) private readonly logger: Logger,
    @Optional() @Inject(REALTIME) private readonly realtime?: Realtime,
  ) {}

  @Route(schedulesList)
  async list(@Ctx() ctx: RequestContext<typeof schedulesList>): Promise<unknown> {
    const t = tenantOf(ctx);
    await viewed(ctx, this.store, t);
    return (await this.store.listSchedules(t, MAX_SCHEDULES)).map(scheduleAnswer);
  }

  @Route(schedulesCreate)
  async create(@Ctx() ctx: RequestContext<typeof schedulesCreate>): Promise<unknown> {
    const t = tenantOf(ctx);
    memberOf(ctx);
    const body = ctx.body;
    const now = ctx.now.getTime();
    const id = uuidv7(now);
    const layers: NewLayer[] = body.layers.map((l, i) => ({
      id: uuidv7(now),
      kind: l.kind,
      rotationDays: l.rotation_days,
      members: [...l.members],
      offsetDays: l.offset_days,
      restrictions: storedRestrictions(l.restrictions, `body.layers[${i}].restrictions`),
    }));
    const draft: ScheduleRecord = {
      id,
      name: body.name,
      team: body.team,
      timezone: body.timezone,
      handoffDow: body.handoff_dow,
      handoffTime: `${body.handoff_time}:00`,
      anchorDate: body.anchor_date,
      samePersonBothLayers: false,
      createdAt: ctx.now,
      layers,
    };
    const members = await this.store.membersAmong(t, layers.flatMap((l) => l.members));
    const window = { from: now, to: now + SAME_PERSON_CHECK_DAYS * DAY_MS };
    const { schedule } = coreScheduleOf(draft, [], [], window, await this.store.vacationsIn(t, window.from, window.to));
    // core: one layer of each kind, members of the company, a zone, a handoff and an anchor on the handoff day (Q-32), usable restrictions
    // a layer that sent a list of restrictions gets the index of the refused element in the field
    const listed = new Set(body.layers.flatMap((l, i) => (Array.isArray(l.restrictions) ? [i] : [])));
    const invalid = issueError(validateSchedule(schedule, { userIds: members }), (path) => requestField(path, listed));
    if (invalid !== null) throw invalid;
    refuseSamePerson(schedule, window.from, window.to, 'body.layers');
    await this.store.lockCompany(t);
    if ((await this.store.countSchedules(t)) >= MAX_SCHEDULES) throw new ApiError('limit_reached', `a company has at most ${MAX_SCHEDULES} schedules`);
    await this.store.insertSchedule(t, { id, name: body.name, team: body.team, timezone: body.timezone, handoffDow: body.handoff_dow, handoffTime: body.handoff_time, anchorDate: body.anchor_date, layers });
    const stored = await this.store.findSchedule(t, id, 'none');
    if (stored === null) throw new FoundationError('oncall: the schedule just stored is not visible');
    await ctx.audit.record({ objectType: 'schedule', objectId: id, after: scheduleAudit(stored) });
    this.#changed(ctx, t, id);
    return scheduleAnswer(stored);
  }

  @Route(schedulesTimeline)
  async timeline(@Ctx() ctx: RequestContext<typeof schedulesTimeline>): Promise<unknown> {
    const t = tenantOf(ctx);
    await viewed(ctx, this.store, t);
    const range = rangeOf(ctx.query);
    const loaded = await this.#load(t, ctx.params.id, 'none', range);
    const warnings = this.#warnings(t, loaded);
    const layers = timelineLayers(loaded.rec.layers, loaded.converted.schedule, range);
    refuseLongTimeline(layers, MAX_SEGMENTS);
    return { layers: layers.map((l) => ({ ...l, segments: l.segments.map(segmentAnswer) })), warnings };
  }

  @Route(schedulesOverridesList)
  async overrides(@Ctx() ctx: RequestContext<typeof schedulesOverridesList>): Promise<unknown> {
    const t = tenantOf(ctx);
    await viewed(ctx, this.store, t);
    const range = rangeOf(ctx.query);
    if ((await this.store.findSchedule(t, ctx.params.id, 'none')) === null) throw notFound('schedule');
    const rows = await this.store.overridesIn(t, ctx.params.id, new Date(range.from), new Date(range.to), MAX_OVERRIDES);
    // Newest first; ties in the order they win (the store reads them the worker's way, the loser of a tie first).
    return inWinningOrder(rows).map(overrideItem);
  }

  @Route(schedulesVacations)
  async vacations(@Ctx() ctx: RequestContext<typeof schedulesVacations>): Promise<unknown> {
    const t = tenantOf(ctx);
    await viewed(ctx, this.store, t);
    const range = rangeOf(ctx.query);
    const rec = await this.store.findSchedule(t, ctx.params.id, 'none');
    if (rec === null) throw notFound('schedule');
    const departed = departedOf(rec, await this.store.membersAmong(t, rec.layers.flatMap((l) => l.members)));
    const listed = new Set(rec.layers.flatMap((l) => l.members));
    const calendar = await this.store.vacationsIn(t, range.from, range.to);
    return [
      ...departed.map((user_id) => ({ user_id, starts_at: new Date(range.from).toISOString(), ends_at: new Date(range.to).toISOString(), reason: 'left_company' })),
      ...calendar.filter((v) => listed.has(v.userId)).map((v) => ({
        user_id: v.userId,
        starts_at: new Date(Math.max(range.from, v.startsAt)).toISOString(),
        ends_at: new Date(Math.min(range.to, v.endsAt)).toISOString(),
        reason: 'vacation',
      })),
    ];
  }

  @Route(vacationsList)
  async calendar(@Ctx() ctx: RequestContext<typeof vacationsList>): Promise<unknown> {
    const t = tenantOf(ctx);
    await viewed(ctx, this.store, t);
    const { from, to } = rangeOf(ctx.query);
    return (await this.store.vacationsIn(t, from, to)).map(vacationAnswer);
  }

  @Route(vacationsCreate)
  async createVacation(@Ctx() ctx: RequestContext<typeof vacationsCreate>): Promise<unknown> {
    return this.#writeVacation(ctx, null);
  }

  @Route(vacationsUpdate)
  async updateVacation(@Ctx() ctx: RequestContext<typeof vacationsUpdate>): Promise<unknown> {
    return this.#writeVacation(ctx, ctx.params.id);
  }

  async #writeVacation(ctx: RequestContext<typeof vacationsCreate> | RequestContext<typeof vacationsUpdate>, id: string | null) {
    const t = tenantOf(ctx);
    memberOf(ctx);
    const row = {
      id: id ?? uuidv7(ctx.now.getTime()),
      userId: ctx.body.user_id,
      startsAt: instantOf(ctx.body.starts_at, 'body.starts_at'),
      endsAt: instantOf(ctx.body.ends_at, 'body.ends_at'),
    };
    // Locks, in the order of a member removal (company row first, members.controller.ts): the company row (NO KEY UPDATE) serialises
    // the writers of the calendar, so two overlapping vacations of one member never both pass the check below; then the membership the
    // row references (KEY SHARE), then the vacation itself (NO KEY UPDATE).
    await this.store.lockCompany(t);
    if (!(await this.store.shareMember(t, row.userId))) {
      throw new ApiError('validation_failed', 'not accepted: unknown_user', { field: 'body.user_id' });
    }
    const previous = id === null ? null : await this.store.lockVacation(t, id, 'change');
    if (id !== null && !previous) throw notFound('vacation');
    // Any allowed timeline touching this vacation lies inside this larger window.
    const nearby = (await this.store.vacationsIn(t, row.startsAt - MAX_RANGE_MS, row.endsAt + MAX_RANGE_MS)).filter((v) => v.id !== row.id);
    if (nearby.some((v) => v.userId === row.userId && v.startsAt < row.endsAt && v.endsAt > row.startsAt)) {
      // A field of its own: a client (and a test) tells it from the conflict of a deadlock or a concurrent change, which has none.
      throw new ApiError('conflict', 'the member already has a vacation in this range', { field: 'body.starts_at' });
    }
    if (nearby.length >= MAX_CALENDAR_VACATIONS) throw new ApiError('limit_reached', 'too many vacations near this range');
    await this.store.saveVacation(t, row, id === null);
    const after = vacationAnswer(row);
    await ctx.audit.record({ objectType: 'oncall_vacation', objectId: row.id, ...(previous ? { before: vacationAnswer(previous) } : {}), after });
    for (const sid of await this.store.affectedSchedules(t, previous ? [previous.userId, row.userId] : [row.userId])) this.#changed(ctx, t, sid);
    return after;
  }

  @Route(vacationsDelete)
  async deleteVacation(@Ctx() ctx: RequestContext<typeof vacationsDelete>): Promise<unknown> {
    const t = tenantOf(ctx);
    memberOf(ctx);
    await this.store.lockCompany(t);
    const row = await this.store.lockVacation(t, ctx.params.id, 'delete');
    if (!row) throw notFound('vacation');
    await this.store.deleteVacation(t, row.id);
    await ctx.audit.record({ objectType: 'oncall_vacation', objectId: row.id, before: vacationAnswer(row) });
    for (const sid of await this.store.affectedSchedules(t, [row.userId])) this.#changed(ctx, t, sid);
    return undefined;
  }

  @Route(schedulesLayersUpdate)
  async reorder(@Ctx() ctx: RequestContext<typeof schedulesLayersUpdate>): Promise<unknown> {
    const t = tenantOf(ctx);
    memberOf(ctx);
    const now = ctx.now.getTime();
    const before = await this.store.findSchedule(t, ctx.params.id, 'no_key_update');
    if (before === null) throw notFound('schedule');
    const layer = before.layers.find((l) => l.kind === ctx.params.kind);
    if (layer === undefined) throw new ApiError('not_found', 'the schedule has no such layer', { field: 'params.kind' });
    // T-367: the order the client edited is the version; read under the schedule lock, so of two saves of one version one wins.
    const expected = ctx.body.expected_members;
    if (expected !== undefined && !sameOrder(layer.members, expected)) {
      throw new ApiError('conflict', 'the rotation order was changed meanwhile; read it again', { field: 'body.expected_members' });
    }
    const next: ScheduleRecord = { ...before, layers: before.layers.map((l) => (l.id === layer.id ? { ...l, members: [...ctx.body.members] } : l)) };
    const members = await this.store.membersAmong(t, next.layers.flatMap((l) => l.members));
    // A person who left may stay where they were (core skips them, as the database trigger allows); a new one must be a member.
    const added = ctx.body.members.findIndex((m) => !layer.members.includes(m) && !members.has(m));
    if (added >= 0) throw new ApiError('validation_failed', 'not accepted: unknown_user', { field: `body.members[${added}]` });
    const window = { from: now, to: now + SAME_PERSON_CHECK_DAYS * DAY_MS };
    const read = await this.store.overridesIn(t, before.id, new Date(window.from), new Date(window.to), MAX_OVERRIDES + 1);
    const { rows: overrides, truncated } = capped(read, MAX_OVERRIDES);
    if (truncated) this.logger.warn('oncall.overrides_truncated', { orgId: t.orgId, scheduleId: before.id, limit: MAX_OVERRIDES });
    // Q-40 is never judged on a cut window: more overrides in the next SAME_PERSON_CHECK_DAYS than are read is refused (409).
    refuseTruncated(truncated, MAX_OVERRIDES, 'body.members');
    const { schedule } = coreScheduleOf(next, overrides, departedOf(next, members), window, await this.store.vacationsIn(t, window.from, window.to));
    refuseSamePerson(schedule, window.from, window.to, 'body.members');
    await this.store.updateLayerMembers(t, layer.id, ctx.body.members);
    await ctx.audit.record({
      objectType: 'schedule',
      objectId: before.id,
      before: { kind: layer.kind, members: [...layer.members] },
      after: { kind: layer.kind, members: [...ctx.body.members] },
    });
    this.#changed(ctx, t, before.id);
    return scheduleAnswer(next);
  }

  /**
   * T-387: the settings of one layer (shift length, lag, restrictions). Like a new rotation order: the schedule row is locked first, the
   * version (`expected`, the settings as the client read them) is compared under that lock, then core's checks of a new schedule for
   * this layer, then Q-40 over the next SAME_PERSON_CHECK_DAYS on a whole window of overrides; nothing is written before all of them.
   */
  @Route(schedulesLayersSettings)
  async settings(@Ctx() ctx: RequestContext<typeof schedulesLayersSettings>): Promise<unknown> {
    const t = tenantOf(ctx);
    memberOf(ctx);
    const now = ctx.now.getTime();
    const body = ctx.body;
    const before = await this.store.findSchedule(t, ctx.params.id, 'no_key_update');
    if (before === null) throw notFound('schedule');
    const index = before.layers.findIndex((l) => l.kind === ctx.params.kind);
    const layer = before.layers[index];
    if (layer === undefined) throw new ApiError('not_found', 'the schedule has no such layer', { field: 'params.kind' });
    if (!sameSettings(layer, body.expected)) {
      throw new ApiError('conflict', 'the settings of the layer were changed meanwhile; read them again', { field: 'body.expected' });
    }
    const settings: LayerSettings = { rotationDays: body.rotation_days, offsetDays: body.offset_days, restrictions: storedRestrictions(body.restrictions, 'body.restrictions') };
    const next: ScheduleRecord = {
      ...before,
      layers: before.layers.map((l) => (l.id === layer.id ? { ...l, rotationDays: settings.rotationDays, offsetDays: settings.offsetDays, restrictions: settings.restrictions } : l)),
    };
    const listed = next.layers.flatMap((l) => l.members);
    const window = { from: now, to: now + SAME_PERSON_CHECK_DAYS * DAY_MS };
    // core, as for a new schedule, on this layer's settings only: the members are not changed here (a person who left may stay listed)
    const probe = coreScheduleOf(next, [], [], window).schedule;
    const invalid = issueError(validateSchedule(probe, { userIds: new Set(listed) }).filter((i) => settingsField(i.path, index) !== null), (path) => settingsField(path, index) ?? 'body');
    if (invalid !== null) throw invalid;
    if (scheduleConfigProblems(probe).length > 0) throw new ApiError('invalid_state', 'the schedule cannot be computed');
    const field = settings.rotationDays !== layer.rotationDays ? 'body.rotation_days' : settings.offsetDays !== layer.offsetDays ? 'body.offset_days' : 'body';
    const members = await this.store.membersAmong(t, listed);
    const read = await this.store.overridesIn(t, before.id, new Date(window.from), new Date(window.to), MAX_OVERRIDES + 1);
    const { rows: overrides, truncated } = capped(read, MAX_OVERRIDES);
    if (truncated) this.logger.warn('oncall.overrides_truncated', { orgId: t.orgId, scheduleId: before.id, limit: MAX_OVERRIDES });
    // Q-40 is never judged on a cut window, and it is judged on every change of the settings (as on a new order)
    refuseTruncated(truncated, MAX_OVERRIDES, field);
    const { schedule } = coreScheduleOf(next, overrides, departedOf(next, members), window, await this.store.vacationsIn(t, window.from, window.to));
    refuseSamePerson(schedule, window.from, window.to, field);
    await this.store.updateLayerSettings(t, layer.id, settings);
    // under the kind of the layer: the diff keeps only the keys that changed, and the layer must still be named
    await ctx.audit.record({
      objectType: 'schedule',
      objectId: before.id,
      before: { [layer.kind]: { rotation_days: layer.rotationDays, offset_days: layer.offsetDays, restrictions: layer.restrictions ?? null } },
      after: { [layer.kind]: { rotation_days: settings.rotationDays, offset_days: settings.offsetDays, restrictions: settings.restrictions } },
    });
    this.#changed(ctx, t, before.id);
    return scheduleAnswer(next);
  }

  /**
   * T-429: the handover day and time of the schedule (owner answers Q-139, Q-142). Like the settings of a layer: the schedule row is
   * locked first, the version (`expected`, the handover as the client read it) is compared under that lock, then the new handover is
   * planned (the anchor moves, each list of members turns, handoff.ts), then Q-40 over the next SAME_PERSON_CHECK_DAYS on a whole window
   * of overrides; nothing is written before all of them. The same handover as stored writes nothing (audited, an empty diff).
   */
  @Route(schedulesUpdate)
  async update(@Ctx() ctx: RequestContext<typeof schedulesUpdate>): Promise<unknown> {
    const t = tenantOf(ctx);
    memberOf(ctx);
    const now = ctx.now.getTime();
    const body = ctx.body;
    const before = await this.store.findSchedule(t, ctx.params.id, 'no_key_update');
    if (before === null) throw notFound('schedule');
    if (before.handoffDow !== body.expected.handoff_dow || handoffAnswer(before) !== body.expected.handoff_time) {
      throw new ApiError('conflict', 'the handover of the schedule was changed meanwhile; read it again', { field: 'body.expected' });
    }
    if (before.handoffDow === body.handoff_dow && before.handoffTime === `${body.handoff_time}:00`) {
      // nothing moves and nothing is written; the request is still audited (an empty diff), as every request of an audited endpoint
      await ctx.audit.record({ objectType: 'schedule', objectId: before.id, before: handoffAudit(before), after: handoffAudit(before) });
      return scheduleAnswer(before);
    }
    const plan = planHandoff(before, { dow: body.handoff_dow, time: body.handoff_time }, now);
    if (plan === null) throw new ApiError('invalid_state', 'the schedule cannot be computed');
    const turned = new Map(plan.layers.map((l) => [l.id, l]));
    const next: ScheduleRecord = {
      ...before,
      handoffDow: body.handoff_dow,
      handoffTime: `${body.handoff_time}:00`,
      anchorDate: plan.anchorDate,
      layers: before.layers.map((l) => ({ ...l, members: [...(turned.get(l.id)?.members ?? l.members)] })),
    };
    const field = body.handoff_dow !== before.handoffDow ? 'body.handoff_dow' : 'body.handoff_time';
    const window = { from: now, to: now + SAME_PERSON_CHECK_DAYS * DAY_MS };
    const members = await this.store.membersAmong(t, next.layers.flatMap((l) => l.members));
    const read = await this.store.overridesIn(t, before.id, new Date(window.from), new Date(window.to), MAX_OVERRIDES + 1);
    const { rows: overrides, truncated } = capped(read, MAX_OVERRIDES);
    if (truncated) this.logger.warn('oncall.overrides_truncated', { orgId: t.orgId, scheduleId: before.id, limit: MAX_OVERRIDES });
    // Q-40 is never judged on a cut window; the turned lists may pair the layers anew, so it is judged on every change
    refuseTruncated(truncated, MAX_OVERRIDES, field);
    const { schedule } = coreScheduleOf(next, overrides, departedOf(next, members), window, await this.store.vacationsIn(t, window.from, window.to));
    if (scheduleConfigProblems(schedule).length > 0) throw new ApiError('invalid_state', 'the schedule cannot be computed');
    refuseSamePerson(schedule, window.from, window.to, field);
    await this.store.updateHandoff(t, before.id, { handoffDow: next.handoffDow, handoffTime: body.handoff_time, anchorDate: next.anchorDate });
    for (const l of plan.layers) if (l.turn !== 0) await this.store.updateLayerMembers(t, l.id, l.members);
    await ctx.audit.record({ objectType: 'schedule', objectId: before.id, before: handoffAudit(before), after: handoffAudit(next) });
    this.#changed(ctx, t, before.id);
    return scheduleAnswer(next);
  }

  @Route(schedulesOverridesCreate)
  async createOverride(@Ctx() ctx: RequestContext<typeof schedulesOverridesCreate>): Promise<unknown> {
    const t = tenantOf(ctx);
    const member = memberOf(ctx);
    const now = ctx.now.getTime();
    const startsAt = instantOf(ctx.body.starts_at, 'body.starts_at');
    const endsAt = instantOf(ctx.body.ends_at, 'body.ends_at');
    const userId = ctx.body.user_id;
    if (endsAt <= now) throw new ApiError('validation_failed', 'the range has ended already', { field: 'body.ends_at' });
    if (endsAt - startsAt > MAX_RANGE_MS) throw new ApiError('validation_failed', 'an override is at most 731 days long', { field: 'body.ends_at' });
    const loaded = await this.#load(t, ctx.params.id, 'no_key_update', { from: startsAt, to: endsAt }, [userId]);
    if (!loaded.members.has(userId)) throw new ApiError('validation_failed', 'not accepted: unknown_user', { field: 'body.user_id' });
    if (loaded.calendar.some((v) => v.userId === userId)) throw new ApiError('conflict', 'the member is on vacation in this range');
    if ((await this.store.countOverridesEndingAfter(t, loaded.rec.id, ctx.now)) >= MAX_OVERRIDES) {
      throw new ApiError('limit_reached', `a schedule has at most ${MAX_OVERRIDES} overrides that have not ended`);
    }
    const s = loaded.converted.schedule;
    this.#warnings(t, loaded);
    refuseTruncated(loaded.truncated, MAX_OVERRIDES, 'body.ends_at');
    // The same rules R1 applies before it sends (apps/web features/oncall model.ts checkOverride), decided here with the full data.
    if (scheduleConfigProblems(s).length > 0) throw new ApiError('invalid_state', 'the schedule cannot be computed');
    if (finalTimeline(s, startsAt, endsAt).every((seg) => seg.userId === userId)) {
      throw new ApiError('invalid_state', 'the person is on call for the whole range already', { field: 'body.user_id' });
    }
    // Newer wins (Q-44): the new override is created after every stored one.
    const candidate: CoreOverride = { id: 'new', kind: 'manual', createdAt: Math.max(now, ...s.overrides.map((o) => o.createdAt + 1)), userId, startsAt, endsAt };
    refuseSamePerson({ ...s, overrides: [...s.overrides, candidate] }, startsAt, endsAt, 'body.user_id');
    const row = await this.store.insertOverride(t, {
      id: uuidv7(now),
      scheduleId: loaded.rec.id,
      kind: 'manual',
      userId,
      startsAt: new Date(startsAt),
      endsAt: new Date(endsAt),
      createdBy: member.userId,
      swapId: null,
    });
    refuseOutranked(loaded, row);
    const item = overrideItem(row);
    await ctx.audit.record({ objectType: 'schedule_override', objectId: row.id, after: item });
    this.#changed(ctx, t, loaded.rec.id);
    return { id: row.id, schedule_id: row.scheduleId, user_id: row.userId, starts_at: item.starts_at, ends_at: item.ends_at, created_by: member.userId };
  }

  /**
   * T-367: deletes one override. The schedule row is locked first, as by every writer of a schedule, so a concurrent create or delete
   * waits; a second delete of the same override then finds nothing (404). An override that has ended stays (history); a running one
   * goes whole (the table keeps no edits of a row). Q-40 is judged on what remains of its range without it, before anything is written.
   */
  @Route(schedulesOverridesDelete)
  async deleteOverride(@Ctx() ctx: RequestContext<typeof schedulesOverridesDelete>): Promise<undefined> {
    const t = tenantOf(ctx);
    memberOf(ctx);
    const now = ctx.now.getTime();
    const rec = await this.store.findSchedule(t, ctx.params.id, 'no_key_update');
    if (rec === null) throw notFound('schedule');
    const target = await this.store.findOverride(t, rec.id, ctx.params.override_id);
    if (target === null) throw notFound('override');
    const endsAt = target.endsAt.getTime();
    if (!(endsAt > now)) throw new ApiError('invalid_state', 'the override has ended; it stays as the history of who was on call', { field: 'params.override_id' });
    const from = Math.max(now, target.startsAt.getTime());
    const to = Math.min(endsAt, from + MAX_RANGE_MS);
    const loaded = await this.#load(t, rec.id, 'none', { from, to });
    refuseTruncated(loaded.truncated, MAX_OVERRIDES, 'params.override_id');
    const rest = loaded.overrides.filter((o) => o.id !== target.id);
    const { schedule } = coreScheduleOf(loaded.rec, rest, departedOf(loaded.rec, loaded.members), { from, to }, loaded.calendar);
    refuseSamePerson(schedule, from, to, 'params.override_id');
    if (!(await this.store.deleteOverride(t, rec.id, target.id))) throw notFound('override');
    await ctx.audit.record({ objectType: 'schedule_override', objectId: target.id, before: overrideItem(target) });
    this.#changed(ctx, t, rec.id);
    return undefined;
  }

  @Route(schedulesSwapRequestsCreate)
  async createSwap(@Ctx() ctx: RequestContext<typeof schedulesSwapRequestsCreate>): Promise<unknown> {
    const t = tenantOf(ctx);
    const member = memberOf(ctx);
    const now = ctx.now.getTime();
    const startsAt = instantOf(ctx.body.starts_at, 'body.starts_at');
    const endsAt = instantOf(ctx.body.ends_at, 'body.ends_at');
    const toUserId = ctx.body.to_user_id;
    // core refuses a range over 731 days before it computes anything; the data is read for the asked range only up to that length
    // The recipient is checked by core: listed in a layer (unknown_user) and not away (recipient_unavailable; who left the company is).
    const loaded = await this.#load(t, ctx.params.id, 'no_key_update', { from: startsAt, to: Math.min(endsAt, startsAt + MAX_RANGE_MS) });
    if ((await this.store.countPendingSwaps(t, loaded.rec.id, ctx.now)) >= MAX_PENDING_SWAPS) {
      throw new ApiError('limit_reached', `a schedule has at most ${MAX_PENDING_SWAPS} pending swap requests`);
    }
    this.#warnings(t, loaded);
    const existing = (await this.store.pendingSwaps(t, loaded.rec.id, ctx.now, new Date(startsAt), new Date(endsAt))).map(coreSwapOf);
    const id = uuidv7(now);
    const result = createSwapRequest(loaded.converted.schedule, { id, fromUserId: member.userId, toUserId, startsAt, endsAt }, existing, now);
    if (!result.ok) throw swapRefusal(result.error);
    // Core's own refusal first (it says what is wrong with the request); a request it took is still not stored on a cut window.
    refuseTruncated(loaded.truncated, MAX_OVERRIDES, 'body.ends_at');
    const row = await this.store.insertSwap(t, { id, scheduleId: loaded.rec.id, fromUserId: member.userId, toUserId, startsAt: new Date(startsAt), endsAt: new Date(endsAt) });
    for (const note of result.notify) await this.store.insertOutbox(t, swapOutboxPayload(note));
    const answer = swapAnswer(row);
    await ctx.audit.record({ objectType: 'swap_request', objectId: row.id, after: answer });
    return answer;
  }

  @Route(swapRequestsAccept)
  async acceptSwap(@Ctx() ctx: RequestContext<typeof swapRequestsAccept>): Promise<unknown> {
    const t = tenantOf(ctx);
    const member = memberOf(ctx);
    const now = ctx.now.getTime();
    const first = await this.store.findSwap(t, ctx.params.id, 'none');
    // `swaps.accept` (T-469): a limited member gets this far; only the person asked goes on, before anything else is read.
    refuseLimitedOutsider(member, first?.toUserId ?? null);
    if (first === null) throw notFound('swap request');
    // The schedule first, then the request: every writer of a schedule takes its row in this order.
    const loaded = await this.#load(t, first.scheduleId, 'no_key_update', { from: first.startsAt.getTime(), to: first.endsAt.getTime() });
    const request = await this.store.findSwap(t, ctx.params.id, 'no_key_update');
    refuseLimitedOutsider(member, request?.toUserId ?? null);
    if (request === null) throw notFound('swap request');
    this.#warnings(t, loaded);
    const result = acceptSwap(loaded.converted.schedule, coreSwapOf(request), member.userId, now);
    if (!result.ok) throw swapRefusal(result.error);
    // Core's own refusal first (not the recipient, handled already, expired); an accept it took is still not stored on a cut window.
    refuseTruncated(loaded.truncated, MAX_OVERRIDES);
    const accepted = await this.store.acceptSwap(t, request.id, ctx.now);
    if (accepted === null) throw swapRefusal('oncall.swap.already_handled');
    const override = await this.store.insertOverride(t, {
      id: uuidv7(now),
      scheduleId: request.scheduleId,
      kind: 'swap',
      userId: result.override.userId,
      startsAt: new Date(result.override.startsAt),
      endsAt: new Date(result.override.endsAt),
      createdBy: member.userId,
      swapId: request.id,
    });
    refuseOutranked(loaded, override);
    // Both people of the swap are told (core: the requester and the recipient).
    for (const note of result.notify) await this.store.insertOutbox(t, swapOutboxPayload(note));
    const answer = swapAnswer(accepted);
    await ctx.audit.record({ objectType: 'swap_request', objectId: request.id, before: swapAnswer(request), after: { ...answer, override_id: override.id } });
    this.#changed(ctx, t, request.scheduleId);
    return answer;
  }

  /**
   * A schedule with what core needs for questions inside `window`: the overrides that touch it (newest first, at most MAX_OVERRIDES)
   * and the members of the company among the listed people and `alsoMembers` (who left is on vacation).
   */
  async #load(t: Tenant, id: string, lock: 'none' | 'no_key_update', window: Window, alsoMembers: readonly string[] = []): Promise<Loaded> {
    const rec = await this.store.findSchedule(t, id, lock);
    if (rec === null) throw notFound('schedule');
    const members = await this.store.membersAmong(t, [...rec.layers.flatMap((l) => l.members), ...alsoMembers]);
    const to = Math.max(window.to, window.from + 1);
    const { rows: overrides, truncated } = capped(await this.store.overridesIn(t, id, new Date(window.from), new Date(to), MAX_OVERRIDES + 1), MAX_OVERRIDES);
    const calendar = await this.store.vacationsIn(t, window.from, to);
    return { rec, members, overrides, calendar, truncated, converted: coreScheduleOf(rec, overrides, departedOf(rec, members), { from: window.from, to }, calendar) };
  }

  /** The ignored_entries warning of core and the truncation of the overrides: logged (paths and counts, never values) and answered. */
  #warnings(t: Tenant, loaded: Loaded): TimelineWarningAnswer[] {
    const out: TimelineWarningAnswer[] = [];
    const ignored = ignoredWarning(loaded.converted);
    if (ignored !== null) {
      this.logger.warn('oncall.ignored_entries', { orgId: t.orgId, scheduleId: ignored.schedule_id, paths: ignored.paths });
      out.push(ignored);
    }
    if (loaded.truncated) {
      this.logger.warn('oncall.overrides_truncated', { orgId: t.orgId, scheduleId: loaded.rec.id, limit: MAX_OVERRIDES });
      out.push(truncatedWarning(loaded.rec.id, MAX_OVERRIDES));
    }
    return out;
  }

  /** `schedule.changed` for the realtime feed, sent only after the COMMIT of the request. */
  #changed(ctx: RequestContext, t: Tenant, scheduleId: string): void {
    this.realtime?.publish(ctx, t, { type: 'schedule.changed', org_id: t.orgId, env_id: null, at: ctx.now.toISOString(), data: { schedule_id: scheduleId } });
  }
}
