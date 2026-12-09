import { z } from 'zod';
import { ClockTime, IanaTimeZone, LIMITS, NONE, boundedRecord, Name, Timestamp, USER, Uuid, defineEndpoint, isAfter, list, text } from '../common/index.ts';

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

const restrictions = boundedRecord(z.union([text(200), z.number().min(-1e9).max(1e9), z.boolean(), z.array(z.union([text(50), z.number().min(-1e9).max(1e9)])).max(50)]), 20).nullable();
const layerShape = {
  kind: LayerKind,
  rotation_days: z.int().min(1).max(365),
  /** In rotation order. */
  members: z.array(Uuid).min(1).max(MAX_LAYER_MEMBERS),
  offset_days: z.int().min(0).max(365),
  /** Time-of-day or weekday restrictions; the structure is not fixed by the spec. */
  restrictions,
} as const;
export const LayerInput = z.strictObject(layerShape);
export const Layer = z.object({ id: Uuid, ...layerShape });

const scheduleShape = {
  name: Name,
  team: text(80).nullable(),
  timezone: IanaTimeZone,
  /** Local date the rotation counts from (Q-32): the first day of the first shift. */
  anchor_date: LocalDate,
  /** Day of the week of the handover, ISO: 1 = Monday ... 7 = Sunday. */
  handoff_dow: z.int().min(1).max(7),
  handoff_time: ClockTime,
} as const;
export const Schedule = z.object({ id: Uuid, ...scheduleShape, layers: list(Layer, MAX_LAYERS) });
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

const slot = { starts_at: Timestamp, ends_at: Timestamp } as const;
const slotOrder = { message: 'ends_at must be after starts_at', path: ['ends_at'] };
export const OverrideRequest = z
  .strictObject({ user_id: Uuid, ...slot })
  .check(z.refine((o) => isAfter(o.starts_at, o.ends_at), slotOrder));
export const Override = z.object({ id: Uuid, schedule_id: Uuid, user_id: Uuid, ...slot, created_by: Uuid });

export const SWAP_STATUSES = ['pending', 'accepted'] as const;
export const SwapRequestInput = z
  .strictObject({ to_user_id: Uuid, ...slot })
  .check(z.refine((o) => isAfter(o.starts_at, o.ends_at), slotOrder));
export const SwapRequest = z.object({
  id: Uuid,
  schedule_id: Uuid,
  from_user_id: Uuid,
  to_user_id: Uuid,
  ...slot,
  status: z.enum(SWAP_STATUSES),
});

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
export const schedulesList = defineEndpoint({ ...NONE, id: 'schedules.list', action: 'schedules.view', method: 'GET', path: '/api/v1/schedules', auth: USER, response: list(Schedule, 200), summary: 'Schedules' });

/** Create a schedule */
export const schedulesCreate = defineEndpoint({ ...NONE, id: 'schedules.create', action: 'schedules.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/schedules', auth: USER, body: CreateScheduleRequest, response: Schedule, summary: 'Create a schedule' });

/** Resulting segments by layer for a range */
export const schedulesTimeline = defineEndpoint({ ...NONE, id: 'schedules.timeline', action: 'schedules.view', method: 'GET', path: '/api/v1/schedules/{id}/timeline', auth: USER, params: IdParams, query: TimelineQuery, response: Timeline, summary: 'Resulting segments by layer for a range' });

/** Replace the on-call person for a range */
export const schedulesOverridesCreate = defineEndpoint({ ...NONE, id: 'schedules.overrides.create', action: 'schedules.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/schedules/{id}/overrides', auth: USER, params: IdParams, body: OverrideRequest, response: Override, summary: 'Replace the on-call person for a range' });

/** Ask a colleague to swap a shift */
export const schedulesSwapRequestsCreate = defineEndpoint({ ...NONE, id: 'schedules.swapRequests.create', action: 'schedules.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/schedules/{id}/swap-requests', auth: USER, params: IdParams, body: SwapRequestInput, response: SwapRequest, summary: 'Ask a colleague to swap a shift' });

/** Accept a swap request */
export const swapRequestsAccept = defineEndpoint({ ...NONE, id: 'swapRequests.accept', action: 'schedules.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/swap-requests/{id}/accept', auth: USER, params: IdParams, response: SwapRequest, status: 200, summary: 'Accept a swap request' });

/**
 * Whether the person of the request is on call now (MeShift). Schedules are company-wide objects every member may view (Q-51 (3)),
 * also one limited to some environments: `schedules.view`, reach `shown`. Only the caller's own state is answered, never who else is.
 */
export const meShift = defineEndpoint({ ...NONE, id: 'me.shift', action: 'schedules.view', method: 'GET', path: '/api/v1/me/shift', auth: USER, response: MeShift, summary: 'Whether I am on call now' });

export const endpoints = [schedulesList, schedulesCreate, schedulesTimeline, schedulesOverridesCreate, schedulesSwapRequestsCreate, swapRequestsAccept, meShift] as const;
