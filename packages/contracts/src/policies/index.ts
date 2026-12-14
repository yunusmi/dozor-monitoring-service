import { z } from 'zod';
import { LIMITS, CheckKind, NONE, Name, Severity, Timestamp, USER, Uuid, defineEndpoint, list, text } from '../common/index.ts';

/**
 * Ids that an incident keeps in its copy of the policy (the snapshot rule of T-013 step 2): 1..64 characters of
 * [A-Za-z0-9_-]. A copy of `isSnapshotId` / MAX_SNAPSHOT_ID_LENGTH of @dozor/core/oncall (the tests compare them).
 */
export const SNAPSHOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** The policy id and the ids of its targets: uuids, and never outside the snapshot alphabet even if the id type changes. */
export const SnapshotRefId = Uuid.check(z.refine((s) => SNAPSHOT_ID_PATTERN.test(s), { message: 'not a snapshot id' }));

export const TARGET_LAYERS = ['primary', 'secondary'] as const;
/** A recipient of a step: a schedule (optionally one layer), a user or a channel. */
export const Target = z.discriminatedUnion('type', [
  z.object({ type: z.literal('schedule'), id: SnapshotRefId, layer: z.enum(TARGET_LAYERS).optional() }),
  z.object({ type: z.literal('user'), id: SnapshotRefId }),
  z.object({ type: z.literal('channel'), id: SnapshotRefId }),
]);
export const TargetInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('schedule'), id: SnapshotRefId, layer: z.enum(TARGET_LAYERS).optional() }),
  z.strictObject({ type: z.literal('user'), id: SnapshotRefId }),
  z.strictObject({ type: z.literal('channel'), id: SnapshotRefId }),
]);
export const MAX_STEPS = LIMITS.policySteps;
export const MAX_TARGETS = 20;
export const MAX_REPEAT = LIMITS.policyRepeats;
const delay = z.int().min(0).max(1440);
/** Q-19 (owner, 2026-12-03): the pause before a repeat cycle is set per policy, whole minutes 0..1440, default 15.
 * Copies of MAX_REPEAT_PAUSE_MIN / DEFAULT_REPEAT_PAUSE_MIN of @dozor/core/oncall (the tests compare them). */
export const MAX_REPEAT_PAUSE_MIN = 1440;
export const DEFAULT_REPEAT_PAUSE_MIN = 15;
const repeatPause = z.int().min(0).max(MAX_REPEAT_PAUSE_MIN);
const repeatTimes = z.int().min(0).max(MAX_REPEAT);

export const PolicyStep = z.object({ position: z.int().min(0), delay_min: delay, targets: list(Target, MAX_TARGETS) });
export const PolicyStepInput = z.strictObject({ delay_min: delay, targets: z.array(TargetInput).min(1).max(MAX_TARGETS) });

/** Which incidents the policy applies to; a `null` field is "any". */
export const bindingShape = { service_id: Uuid.nullable(), check_kind: CheckKind.nullable(), severity: Severity.nullable() } as const;
export const Binding = z.object(bindingShape);
export const BindingInput = z.strictObject(bindingShape);

export const Policy = z.object({
  id: SnapshotRefId,
  /**
   * Bumped by the server on every change of the policy. An open incident keeps the copy of the version it started with
   * (Q-56 A); the version tells that copy from the live policy.
   */
  version: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
  name: Name,
  repeat_times: repeatTimes,
  /** Minutes between the last step of a cycle and the first step of the repeat (Q-19). */
  repeat_pause_min: repeatPause,
  steps: list(PolicyStep, MAX_STEPS),
  bindings: list(Binding, 100),
});
export const CreatePolicyRequest = z.strictObject({
  name: Name,
  repeat_times: repeatTimes,
  /** Q-19: a policy created without it gets 15. */
  repeat_pause_min: repeatPause.default(DEFAULT_REPEAT_PAUSE_MIN),
  steps: z.array(PolicyStepInput).min(1).max(MAX_STEPS),
  bindings: z.array(BindingInput).max(100),
});
/** A partial change: an absent field keeps its value (no defaults here, or a rename would reset the pause). */
export const UpdatePolicyRequest = z.strictObject({
  name: Name.optional(),
  repeat_times: repeatTimes.optional(),
  repeat_pause_min: repeatPause.optional(),
  steps: z.array(PolicyStepInput).min(1).max(MAX_STEPS).optional(),
  bindings: z.array(BindingInput).max(100).optional(),
});

/**
 * `POST .../simulate` (API.md gives no body): when the incident would start (now when absent) and its severity, which decides whether a
 * layer restriction (critical_only) mutes the person on call. Without `severity` the server assumes critical, so nobody is muted and the
 * answer shows everyone who could be woken (interim, orchestrator 2026-12-05; a parameter of the API, not a product rule).
 */
export const SimulateRequest = z.strictObject({ start_at: Timestamp.optional(), severity: Severity.optional() });
export const SimulatedStep = z.object({ at: Timestamp, targets: list(Target, MAX_TARGETS) });
/** Every step of every cycle: the steps of a policy times its repeats plus the first run (20 x 21 = 420). */
export const MAX_SIMULATED_STEPS = LIMITS.policySteps * (LIMITS.policyRepeats + 1);
export const SimulateResponse = list(SimulatedStep, MAX_SIMULATED_STEPS);

/** The ids of recipients and warnings: snapshot ids (uuids here), never anything longer. */
const RefId = z.string().min(1).max(64);
/** Copy of NobodyReason of @dozor/core/oncall (the tests compare them; NOBODY_REASONS of the on-call contract is the same list). */
export const NOBODY_REASONS = ['no_layer', 'invalid_layer', 'invalid_schedule', 'all_on_vacation', 'same_as_primary'] as const;
/** Why a person is paged instead of nobody (core Fallback reason): nobody was on call there, or the schedule is gone. */
export const FALLBACK_REASONS = [...NOBODY_REASONS, 'unknown_schedule'] as const;
/** Why a step names nobody (core Recipient nobody): `invalid_target` and `no_targets` are about the step itself, not a schedule. */
export const RECIPIENT_NOBODY_REASONS = [...FALLBACK_REASONS, 'invalid_target', 'no_targets'] as const;
const Via = z.object({ schedule_id: RefId, layer: z.enum(TARGET_LAYERS) });
/** core Fallback: the person is paged because nobody was on call at `via` (Q-40: the company admins). */
export const Fallback = z.object({ to: z.enum(['members', 'admins']), reason: z.enum(FALLBACK_REASONS) });
/**
 * core/oncall Recipient: a person (through a schedule layer `via`, or named directly with `via` null; `muted` by a layer restriction for
 * this severity), a channel, or an explicit nobody with the reason.
 */
export const Recipient = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user'), user_id: RefId, via: Via.nullable(), muted: z.boolean(), fallback: Fallback.optional() }),
  z.object({ type: z.literal('channel'), channel_id: RefId }),
  z.object({ type: z.literal('nobody'), schedule_id: RefId.nullable(), layer: z.enum(TARGET_LAYERS).nullable(), reason: z.enum(RECIPIENT_NOBODY_REASONS) }),
]);
/** Copy of MAX_REPORTED_PATHS of @dozor/core/oncall (the tests compare them). */
export const MAX_REPORTED_PATHS = 20;
/** Copy of MAX_OVERRIDES of @dozor/core/oncall (the tests compare them). */
export const MAX_READ_OVERRIDES = 2000;
/**
 * core/oncall ResolveWarning in the words of the API, plus `overrides_truncated` (more overrides touch a schedule of the step than the
 * engine is given; the newest `limit` were, Q-44). The ignored_entries and overrides_truncated variants are those of the timeline.
 */
export const StepWarning = z.discriminatedUnion('code', [
  z.object({ code: z.literal('ignored_entries'), schedule_id: RefId, paths: list(text(200, 1), MAX_REPORTED_PATHS) }),
  z.object({ code: z.literal('primary_equals_reserve'), schedule_id: RefId, user_id: RefId }),
  z.object({ code: z.literal('members_truncated'), schedule_id: RefId }),
  z.object({ code: z.literal('admins_truncated') }),
  z.object({ code: z.literal('overrides_truncated'), schedule_id: RefId, limit: z.int().min(1).max(MAX_READ_OVERRIDES) }),
]);
/** At most every member of every schedule of a step plus the admins; far below this. */
export const MAX_RECIPIENTS = 2000;
export const MAX_STEP_WARNINGS = 100;
/** A simulated step as the server answers since T-261. A client of `SimulatedStep` reads it unchanged. */
export const SimulatedStepView = SimulatedStep.extend({
  /** 0 for the first pass, 1.. for the repeats. */
  cycle: z.int().min(0).max(MAX_REPEAT),
  /** 1-based level inside the cycle. */
  level: z.int().min(1).max(MAX_STEPS),
  /** Minutes since the start. */
  offset_min: z.int().min(0),
  /** Who is paged at this step, in core's order (the person paged through a layer, the channel, or why nobody). */
  recipients: list(Recipient, MAX_RECIPIENTS),
  warnings: list(StepWarning, MAX_STEP_WARNINGS),
});
export const SimulateView = list(SimulatedStepView, MAX_SIMULATED_STEPS);

const IdParams = z.strictObject({ id: SnapshotRefId });

/** Escalation policies */
export const policiesList = defineEndpoint({ ...NONE, id: 'policies.list', action: 'policies.view', method: 'GET', path: '/api/v1/escalation-policies', auth: USER, response: list(Policy, 200), summary: 'Escalation policies' });

/** Create a policy */
export const policiesCreate = defineEndpoint({ ...NONE, id: 'policies.create', action: 'policies.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/escalation-policies', auth: USER, body: CreatePolicyRequest, response: Policy, summary: 'Create a policy' });

/** Change a policy */
export const policiesUpdate = defineEndpoint({ ...NONE, id: 'policies.update', action: 'policies.manage', minRole: 'engineer', method: 'PATCH', path: '/api/v1/escalation-policies/{id}', auth: USER, params: IdParams, body: UpdatePolicyRequest, response: Policy, summary: 'Change a policy' });

/** Who is notified and when */
export const policiesSimulate = defineEndpoint({ ...NONE, id: 'policies.simulate', action: 'policies.view', audited: false, idempotent: false, method: 'POST', path: '/api/v1/escalation-policies/{id}/simulate', auth: USER, params: IdParams, body: SimulateRequest, response: SimulateView, status: 200, summary: 'Who is notified and when' });

export const endpoints = [policiesList, policiesCreate, policiesUpdate, policiesSimulate] as const;
