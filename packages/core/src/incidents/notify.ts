import type { Incident, IncidentEventDraft, IncidentPatch, Severity } from "./types.ts";

export interface RepeatParams {
  // Given by the caller (BUSINESS_LOGIC: warning 15 min, critical 5 min).
  readonly cooldownMs: Readonly<Record<Severity, number>>;
  // BUSINESS_LOGIC says "repeats on an open incident" and does not say if an acknowledged one still repeats.
  readonly repeatWhenAcknowledged: boolean;
}

export type RepeatDecision =
  | {
      readonly notify: true;
      readonly patch: IncidentPatch;
      readonly events: readonly IncidentEventDraft[];
    }
  | {
      readonly notify: false;
      readonly reason: "resolved" | "maintenance" | "acknowledged" | "cooldown";
      // When the cooldown ends (only for reason "cooldown").
      readonly nextAt: number | null;
    };

// Repeat notification by cooldown, counted from last_notified_at. started_at is never touched.
export function decideRepeatNotification(incident: Incident, input: { at: number; params: RepeatParams }): RepeatDecision {
  const skip = (reason: "resolved" | "maintenance" | "acknowledged"): RepeatDecision => ({
    notify: false,
    reason,
    nextAt: null,
  });
  if (incident.status === "resolved") return skip("resolved");
  if (incident.maintenance) return skip("maintenance");
  if (incident.status === "acknowledged" && !input.params.repeatWhenAcknowledged) return skip("acknowledged");
  if (incident.lastNotifiedAt !== null) {
    const nextAt = incident.lastNotifiedAt + input.params.cooldownMs[incident.severity];
    if (input.at < nextAt) return { notify: false, reason: "cooldown", nextAt };
  }
  return {
    notify: true,
    patch: { lastNotifiedAt: input.at },
    events: [{ type: "notified", at: input.at, actorId: null, data: { reason: "repeat" } }],
  };
}
