import { z } from 'zod';
import { ClockTime, NONE, boundedRecord, Name, Timestamp, USER, Uuid, defineEndpoint, isAfter, list, text } from '../common/index.ts';

export const LAYER_KINDS = ['primary', 'secondary'] as const;
export const LayerKind = z.enum(LAYER_KINDS);
export const MAX_LAYER_MEMBERS = 100;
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
  timezone: text(64, 1),
  /** Day of the week of the handover; numbering is an open question (Q-32), 0..6 here. */
  handoff_dow: z.int().min(0).max(6),
  handoff_time: ClockTime,
} as const;
export const Schedule = z.object({ id: Uuid, ...scheduleShape, layers: list(Layer, MAX_LAYERS) });
export const CreateScheduleRequest = z.strictObject({ ...scheduleShape, layers: z.array(LayerInput).min(1).max(MAX_LAYERS) });

export const TimelineQuery = z
  .strictObject({ from: Timestamp, to: Timestamp })
  .check(z.refine((q) => isAfter(q.from, q.to), { message: 'to must be after from', path: ['to'] }));
export const SEGMENT_SOURCES = ['rotation', 'override'] as const;
export const TimelineSegment = z.object({
  user_id: Uuid,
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

export const endpoints = [
  defineEndpoint({ ...NONE, id: 'schedules.list', method: 'GET', path: '/api/v1/schedules', auth: USER, response: list(Schedule, 200), summary: 'Schedules' }),
  defineEndpoint({ ...NONE, id: 'schedules.create', method: 'POST', path: '/api/v1/schedules', auth: USER, body: CreateScheduleRequest, response: Schedule, summary: 'Create a schedule' }),
  defineEndpoint({ ...NONE, id: 'schedules.timeline', method: 'GET', path: '/api/v1/schedules/{id}/timeline', auth: USER, params: IdParams, query: TimelineQuery, response: Timeline, summary: 'Resulting segments by layer for a range' }),
  defineEndpoint({ ...NONE, id: 'schedules.overrides.create', method: 'POST', path: '/api/v1/schedules/{id}/overrides', auth: USER, params: IdParams, body: OverrideRequest, response: Override, summary: 'Replace the on-call person for a range' }),
  defineEndpoint({ ...NONE, id: 'schedules.swapRequests.create', method: 'POST', path: '/api/v1/schedules/{id}/swap-requests', auth: USER, params: IdParams, body: SwapRequestInput, response: SwapRequest, summary: 'Ask a colleague to swap a shift' }),
  defineEndpoint({ ...NONE, id: 'swapRequests.accept', method: 'POST', path: '/api/v1/swap-requests/{id}/accept', auth: USER, params: IdParams, response: SwapRequest, status: 200, summary: 'Accept a swap request' }),
] as const;
