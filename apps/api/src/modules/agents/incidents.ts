// "Agent unavailable" (BUSINESS_LOGIC 3, API.md agent protocol): silent for more than 60 s -> one incident per environment of the agent
// (core decideAgentOffline), its checks get a no_data result; back online -> those incidents close (core decideAgentOnline). Every rule
// is core/incidents; this file reads its input and writes its output in the transaction of the caller (tenant scope, dozor_app).
//
// Incident numbers: FOR NO KEY UPDATE on the company row before an opening, then max(number) + 1, exactly as the engine
// (docs/DECISIONS.md 2026-12-05: every path that creates incidents takes the same lock).
// The policy copy: an agent incident is bound to no service or check kind, so it gets the copy of the admins (Q-40, as the engine
// when no policy is bound). OPEN: whether an agent incident should follow a bound policy instead.
//
// The SQL, the title and the no_data result are shared with the worker offline sweep (packages/core/src/agents).
//
// The incident rows are read into core Incident with checks of every column (a broken column makes core refuse, never a guess). The
// same mapping exists in apps/worker/src/incidents/rows.ts: the API cannot import the worker (one place once the engine is a package).
import {
  type AgentEnv,
  decideAgentOffline,
  decideAgentOnline,
  type EscalationGap,
  type EscalationWait,
  type Incident,
  type IncidentChange,
  type IncidentEventDraft,
  type MaintenanceWindow,
  resolve,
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
import { DEFAULT_REPEAT_PAUSE_MIN, lookupStep, MAX_TARGETS_PER_LEVEL, OnCallError, snapshotPolicy, type Target } from '@dozor/core/oncall';
import { uuidv7 } from '@dozor/database/client';
import type { Logger } from '../../app/index.ts';
import type { AgentParams } from './params.ts';

export type Query = (sql: string, values?: readonly unknown[]) => Promise<readonly Readonly<Record<string, unknown>>[]>;
type Row = Readonly<Record<string, unknown>>;

const INCIDENT_COLUMNS =
  'id, kind, env_id, root_check_id, root_service_id, agent_id, severity, status, started_at, acked_at, acked_by, resolved_at, ' +
  'escalated, escalation_level, escalation_plan_base, last_notified_at, last_step_at, last_alert_at, escalate_at, escalation_waits, ' +
  'maintenance, grouped_into, opened_round_at, closed_round_at';

const ms = (value: unknown): number | null => (value === null || value === undefined ? null : value instanceof Date ? value.getTime() : Number.NaN);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const strOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const num = (value: unknown): number => (typeof value === 'number' ? value : Number.NaN);
const bool = (value: unknown): boolean => value === true;
function pick<T extends string>(value: unknown, allowed: readonly T[], broken: T): T {
  return allowed.find((item) => item === value) ?? broken;
}

/** A row as core reads it; a value of the wrong type becomes one core refuses (NaN, '') instead of a guess. */
export function toIncident(row: Row): Incident {
  return {
    id: str(row['id']),
    kind: pick(row['kind'], ['check', 'agent_offline'], 'check'),
    envId: str(row['env_id']),
    rootCheckId: strOrNull(row['root_check_id']),
    rootServiceId: strOrNull(row['root_service_id']),
    agentId: strOrNull(row['agent_id']),
    severity: pick(row['severity'], ['warning', 'critical'], 'critical'),
    status: pick(row['status'], ['triggered', 'acknowledged', 'resolved'], 'triggered'),
    startedAt: ms(row['started_at']) ?? Number.NaN,
    ackedAt: ms(row['acked_at']),
    ackedBy: strOrNull(row['acked_by']),
    resolvedAt: ms(row['resolved_at']),
    escalated: bool(row['escalated']),
    escalationLevel: num(row['escalation_level']),
    planBase: num(row['escalation_plan_base']),
    lastNotifiedAt: ms(row['last_notified_at']),
    lastStepAt: ms(row['last_step_at']),
    lastAlertAt: ms(row['last_alert_at']),
    escalateAt: ms(row['escalate_at']),
    escalationWaits: row['escalation_waits'] === null ? null : pick<EscalationWait>(row['escalation_waits'], ['label', 'window', 'deleted_check', 'no_data', 'grouped'], 'label'),
    maintenance: bool(row['maintenance']),
    groupedInto: strOrNull(row['grouped_into']),
    openedRoundAt: ms(row['opened_round_at']),
    closedRoundAt: ms(row['closed_round_at']),
  };
}

const PATCH_COLUMNS: Readonly<Record<string, string>> = {
  status: 'status',
  ackedAt: 'acked_at',
  ackedBy: 'acked_by',
  resolvedAt: 'resolved_at',
  escalated: 'escalated',
  escalationLevel: 'escalation_level',
  planBase: 'escalation_plan_base',
  escalateAt: 'escalate_at',
  escalationWaits: 'escalation_waits',
  lastNotifiedAt: 'last_notified_at',
  lastStepAt: 'last_step_at',
  lastAlertAt: 'last_alert_at',
  severity: 'severity',
  maintenance: 'maintenance',
  groupedInto: 'grouped_into',
  closedRoundAt: 'closed_round_at',
};
const TIME_KEYS: ReadonlySet<string> = new Set(['ackedAt', 'resolvedAt', 'escalateAt', 'lastNotifiedAt', 'lastStepAt', 'lastAlertAt', 'closedRoundAt']);
const sqlValue = (key: string, value: unknown): unknown => (TIME_KEYS.has(key) && typeof value === 'number' ? new Date(value) : value);

/** A change was based on a row another transaction changed meanwhile: the caller's transaction rolls back. */
export class AgentIncidentConflict extends Error {
  constructor() {
    super('an incident changed while it was being closed');
  }
}

/** The conditional UPDATE of one core change (`WHERE <expected> IS NOT DISTINCT FROM <read>`), and its events. */
async function applyChange(query: Query, orgId: string, change: IncidentChange): Promise<void> {
  const values: unknown[] = [orgId, change.incidentId];
  const sets = Object.entries(change.patch).map(([key, value]) => {
    const column = PATCH_COLUMNS[key];
    if (column === undefined) throw new RangeError(`unknown patch key ${key}`);
    values.push(sqlValue(key, value));
    return `${column} = $${values.length}`;
  });
  const conditions = Object.entries(change.expect).map(([key, value]) => {
    const column = PATCH_COLUMNS[key];
    if (column === undefined) throw new RangeError(`unknown expect key ${key}`);
    values.push(sqlValue(key, value));
    return `${column} IS NOT DISTINCT FROM $${values.length}`;
  });
  if (sets.length === 0) return;
  const where = ['org_id = $1', 'id = $2', ...conditions].join(' AND ');
  const rows = await query(`UPDATE incidents SET ${sets.join(', ')} WHERE ${where} RETURNING 1 AS changed`, values);
  if (rows.length === 0) throw new AgentIncidentConflict();
  await appendEvents(query, orgId, change.incidentId, change.events);
}

async function appendEvents(query: Query, orgId: string, incidentId: string, events: readonly IncidentEventDraft[]): Promise<void> {
  for (const event of events) {
    await query('INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, $4, $5, $6::jsonb)', [
      orgId,
      uuidv7(),
      incidentId,
      event.type,
      event.actorId,
      JSON.stringify(event.data),
    ]);
  }
}

/** One outbox row of kind `notify` (apps/worker/src/incidents/README.md "Outbox payload"): keys only. */
async function notify(query: Query, orgId: string, payload: Readonly<Record<string, string | number>>): Promise<void> {
  await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", [orgId, JSON.stringify({ v: 1, source: 'incident', ...payload })]);
}

/** `lock`: the rows are locked (FOR NO KEY UPDATE, in id order) so no other change of them can make the conditional UPDATE miss. */
async function openAgentIncidents(query: Query, orgId: string, agentId: string, lock = false): Promise<Incident[]> {
  const rows = await query(agentOpenIncidentsSql(INCIDENT_COLUMNS, lock), [orgId, agentId]);
  return rows.map(toIncident);
}

/** Whether $3 is a live (not archived) environment of company $1; the condition of an agent offline insert. */
const LIVE_ENV_SQL = 'SELECT 1 FROM environments e WHERE e.org_id = $1 AND e.id = $3 AND e.archived_at IS NULL';

/**
 * The ids of `envIds` that are live environments of the company, in their order (Q-65, T-238: an archived environment grants nothing,
 * so an agent gets no offline incident there). Filtered in SQL; an id that is not there is left out, never kept.
 */
export async function liveEnvIdsOf(query: Query, orgId: string, envIds: readonly string[]): Promise<string[]> {
  if (envIds.length === 0) return [];
  const rows = await query('SELECT id FROM environments WHERE org_id = $1 AND id = ANY ($2::uuid[]) AND archived_at IS NULL', [orgId, envIds]);
  const live = new Set(rows.map((row) => str(row['id']).toLowerCase()));
  return envIds.filter((id) => live.has(id.toLowerCase()));
}

/** The copy of the admins (Q-40): owners first, those who may see the environment, one level, no repeat. */
async function adminsCopy(query: Query, orgId: string, envId: string): Promise<ReturnType<typeof snapshotPolicy>> {
  const rows = await query(
    `SELECT user_id FROM memberships WHERE org_id = $1 AND role IN ('owner', 'admin') AND (scope_kind = 'all' OR $2::uuid = ANY (env_scope))
      ORDER BY role = 'owner' DESC, user_id LIMIT $3`,
    [orgId, envId, MAX_TARGETS_PER_LEVEL],
  );
  const targets = rows.map((row): Target => ({ type: 'user', userId: str(row['user_id']) }));
  return snapshotPolicy({ id: 'admins', version: 1, repeatTimes: 0, levels: [{ delayMin: 0, targets }] }, { repeatPauseMin: DEFAULT_REPEAT_PAUSE_MIN });
}

function gapOf(snapshot: unknown): EscalationGap {
  try {
    const step = lookupStep(snapshot, 1, { planBase: 0 });
    return step === null ? { kind: 'none' } : { kind: 'gap', ms: step.afterMs };
  } catch (error) {
    if (error instanceof OnCallError) return { kind: 'unknown' };
    throw error;
  }
}

export interface OfflineReport {
  readonly opened: number;
  readonly noData: number;
  /** The agent was not silent long enough (or not online): nothing changed. */
  readonly skipped: boolean;
  /**
   * The stored last_seen_at as read (epoch ms), null when the agent is gone, offline already or never seen. A skip with a value means
   * "not silent long enough yet": the caller does not re-judge at lastSeenAt + threshold (that time is by the database clock, not its
   * own) but after retryInMs, which the database computed.
   */
  readonly lastSeenAt: number | null;
  /** On a skip with a lastSeenAt: ms until the threshold passes, by the clock of the database (when to judge again); else null. */
  readonly retryInMs: number | null;
  /**
   * The time of the judgement (epoch ms, the database clock read after the lock; the started_at of the incidents and the time of the
   * no_data results) when the agent was marked offline; null on a skip. The realtime agent.status event carries it (T-287).
   */
  readonly judgedAt: number | null;
}

/**
 * Called when an agent may have been silent for longer than the threshold. In the caller's transaction: the agent row locked, judged by
 * its stored last_seen_at (against the database clock) (another API instance that holds its connection keeps it fresh), then marked offline, one incident per
 * environment that has none open (a live one, T-238), and one no_data result per check and environment of the agent. `logger` hears of an
 * opening refused because its environment was archived meanwhile (incident.open_refused); AgentStore does not pass one yet (store.ts).
 */
export async function markOffline(query: Query, orgId: string, agentId: string, params: AgentParams, logger?: Pick<Logger, 'info'>): Promise<OfflineReport> {
  const [agent] = await query(AGENT_LOCK_SQL, [orgId, agentId]);
  if (agent === undefined || agent['status'] !== 'online') return { opened: 0, noData: 0, skipped: true, lastSeenAt: null, retryInMs: null, judgedAt: null };
  const lastSeenAt = ms(agent['last_seen_at']);
  if (lastSeenAt === null || !Number.isFinite(lastSeenAt)) return { opened: 0, noData: 0, skipped: true, lastSeenAt: null, retryInMs: null, judgedAt: null };
  // The time of the judgement is the clock of the database that wrote last_seen_at, read after the lock (as the worker sweep does): a
  // write that was waiting for the lock is older than this and counts.
  const [clock] = await query("SELECT date_trunc('milliseconds', statement_timestamp()) AS now_at");
  const now = ms(clock?.['now_at']);
  if (now === null || !Number.isFinite(now)) throw new RangeError('the database returned no clock');
  if (now - lastSeenAt <= params.lostAfterMs) return { opened: 0, noData: 0, skipped: true, lastSeenAt, retryInMs: Math.max(0, params.lostAfterMs - (now - lastSeenAt)), judgedAt: null };
  // Only the live environments of the agent (Q-65, T-238): an archived one gets no offline incident (and no admins copy); the agent is
  // still judged offline. Filtered in SQL; the insert below checks the place again after the company row lock.
  const envIds = await liveEnvIdsOf(query, orgId, (Array.isArray(agent['env_ids']) ? agent['env_ids'] : []).map(str));
  const location = agentLocation(agentId);
  // Checks of this agent with the environments they cover here (env_ids NULL: every environment of the service).
  const checks = await query(
    AGENT_CHECKS_SQL,
    [orgId, location, envIds],
  );
  const environments: AgentEnv[] = envIds.map((envId) => ({
    envId,
    serviceIds: [...new Set(checks.filter((c) => c['env_id'] === envId).map((c) => str(c['service_id'])))],
  }));
  const windowRows = await query(
    'SELECT starts_at, ends_at, service_ids FROM maintenance_windows WHERE org_id = $1 AND suppress_alerts AND ends_at > $2 ORDER BY starts_at LIMIT 1000',
    [orgId, new Date(now)],
  );
  const windows: MaintenanceWindow[] = windowRows.map((row) => ({
    startsAt: ms(row['starts_at']) ?? Number.NaN,
    endsAt: ms(row['ends_at']) ?? Number.NaN,
    serviceIds: (Array.isArray(row['service_ids']) ? row['service_ids'] : []).map(str),
    suppressAlerts: true,
  }));
  const open = await openAgentIncidents(query, orgId, agentId);
  const newIds = new Map(envIds.map((envId) => [envId, uuidv7()] as const));
  // The copy is the same for every environment's question "is a step after 0"; each incident stores the copy of its environment.
  const copies = new Map<string, ReturnType<typeof snapshotPolicy>>();
  for (const envId of envIds) copies.set(envId, await adminsCopy(query, orgId, envId));
  const decision = decideAgentOffline({
    at: now,
    agent: { id: agentId, lastSeenAt, environments, checkIds: [...new Set(checks.map((c) => str(c['id'])))] },
    openIncidents: open,
    maintenanceWindows: windows,
    newIncidentIds: newIds,
    escalation: gapOf(copies.get(envIds[0] ?? '') ?? {}),
    params: { severity: params.offlineSeverity, suppressWhen: params.suppressWhen },
  });
  if (decision.status === 'invalid') throw new RangeError(`agent offline input refused by core: ${decision.field}`);
  if (decision.status === 'online') return { opened: 0, noData: 0, skipped: true, lastSeenAt, retryInMs: null, judgedAt: null };
  await query(AGENT_MARK_OFFLINE_SQL, [orgId, agentId]);
  let opened = 0;
  for (const env of decision.envs) {
    if (env.action !== 'open') continue;
    const i = env.incident;
    await query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [orgId]);
    // The place is read again by the insert itself, after the company row was granted (an archive takes that row first, T-279): an
    // environment archived since the read above gets nothing, no incident, no events, no page.
    const inserted = await query(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, agent_id, severity, status, title, started_at, last_notified_at, last_step_at,
         last_alert_at, escalate_at, maintenance, escalation_policy_snapshot)
       SELECT $1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'agent_offline', $3, $4, $5, $6, $7, $8, $9, $10,
         $11, $12, $13, $14::jsonb
        WHERE EXISTS (${LIVE_ENV_SQL})
       RETURNING 1 AS inserted`,
      [
        orgId,
        i.id,
        i.envId,
        agentId,
        i.severity,
        i.status,
        AGENT_OFFLINE_TITLE,
        new Date(i.startedAt),
        i.lastNotifiedAt === null ? null : new Date(i.lastNotifiedAt),
        i.lastStepAt === null ? null : new Date(i.lastStepAt),
        i.lastAlertAt === null ? null : new Date(i.lastAlertAt),
        i.escalateAt === null ? null : new Date(i.escalateAt),
        i.maintenance,
        JSON.stringify(copies.get(i.envId) ?? {}),
      ],
    );
    if (inserted.length === 0) {
      // As the worker sweep logs it: the environment was archived after the read above (the insert read it again under the lock).
      logger?.info('incident.open_refused', { orgId, agentId, envId: i.envId, reason: 'archived' });
      continue;
    }
    await appendEvents(query, orgId, i.id, env.events);
    if (env.notify) await notify(query, orgId, { incidentId: i.id, envId: i.envId, severity: i.severity, reason: 'opened', audience: 'step0' });
    opened += 1;
  }
  // The checks of the agent show no_data from now on: one result per check and environment, outside any round (round_at NULL), so it
  // never takes part in a decision and never pages.
  let noData = 0;
  for (const row of checks) {
    await query(
      `INSERT INTO check_results_of_org (time, org_id, check_id, env_id, location, round_at, outcome, latency_ms, status, error, payload)
       VALUES ($1, $2, $3, $4, $5, NULL, 'no_data', NULL, NULL, $6, $7::jsonb)`,
      [new Date(now), orgId, str(row['id']), str(row['env_id']), location, AGENT_NO_DATA_ERROR, JSON.stringify(agentNoDataPayload())],
    );
    noData += 1;
  }
  return { opened, noData, skipped: false, lastSeenAt, retryInMs: null, judgedAt: now };
}

/** The agent is back (a connection was accepted at `seenAt`): its open offline incidents close, with recovery messages per core. */
export async function closeOnline(query: Query, orgId: string, agentId: string, seenAt: number, now: number, params: AgentParams): Promise<number> {
  const open = await openAgentIncidents(query, orgId, agentId);
  if (open.length === 0) return 0;
  const decision = decideAgentOnline({
    at: now,
    agentId,
    seenAt,
    openIncidents: open,
    params: { recoveryForMaintenance: params.recoveryForMaintenance, ackOnResolve: params.ackOnResolve },
  });
  if (decision.status === 'invalid') throw new RangeError(`agent online input refused by core: ${decision.field}`);
  for (const closure of decision.closed) {
    await applyChange(query, orgId, closure);
    if (closure.notifyRecovery) {
      await notify(query, orgId, { incidentId: closure.incidentId, envId: closure.incident.envId, severity: closure.incident.severity, reason: 'recovery', audience: 'recovery' });
    }
  }
  return decision.closed.length;
}

export interface RemovedReport {
  /** Open offline incidents of the agent closed by its removal. */
  readonly closed: number;
  /** Rows core refused to read (a broken column): they stay open, as core keeps them (closing.ts closeIncident "corrupt"). */
  readonly corrupt: number;
}

/**
 * The agent is removed (DELETE, in the caller's transaction, after its row was locked): its open offline incidents close through core
 * `resolve` with reason `orphaned`, exactly as core closes the records of a removed check (decideOrphanClosures): a `resolved` event,
 * every timer cancelled, and NO recovery message, because the agent did not come back. `actorId` is the person who removed it.
 */
export async function closeRemoved(query: Query, orgId: string, agentId: string, actorId: string | null, params: AgentParams): Promise<RemovedReport> {
  // The incidents opened on the clock of the database: they close on it too, never on the clock of this process (T-246).
  const [clock] = await query("SELECT date_trunc('milliseconds', statement_timestamp()) AS now_at");
  const now = ms(clock?.['now_at']);
  if (now === null || !Number.isFinite(now)) throw new RangeError('the database returned no clock');
  // After the agent row (locked by the caller): agent row, then its incidents, the order of markOffline and closeOnline.
  const open = await openAgentIncidents(query, orgId, agentId, true);
  let closed = 0;
  let corrupt = 0;
  for (const incident of open) {
    const change = resolve(incident, { at: now, actorId, reason: 'orphaned', ackOnResolve: params.ackOnResolve, roundAt: null });
    if (change.kind === 'no_change') continue;
    if (change.kind === 'error') {
      corrupt += 1;
      continue;
    }
    await applyChange(query, orgId, change);
    closed += 1;
  }
  return { closed, corrupt };
}
