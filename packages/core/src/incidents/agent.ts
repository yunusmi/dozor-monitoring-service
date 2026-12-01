import { isSuppressedByMaintenance } from "./opening.ts";
import type { MaintenanceWindow } from "./opening.ts";
import { resolve } from "./fsm.ts";
import type { Incident, IncidentEventDraft, Severity, TimerCommand } from "./types.ts";

export const AGENT_OFFLINE_AFTER_MS = 60_000;

export interface AgentRef {
  readonly id: string;
  readonly envId: string;
  readonly lastSeenAt: number;
  // Services whose checks run on this agent; used for the maintenance label.
  readonly serviceIds: readonly string[];
  readonly checkIds: readonly string[];
}

export type AgentDecision =
  | { readonly action: "none"; readonly reason: "online" | "already_open" }
  | {
      readonly action: "open";
      readonly incident: Incident;
      readonly events: readonly IncidentEventDraft[];
      readonly timers: readonly TimerCommand[];
      readonly notify: boolean;
      // Results of these checks are recorded as no_data, they never alert.
      readonly noDataCheckIds: readonly string[];
    };

// One separate incident when an agent has been silent longer than the threshold (> 60 s).
export function decideAgentOffline(input: {
  at: number;
  agent: AgentRef;
  openIncidents: readonly Incident[];
  maintenanceWindows: readonly MaintenanceWindow[];
  newIncidentId: string;
  severity: Severity;
  escalationDelayMs: number | null;
  offlineAfterMs?: number;
}): AgentDecision {
  const { at, agent } = input;
  if (at - agent.lastSeenAt <= (input.offlineAfterMs ?? AGENT_OFFLINE_AFTER_MS)) {
    return { action: "none", reason: "online" };
  }
  const exists = input.openIncidents.some(
    (i) => i.kind === "agent_offline" && i.agentId === agent.id && i.status !== "resolved",
  );
  if (exists) return { action: "none", reason: "already_open" };
  const suppressed =
    agent.serviceIds.length > 0 && agent.serviceIds.every((s) => isSuppressedByMaintenance(input.maintenanceWindows, s, at));
  const notify = !suppressed;
  const escalateAt = notify && input.escalationDelayMs !== null ? at + input.escalationDelayMs : null;
  const incident: Incident = {
    id: input.newIncidentId,
    kind: "agent_offline",
    envId: agent.envId,
    rootCheckId: null,
    rootServiceId: null,
    agentId: agent.id,
    severity: input.severity,
    status: "triggered",
    startedAt: at,
    ackedAt: null,
    ackedBy: null,
    resolvedAt: null,
    escalated: false,
    lastNotifiedAt: notify ? at : null,
    lastAlertAt: at,
    escalateAt,
    maintenance: suppressed,
  };
  const events: IncidentEventDraft[] = [
    { type: "opened", at, actorId: null, data: { agentId: agent.id, maintenance: suppressed } },
  ];
  if (notify) events.push({ type: "notified", at, actorId: null, data: { reason: "opened" } });
  return {
    action: "open",
    incident,
    events,
    timers: escalateAt === null ? [] : [{ kind: "schedule", incidentId: incident.id, name: "escalate", at: escalateAt }],
    notify,
    noDataCheckIds: agent.checkIds,
  };
}

// The agent is back: its offline incident closes (idempotent), its checks return to real results.
export function decideAgentOnline(input: { at: number; agentId: string; openIncidents: readonly Incident[] }) {
  const open = input.openIncidents.find(
    (i) => i.kind === "agent_offline" && i.agentId === input.agentId && i.status !== "resolved",
  );
  if (open === undefined) return null;
  return resolve(open, { at: input.at, actorId: null, reason: "auto" });
}
