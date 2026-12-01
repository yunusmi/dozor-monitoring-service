import { expectOf, isFiniteNumber, isPositive } from "./types.ts";
import type { Expect, Incident, IncidentEventDraft, IncidentPatch, Severity } from "./types.ts";

// Every field is an open decision; none has a default.
export interface RepeatParams {
  // Given by the caller (BUSINESS_LOGIC: warning 15 min, critical 5 min).
  readonly cooldownMs: Readonly<Record<Severity, number>>;
  readonly repeatWhenAcknowledged: boolean;
  // Whether an open maintenance window mutes repeats of an incident opened before the window (Q-29).
  readonly muteExistingDuringWindow: boolean;
  // Repeats for an incident whose check was deleted/disabled (it waits for the janitor).
  readonly repeatsForDeletedCheck: "keep" | "mute";
  // Repeats while the check's agent is offline and its results are no_data.
  readonly repeatsWhileNoData: "keep" | "mute";
}

export type RepeatDecision =
  | {
      readonly notify: true;
      readonly patch: IncidentPatch;
      readonly expect: Expect;
      readonly events: readonly IncidentEventDraft[];
    }
  | {
      readonly notify: false;
      readonly reason:
        | "resolved"
        | "maintenance"
        | "window"
        | "acknowledged"
        | "deleted_check"
        | "no_data"
        | "cooldown"
        | "invalid_params";
      // When the cooldown ends (only for reason "cooldown").
      readonly nextAt: number | null;
    };

// Repeat notification by cooldown, counted from last_notified_at. started_at is never touched.
// Invalid numbers fail closed: nothing is sent.
export function decideRepeatNotification(
  incident: Incident,
  input: { at: number; suppressedNow: boolean; checkDeleted: boolean; checkNoData: boolean; params: RepeatParams },
): RepeatDecision {
  const { params } = input;
  const skip = (reason: Exclude<Extract<RepeatDecision, { notify: false }>["reason"], "cooldown">): RepeatDecision => ({
    notify: false,
    reason,
    nextAt: null,
  });
  if (!isFiniteNumber(input.at) || !isPositive(params.cooldownMs.warning) || !isPositive(params.cooldownMs.critical)) {
    return skip("invalid_params");
  }
  if (incident.status === "resolved") return skip("resolved");
  if (incident.maintenance) return skip("maintenance");
  if (input.suppressedNow && params.muteExistingDuringWindow) return skip("window");
  if (incident.status === "acknowledged" && !params.repeatWhenAcknowledged) return skip("acknowledged");
  if (input.checkDeleted && params.repeatsForDeletedCheck === "mute") return skip("deleted_check");
  if (input.checkNoData && params.repeatsWhileNoData === "mute") return skip("no_data");
  if (incident.lastNotifiedAt !== null) {
    const nextAt = incident.lastNotifiedAt + params.cooldownMs[incident.severity];
    if (input.at < nextAt) return { notify: false, reason: "cooldown", nextAt };
  }
  return {
    notify: true,
    patch: { lastNotifiedAt: input.at },
    expect: expectOf(incident),
    events: [{ type: "notified", at: input.at, actorId: null, data: { reason: "repeat" } }],
  };
}
