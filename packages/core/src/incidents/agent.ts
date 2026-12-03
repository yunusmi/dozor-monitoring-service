import { isSuppressedForServices, isSuppressWhen } from './maintenance.ts';
import type { MaintenanceWindow, SuppressWhen } from './maintenance.ts';
import { armAfter, firstInvalid, isFiniteNumber, isId, MAX_CLOCK_SKEW_MS, oneOf, scheduleEscalation } from './types.ts';
import type { EscalationGap, Incident, IncidentEventDraft, Severity, TimerCommand } from './types.ts';

// BUSINESS_LOGIC 3: unavailable for more than 60 s.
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
  // Suppressed only when all of the agent's services are in a window, or when any of them is.
  readonly suppressWhen: SuppressWhen;
}

export type AgentEnvDecision =
  | { readonly envId: string; readonly action: 'none'; readonly reason: 'already_open' }
  // The precondition of the insert is a unique index of one open incident per agent and environment.
  | {
      readonly envId: string;
      readonly action: 'open';
      readonly incident: Incident;
      readonly events: readonly IncidentEventDraft[];
      readonly timers: readonly TimerCommand[];
      readonly notify: boolean;
    };

export type AgentDecision =
  | { readonly status: 'invalid'; readonly field: string }
  | { readonly status: 'online' }
  | {
      readonly status: 'offline';
      // On every tick while offline: the agent's locations of open rounds become `offline` (see quorum.ts).
      readonly noDataCheckIds: readonly string[];
      // Open incidents rooted at those checks: rounds without data neither close nor refresh them (see checkNoData of the
      // repeats and of the escalation).
      readonly affectedIncidentIds: readonly string[];
      readonly envs: readonly AgentEnvDecision[];
      // Input that was broken and worked around (a broken escalation gap is armed for now); to be reported.
      readonly warnings: readonly string[];
    };

// One separate incident per environment when an agent has been silent longer than the threshold (> 60 s).
export function decideAgentOffline(input: {
  at: number;
  agent: AgentRef;
  openIncidents: readonly Incident[];
  maintenanceWindows: readonly MaintenanceWindow[];
  // A new incident id for each environment that has no open incident of the agent.
  newIncidentIds: ReadonlyMap<string, string>;
  // The wait after the opening notification (step 0) of the agent's policy; see EscalationGap.
  escalation: EscalationGap;
  params: AgentOfflineParams;
}): AgentDecision {
  const { at, agent, params } = input;
  const envIds = agent.environments.map((e) => e.envId);
  const ids = [...input.newIncidentIds.values()];
  const field = firstInvalid([
    ['at', isFiniteNumber(at)],
    ['agent.id', isId(agent.id)],
    // A heartbeat from the future would keep the agent online for ever.
    ['agent.lastSeenAt', isFiniteNumber(agent.lastSeenAt) && agent.lastSeenAt <= at + MAX_CLOCK_SKEW_MS],
    ['agent.environments', new Set(envIds).size === envIds.length],
    ['newIncidentIds', ids.every(isId) && new Set(ids).size === ids.length],
    ['params.severity', oneOf(params.severity, 'warning', 'critical')],
    ['params.suppressWhen', isSuppressWhen(params.suppressWhen)],
  ]);
  if (field !== null) return { status: 'invalid', field };
  if (at - agent.lastSeenAt <= AGENT_OFFLINE_AFTER_MS) return { status: 'online' };
  const open = input.openIncidents.filter((i) => i.status !== 'resolved');
  const affectedIncidentIds = open
    .filter((i) => i.kind === 'check' && i.rootCheckId !== null && agent.checkIds.includes(i.rootCheckId))
    .map((i) => i.id);
  const envs: AgentEnvDecision[] = [];
  const warnings: string[] = [];
  for (const env of agent.environments) {
    // Matched like the unique index (agent, environment), whatever else the row says: a broken kind must not open a second.
    if (open.some((i) => i.kind !== 'check' && i.agentId === agent.id && i.envId === env.envId)) {
      envs.push({ envId: env.envId, action: 'none', reason: 'already_open' });
      continue;
    }
    const id = input.newIncidentIds.get(env.envId);
    if (id === undefined) return { status: 'invalid', field: 'newIncidentIds' };
    const scope = { windows: input.maintenanceWindows, serviceIds: env.serviceIds, suppressWhen: params.suppressWhen };
    const muted = isSuppressedForServices(scope, at);
    envs.push(openFor(agent.id, env.envId, id, at, params, input.escalation, muted, warnings));
  }
  return { status: 'offline', noDataCheckIds: agent.checkIds, affectedIncidentIds, envs, warnings };
}

function openFor(
  agentId: string,
  envId: string,
  id: string,
  at: number,
  params: AgentOfflineParams,
  escalation: EscalationGap,
  muted: boolean,
  warnings: string[],
): AgentEnvDecision {
  const armed = muted ? { escalateAt: null, problem: null } : armAfter(escalation, at);
  if (armed.problem !== null && !warnings.includes(armed.problem)) warnings.push(armed.problem);
  const { escalateAt } = armed;
  const incident: Incident = {
    id,
    kind: 'agent_offline',
    envId,
    rootCheckId: null,
    rootServiceId: null,
    agentId,
    severity: params.severity,
    status: 'triggered',
    startedAt: at,
    ackedAt: null,
    ackedBy: null,
    resolvedAt: null,
    escalated: false,
    escalationLevel: 0,
    planBase: 0,
    lastNotifiedAt: muted ? null : at,
    lastStepAt: muted ? null : at,
    lastAlertAt: at,
    escalateAt,
    escalationWaits: null,
    maintenance: muted,
    groupedInto: null,
    openedRoundAt: null,
    closedRoundAt: null,
  };
  const events: IncidentEventDraft[] = [{ type: 'opened', at, actorId: null, data: { agentId, maintenance: muted } }];
  if (!muted) events.push({ type: 'notified', at, actorId: null, data: { reason: 'opened' } });
  const timers = escalateAt === null ? [] : [scheduleEscalation(incident, escalateAt)];
  return { envId, action: 'open', incident, events, timers, notify: !muted };
}
