import { closeIncident } from "./closing.ts";
import type { Closure } from "./closing.ts";
import type { AckOnResolve } from "./fsm.ts";
import { isSuppressedForServices } from "./maintenance.ts";
import type { MaintenanceWindow, SuppressWhen } from "./maintenance.ts";
import { isFiniteNumber, isPositive } from "./types.ts";
import type { Incident, IncidentEventDraft, Severity, TimerCommand } from "./types.ts";

export const AGENT_OFFLINE_AFTER_MS = 60_000;

export interface AgentEnv {
  readonly envId: string;
  // Services of this environment whose checks run on the agent (for the maintenance label).
  readonly serviceIds: readonly string[];
}

export interface AgentRef {
  readonly id: string;
  readonly lastSeenAt: number;
  // An agent can serve several environments; each gets its own incident.
  readonly environments: readonly AgentEnv[];
  readonly checkIds: readonly string[];
}

export interface AgentOfflineParams {
  readonly severity: Severity;
  readonly escalationDelayMs: number | null;
  // Suppressed only when all of the agent's services are in a window, or when any of them is.
  readonly suppressWhen: SuppressWhen;
  readonly offlineAfterMs?: number;
}

export type AgentEnvDecision =
  | { readonly envId: string; readonly action: "none"; readonly reason: "already_open" }
  | {
      readonly envId: string;
      readonly action: "open";
      readonly incident: Incident;
      readonly events: readonly IncidentEventDraft[];
      readonly timers: readonly TimerCommand[];
      readonly notify: boolean;
    };

export type AgentDecision =
  | { readonly status: "invalid_params" }
  | { readonly status: "online" }
  | {
      readonly status: "offline";
      // On every tick while offline: results of these checks are recorded as no_data and never alert.
      readonly noDataCheckIds: readonly string[];
      // Open incidents rooted at those checks: they are neither closed nor refreshed while no_data.
      readonly affectedIncidentIds: readonly string[];
      readonly envs: readonly AgentEnvDecision[];
    };

// One separate incident per environment when an agent has been silent longer than the threshold (> 60 s).
export function decideAgentOffline(input: {
  at: number;
  agent: AgentRef;
  openIncidents: readonly Incident[];
  maintenanceWindows: readonly MaintenanceWindow[];
  // New incident id for each environment.
  newIncidentIds: ReadonlyMap<string, string>;
  params: AgentOfflineParams;
}): AgentDecision {
  const { at, agent, params } = input;
  const threshold = params.offlineAfterMs ?? AGENT_OFFLINE_AFTER_MS;
  if (
    !isFiniteNumber(at) ||
    !isFiniteNumber(agent.lastSeenAt) ||
    !isPositive(threshold) ||
    (params.escalationDelayMs !== null && !isPositive(params.escalationDelayMs))
  ) {
    return { status: "invalid_params" };
  }
  if (at - agent.lastSeenAt <= threshold) return { status: "online" };
  const open = input.openIncidents.filter((i) => i.status !== "resolved");
  const affectedIncidentIds = open
    .filter((i) => i.kind === "check" && i.rootCheckId !== null && agent.checkIds.includes(i.rootCheckId))
    .map((i) => i.id);
  const envs: AgentEnvDecision[] = [];
  for (const env of agent.environments) {
    if (open.some((i) => i.kind === "agent_offline" && i.agentId === agent.id && i.envId === env.envId)) {
      envs.push({ envId: env.envId, action: "none", reason: "already_open" });
      continue;
    }
    const id = input.newIncidentIds.get(env.envId);
    if (id === undefined) return { status: "invalid_params" };
    const suppressed = isSuppressedForServices(input.maintenanceWindows, env.serviceIds, at, params.suppressWhen);
    const notify = !suppressed;
    const escalateAt = notify && params.escalationDelayMs !== null ? at + params.escalationDelayMs : null;
    const incident: Incident = {
      id,
      kind: "agent_offline",
      envId: env.envId,
      rootCheckId: null,
      rootServiceId: null,
      agentId: agent.id,
      severity: params.severity,
      status: "triggered",
      startedAt: at,
      ackedAt: null,
      ackedBy: null,
      resolvedAt: null,
      escalated: false,
      escalationLevel: 0,
      lastNotifiedAt: notify ? at : null,
      lastAlertAt: at,
      escalateAt,
      maintenance: suppressed,
    };
    const events: IncidentEventDraft[] = [
      { type: "opened", at, actorId: null, data: { agentId: agent.id, maintenance: suppressed } },
    ];
    if (notify) events.push({ type: "notified", at, actorId: null, data: { reason: "opened" } });
    envs.push({
      envId: env.envId,
      action: "open",
      incident,
      events,
      timers: escalateAt === null ? [] : [{ kind: "schedule", incidentId: id, name: "escalate", at: escalateAt }],
      notify,
    });
  }
  return { status: "offline", noDataCheckIds: agent.checkIds, affectedIncidentIds, envs };
}

export interface AgentOnlineDecision {
  readonly closed: readonly Closure[];
  readonly notifyRecovery: boolean;
}

// The agent is back: its offline incidents (all environments) close, idempotently.
export function decideAgentOnline(input: {
  at: number;
  agentId: string;
  openIncidents: readonly Incident[];
  params: { readonly recoveryForMaintenance: boolean; readonly ackOnResolve: AckOnResolve };
}): AgentOnlineDecision {
  const closed: Closure[] = [];
  if (isFiniteNumber(input.at)) {
    for (const i of input.openIncidents) {
      if (i.kind !== "agent_offline" || i.agentId !== input.agentId) continue;
      const c = closeIncident(i, input.at, "auto", { ...input.params, sendRecovery: true });
      if (c !== null) closed.push(c);
    }
  }
  return { closed, notifyRecovery: closed.some((c) => c.notifyRecovery) };
}
