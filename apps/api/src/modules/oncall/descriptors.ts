// Endpoints of T-060 that @dozor/contracts does not have yet, or has with a smaller answer. TODO-contracts: move them to
// packages/contracts/src/oncall and .../policies and drop this file. Every one is additive: a client of the contract keeps working
// (an answer only gains fields, a strict body only gains an optional key).
//
// - `schedules.timeline`: the answer of the contract plus `warnings` (core ignored_entries, T-060 acceptance; overrides_truncated).
// - `schedules.overrides.list`, `schedules.vacations`: what R1 needs to show vacation covers and count overrides (T-062 review).
// - `schedules.layers.update`: the rotation order of one layer, which R1 already calls (apps/web features/oncall/source.ts).
// - `policies.simulate`: the answer of the contract plus the recipients of every step with the fallback marker (T-124), the warnings
//   of core, and an optional `severity` in the body.
import { z } from 'zod';
import { LIMITS, NONE, Severity, Timestamp, USER, Uuid, defineEndpoint, list, text } from '@dozor/contracts/common';
import { LAYER_KINDS, LayerKind, NOBODY_REASONS, Override, Schedule, Timeline, TimelineQuery } from '@dozor/contracts/oncall';
import { MAX_SIMULATED_STEPS, SimulateRequest, SimulatedStep, SnapshotRefId } from '@dozor/contracts/policies';

/** The ids of core warnings and recipients: snapshot ids (uuids here), never anything longer. */
const RefId = z.string().min(1).max(64);
/** core MAX_REPORTED_PATHS. */
const MAX_PATHS = 20;

/** core/oncall ResolveWarning in the words of the API. `ignored_entries`: stored overrides, vacations or restrictions the engine skipped. */
export const OnCallWarning = z.discriminatedUnion('code', [
  z.object({ code: z.literal('ignored_entries'), schedule_id: RefId, paths: z.array(text(200, 1)).max(MAX_PATHS) }),
  z.object({ code: z.literal('primary_equals_reserve'), schedule_id: RefId, user_id: RefId }),
  z.object({ code: z.literal('members_truncated'), schedule_id: RefId }),
  z.object({ code: z.literal('admins_truncated') }),
  /** More overrides touch the question than core was given: the newest `limit` were (Q-44), older ones are not in the answer. */
  z.object({ code: z.literal('overrides_truncated'), schedule_id: RefId, limit: z.int().min(1) }),
]);
export type OnCallWarningAnswer = z.input<typeof OnCallWarning>;

const IdParams = z.strictObject({ id: Uuid });

/** TODO-contracts: `warnings` in the timeline answer; today at most ignored_entries and overrides_truncated. */
export const TimelineAnswer = Timeline.extend({ warnings: list(OnCallWarning, 10) });
export const schedulesTimeline = defineEndpoint({
  ...NONE,
  id: 'schedules.timeline',
  action: 'schedules.view',
  method: 'GET',
  path: '/api/v1/schedules/{id}/timeline',
  auth: USER,
  params: IdParams,
  query: TimelineQuery,
  response: TimelineAnswer,
  summary: 'Resulting segments by layer for a range',
});

/** core MAX_OVERRIDES: the most overrides one answer lists (the newest win, Q-44). */
export const MAX_LISTED_OVERRIDES = 2000;
/**
 * TODO-contracts: an override as stored. `kind` swap: made by an accepted swap request (`swap_request_id`). `created_by` is null when
 * the person who made it left the company. Of two overlapping overrides the one with the later `created_at` wins (Q-44); of the same
 * `created_at` the greater `id`. The list is in that order: the winner of two overlapping overrides comes first.
 */
export const OverrideItem = Override.extend({
  kind: z.enum(['manual', 'swap']),
  created_by: Uuid.nullable(),
  created_at: Timestamp,
  swap_request_id: Uuid.nullable(),
});
export const schedulesOverridesList = defineEndpoint({
  ...NONE,
  id: 'schedules.overrides.list',
  action: 'schedules.view',
  method: 'GET',
  path: '/api/v1/schedules/{id}/overrides',
  auth: USER,
  params: IdParams,
  query: TimelineQuery,
  response: list(OverrideItem, MAX_LISTED_OVERRIDES),
  summary: 'Overrides that touch a range, in winning order: newest created_at first, of the same instant the greater id',
});

export const VACATION_REASONS = ['left_company'] as const;
/**
 * TODO-contracts: a vacation of a layer member over the asked range. There is no vacation calendar in the database yet; the only
 * vacation today is a member listed in a layer who is no longer a member of the company (`left_company`, as the escalation of the worker
 * reads it): core skips them and the next member covers, the rotation does not shift (Q-40).
 */
export const VacationItem = z.object({ user_id: Uuid, starts_at: Timestamp, ends_at: Timestamp, reason: z.enum(VACATION_REASONS) });
export const schedulesVacations = defineEndpoint({
  ...NONE,
  id: 'schedules.vacations',
  action: 'schedules.view',
  method: 'GET',
  path: '/api/v1/schedules/{id}/vacations',
  auth: USER,
  params: IdParams,
  query: TimelineQuery,
  response: list(VacationItem, 2 * LIMITS.layerMembers),
  summary: 'Vacations of the members of a schedule in a range',
});

/** TODO-contracts: the new rotation order of one layer; members may repeat (one person, two shifts of a rotation). */
export const LayerMembersRequest = z.strictObject({ members: z.array(Uuid).min(1).max(LIMITS.layerMembers) });
export const schedulesLayersUpdate = defineEndpoint({
  ...NONE,
  id: 'schedules.layers.update',
  action: 'schedules.manage',
  minRole: 'engineer',
  method: 'PATCH',
  path: '/api/v1/schedules/{id}/layers/{kind}',
  auth: USER,
  params: z.strictObject({ id: Uuid, kind: LayerKind }),
  body: LayerMembersRequest,
  response: Schedule,
  summary: 'Change the rotation order of one layer',
});

const Via = z.object({ schedule_id: RefId, layer: LayerKind });
/** core Fallback: the person is paged because nobody was on call at `via` (Q-40: the company admins). */
export const Fallback = z.object({ to: z.enum(['members', 'admins']), reason: z.enum([...NOBODY_REASONS, 'unknown_schedule']) });
/** core/oncall Recipient. */
export const Recipient = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user'), user_id: RefId, via: Via.nullable(), muted: z.boolean(), fallback: Fallback.optional() }),
  z.object({ type: z.literal('channel'), channel_id: RefId }),
  z.object({
    type: z.literal('nobody'),
    schedule_id: RefId.nullable(),
    layer: z.enum(LAYER_KINDS).nullable(),
    reason: z.enum([...NOBODY_REASONS, 'unknown_schedule', 'invalid_target', 'no_targets']),
  }),
]);
export type RecipientAnswer = z.input<typeof Recipient>;
/** At most every member of every schedule of a step plus the admins; far below this. */
export const MAX_RECIPIENTS = 2000;
export const SimulatedStepAnswer = SimulatedStep.extend({
  /** 0 for the first pass, 1.. for the repeats. */
  cycle: z.int().min(0),
  /** 1-based level inside the cycle. */
  level: z.int().min(1),
  /** Minutes since the start. */
  offset_min: z.int().min(0),
  recipients: list(Recipient, MAX_RECIPIENTS),
  warnings: list(OnCallWarning, 100),
});
/** TODO-contracts: `severity` decides whether a layer restriction mutes a person (critical_only windows); see SIMULATE_SEVERITY. */
export const SimulateBody = SimulateRequest.extend({ severity: Severity.optional() });
export const policiesSimulate = defineEndpoint({
  ...NONE,
  id: 'policies.simulate',
  action: 'policies.view',
  audited: false,
  idempotent: false,
  method: 'POST',
  path: '/api/v1/escalation-policies/{id}/simulate',
  auth: USER,
  params: z.strictObject({ id: SnapshotRefId }),
  body: SimulateBody,
  response: list(SimulatedStepAnswer, MAX_SIMULATED_STEPS),
  status: 200,
  summary: 'Who is notified and when',
});
