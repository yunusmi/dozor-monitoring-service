import { expectOf, isCount, isFiniteNumber } from "./types.ts";
import type { Expect, Incident, IncidentEventDraft, IncidentPatch, IncidentStatus, TimerCommand } from "./types.ts";

export type TransitionAction = "ack" | "resolve" | "escalate" | "lift";

export interface TransitionError {
  readonly code: "illegal_transition" | "invalid_input" | "not_due" | "level_mismatch";
  readonly action: TransitionAction;
  readonly from: IncidentStatus;
}

export type NoChangeReason =
  | "already_applied" // a repeat / redelivery
  | "acknowledged" // escalation after ack, policy "ignore"
  | "muted" // maintenance label or a window that mutes
  | "not_muted"
  | "still_in_window"
  | "still_ok"
  | "policy_keep_muted";

export type TransitionResult =
  | {
      readonly kind: "changed";
      readonly incident: Incident;
      readonly patch: IncidentPatch;
      // Precondition for the conditional UPDATE (see Expect).
      readonly expect: Expect;
      readonly events: readonly IncidentEventDraft[];
      readonly timers: readonly TimerCommand[];
      // Whether a notification must go out because of this transition.
      readonly notify: boolean;
    }
  | { readonly kind: "no_change"; readonly incident: Incident; readonly reason: NoChangeReason }
  | { readonly kind: "error"; readonly error: TransitionError };

export const transitionError = (
  code: TransitionError["code"],
  action: TransitionAction,
  from: IncidentStatus,
): TransitionResult => ({ kind: "error", error: { code, action, from } });

export function applied(
  incident: Incident,
  patch: IncidentPatch,
  events: IncidentEventDraft[],
  timers: TimerCommand[],
  notify: boolean,
): TransitionResult {
  return { kind: "changed", incident: { ...incident, ...patch }, patch, expect: expectOf(incident), events, timers, notify };
}

// triggered -> acknowledged. A repeat is "no change"; acking a resolved incident is illegal.
// Status and the cancellation of all timers are one decision, so they are applied in one transaction.
export function acknowledge(incident: Incident, input: { at: number; actorId: string }): TransitionResult {
  if (!isFiniteNumber(input.at) || input.actorId === "") return transitionError("invalid_input", "ack", incident.status);
  if (incident.status === "acknowledged") return { kind: "no_change", incident, reason: "already_applied" };
  if (incident.status === "resolved") return transitionError("illegal_transition", "ack", incident.status);
  const patch: IncidentPatch = { status: "acknowledged", ackedAt: input.at, ackedBy: input.actorId, escalateAt: null };
  return applied(
    incident,
    patch,
    [{ type: "acked", at: input.at, actorId: input.actorId, data: { mttaMs: input.at - incident.startedAt } }],
    [{ kind: "cancel_all", incidentId: incident.id }],
    false,
  );
}

export type ResolveReason = "auto" | "manual" | "orphaned";

// MTTA of an incident resolved straight from "triggered" is not specified: leave acked_at empty,
// or treat the resolution as the acknowledgement.
export type AckOnResolve = "leave_null" | "set_resolved_at";

// triggered|acknowledged -> resolved. Resolving a resolved incident is "no change".
export function resolve(
  incident: Incident,
  input: { at: number; actorId: string | null; reason: ResolveReason; ackOnResolve: AckOnResolve },
): TransitionResult {
  if (!isFiniteNumber(input.at)) return transitionError("invalid_input", "resolve", incident.status);
  if (incident.status === "resolved") return { kind: "no_change", incident, reason: "already_applied" };
  const patch: IncidentPatch = { status: "resolved", resolvedAt: input.at, escalateAt: null };
  if (incident.status === "triggered" && input.ackOnResolve === "set_resolved_at") patch.ackedAt = input.at;
  return applied(
    incident,
    patch,
    [
      {
        type: "resolved",
        at: input.at,
        actorId: input.actorId,
        data: { reason: input.reason, mttrMs: input.at - incident.startedAt },
      },
    ],
    [{ kind: "cancel_all", incidentId: incident.id }],
    false,
  );
}

export interface EscalateParams {
  // The spec says ack cancels the timers; whether a late timer on an acknowledged incident still escalates is open.
  readonly escalateWhenAcknowledged: "allow" | "ignore";
  // Whether an open maintenance window mutes escalation of an incident that was opened before the window (Q-29).
  readonly muteExistingDuringWindow: boolean;
}

// The escalation timer for `level` fired. Idempotent on redelivery (level already reached = no change).
// The flag and the notification time are set in this decision, i.e. before anything is sent, so a repeat
// notification does not go out at the same moment.
export function escalate(
  incident: Incident,
  input: {
    at: number;
    level: number;
    nextEscalateAt: number | null;
    actorId: string | null;
    suppressedNow: boolean;
    params: EscalateParams;
  },
): TransitionResult {
  const { at, level, nextEscalateAt } = input;
  if (!isFiniteNumber(at) || !isCount(level, 1) || (nextEscalateAt !== null && !(isFiniteNumber(nextEscalateAt) && nextEscalateAt > at))) {
    return transitionError("invalid_input", "escalate", incident.status);
  }
  if (incident.status === "resolved") return transitionError("illegal_transition", "escalate", incident.status);
  if (level <= incident.escalationLevel) return { kind: "no_change", incident, reason: "already_applied" };
  if (level !== incident.escalationLevel + 1) return transitionError("level_mismatch", "escalate", incident.status);
  if (incident.status === "acknowledged") {
    if (input.params.escalateWhenAcknowledged === "ignore") return { kind: "no_change", incident, reason: "acknowledged" };
  } else if (incident.escalateAt === null || at < incident.escalateAt) {
    return transitionError("not_due", "escalate", incident.status);
  }
  if (incident.maintenance || (input.suppressedNow && input.params.muteExistingDuringWindow)) {
    return { kind: "no_change", incident, reason: "muted" };
  }
  const timers: TimerCommand[] = [{ kind: "cancel", incidentId: incident.id, name: "escalate" }];
  if (nextEscalateAt !== null) timers.push({ kind: "schedule", incidentId: incident.id, name: "escalate", at: nextEscalateAt });
  return applied(
    incident,
    { escalated: true, escalationLevel: level, escalateAt: nextEscalateAt, lastNotifiedAt: at },
    [
      { type: "escalated", at, actorId: input.actorId, data: { level } },
      { type: "notified", at, actorId: null, data: { reason: "escalation", level } },
    ],
    timers,
    true,
  );
}
