import type { Incident, IncidentEventDraft, IncidentPatch, IncidentStatus, TimerCommand } from "./types.ts";

export type TransitionAction = "ack" | "resolve" | "escalate";

export interface TransitionError {
  readonly code: "illegal_transition";
  readonly action: TransitionAction;
  readonly from: IncidentStatus;
}

export type TransitionResult =
  | {
      readonly kind: "changed";
      readonly incident: Incident;
      readonly patch: IncidentPatch;
      readonly events: readonly IncidentEventDraft[];
      readonly timers: readonly TimerCommand[];
    }
  | { readonly kind: "no_change"; readonly incident: Incident }
  | { readonly kind: "error"; readonly error: TransitionError };

const illegal = (action: TransitionAction, from: IncidentStatus): TransitionResult => ({
  kind: "error",
  error: { code: "illegal_transition", action, from },
});

function applied(
  incident: Incident,
  patch: IncidentPatch,
  events: IncidentEventDraft[],
  timers: TimerCommand[],
): TransitionResult {
  return { kind: "changed", incident: { ...incident, ...patch }, patch, events, timers };
}

// triggered -> acknowledged. A repeat is "no change"; acking a resolved incident is illegal.
// Status and the cancellation of all timers are one decision, so they are applied in one transaction.
export function acknowledge(incident: Incident, input: { at: number; actorId: string }): TransitionResult {
  if (incident.status === "acknowledged") return { kind: "no_change", incident };
  if (incident.status === "resolved") return illegal("ack", incident.status);
  const patch: IncidentPatch = {
    status: "acknowledged",
    ackedAt: input.at,
    ackedBy: input.actorId,
    escalateAt: null,
  };
  return applied(
    incident,
    patch,
    [{ type: "acked", at: input.at, actorId: input.actorId, data: { mttaMs: input.at - incident.startedAt } }],
    [{ kind: "cancel_all", incidentId: incident.id }],
  );
}

export type ResolveReason = "auto" | "manual" | "orphaned";

// triggered|acknowledged -> resolved. Resolving a resolved incident is "no change".
export function resolve(
  incident: Incident,
  input: { at: number; actorId: string | null; reason: ResolveReason },
): TransitionResult {
  if (incident.status === "resolved") return { kind: "no_change", incident };
  const patch: IncidentPatch = { status: "resolved", resolvedAt: input.at, escalateAt: null };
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
  );
}

// The escalation timer fired. The flag is set in this decision, i.e. before anything is sent.
// Only an unacknowledged incident escalates; the next level's timer is scheduled if there is one.
export function escalate(
  incident: Incident,
  input: { at: number; level: number; nextEscalateAt: number | null },
): TransitionResult {
  if (incident.status !== "triggered") return illegal("escalate", incident.status);
  const patch: IncidentPatch = { escalated: true, escalateAt: input.nextEscalateAt };
  const timers: TimerCommand[] =
    input.nextEscalateAt === null
      ? []
      : [{ kind: "schedule", incidentId: incident.id, name: "escalate", at: input.nextEscalateAt }];
  return applied(
    incident,
    patch,
    [{ type: "escalated", at: input.at, actorId: null, data: { level: input.level } }],
    timers,
  );
}
