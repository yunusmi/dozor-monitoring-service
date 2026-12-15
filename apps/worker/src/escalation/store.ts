// The statements of the escalation that the incident engine does not have, in the tenant scope of the company (dozor_app, app.org_id
// set, RLS). Every query also names org_id. The shared ones (the incident lock, the state of its check, the conditional UPDATE with its
// events, the outbox statement) are those of @dozor/database/incidents (T-240), so every writer of an incident row (the engine, this
// timer, the API's actions of a person) writes it the same way.
import { notifyOutboxStatement } from '@dozor/database/incidents';
import { type IncidentNotify, incidentNotifyPayload } from '../notifier/core/payload.ts';
import type { Query } from '../incidents/store.ts';

export { type CheckState, checkState, type LockedIncident, lockIncident } from '@dozor/database/incidents';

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
  const { sql, values } = notifyOutboxStatement(orgId, payload);
  await query(sql, values);
}
