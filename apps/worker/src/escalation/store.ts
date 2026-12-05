// The statements of the escalation that the incident engine does not have, in the tenant scope of the company (dozor_app, app.org_id
// set, RLS). Every query also names org_id. The shared ones (windows, the plain incident read, the conditional UPDATE with its events,
// the outbox rows) are those of ../incidents/store.ts, so both writers of an incident row write it the same way.
import type { Incident } from '@dozor/core/incidents';
import { isUuid } from '@dozor/database/client';
import { INCIDENT_COLUMNS, toIncident } from '../incidents/rows.ts';
import { type IncidentNotify, incidentNotifyPayload } from '../notifier/core/payload.ts';
import type { Query } from '../incidents/store.ts';

/** The reason of the admins' message about a timer that cannot be decided, and the kind of its note event (the once-only mark). */
export const INVALID_REASON = 'escalation_invalid';

/**
 * The outbox row to the admins about a timer that cannot be decided: keys only, like every notify payload. It is built through the
 * schema the notifier reads (IncidentNotifySchema), so a row the notifier would refuse is never written (it throws here, in the
 * transaction, instead of failing later as unreadable with nobody paged).
 */
export function adminsPayload(incident: { readonly id: string; readonly envId: string; readonly severity: string }): IncidentNotify {
  return incidentNotifyPayload({
    incidentId: incident.id,
    envId: incident.envId,
    // A broken severity column still pages: as critical.
    severity: incident.severity === 'warning' ? 'warning' : 'critical',
    reason: INVALID_REASON,
    audience: 'admins',
  });
}

/** Whether the admins were already paged about a timer of this incident that cannot be decided (its note event). */
export async function invalidNoted(query: Query, orgId: string, incidentId: string): Promise<boolean> {
  const rows = await query(
    `SELECT 1 AS found FROM incident_events WHERE org_id = $1 AND incident_id = $2 AND type = 'note' AND data ->> 'kind' = $3 LIMIT 1`,
    [orgId, incidentId, INVALID_REASON],
  );
  return rows.length > 0;
}

export async function insertOutbox(query: Query, orgId: string, payload: IncidentNotify): Promise<void> {
  await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", [orgId, JSON.stringify(payload)]);
}

/** The incident row with the copy of its policy (Q-56 A), as the escalation reads it. */
export interface LockedIncident {
  readonly incident: Incident;
  /** The column escalation_policy_snapshot, as stored (core/oncall lookupStep reads and checks it). */
  readonly snapshot: unknown;
}

/** What the timer needs to know about the check of an incident (core EscalateInput checkDeleted, checkNoData). */
export interface CheckState {
  readonly deleted: boolean;
  readonly noData: boolean;
}

/**
 * The incident row under FOR NO KEY UPDATE (backend rules: never FOR UPDATE; the key does not change). `skip`: another transaction
 * holds the row (an ack, a manual escalation, another timer) and this one does not wait for it; null is then "locked or gone" alike,
 * and the timer looks again at its next tick. A person's action waits instead (`wait`).
 */
export async function lockIncident(
  query: Query,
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
 * of an agent has no check: neither.
 */
export async function checkState(query: Query, orgId: string, incident: Incident): Promise<CheckState> {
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
