// Archiving an environment (Q-65): what still names it, and its open incidents, which are resolved by the FSM of core
// (`resolve`, reason `environment_archived`) and written as core says: one conditional UPDATE per incident (compare-and-set on the
// columns of `expect`) and its events, in the transaction of the archive. Incidents have no model in the API (ApiModels are the core
// models), so they are read and written with raw statements of the scope (sql-guard, RLS of the company).
import { RESTORE_S } from '@dozor/core/environments';
import { type Incident, type IncidentPatch, resolve, type AckOnResolve } from '@dozor/core/incidents';
import { Op, uuidv7 } from '@dozor/database/client';
import { ApiError, FoundationError } from '../../app/index.ts';
import type { EnvironmentHolders } from './environment-rules.ts';
import type { Tenant } from './store.ts';

/** How long an archived environment can be restored; then the janitor deletes what belongs to it. One value in core (T-296). */
export { RESTORE_DAYS, RESTORE_MS } from '@dozor/core/environments';

/**
 * The restore window, judged on the database clock (T-296): `archived_at` is written by `now()` and compared with `now()`, the clock the
 * scope janitor of the worker strips by, so a skew between the API host and the database never ends the window early or late. `now()` is
 * the start of the transaction: the check and the write of one request agree. Inclusive, as core `isRestorable`.
 */
const RESTORABLE = `archived_at IS NOT NULL AND archived_at >= now() - make_interval(secs => ${String(RESTORE_S)})`;

const instantOf = (value: unknown): Date | null => {
  const at = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  return at !== null && Number.isFinite(at.getTime()) ? at : null;
};

/**
 * Archives a live environment at the time of the database and answers that time. The caller holds the row (`loadEnvironment` 'change');
 * anything but exactly one row changed is a defect of the server, never a silent success.
 */
export async function markArchived(tenant: Tenant, envId: string): Promise<Date> {
  const rows = await tenant.query('UPDATE public.environments SET archived_at = now() WHERE org_id = $1 AND id = $2 AND archived_at IS NULL RETURNING archived_at', [tenant.orgId, envId]);
  const at = rows.length === 1 ? instantOf(rows[0]?.['archived_at']) : null;
  if (at === null) throw new FoundationError('the environment to archive was not archived');
  return at;
}

/** The archived environments of the company that a restore still accepts now (database clock). */
export async function restorableIds(tenant: Tenant): Promise<ReadonlySet<string>> {
  const rows = await tenant.query(`SELECT id FROM public.environments WHERE org_id = $1 AND ${RESTORABLE}`, [tenant.orgId]);
  return new Set(rows.map((row) => String(row['id']).toLowerCase()));
}

/**
 * Restores an archived environment if the database still judges it within the window; false when it is not (archived longer ago, or
 * not archived at all), and nothing is written then.
 */
export async function restoreArchived(tenant: Tenant, envId: string): Promise<boolean> {
  const rows = await tenant.query(`UPDATE public.environments SET archived_at = NULL WHERE org_id = $1 AND id = $2 AND ${RESTORABLE} RETURNING id`, [tenant.orgId, envId]);
  return rows.length === 1;
}

/**
 * MTTA of an incident resolved straight from "triggered" (core AckOnResolve): an archive is no acknowledgement, so `acked_at` stays
 * empty, as in the fixtures of core. The worker has no setting for it yet.
 */
const ACK_ON_RESOLVE: AckOnResolve = 'leave_null';

/**
 * The lists of environments that may name only this one: agents, members, and invites and API tokens that are still usable (an
 * expired one blocks nothing). Rows are locked FOR SHARE so that a change of a scope cannot slip in between the check and the
 * archive, in the lock order of T-165: memberships before API tokens (invites and agents after them). New rows are kept out by the
 * company row, which the caller holds NO KEY UPDATE (as token and invite creation and the acceptance of an invite take it first).
 */
export async function loadHolders(tenant: Tenant, now: Date): Promise<EnvironmentHolders> {
  const { models, transaction } = tenant;
  const lock = transaction.LOCK.SHARE;
  const members = await models.Membership.findAll({ attributes: ['userId', 'envScope'], where: { scopeKind: 'list' }, order: [['userId', 'ASC']], transaction, lock });
  const tokens = await models.ApiToken.findAll({
    attributes: ['id', 'envScope'],
    where: { scopeKind: 'list', [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: now } }] },
    order: [['id', 'ASC']],
    transaction,
    lock,
  });
  const invites = await models.Invite.findAll({
    attributes: ['id', 'envScope'],
    where: { scopeKind: 'list', acceptedAt: null, expiresAt: { [Op.gt]: now } },
    order: [['id', 'ASC']],
    transaction,
    lock,
  });
  const agents = await models.Agent.findAll({ attributes: ['id', 'envIds'], order: [['id', 'ASC']], transaction, lock });
  return {
    agents: agents.map((row) => row.envIds),
    scopes: [...members, ...tokens, ...invites].map((row) => row.envScope),
  };
}

export interface ResolvedIncident {
  readonly id: string;
  readonly number: number;
  readonly severity: 'warning' | 'critical';
}

const ms = (value: unknown): number | null => (value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : null);
const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);

type Row = Record<string, unknown>;

/** A row of `incidents` (with the round clock of its check) as core reads it. */
export function incidentOf(row: Row): Incident {
  return {
    id: String(row['id']),
    kind: row['kind'] as Incident['kind'],
    envId: String(row['env_id']),
    rootCheckId: str(row['root_check_id']),
    rootServiceId: str(row['root_service_id']),
    agentId: str(row['agent_id']),
    severity: row['severity'] as Incident['severity'],
    status: row['status'] as Incident['status'],
    startedAt: ms(row['started_at']) ?? Number.NaN,
    ackedAt: ms(row['acked_at']),
    ackedBy: str(row['acked_by']),
    resolvedAt: ms(row['resolved_at']),
    escalated: row['escalated'] === true,
    escalationLevel: Number(row['escalation_level']),
    planBase: Number(row['escalation_plan_base']),
    lastNotifiedAt: ms(row['last_notified_at']),
    lastStepAt: ms(row['last_step_at']),
    lastAlertAt: ms(row['last_alert_at']),
    escalateAt: ms(row['escalate_at']),
    escalationWaits: (str(row['escalation_waits']) ?? null) as Incident['escalationWaits'],
    maintenance: row['maintenance'] === true,
    groupedInto: str(row['grouped_into']),
    openedRoundAt: ms(row['opened_round_at']),
    closedRoundAt: ms(row['closed_round_at']),
  };
}

const COLUMN_OF: Readonly<Record<string, string>> = {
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
const TIMES = new Set(['ackedAt', 'resolvedAt', 'escalateAt', 'lastNotifiedAt', 'lastStepAt', 'lastAlertAt', 'closedRoundAt']);

const valueOf = (key: string, value: unknown): unknown => (TIMES.has(key) && typeof value === 'number' ? new Date(value) : value);

/** `UPDATE incidents SET <patch> WHERE id = ? AND <expect> IS NOT DISTINCT FROM ...`, as core/incidents types.ts asks. */
export function conditionalUpdate(id: string, patch: IncidentPatch, expect: Readonly<Record<string, unknown>>): { sql: string; values: unknown[] } {
  const values: unknown[] = [];
  const column = (key: string): string => {
    const name = COLUMN_OF[key];
    if (name === undefined) throw new FoundationError(`no column for the incident key ${key}`);
    return name;
  };
  const sets = Object.entries(patch).map(([key, value]) => {
    values.push(valueOf(key, value));
    return `${column(key)} = $${String(values.length)}`;
  });
  values.push(id);
  const where = [`id = $${String(values.length)}`];
  for (const [key, value] of Object.entries(expect)) {
    values.push(valueOf(key, value));
    where.push(`${column(key)} IS NOT DISTINCT FROM $${String(values.length)}`);
  }
  return { sql: `UPDATE public.incidents SET ${sets.join(', ')} WHERE ${where.join(' AND ')} RETURNING id`, values };
}

/**
 * Resolves every open incident of the environment through core, the archiving person as the actor. An incident changed by someone
 * else between the read and the write (zero rows) is a conflict: the whole archive rolls back and the client tries again.
 */
export async function resolveIncidents(tenant: Tenant, envId: string, now: Date, actorId: string | null): Promise<ResolvedIncident[]> {
  const rows = await tenant.query(
    `SELECT i.*, rc.last_round_at FROM public.incidents i
       LEFT JOIN public.round_cursors rc ON rc.org_id = i.org_id AND rc.check_id = i.root_check_id AND rc.env_id = i.env_id
      WHERE i.env_id = $1 AND i.status <> 'resolved' ORDER BY i.id`,
    [envId],
  );
  const resolved: ResolvedIncident[] = [];
  for (const row of rows) {
    const incident = incidentOf(row);
    const decision = resolve(incident, { at: now.getTime(), actorId, reason: 'environment_archived', ackOnResolve: ACK_ON_RESOLVE, roundAt: ms(row['last_round_at']) });
    if (decision.kind === 'no_change') continue;
    if (decision.kind === 'error') throw new FoundationError(`an incident of the environment cannot be resolved: ${decision.error.code} ${decision.error.field ?? ''}`);
    const update = conditionalUpdate(decision.incidentId, decision.patch, decision.expect);
    if ((await tenant.query(update.sql, update.values)).length !== 1) {
      throw new ApiError('conflict', 'an incident of the environment changed meanwhile, try again', { field: 'incidents' });
    }
    for (const event of decision.events) {
      await tenant.query(
        'INSERT INTO public.incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
        [tenant.orgId, uuidv7(), decision.incidentId, event.type, event.actorId, JSON.stringify(event.data)],
      );
    }
    resolved.push({ id: incident.id, number: Number(row['number']), severity: incident.severity });
  }
  return resolved;
}
