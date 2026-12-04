// Archiving an environment (Q-65): what still names it, and its open incidents, which are resolved with the reason
// `environment_archived`. Incidents have no model in the API (ApiModels are the core models), so they are written with raw statements of
// the scope (sql-guard, RLS of the company).
import { uuidv7 } from '@dozor/database/client';
import type { EnvironmentHolders } from './environment-rules.ts';
import type { Tenant } from './store.ts';

/** How long an archived environment can be restored; then the janitor deletes what belongs to it. */
export const RESTORE_DAYS = 30;
export const RESTORE_MS = RESTORE_DAYS * 24 * 60 * 60 * 1000;

/**
 * The lists of environments that may name only this one. Rows are locked FOR SHARE so that a change of a scope cannot slip in
 * between the check and the archive, in the lock order of T-165: memberships before API tokens (and invites, agents after them).
 */
export async function loadHolders(tenant: Tenant): Promise<EnvironmentHolders> {
  const { models, transaction } = tenant;
  const lock = transaction.LOCK.SHARE;
  const members = await models.Membership.findAll({ attributes: ['userId', 'envScope'], where: { scopeKind: 'list' }, order: [['userId', 'ASC']], transaction, lock });
  const tokens = await models.ApiToken.findAll({ attributes: ['id', 'envScope'], where: { scopeKind: 'list' }, order: [['id', 'ASC']], transaction, lock });
  const invites = await models.Invite.findAll({ attributes: ['id', 'envScope'], where: { scopeKind: 'list', acceptedAt: null }, order: [['id', 'ASC']], transaction, lock });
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

/** Resolves every open incident of the environment, each with an event that says why. */
export async function resolveIncidents(tenant: Tenant, envId: string, now: Date): Promise<ResolvedIncident[]> {
  const rows = await tenant.query(
    `UPDATE public.incidents SET status = 'resolved', resolved_at = $1 WHERE env_id = $2 AND status <> 'resolved'
     RETURNING id, number, severity`,
    [now, envId],
  );
  const resolved = rows.map((row) => ({ id: String(row['id']), number: Number(row['number']), severity: row['severity'] === 'warning' ? 'warning' as const : 'critical' as const }));
  for (const incident of resolved) {
    await tenant.query(
      `INSERT INTO public.incident_events (org_id, id, incident_id, type, data) VALUES ($1, $2, $3, 'resolved', $4::jsonb)`,
      [tenant.orgId, uuidv7(), incident.id, JSON.stringify({ reason: 'environment_archived' })],
    );
  }
  return resolved;
}
