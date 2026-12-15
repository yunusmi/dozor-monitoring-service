// The INSERT of a new incident, shared by every path that opens one (apps/worker engine and agent offline sweep, apps/api manual
// opening; T-240). The number is max + 1 of the company: the caller holds the company row FOR NO KEY UPDATE, in an EARLIER statement
// than the insert (a statement whose snapshot is older than the lock would miss the number of the opening it waited for). What guards
// the insert (a live environment, the place of the incident) is the writer's: it puts INCIDENT_ROW after VALUES or after a SELECT
// with its own WHERE. Pure: no database here.
import type { Incident } from '@dozor/core/incidents';

/** The target of an incident insert; INCIDENT_ROW gives its values. */
export const INCIDENT_INTO = `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, agent_id, severity, status,
   title, started_at, acked_at, acked_by, resolved_at, escalated, escalation_level, escalation_plan_base, last_notified_at, last_step_at,
   last_alert_at, policy_id, escalate_at, escalation_waits, maintenance, grouped_into, opened_round_at, closed_round_at,
   escalation_policy_snapshot)`;

/** $1 the company, then incidentValues from $2; the number is computed (max + 1 of the company). */
export const INCIDENT_ROW = `$1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), $3, $4, $5, $6, $7, $8, $9, $10, $11,
   $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28::jsonb`;

/** What an opening stores about its policy: the column policy_id and the copy of the policy (Q-56 A). */
export interface InsertPolicy {
  readonly policyId: string | null;
  readonly snapshot: unknown;
}

/** The values $1..$28 of an incident insert (INCIDENT_INTO ... INCIDENT_ROW): $4 is the environment, $6 the root service. */
export function incidentValues(orgId: string, incident: Incident, title: string, policy: InsertPolicy): unknown[] {
  const i = incident;
  const date = (at: number): Date => new Date(at);
  const t = (v: number | null): Date | null => (v === null ? null : date(v));
  return [
    orgId,
    i.id,
    i.kind,
    i.envId,
    i.rootCheckId,
    i.rootServiceId,
    i.agentId,
    i.severity,
    i.status,
    title,
    date(i.startedAt),
    t(i.ackedAt),
    i.ackedBy,
    t(i.resolvedAt),
    i.escalated,
    i.escalationLevel,
    i.planBase,
    t(i.lastNotifiedAt),
    t(i.lastStepAt),
    t(i.lastAlertAt),
    policy.policyId,
    t(i.escalateAt),
    i.escalationWaits,
    i.maintenance,
    i.groupedInto,
    t(i.openedRoundAt),
    t(i.closedRoundAt),
    JSON.stringify(policy.snapshot),
  ];
}
