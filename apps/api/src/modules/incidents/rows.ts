// Rows of the incident tables as core/incidents reads them, and the statements that write its decisions. The statements, the row
// mapper and the notification rules are the ONE copy of @dozor/database/incidents (T-240) that apps/worker writes with too, and the
// notifier's schema is @dozor/contracts/incidents IncidentNotifySchema, so both writers of an incident row write it alike. What is the
// API's own: the answers (views, audit snapshots) and the check of every outbox payload against the notifier's schema. Pure.
import { IncidentNotifySchema } from '@dozor/contracts/incidents';
import { type AiAvailability, summaryView } from '@dozor/contracts/incidents/ai';
import { INCIDENT_COLUMNS, type IncidentRow, notifyOutboxStatement, type NotifyPayload, type Statement } from '@dozor/database/incidents';

export {
  changeStatement,
  columnValue,
  droppedStamp,
  eventsStatement,
  type EventAudience as Audience,
  INCIDENT_COLUMNS,
  ms,
  notificationsOf,
  type NotifyPayload,
  type NotifyStamp,
  PATCH_COLUMNS,
  type Statement,
  toIncident,
} from '@dozor/database/incidents';
export { DECISION_AT_MAX, DECISION_AT_MIN, IncidentNotifySchema, isDecisionAt, isPlanBase, PLAN_BASE_MAX } from '@dozor/contracts/incidents';

export type Row = IncidentRow;

/** What the API answers beyond core's columns. */
export const VIEW_COLUMNS =
  `${INCIDENT_COLUMNS}, number, title, policy_id, ai_summary, ` +
  // Computed in the same statement (no N+1 on the list). A manual incident is the one whose `opened` event says `manual: true` (open.ts).
  `EXISTS (SELECT 1 FROM incident_events oe WHERE oe.org_id = incidents.org_id AND oe.incident_id = incidents.id AND oe.type = 'opened' ` +
  `AND oe.data ->> 'manual' = 'true') AS manual, ` +
  `EXISTS (SELECT 1 FROM postmortems pm WHERE pm.org_id = incidents.org_id AND pm.incident_id = incidents.id) AS has_postmortem`;

/**
 * The INSERT of one incident message (the worker's IncidentStore.notify, the same statement), its payload checked first by the schema
 * the notifier reads: a payload the notifier would refuse as a defect of its writer is refused here, before COMMIT. The worker's
 * writers do not run this check (T-240 kept both behaviours).
 */
export function outboxStatement(orgId: string, payload: NotifyPayload): Statement {
  return notifyOutboxStatement(orgId, IncidentNotifySchema.parse(payload));
}

// ---- answers ---------------------------------------------------------------------------------------------------------------

const iso = (value: unknown): string | null => (value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null);

/**
 * The contract Incident of a row read with VIEW_COLUMNS (the answer is checked by the contract after the handler). `ai`: what the switch
 * of the company and its region say (modules/ai/providers.ts aiState); a route that did not read them passes 'unknown' and shows only a stored summary
 * (T-082, `summaryView`). The stored document itself (attempt stamps, errors) is never answered as it is.
 */
export function incidentView(row: Row, ai: AiAvailability = 'unknown'): Record<string, unknown> {
  return {
    id: row['id'],
    number: row['number'],
    env_id: row['env_id'],
    root_check_id: row['root_check_id'] ?? null,
    root_service_id: row['root_service_id'] ?? null,
    severity: row['severity'],
    status: row['status'],
    title: row['title'],
    started_at: iso(row['started_at']),
    acked_at: iso(row['acked_at']),
    acked_by: row['acked_by'] ?? null,
    resolved_at: iso(row['resolved_at']),
    escalated: row['escalated'],
    escalation_level: row['escalation_level'],
    manual: row['manual'] === true,
    has_postmortem: row['has_postmortem'] === true,
    last_notified_at: iso(row['last_notified_at']),
    policy_id: row['policy_id'] ?? null,
    escalate_at: iso(row['escalate_at']),
    ai_summary: summaryView(row['ai_summary'], String(row['status']), ai),
  };
}

/** A plain audit snapshot of an incident (no policy copy, no AI document). */
export function incidentAudit(row: Row): Record<string, unknown> {
  return {
    id: row['id'],
    number: row['number'],
    env_id: row['env_id'],
    status: row['status'],
    severity: row['severity'],
    escalation_level: row['escalation_level'],
    acked_by: row['acked_by'] ?? null,
  };
}

export function eventView(row: Row): Record<string, unknown> {
  return { id: row['id'], at: iso(row['at']), type: row['type'], actor_id: row['actor_id'] ?? null, data: row['data'] };
}
