// The payload of an outbox row of kind `notify`, source `incident`: what the incident writers (worker engine, escalation timer, agent
// offline sweep; the API's manual open, escalate and release) write and what the worker's notifier reads (T-240: one copy for all of
// them, before it was a copy in apps/api and one in apps/worker). Not an HTTP contract: no endpoint uses it. Keys only, never names,
// addresses or texts.
import { z } from 'zod';

/** Lower-case UUID, as the writers store ids (the notifier refuses any other form as a defect of its writer). */
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/**
 * Who a message goes to; the notifier resolves the people and channels. `admins`: the escalation could not decide its timer (reason
 * escalation_invalid); the admins of the environment are paged, not the plan.
 */
export const NOTIFY_AUDIENCES = ['step0', 'repeat', 'escalation', 'incident', 'recovery', 'admins'] as const;
export type NotifyAudience = (typeof NOTIFY_AUDIENCES)[number];

/**
 * T-212: the plausible range of a decision instant (epoch ms), 2020-01-01 .. 2100-01-01. The scheduled sends of the worker (T-328)
 * use the same bounds (apps/worker/src/notifier/oncall/instants.ts re-exports these).
 */
export const DECISION_AT_MIN = Date.UTC(2020, 0, 1);
export const DECISION_AT_MAX = Date.UTC(2100, 0, 1);
/** T-212: the largest plan base a payload may carry. */
export const PLAN_BASE_MAX = 1_000_000;

export const isDecisionAt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= DECISION_AT_MIN && v <= DECISION_AT_MAX;
export const isPlanBase = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= PLAN_BASE_MAX;

/** The schema the notifier reads an incident message with; a writer that checks its payload checks it with this one. */
export const IncidentNotifySchema = z.strictObject({
  v: z.literal(1),
  source: z.literal('incident'),
  incidentId: uuid,
  envId: uuid,
  severity: z.enum(['warning', 'critical']),
  reason: z.string().min(1).max(64),
  audience: z.enum(NOTIFY_AUDIENCES),
  index: z.number().int().min(0).max(1_000_000).optional(),
  /**
   * T-212: the decision instant (epoch ms) that wrote the message: who is on call is resolved at it, not when the relay sends. Optional:
   * a row without it falls back to the outbox row's created_at. An old consumer rejects a payload that has it (strict schema).
   */
  at: z.number().int().min(DECISION_AT_MIN).max(DECISION_AT_MAX).optional(),
  /** T-212: the plan base of the incident at the decision (core Incident.planBase); absent: the stored one is read. */
  planBase: z.number().int().min(0).max(PLAN_BASE_MAX).optional(),
});
export type IncidentNotify = z.infer<typeof IncidentNotifySchema>;
