// The pure part of the agent offline sweep: which agents are selected, how a locked agent row is judged, the input of core
// decideAgentOffline and the no_data results. No database here (sweep.ts reads and writes).
//
// The rules are those of the API gateway (apps/api/src/modules/agents/incidents.ts markOffline); the SQL, the title and the no_data
// result are shared from core (packages/core/src/agents), the rest is re-implemented on core decideAgentOffline: the agent row is
// judged by its stored last_seen_at under its lock, an agent that is gone, offline or never seen is left alone, one incident per environment of the agent (core: none where one is open), one no_data result per check of the agent
// and environment, outside any round.
import type { NewResult } from '@dozor/database/models/ops';
import {
  type AgentDecision,
  type AgentEnv,
  type AgentRef,
  decideAgentOffline,
  type EscalationGap,
  type Incident,
  type MaintenanceWindow,
} from '@dozor/core/incidents';
import {
  AGENT_CHECKS_SQL,
  AGENT_LOCK_SQL,
  AGENT_MARK_OFFLINE_SQL,
  AGENT_NO_DATA_ERROR,
  AGENT_OFFLINE_TITLE,
  agentLocation,
  agentNoDataPayload,
  agentOpenIncidentsSql,
} from '@dozor/core/agents';
import { z } from 'zod';
import type { AgentOfflineParams } from './params.ts';

type Row = Readonly<Record<string, unknown>>;

// The statements and the title of the API's markOffline, from core (sweep.ts uses them from here).
export { AGENT_CHECKS_SQL, AGENT_LOCK_SQL, AGENT_MARK_OFFLINE_SQL, AGENT_OFFLINE_TITLE, agentLocation, agentOpenIncidentsSql };

/** The first key of the keyset walk over (org_id, id). */
export const FIRST_KEY: AgentKey = Object.freeze({ orgId: '00000000-0000-0000-0000-000000000000', id: '00000000-0000-0000-0000-000000000000' });

export interface AgentKey {
  readonly orgId: string;
  readonly id: string;
}

/** Silence after which the sweep judges an agent: lostAfterMs + graceMs. Broken parameters throw (never a sweep that judges everyone). */
export function silentAfterMs(params: Pick<AgentOfflineParams, 'lostAfterMs' | 'graceMs'>): number {
  const { lostAfterMs, graceMs } = params;
  if (!Number.isFinite(lostAfterMs) || lostAfterMs <= 0) throw new RangeError('lostAfterMs must be a positive number');
  if (!Number.isFinite(graceMs) || graceMs < 0) throw new RangeError('graceMs must be a non-negative number');
  return lostAfterMs + graceMs;
}

// dozor_system reads the keys only (org_id, id); status and last_seen_at are conditions. The clock is the database's.
export const SELECT_SQL = `SELECT org_id, id FROM agents
  WHERE status = 'online' AND last_seen_at < statement_timestamp() - make_interval(secs => $1)
    AND (org_id, id) > ($2::uuid, $3::uuid)
  ORDER BY org_id, id LIMIT $4`;

/** The values of SELECT_SQL: the silence in seconds, the key after which the page starts, the page size. */
export function selectionValues(silentMs: number, after: AgentKey, limit: number): unknown[] {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
  return [silentMs / 1000, after.orgId, after.id, limit];
}

const Selected = z.object({ org_id: z.string().min(1), id: z.string().min(1) });

/** The selected keys; a malformed row throws (the page is not judged by halves). */
export function parseSelected(rows: readonly Row[]): AgentKey[] {
  return rows.map((row) => {
    const parsed = Selected.parse(row);
    return { orgId: parsed.org_id, id: parsed.id };
  });
}

export type LockedJudgement =
  | { readonly kind: 'skip'; readonly reason: 'gone' | 'not_online' | 'never_seen' | 'fresh' }
  | { readonly kind: 'judge'; readonly lastSeenAt: number; readonly envIds: readonly string[] };

/**
 * The agent row as read under FOR NO KEY UPDATE, judged again: another process may have judged it (offline), the agent may have come
 * back (a newer last_seen_at) or been removed meanwhile. A value of the wrong type throws instead of a guess.
 */
export function judgeLocked(row: Row | undefined, now: number, silentMs: number): LockedJudgement {
  if (!Number.isFinite(now)) throw new RangeError('now must be a finite number');
  if (row === undefined) return { kind: 'skip', reason: 'gone' };
  if (row['status'] !== 'online') return { kind: 'skip', reason: 'not_online' };
  const seen = row['last_seen_at'];
  if (seen === null || seen === undefined) return { kind: 'skip', reason: 'never_seen' };
  if (!(seen instanceof Date) || !Number.isFinite(seen.getTime())) throw new RangeError('agents.last_seen_at is not a time');
  const lastSeenAt = seen.getTime();
  if (now - lastSeenAt <= silentMs) return { kind: 'skip', reason: 'fresh' };
  const envIds: unknown = row['env_ids'];
  if (!Array.isArray(envIds) || envIds.length === 0 || !envIds.every((id): id is string => typeof id === 'string' && id.length > 0)) {
    throw new RangeError('agents.env_ids is not a list of ids');
  }
  return { kind: 'judge', lastSeenAt, envIds };
}

/** One check of the agent in one environment of the agent (CHECKS_SQL of sweep.ts). */
export interface AgentCheckRow {
  readonly checkId: string;
  readonly serviceId: string;
  readonly envId: string;
}

const CheckRow = z.object({ id: z.string().min(1), service_id: z.string().min(1), env_id: z.string().min(1) });

export function parseChecks(rows: readonly Row[]): AgentCheckRow[] {
  return rows.map((row) => {
    const parsed = CheckRow.parse(row);
    return { checkId: parsed.id, serviceId: parsed.service_id, envId: parsed.env_id };
  });
}

/** The agent as core reads it: every environment of the agent with the services of its checks there (for the maintenance label). */
export function agentRef(agentId: string, lastSeenAt: number, envIds: readonly string[], checks: readonly AgentCheckRow[]): AgentRef {
  const environments: AgentEnv[] = envIds.map((envId) => ({
    envId,
    serviceIds: [...new Set(checks.filter((c) => c.envId === envId).map((c) => c.serviceId))],
  }));
  return { id: agentId, lastSeenAt, environments, checkIds: [...new Set(checks.map((c) => c.checkId))] };
}

export type OfflinePlan = Extract<AgentDecision, { status: 'offline' }> | { readonly status: 'online' };

/** core decideAgentOffline with the interim parameters; an input core refuses throws (the transaction rolls back, nothing is guessed). */
export function planOffline(input: {
  readonly at: number;
  readonly agent: AgentRef;
  readonly openIncidents: readonly Incident[];
  readonly maintenanceWindows: readonly MaintenanceWindow[];
  readonly newIncidentIds: ReadonlyMap<string, string>;
  readonly escalation: EscalationGap;
  readonly params: Pick<AgentOfflineParams, 'severity' | 'suppressWhen'>;
}): OfflinePlan {
  const decision = decideAgentOffline({
    at: input.at,
    agent: input.agent,
    openIncidents: input.openIncidents,
    maintenanceWindows: input.maintenanceWindows,
    newIncidentIds: input.newIncidentIds,
    escalation: input.escalation,
    params: { severity: input.params.severity, suppressWhen: input.params.suppressWhen },
  });
  if (decision.status === 'invalid') throw new RangeError(`agent offline input refused by core: ${decision.field}`);
  return decision;
}

/** One no_data result per check and environment, outside any round (round_at NULL): it never takes part in a decision, never pages. */
export function noDataResults(agentId: string, checks: readonly AgentCheckRow[], at: number): NewResult[] {
  const location = agentLocation(agentId);
  return checks.map((c) => ({
    time: new Date(at),
    checkId: c.checkId,
    envId: c.envId,
    location,
    roundAt: null,
    outcome: 'no_data' as const,
    latencyMs: null,
    status: null,
    error: AGENT_NO_DATA_ERROR,
    payload: agentNoDataPayload(),
  }));
}
