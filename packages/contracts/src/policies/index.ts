import { z } from 'zod';
import { LIMITS, CheckKind, NONE, Name, Severity, Timestamp, USER, Uuid, defineEndpoint, list } from '../common/index.ts';

export const TARGET_LAYERS = ['primary', 'secondary'] as const;
/** A recipient of a step: a schedule (optionally one layer), a user or a channel. */
export const Target = z.discriminatedUnion('type', [
  z.object({ type: z.literal('schedule'), id: Uuid, layer: z.enum(TARGET_LAYERS).optional() }),
  z.object({ type: z.literal('user'), id: Uuid }),
  z.object({ type: z.literal('channel'), id: Uuid }),
]);
export const TargetInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('schedule'), id: Uuid, layer: z.enum(TARGET_LAYERS).optional() }),
  z.strictObject({ type: z.literal('user'), id: Uuid }),
  z.strictObject({ type: z.literal('channel'), id: Uuid }),
]);
export const MAX_STEPS = LIMITS.policySteps;
export const MAX_TARGETS = 20;
export const MAX_REPEAT = LIMITS.policyRepeats;
const delay = z.int().min(0).max(1440);

export const PolicyStep = z.object({ position: z.int().min(0), delay_min: delay, targets: list(Target, MAX_TARGETS) });
export const PolicyStepInput = z.strictObject({ delay_min: delay, targets: z.array(TargetInput).min(1).max(MAX_TARGETS) });

/** Which incidents the policy applies to; a `null` field is "any". */
export const bindingShape = { service_id: Uuid.nullable(), check_kind: CheckKind.nullable(), severity: Severity.nullable() } as const;
export const Binding = z.object(bindingShape);
export const BindingInput = z.strictObject(bindingShape);

export const Policy = z.object({
  id: Uuid,
  name: Name,
  repeat_times: z.int().min(0).max(MAX_REPEAT),
  steps: list(PolicyStep, MAX_STEPS),
  bindings: list(Binding, 100),
});
export const CreatePolicyRequest = z.strictObject({
  name: Name,
  repeat_times: z.int().min(0).max(MAX_REPEAT),
  steps: z.array(PolicyStepInput).min(1).max(MAX_STEPS),
  bindings: z.array(BindingInput).max(100),
});
export const UpdatePolicyRequest = z.strictObject({
  name: Name.optional(),
  repeat_times: z.int().min(0).max(MAX_REPEAT).optional(),
  steps: z.array(PolicyStepInput).min(1).max(MAX_STEPS).optional(),
  bindings: z.array(BindingInput).max(100).optional(),
});

/** `POST .../simulate`: when the incident would start (API.md gives no body). */
export const SimulateRequest = z.strictObject({ start_at: Timestamp.optional() });
export const SimulatedStep = z.object({ at: Timestamp, targets: list(Target, MAX_TARGETS) });
/** Every step of every cycle: the steps of a policy times its repeats plus the first run (20 x 21 = 420). */
export const MAX_SIMULATED_STEPS = LIMITS.policySteps * (LIMITS.policyRepeats + 1);
export const SimulateResponse = list(SimulatedStep, MAX_SIMULATED_STEPS);

const IdParams = z.strictObject({ id: Uuid });

/** Escalation policies */
export const policiesList = defineEndpoint({ ...NONE, id: 'policies.list', method: 'GET', path: '/api/v1/escalation-policies', auth: USER, response: list(Policy, 200), summary: 'Escalation policies' });

/** Create a policy */
export const policiesCreate = defineEndpoint({ ...NONE, id: 'policies.create', minRole: 'engineer', method: 'POST', path: '/api/v1/escalation-policies', auth: USER, body: CreatePolicyRequest, response: Policy, summary: 'Create a policy' });

/** Change a policy */
export const policiesUpdate = defineEndpoint({ ...NONE, id: 'policies.update', minRole: 'engineer', method: 'PATCH', path: '/api/v1/escalation-policies/{id}', auth: USER, params: IdParams, body: UpdatePolicyRequest, response: Policy, summary: 'Change a policy' });

/** Who is notified and when */
export const policiesSimulate = defineEndpoint({ ...NONE, id: 'policies.simulate', audited: false, idempotent: false, method: 'POST', path: '/api/v1/escalation-policies/{id}/simulate', auth: USER, params: IdParams, body: SimulateRequest, response: SimulateResponse, status: 200, summary: 'Who is notified and when' });

export const endpoints = [policiesList, policiesCreate, policiesUpdate, policiesSimulate] as const;
