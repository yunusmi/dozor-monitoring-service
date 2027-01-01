import { z } from 'zod';
import {
  ClockTime,
  IanaTimeZone,
  LIMITS,
  NONE,
  Name,
  NoContent,
  Page,
  Timestamp,
  USER,
  Uuid,
  boundedRecord,
  defineEndpoint,
  isAfter,
  list,
  pageQueryShape,
  text,
} from '../common/index.ts';

/** A calendar date `YYYY-MM-DD` (no time zone), year 1970..9999; an impossible date such as 02-30 is refused. */
export const LocalDate = z
  .string()
  .length(10)
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .check(
    z.refine(
      (d) => {
        const t = new Date(`${d}T00:00:00Z`);
        return Number.isFinite(t.getTime()) && t.toISOString().startsWith(d) && t.getUTCFullYear() >= 1970;
      },
      { message: 'not a calendar date' },
    ),
  );
export const LAYER_KINDS = ['primary', 'secondary'] as const;
export const LayerKind = z.enum(LAYER_KINDS);
export const MAX_LAYER_MEMBERS = LIMITS.layerMembers;
export const MAX_LAYERS = 10;

/** The one restriction record of a layer as the contract had it before T-261: kept for old clients, both ways. */
const restrictionRecord = boundedRecord(z.union([text(200), z.number().min(-1e9).max(1e9), z.boolean(), z.array(z.union([text(50), z.number().min(-1e9).max(1e9)])).max(50)]), 20);
/** Copy of MAX_RESTRICTIONS of @dozor/core/oncall (the tests compare them): the engine applies at most this many per layer. */
export const MAX_RESTRICTIONS = 10;
export const RESTRICTION_TYPES = ['critical_only'] as const;
/** A local time of day as core reads it: `HH:MM` or `HH:MM:SS`; whether it is a real time (and `24:00` only as `to`) is core's check. */
const RestrictionClock = z.string().min(5).max(8).regex(/^\d{2}:\d{2}(?::\d{2})?$/);
const restrictionShape = { type: z.enum(RESTRICTION_TYPES), from: RestrictionClock, to: RestrictionClock } as const;
/**
 * A layer restriction (core Restriction): during the local window from..to of the schedule's zone only critical alerts page the person
 * on call of this layer. `to` may be `24:00`; from after to wraps midnight; from equal to to is refused (core validateSchedule).
 */
export const LayerRestriction = z.object(restrictionShape);
export const LayerRestrictionInput = z.strictObject(restrictionShape);
const layerShape = {
  kind: LayerKind,
  rotation_days: z.int().min(1).max(365),
  /** In rotation order. */
  members: z.array(Uuid).min(1).max(MAX_LAYER_MEMBERS),
  offset_days: z.int().min(0).max(365),
  /** One record (the first restriction of the layer, see `restriction_list`); null for none. */
  restrictions: restrictionRecord.nullable(),
} as const;
/**
 * A layer of a new schedule. `restrictions`: null for none, one record `{type, from, to}` (before T-261), or a list of them (T-261,
 * at most MAX_RESTRICTIONS; an empty list is none). The server accepts only records of the LayerRestriction shape.
 */
export const LayerInput = z.strictObject({ ...layerShape, restrictions: z.union([z.array(LayerRestrictionInput).max(MAX_RESTRICTIONS), restrictionRecord]).nullable() });
export const Layer = z.object({ id: Uuid, ...layerShape });
/** A layer as the server answers since T-261: `restriction_list` holds every restriction the engine applies, in stored order. */
export const LayerView = Layer.extend({ restriction_list: list(LayerRestriction, MAX_RESTRICTIONS) });

/** Day of the week of the handover, ISO: 1 = Monday ... 7 = Sunday. */
const HandoffDow = z.int().min(1).max(7);
const scheduleShape = {
  name: Name,
  team: text(80).nullable(),
  timezone: IanaTimeZone,
  /** Local date the rotation counts from (Q-32): the first day of the first shift. */
  anchor_date: LocalDate,
  /** Day of the week of the handover, ISO: 1 = Monday ... 7 = Sunday. */
  handoff_dow: HandoffDow,
  handoff_time: ClockTime,
} as const;
export const Schedule = z.object({ id: Uuid, ...scheduleShape, layers: list(Layer, MAX_LAYERS) });
/** A schedule as the server answers since T-261 (layers with `restriction_list`); a client of `Schedule` reads it unchanged. */
export const ScheduleView = Schedule.extend({ layers: list(LayerView, MAX_LAYERS) });
export const CreateScheduleRequest = z.strictObject({ ...scheduleShape, layers: z.array(LayerInput).min(1).max(MAX_LAYERS) });

export const TimelineQuery = z
  .strictObject({ from: Timestamp, to: Timestamp })
  .check(
    z.refine((q) => isAfter(q.from, q.to), { message: 'to must be after from', path: ['to'] }),
    z.refine((q) => Date.parse(q.to) - Date.parse(q.from) <= LIMITS.timelineRangeDays * 86_400_000, { message: 'range is at most 731 days', path: ['to'] }),
  );
/** The names of @dozor/core/oncall: a segment comes from an override or from the layer rotation. */
export const SEGMENT_SOURCES = ['override', 'layer'] as const;
/**
 * Why nobody is on call in a segment (NobodyReason of @dozor/core/oncall; the tests compare them). `same_as_primary`: the
 * reserve would be the primary person at that moment, which Q-40 forbids, so the reserve layer has nobody there.
 */
export const NOBODY_REASONS = ['no_layer', 'invalid_layer', 'invalid_schedule', 'all_on_vacation', 'same_as_primary'] as const;
export const TimelineSegment = z.object({
  /** Null when nobody is on call; then `nobody` says why. */
  user_id: Uuid.nullable(),
  nobody: z.enum(NOBODY_REASONS).optional(),
  starts_at: Timestamp,
  ends_at: Timestamp,
  source: z.enum(SEGMENT_SOURCES),
});
export const LayerTimeline = z.object({ layer_id: Uuid, kind: LayerKind, segments: list(TimelineSegment, 5000) });
export const Timeline = z.object({ layers: list(LayerTimeline, MAX_LAYERS) });

/** The ids a warning names: ids of stored rows (uuids here), never anything longer. */
const WarningRefId = z.string().min(1).max(64);
/** Copy of MAX_REPORTED_PATHS of @dozor/core/oncall (the tests compare them). */
export const MAX_REPORTED_PATHS = 20;
/** Copy of MAX_OVERRIDES of @dozor/core/oncall (the tests compare them): the newest this many overrides of a schedule answer a question (Q-44). */
export const MAX_LISTED_OVERRIDES = 2000;
/**
 * What the server says about a timeline it computed (core ResolveWarning in the words of the API). `ignored_entries`: stored overrides,
 * vacations or restrictions the engine skipped (paths only, never values). `overrides_truncated`: more overrides touch the range than
 * the engine is given; the newest `limit` were (Q-44), older ones are not in the answer.
 */
export const TimelineWarning = z.discriminatedUnion('code', [
  z.object({ code: z.literal('ignored_entries'), schedule_id: WarningRefId, paths: list(text(200, 1), MAX_REPORTED_PATHS) }),
  z.object({ code: z.literal('overrides_truncated'), schedule_id: WarningRefId, limit: z.int().min(1).max(MAX_LISTED_OVERRIDES) }),
]);
export const MAX_TIMELINE_WARNINGS = 10;
/** A timeline as the server answers since T-261: the warnings of the computation. A client of `Timeline` reads it unchanged. */
export const TimelineView = Timeline.extend({ warnings: list(TimelineWarning, MAX_TIMELINE_WARNINGS) });

const slot = { starts_at: Timestamp, ends_at: Timestamp } as const;
const slotOrder = { message: 'ends_at must be after starts_at', path: ['ends_at'] };
export const OverrideRequest = z
  .strictObject({ user_id: Uuid, ...slot })
  .check(z.refine((o) => isAfter(o.starts_at, o.ends_at), slotOrder));
export const Override = z.object({ id: Uuid, schedule_id: Uuid, user_id: Uuid, ...slot, created_by: Uuid });

export const OVERRIDE_KINDS = ['manual', 'swap'] as const;
/**
 * An override as stored. `kind` swap: made by an accepted swap request (`swap_request_id`). `created_by` is null when the person who
 * made it left the company. Of two overlapping overrides the one with the later `created_at` wins (Q-44); of the same `created_at` the
 * greater `id`.
 */
export const OverrideItem = Override.extend({
  kind: z.enum(OVERRIDE_KINDS),
  created_by: Uuid.nullable(),
  created_at: Timestamp,
  swap_request_id: Uuid.nullable(),
});

export const VACATION_REASONS = ['left_company', 'vacation'] as const;
/** Employee absences clipped to the schedule range. A departed layer member is away for the entire range. */
export const VacationItem = z.object({ user_id: Uuid, starts_at: Timestamp, ends_at: Timestamp, reason: z.enum(VACATION_REASONS) });
/**
 * Calendar capacity (owner, 2027-01-01): a company of about 500 members with about 5 vacations each a year never meets limit_reached within
 * the 731 days around a vacation. A schedule lists at most the calendar plus one departure per member of both layers, which is core's
 * MAX_VACATIONS (10 000): MAX_CALENDAR_VACATIONS + 2 * LIMITS.layerMembers <= MAX_LISTED_VACATIONS.
 */
export const MAX_LISTED_VACATIONS = 10_000;
export const MAX_CALENDAR_VACATIONS = 9000;
/** Exact, half-open instants, independent of the currently displayed schedule and its zone. */
export const VacationRequest = z.strictObject({ user_id: Uuid, ...slot }).check(
  z.refine((v) => isAfter(v.starts_at, v.ends_at), slotOrder),
  z.refine((v) => Date.parse(v.ends_at) - Date.parse(v.starts_at) <= LIMITS.timelineRangeDays * 86_400_000, { message: 'range is at most 731 days', path: ['ends_at'] }),
);
export const Vacation = z.object({ id: Uuid, user_id: Uuid, ...slot });


/**
 * The new rotation order of one layer; members may repeat (one person, two shifts of a rotation).
 * `expected_members` (T-367): the version of the order the client edited, i.e. the layer's `members` exactly as it read them. When it
 * no longer equals the stored order (somebody saved meanwhile) the change is refused with 409 `conflict` and nothing is written. Absent:
 * no check, the last save wins (clients before T-367).
 */
export const LayerMembersRequest = z.strictObject({
  members: z.array(Uuid).min(1).max(MAX_LAYER_MEMBERS),
  expected_members: z.array(Uuid).min(1).max(MAX_LAYER_MEMBERS).optional(),
});

/** The length of a shift of a layer in days (`schedule_layers.rotation_days`, CHECK 1..365). */
const RotationDays = z.int().min(1).max(365);
/** How many days a layer lags the start of the rotation (`schedule_layers.offset_days`, CHECK 0..365). */
const OffsetDays = z.int().min(0).max(365);

/**
 * The settings of a layer as the client read them (T-387): `rotation_days`, `offset_days` and `restrictions` = the layer's
 * `restriction_list` exactly as answered, each element `{type, from, to}` (an empty list for none). This is the version of the settings:
 * no version column exists.
 */
export const LayerSettingsVersion = z.strictObject({
  rotation_days: RotationDays,
  offset_days: OffsetDays,
  restrictions: z.array(LayerRestrictionInput).max(MAX_RESTRICTIONS),
});

/**
 * The new settings of one layer (T-387), all three at once: the shift length, the lag, the restrictions (null or an empty list for
 * none; every element exactly `{type, from, to}`, whether the times are usable is core's check). The members and their order are
 * `LayerMembersRequest`; the handoff day and time belong to the whole schedule. `expected` is required: when the stored settings no
 * longer equal it (somebody saved meanwhile) the change is refused with 409 `conflict` (field `body.expected`) and nothing is written.
 */
export const LayerSettingsRequest = z.strictObject({
  rotation_days: RotationDays,
  offset_days: OffsetDays,
  restrictions: z.array(LayerRestrictionInput).max(MAX_RESTRICTIONS).nullable(),
  expected: LayerSettingsVersion,
});

/**
 * The handover of a schedule as the client read it (T-429): `handoff_dow` and `handoff_time` exactly as answered. This is the version of
 * the handover: no version column exists.
 */
export const ScheduleHandoffVersion = z.strictObject({ handoff_dow: HandoffDow, handoff_time: ClockTime });

/**
 * A new handover of a schedule (T-429, owner answers Q-139 and Q-142), shared by every layer. The rotation is not drawn again from the
 * start: the change takes effect from the next handover after now. The shift that holds now stretches or shrinks to the first new
 * handover (of the primary layer; the other layers keep their lag), and the person on call now in each layer stays on until then. The
 * server moves `anchor_date` to the new weekday and turns each layer's `members` round (the same cyclic order, another first person),
 * so the rotation goes on in the same order after the new handover; `members` therefore changes too (its version, `expected_members`,
 * with it). Past shifts are computed from the moved anchor, so they redraw on the timeline (as for a new shift length, Q-140).
 * `expected` is required: when the stored handover no longer equals it the change is refused with 409 `conflict` (field
 * `body.expected`) and nothing is written. The same handover as stored changes nothing.
 */
export const ScheduleUpdateRequest = z.strictObject({ handoff_dow: HandoffDow, handoff_time: ClockTime, expected: ScheduleHandoffVersion });

/**
 * `declined`: the person asked said no; `cancelled`: the person who asked withdrew it; `expired`: the shift started while it was pending
 * (the worker's sweep, T-260). Only `pending` can change, once.
 */
export const SWAP_STATUSES = ['pending', 'accepted', 'declined', 'cancelled', 'expired'] as const;
export const SwapStatus = z.enum(SWAP_STATUSES);
export const SwapRequestInput = z
  .strictObject({ to_user_id: Uuid, ...slot })
  .check(z.refine((o) => isAfter(o.starts_at, o.ends_at), slotOrder));
export const SwapRequest = z.object({
  id: Uuid,
  schedule_id: Uuid,
  from_user_id: Uuid,
  to_user_id: Uuid,
  ...slot,
  status: SwapStatus,
  created_at: Timestamp,
  /** When it stopped being pending; null while pending. */
  decided_at: Timestamp.nullable(),
});
export const SWAP_DIRECTIONS = ['incoming', 'outgoing'] as const;
/**
 * The swap requests of the person of the request, newest first (`created_at`, then `id`), paged. `status`: only those; `direction`:
 * `incoming` the person was asked, `outgoing` the person asked; both when absent. A request still `pending` after its shift started is
 * listed as stored until the worker marks it expired; it can no longer be accepted, declined or cancelled.
 */
export const MySwapRequestsQuery = z.strictObject({ ...pageQueryShape, status: SwapStatus.optional(), direction: z.enum(SWAP_DIRECTIONS).optional() });

const IdParams = z.strictObject({ id: Uuid });

/**
 * "Am I on call now" of the person of the request in this company (T-311, web T-066 and the desktop alerts of the shell): on call in a
 * layer (primary or reserve) of any schedule of the company right now, overrides applied, as the notifier's only_on_shift reads it
 * (except members who left the company: here they count as on vacation, the notifier does not yet, T-335).
 * `until`: the end of the continuous stretch of on-call time that holds now, over every schedule and layer; null when the person is
 * not on call, or when the stretch reaches past the horizon the server looks at (the client asks again, it polls).
 */
export const MeShift = z.object({ on_shift: z.boolean(), until: Timestamp.nullable() });

/** Schedules */
export const schedulesList = defineEndpoint({ ...NONE, id: 'schedules.list', action: 'schedules.view', method: 'GET', path: '/api/v1/schedules', auth: USER, response: list(ScheduleView, 200), summary: 'Schedules' });

/** Create a schedule */
export const schedulesCreate = defineEndpoint({ ...NONE, id: 'schedules.create', action: 'schedules.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/schedules', auth: USER, body: CreateScheduleRequest, response: ScheduleView, summary: 'Create a schedule' });

/** Resulting segments by layer for a range, with the warnings of the computation */
export const schedulesTimeline = defineEndpoint({ ...NONE, id: 'schedules.timeline', action: 'schedules.view', method: 'GET', path: '/api/v1/schedules/{id}/timeline', auth: USER, params: IdParams, query: TimelineQuery, response: TimelineView, summary: 'Resulting segments by layer for a range' });

/** The overrides that touch a range, in winning order (Q-44): the newest `created_at` first, of the same instant the greater id. */
export const schedulesOverridesList = defineEndpoint({ ...NONE, id: 'schedules.overrides.list', action: 'schedules.view', method: 'GET', path: '/api/v1/schedules/{id}/overrides', auth: USER, params: IdParams, query: TimelineQuery, response: list(OverrideItem, MAX_LISTED_OVERRIDES), summary: 'Overrides that touch a range, in winning order' });

/** Replace the on-call person for a range */
export const schedulesOverridesCreate = defineEndpoint({ ...NONE, id: 'schedules.overrides.create', action: 'schedules.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/schedules/{id}/overrides', auth: USER, params: IdParams, body: OverrideRequest, response: Override, summary: 'Replace the on-call person for a range' });

/**
 * Delete an override of the schedule (T-367, owner answer to T-351): an engineer or above, audited. An override that has ended already
 * is kept (409 `invalid_state`, the history of who was on call stays); one that is running is removed whole. A deletion that would put
 * one person on both layers at once (Q-40) is refused (409 `invalid_state`). A swap override can be deleted too; the swap request stays
 * accepted.
 */
export const schedulesOverridesDelete = defineEndpoint({ ...NONE, id: 'schedules.overrides.delete', action: 'schedules.manage', minRole: 'engineer', method: 'DELETE', path: '/api/v1/schedules/{id}/overrides/{override_id}', auth: USER, params: z.strictObject({ id: Uuid, override_id: Uuid }), response: NoContent, status: 204, summary: 'Delete an override' });

/** Company-wide vacation calendar. Reads return the uncut intervals that touch the requested window. */
export const vacationsList = defineEndpoint({ ...NONE, id: 'vacations.list', action: 'schedules.view', method: 'GET', path: '/api/v1/vacations', auth: USER, query: TimelineQuery, response: list(Vacation, MAX_CALENDAR_VACATIONS), summary: 'List company vacations in a range' });
export const vacationsCreate = defineEndpoint({ ...NONE, id: 'vacations.create', action: 'schedules.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/vacations', auth: USER, body: VacationRequest, response: Vacation, summary: 'Create a vacation' });
export const vacationsUpdate = defineEndpoint({ ...NONE, id: 'vacations.update', action: 'schedules.manage', minRole: 'engineer', method: 'PATCH', path: '/api/v1/vacations/{id}', auth: USER, params: IdParams, body: VacationRequest, response: Vacation, summary: 'Change a vacation' });
export const vacationsDelete = defineEndpoint({ ...NONE, id: 'vacations.delete', action: 'schedules.manage', minRole: 'engineer', method: 'DELETE', path: '/api/v1/vacations/{id}', auth: USER, params: IdParams, response: NoContent, status: 204, summary: 'Delete a vacation' });

/** Vacations of the members of a schedule in a range (see VacationItem) */
export const schedulesVacations = defineEndpoint({ ...NONE, id: 'schedules.vacations', action: 'schedules.view', method: 'GET', path: '/api/v1/schedules/{id}/vacations', auth: USER, params: IdParams, query: TimelineQuery, response: list(VacationItem, MAX_LISTED_VACATIONS), summary: 'Vacations of the members of a schedule in a range' });

/** Change the rotation order of one layer */
export const schedulesLayersUpdate = defineEndpoint({ ...NONE, id: 'schedules.layers.update', action: 'schedules.manage', minRole: 'engineer', method: 'PATCH', path: '/api/v1/schedules/{id}/layers/{kind}', auth: USER, params: z.strictObject({ id: Uuid, kind: LayerKind }), body: LayerMembersRequest, response: ScheduleView, summary: 'Change the rotation order of one layer' });

/**
 * Replace the settings of one layer (T-387): shift length, lag and restrictions, with the version the client read (`expected`).
 * An engineer or above, audited; the same checks as a new schedule (core) and Q-40 over the next 120 days, under the schedule lock.
 */
export const schedulesLayersSettings = defineEndpoint({ ...NONE, id: 'schedules.layers.settings', action: 'schedules.manage', minRole: 'engineer', method: 'PUT', path: '/api/v1/schedules/{id}/layers/{kind}/settings', auth: USER, params: z.strictObject({ id: Uuid, kind: LayerKind }), body: LayerSettingsRequest, response: ScheduleView, summary: 'Replace the settings of one layer' });

/**
 * Change the handover day and time of a schedule (T-429, ScheduleUpdateRequest): an engineer or above, audited, under the schedule
 * lock with the version the client read (`expected`); Q-40 over the next 120 days. Answers the schedule as stored (the moved anchor and
 * the turned member lists).
 */
export const schedulesUpdate = defineEndpoint({ ...NONE, id: 'schedules.update', action: 'schedules.manage', minRole: 'engineer', method: 'PATCH', path: '/api/v1/schedules/{id}', auth: USER, params: IdParams, body: ScheduleUpdateRequest, response: ScheduleView, summary: 'Change the handover of a schedule' });

/** Ask a colleague to swap a shift */
export const schedulesSwapRequestsCreate = defineEndpoint({ ...NONE, id: 'schedules.swapRequests.create', action: 'schedules.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/schedules/{id}/swap-requests', auth: USER, params: IdParams, body: SwapRequestInput, response: SwapRequest, summary: 'Ask a colleague to swap a shift' });

/**
 * Accept a swap request: only the person asked (core acceptSwap). Action `swaps.accept` (Q-58, T-469): the person asked may answer
 * also when limited to some environments; anybody else is answered as before (a limited member `env_scope_denied`).
 */
export const swapRequestsAccept = defineEndpoint({ ...NONE, id: 'swapRequests.accept', action: 'swaps.accept', minRole: 'engineer', method: 'POST', path: '/api/v1/swap-requests/{id}/accept', auth: USER, params: IdParams, response: SwapRequest, status: 200, summary: 'Accept a swap request' });

/**
 * Decline a pending swap request: only the person asked (core declineSwap), before the shift starts; the person who asked is told.
 * The same action and role as accept (`swaps.accept`, T-469; whether a viewer may take part in swaps is owner question Q-109).
 */
export const swapRequestsDecline = defineEndpoint({ ...NONE, id: 'swapRequests.decline', action: 'swaps.accept', minRole: 'engineer', method: 'POST', path: '/api/v1/swap-requests/{id}/decline', auth: USER, params: IdParams, response: SwapRequest, status: 200, summary: 'Decline a swap request' });

/** Withdraw a pending swap request: only the person who asked (core cancelSwap), before the shift starts; the person asked is told. */
export const swapRequestsCancel = defineEndpoint({ ...NONE, id: 'swapRequests.cancel', action: 'schedules.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/swap-requests/{id}/cancel', auth: USER, params: IdParams, response: SwapRequest, status: 200, summary: 'Cancel a swap request' });

/** My swap requests, asked and asking (MySwapRequestsQuery). Viewing, like the schedules: every member, also a limited one. */
export const meSwapRequests = defineEndpoint({ ...NONE, id: 'me.swapRequests.list', action: 'schedules.view', method: 'GET', path: '/api/v1/me/swap-requests', auth: USER, query: MySwapRequestsQuery, response: Page(SwapRequest), summary: 'My swap requests' });

/**
 * Whether the person of the request is on call now (MeShift). Schedules are company-wide objects every member may view (Q-51 (3)),
 * also one limited to some environments: `schedules.view`, reach `shown`. Only the caller's own state is answered, never who else is.
 */
export const meShift = defineEndpoint({ ...NONE, id: 'me.shift', action: 'schedules.view', method: 'GET', path: '/api/v1/me/shift', auth: USER, response: MeShift, summary: 'Whether I am on call now' });

export const endpoints = [
  schedulesList,
  schedulesCreate,
  schedulesTimeline,
  schedulesOverridesCreate,
  schedulesSwapRequestsCreate,
  swapRequestsAccept,
  meShift,
  schedulesOverridesList,
  schedulesVacations,
  schedulesLayersUpdate,
  swapRequestsDecline,
  swapRequestsCancel,
  meSwapRequests,
  schedulesOverridesDelete,
  schedulesLayersSettings,
  schedulesUpdate,
  vacationsList,
  vacationsCreate,
  vacationsUpdate,
  vacationsDelete,
] as const;
