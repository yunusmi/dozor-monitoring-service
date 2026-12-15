// The reads of an incident that the escalation makes, shared by the worker's escalation timer and the API's actions of a person (T-240).
// They run in the tenant scope of the company (dozor_app, app.org_id set, RLS) through the caller's query function; every query also
// names org_id.
import type { Incident } from '@dozor/core/incidents';
import { isUuid } from '../client/uuid.ts';
import { INCIDENT_COLUMNS, type IncidentRow, toIncident } from './rows.ts';

/** A statement of the caller's tenant scope. */
export type IncidentQuery = (sql: string, values?: readonly unknown[]) => Promise<readonly IncidentRow[]>;

/** The incident row with the copy of its policy (Q-56 A), as the escalation reads it. */
export interface LockedIncident {
  readonly incident: Incident;
  /** The column escalation_policy_snapshot, as stored (core/oncall lookupStep reads and checks it). */
  readonly snapshot: unknown;
}

/** What the escalation needs to know about the check of an incident (core EscalateInput checkDeleted, checkNoData). */
export interface CheckState {
  readonly deleted: boolean;
  readonly noData: boolean;
}

/**
 * The incident row under FOR NO KEY UPDATE (backend rules: never FOR UPDATE; the key does not change). `skip`: another transaction
 * holds the row (an ack, a manual escalation, another timer) and this one does not wait for it; null is then "locked or gone" alike,
 * and the timer looks again at its next tick. A person's action waits instead (`wait`). An id that is not a UUID is "gone".
 */
export async function lockIncident(
  query: IncidentQuery,
  orgId: string,
  incidentId: string,
  mode: 'skip' | 'wait',
): Promise<LockedIncident | null> {
  if (!isUuid(incidentId)) return null;
  const rows = await query(
    `SELECT ${INCIDENT_COLUMNS}, escalation_policy_snapshot FROM incidents WHERE org_id = $1 AND id = $2
      FOR NO KEY UPDATE${mode === 'skip' ? ' SKIP LOCKED' : ''}`,
    [orgId, incidentId],
  );
  const row = rows[0];
  return row === undefined ? null : { incident: toIncident(row), snapshot: row['escalation_policy_snapshot'] };
}

/**
 * Whether the check of an incident is gone (the row was deleted, or the service is switched off in the environment of the incident)
 * and whether it has no data (its newest decided round was blind: no location could judge it, e.g. its agent is offline). An incident
 * of an agent, or one without a check (a manual incident), has neither.
 */
export async function checkState(query: IncidentQuery, orgId: string, incident: Incident): Promise<CheckState> {
  const checkId = incident.rootCheckId;
  if (incident.kind !== 'check' || checkId === null || !isUuid(checkId)) return { deleted: false, noData: false };
  const rows = await query(
    `SELECT EXISTS (SELECT 1 FROM checks c
                      JOIN service_envs se ON se.org_id = c.org_id AND se.service_id = c.service_id AND se.env_id = $3 AND se.enabled
                     WHERE c.org_id = $1 AND c.id = $2 AND (c.env_ids IS NULL OR $3::uuid = ANY (c.env_ids))) AS present,
            (SELECT verdict FROM check_rounds WHERE org_id = $1 AND check_id = $2 AND env_id = $3 AND verdict IS NOT NULL
              ORDER BY at DESC LIMIT 1) AS verdict`,
    [orgId, checkId, incident.envId],
  );
  const row = rows[0] ?? {};
  return { deleted: row['present'] !== true, noData: row['verdict'] === 'blind' };
}
