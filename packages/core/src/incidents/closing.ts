import { isAckOnResolve, resolve } from './fsm.ts';
import type { AckOnResolve, ResolveInput } from './fsm.ts';
import type { RoundInput, RoundOutcome } from './round.ts';
import { DAY_MS, isBool, isFiniteNumber, isPositive } from './types.ts';
import type { Incident, IncidentChange } from './types.ts';

export interface Closure extends IncidentChange {
  // Per record: whether a recovery message belongs to this closure.
  readonly notifyRecovery: boolean;
}

// null: already resolved (idempotent). "corrupt": the row cannot be trusted and stays open.
export function closeIncident(incident: Incident, input: ResolveInput, recovery: boolean): Closure | null | 'corrupt' {
  const r = resolve(incident, input);
  if (r.kind === 'no_change') return null;
  if (r.kind === 'error') return 'corrupt';
  const { incidentId, patch, expect, events, timers } = r;
  return { incidentId, incident: r.incident, patch, expect, events, timers, notifyRecovery: recovery };
}

// Q-43: the round did not confirm the failure, so every open record of the check in that environment closes. Decided from
// the stored incidents passed in (not process memory) and idempotent. A round that is not newer than the one that opened the
// record changes nothing: both are on the round clock.
export function closeByRound(input: RoundInput, roundAt: number): RoundOutcome {
  const { at, check, params } = input;
  const closed: Closure[] = [];
  const corruptIncidentIds: string[] = [];
  for (const i of input.openIncidents) {
    if (i.kind === 'agent_offline' || i.rootCheckId !== check.id || i.envId !== check.envId) continue;
    if (i.openedRoundAt !== null && roundAt <= i.openedRoundAt) continue;
    const resolution: ResolveInput = { at, actorId: null, reason: 'auto', ackOnResolve: params.ackOnResolve, roundAt };
    const c = closeIncident(i, resolution, !i.maintenance || params.recoveryForMaintenance);
    if (c === 'corrupt') corruptIncidentIds.push(i.id);
    else if (c !== null) closed.push(c);
  }
  if (closed.length === 0 && corruptIncidentIds.length === 0) return { action: 'none', reason: 'nothing_open' };
  return { action: 'close', closed, notifyRecovery: closed.some((c) => c.notifyRecovery), corruptIncidentIds };
}

export interface OrphanCandidate {
  readonly incident: Incident;
  // When the check was deleted or disabled; null = it still exists and is enabled.
  readonly orphanedSince: number | null;
  // RoundCursor.lastRoundAt of the check.
  readonly lastRoundAt: number | null;
}

export type OrphanDecision =
  | { readonly status: 'ok'; readonly closed: readonly Closure[]; readonly corruptIncidentIds: readonly string[] }
  | { readonly status: 'invalid'; readonly field: string };

// The janitor: open records of a removed/disabled check are closed after `orphanDays` (7 by BUSINESS_LOGIC), without a
// recovery message. Invalid numbers close nothing.
export function decideOrphanClosures(input: {
  at: number;
  orphanDays: number;
  candidates: readonly OrphanCandidate[];
  ackOnResolve: AckOnResolve;
}): OrphanDecision {
  const { at, ackOnResolve } = input;
  if (!isFiniteNumber(at)) return { status: 'invalid', field: 'at' };
  if (!isPositive(input.orphanDays)) return { status: 'invalid', field: 'orphanDays' };
  if (!isAckOnResolve(ackOnResolve)) return { status: 'invalid', field: 'ackOnResolve' };
  const closed: Closure[] = [];
  const corruptIncidentIds: string[] = [];
  for (const { incident, orphanedSince, lastRoundAt } of input.candidates) {
    if (!isFiniteNumber(orphanedSince) || at - orphanedSince < input.orphanDays * DAY_MS) continue;
    const c = closeIncident(incident, { at, actorId: null, reason: 'orphaned', ackOnResolve, roundAt: lastRoundAt }, false);
    if (c === 'corrupt') corruptIncidentIds.push(incident.id);
    else if (c !== null) closed.push(c);
  }
  return { status: 'ok', closed, corruptIncidentIds };
}

export type AgentOnlineDecision =
  | {
      readonly status: 'ok';
      readonly closed: readonly Closure[];
      readonly notifyRecovery: boolean;
      readonly corruptIncidentIds: readonly string[];
    }
  | { readonly status: 'invalid'; readonly field: string };

// The agent is back: its offline incidents (all environments) close, idempotently. A heartbeat older than the incident (a
// redelivered or late one) closes nothing.
export function decideAgentOnline(input: {
  at: number;
  agentId: string;
  // When the heartbeat was received, on the processing clock.
  seenAt: number;
  openIncidents: readonly Incident[];
  params: { readonly recoveryForMaintenance: boolean; readonly ackOnResolve: AckOnResolve };
}): AgentOnlineDecision {
  const { at, seenAt, params } = input;
  if (!isFiniteNumber(at)) return { status: 'invalid', field: 'at' };
  if (!isFiniteNumber(seenAt)) return { status: 'invalid', field: 'seenAt' };
  if (!isBool(params.recoveryForMaintenance)) return { status: 'invalid', field: 'params.recoveryForMaintenance' };
  if (!isAckOnResolve(params.ackOnResolve)) return { status: 'invalid', field: 'params.ackOnResolve' };
  const closed: Closure[] = [];
  const corruptIncidentIds: string[] = [];
  for (const i of input.openIncidents) {
    if (i.kind === 'check' || i.agentId !== input.agentId) continue;
    if (seenAt < i.startedAt) continue;
    const resolution: ResolveInput = { at, actorId: null, reason: 'auto', ackOnResolve: params.ackOnResolve, roundAt: null };
    const c = closeIncident(i, resolution, !i.maintenance || params.recoveryForMaintenance);
    if (c === 'corrupt') corruptIncidentIds.push(i.id);
    else if (c !== null) closed.push(c);
  }
  return { status: 'ok', closed, notifyRecovery: closed.some((c) => c.notifyRecovery), corruptIncidentIds };
}
