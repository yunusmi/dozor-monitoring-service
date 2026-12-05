// The rules of "agent unavailable" that the API gateway (apps/api agents/incidents.ts markOffline) and the worker offline sweep
// (apps/worker agents/sweep.ts, offline.ts) both apply to the same agents: the SQL text, the stored title, the no_data result and the
// INTERIM answers of the open questions. One place, so the two cannot drift. Pure data and small pure helpers: no database client here.

// The same literals as incidents Severity, SuppressWhen and AckOnResolve (a core domain does not import another one; the types are
// structural). The literal types are guarded by tsc in the apps, not by tests: the assignments in apps/api/src/modules/agents/params.ts
// and apps/worker/src/agents/params.ts stop compiling when they drift.
type Severity = 'warning' | 'critical';
type SuppressWhen = 'all_services' | 'any_service';
type AckOnResolve = 'leave_null' | 'set_resolved_at';

/** A stored title (the screens translate by kind); the agent name is not repeated (it may change). */
export const AGENT_OFFLINE_TITLE = 'Agent unavailable';

/** The agent row under lock; status and last_seen_at are judged again by the caller. $1 org_id, $2 agent id. */
export const AGENT_LOCK_SQL = 'SELECT env_ids, last_seen_at, status FROM agents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE';

/**
 * Checks of the agent with the environments they cover (env_ids NULL: every environment of the service).
 * $1 org_id, $2 location (`agent:<id>`), $3 environment ids of the agent (uuid[]).
 */
export const AGENT_CHECKS_SQL = `SELECT c.id, c.service_id, se.env_id FROM checks c
   JOIN service_envs se ON se.org_id = c.org_id AND se.service_id = c.service_id AND se.enabled
   JOIN environments e ON e.org_id = se.org_id AND e.id = se.env_id AND e.archived_at IS NULL
  WHERE c.org_id = $1 AND $2 = ANY (c.run_from) AND se.env_id = ANY ($3::uuid[]) AND (c.env_ids IS NULL OR se.env_id = ANY (c.env_ids))
  ORDER BY c.id, se.env_id`;

/** $1 org_id, $2 agent id. */
export const AGENT_MARK_OFFLINE_SQL = "UPDATE agents SET status = 'offline' WHERE org_id = $1 AND id = $2";

/**
 * The open offline incidents of an agent ($1 org_id, $2 agent id) in id order; `lock` takes FOR NO KEY UPDATE on them. `columns` is the
 * column list of the caller's row mapping (a constant of the caller, never user input).
 */
export function agentOpenIncidentsSql(columns: string, lock = false): string {
  return `SELECT ${columns} FROM incidents WHERE org_id = $1 AND agent_id = $2 AND kind = 'agent_offline' AND status <> 'resolved' ORDER BY id${lock ? ' FOR NO KEY UPDATE' : ''}`;
}

/** The probe location of an agent in checks.run_from and in results. */
export const agentLocation = (agentId: string): string => `agent:${agentId}`;

/** The error of the no_data result of a check of an offline agent. */
export const AGENT_NO_DATA_ERROR = 'agent_offline';

/** The payload of that result (a new object every call): outside any round, never judges the target, never pages. */
export function agentNoDataPayload(): { v: 1; outcome: 'no_data'; judges_target: false; subject: 'agent'; code: 'agent_offline' } {
  return { v: 1, outcome: 'no_data', judges_target: false, subject: 'agent', code: AGENT_NO_DATA_ERROR };
}

/**
 * INTERIM answers of open product questions for the agent incidents (Q-94 severity, Q-31 recovery message, same values as the engine).
 * Changing one is a product decision, not a refactor. The silence limit (contract AGENT_LOST_AFTER_S) lives in contracts, which core
 * does not import: each app adds it.
 */
export const INTERIM_AGENT_PARAMS: {
  readonly severity: Severity;
  readonly suppressWhen: SuppressWhen;
  readonly recoveryForMaintenance: boolean;
  readonly ackOnResolve: AckOnResolve;
} = Object.freeze({
  severity: 'warning' as const,
  suppressWhen: 'all_services' as const,
  recoveryForMaintenance: false,
  ackOnResolve: 'leave_null' as const,
});
