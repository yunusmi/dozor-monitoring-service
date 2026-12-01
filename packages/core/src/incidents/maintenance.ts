import { applied, transitionError } from "./fsm.ts";
import type { TransitionResult } from "./fsm.ts";
import { isFiniteNumber, isPositive } from "./types.ts";
import type { Incident, IncidentEventDraft, IncidentPatch, TimerCommand } from "./types.ts";

export interface MaintenanceWindow {
  readonly startsAt: number;
  readonly endsAt: number;
  readonly serviceIds: readonly string[];
  readonly suppressAlerts: boolean;
}

// A group of services (an agent serves several) is suppressed when all of them, or any of them, are in a window.
export type SuppressWhen = "all_services" | "any_service";

// Occurrences of repeating windows are expanded by the caller.
export function isSuppressedByMaintenance(windows: readonly MaintenanceWindow[], serviceId: string, at: number): boolean {
  return windows.some((w) => w.suppressAlerts && w.startsAt <= at && at < w.endsAt && w.serviceIds.includes(serviceId));
}

export function isSuppressedForServices(
  windows: readonly MaintenanceWindow[],
  serviceIds: readonly string[],
  at: number,
  when: SuppressWhen,
): boolean {
  if (serviceIds.length === 0) return false;
  const test = (s: string): boolean => isSuppressedByMaintenance(windows, s, at);
  return when === "all_services" ? serviceIds.every(test) : serviceIds.some(test);
}

// Q-29: what happens to an incident opened inside a window when the window is over and it still fails.
export type OnWindowEnd = "lift_and_notify" | "keep_muted";

export interface LiftParams {
  readonly onWindowEnd: OnWindowEnd;
  readonly escalationDelayMs: number | null;
}

// Call on a failing run (or a timer) of an incident that carries the maintenance label. Lifts the label,
// notifies and schedules escalation (only while nobody acknowledged it).
export function decideMaintenanceLift(input: {
  at: number;
  incident: Incident;
  stillFailing: boolean;
  windows: readonly MaintenanceWindow[];
  serviceIds: readonly string[];
  suppressWhen: SuppressWhen;
  params: LiftParams;
}): TransitionResult {
  const { at, incident, params } = input;
  if (!isFiniteNumber(at) || (params.escalationDelayMs !== null && !isPositive(params.escalationDelayMs))) {
    return transitionError("invalid_input", "lift", incident.status);
  }
  if (!incident.maintenance || incident.status === "resolved") return { kind: "no_change", incident, reason: "not_muted" };
  if (isSuppressedForServices(input.windows, input.serviceIds, at, input.suppressWhen)) {
    return { kind: "no_change", incident, reason: "still_in_window" };
  }
  if (!input.stillFailing) return { kind: "no_change", incident, reason: "still_ok" };
  if (params.onWindowEnd === "keep_muted") return { kind: "no_change", incident, reason: "policy_keep_muted" };
  const patch: IncidentPatch = { maintenance: false };
  const events: IncidentEventDraft[] = [{ type: "note", at, actorId: null, data: { kind: "maintenance_lifted" } }];
  const timers: TimerCommand[] = [];
  const notify = incident.status === "triggered";
  if (notify) {
    patch.lastNotifiedAt = at;
    events.push({ type: "notified", at, actorId: null, data: { reason: "maintenance_ended" } });
    if (params.escalationDelayMs !== null) {
      patch.escalateAt = at + params.escalationDelayMs;
      timers.push({ kind: "schedule", incidentId: incident.id, name: "escalate", at: at + params.escalationDelayMs });
    }
  }
  return applied(incident, patch, events, timers, notify);
}
