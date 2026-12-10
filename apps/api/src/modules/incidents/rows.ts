// Rows of the incident tables as core/incidents reads them, and the statements that write its decisions. The API cannot import
// apps/worker, so this is the SAME shape as apps/worker/src/incidents/rows.ts and notifications.ts (T-050, T-051): both writers of an
// incident row write it alike (escalate.test.ts pins the statements; moving them into a shared package is T-240). Pure: no database here.
import type { ExpectKey, Incident, IncidentChange, IncidentEventDraft, PatchKey, Severity } from '@dozor/core/incidents';
import { z } from 'zod';

/** The columns of core Incident (the copy of the policy is read apart: only the escalation needs it). */
export const INCIDENT_COLUMNS =
  'id, kind, env_id, root_check_id, root_service_id, agent_id, severity, status, started_at, acked_at, acked_by, resolved_at, ' +
  'escalated, escalation_level, escalation_plan_base, last_notified_at, last_step_at, last_alert_at, escalate_at, escalation_waits, ' +
  'maintenance, grouped_into, opened_round_at, closed_round_at';

/** What the API answers beyond core's columns. */
export const VIEW_COLUMNS =
  `${INCIDENT_COLUMNS}, number, title, policy_id, ai_summary, ` +
  // Computed in the same statement (no N+1 on the list). A manual incident is the one whose `opened` event says `manual: true` (open.ts).
  `EXISTS (SELECT 1 FROM incident_events oe WHERE oe.org_id = incidents.org_id AND oe.incident_id = incidents.id AND oe.type = 'opened' ` +
  `AND oe.data ->> 'manual' = 'true') AS manual, ` +
  `EXISTS (SELECT 1 FROM postmortems pm WHERE pm.org_id = incidents.org_id AND pm.incident_id = incidents.id) AS has_postmortem`;

export type Row = Readonly<Record<string, unknown>>;

/** A timestamp column; anything that is not one becomes NaN, so core sees a broken column instead of a value. */
export function ms(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.getTime() : Number.NaN;
}

const idOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The row as core reads it. A broken value is passed on as it is (core checks every column it reads). */
export function toIncident(row: Row): Incident {
  return {
    id: row['id'] as string,
    kind: row['kind'] as Incident['kind'],
    envId: row['env_id'] as string,
    rootCheckId: idOrNull(row['root_check_id']),
    rootServiceId: idOrNull(row['root_service_id']),
    agentId: idOrNull(row['agent_id']),
    severity: row['severity'] as Incident['severity'],
    status: row['status'] as Incident['status'],
    startedAt: ms(row['started_at']) ?? Number.NaN,
    ackedAt: ms(row['acked_at']),
    ackedBy: idOrNull(row['acked_by']),
    resolvedAt: ms(row['resolved_at']),
    escalated: row['escalated'] as boolean,
    escalationLevel: row['escalation_level'] as number,
    planBase: row['escalation_plan_base'] as number,
    lastNotifiedAt: ms(row['last_notified_at']),
    lastStepAt: ms(row['last_step_at']),
    lastAlertAt: ms(row['last_alert_at']),
    escalateAt: ms(row['escalate_at']),
    escalationWaits: (row['escalation_waits'] ?? null) as Incident['escalationWaits'],
    maintenance: row['maintenance'] as boolean,
    groupedInto: idOrNull(row['grouped_into']),
    openedRoundAt: ms(row['opened_round_at']),
    closedRoundAt: ms(row['closed_round_at']),
  };
}

export const PATCH_COLUMNS: Readonly<Record<PatchKey, string>> = {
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

const TIME_KEYS: ReadonlySet<PatchKey> = new Set<PatchKey>(['ackedAt', 'resolvedAt', 'escalateAt', 'lastNotifiedAt', 'lastStepAt', 'lastAlertAt', 'closedRoundAt']);

/** The value of a column as the driver takes it: instants of core (epoch ms) become dates. */
export function columnValue(key: PatchKey, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  return TIME_KEYS.has(key) && typeof value === 'number' ? new Date(value) : value;
}

export interface Statement {
  readonly sql: string;
  readonly values: unknown[];
}

/**
 * The ONE conditional UPDATE of a decision (core types.ts, Expect): the patch, on the row that still holds every value the decision
 * was made against. Zero rows returned is a conflict. The ack of a person is exactly this statement (core `acknowledge`: status,
 * acked_at, acked_by and escalate_at = NULL together), which is what the escalation timer of the worker relies on (T-051 README).
 */
export function changeStatement(orgId: string, change: Pick<IncidentChange, 'incidentId' | 'patch' | 'expect'>): Statement {
  const values: unknown[] = [orgId, change.incidentId];
  const param = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };
  const keys = (Object.keys(PATCH_COLUMNS) as PatchKey[]).filter((key) => change.patch[key] !== undefined);
  const set = keys.length === 0 ? ['status = status'] : keys.map((key) => `${PATCH_COLUMNS[key]} = ${param(columnValue(key, change.patch[key]))}`);
  const expected = (Object.keys(PATCH_COLUMNS) as PatchKey[]).filter((key): key is ExpectKey => key in change.expect);
  const where = expected.map((key) => `${PATCH_COLUMNS[key]} IS NOT DISTINCT FROM ${param(columnValue(key, change.expect[key]))}`);
  return {
    sql: `UPDATE incidents SET ${set.join(', ')} WHERE org_id = $1 AND id = $2${where.map((w) => ` AND ${w}`).join('')} RETURNING id`,
    values,
  };
}

/** One INSERT of the events of a decision; `at` is the time of the database (the column default). */
export function eventsStatement(orgId: string, incidentId: string, events: readonly IncidentEventDraft[], newId: () => string): Statement | null {
  if (events.length === 0) return null;
  const values: unknown[] = [orgId, incidentId];
  const tuples = events.map((event) => {
    values.push(newId(), event.type, event.actorId, JSON.stringify(event.data));
    const n = values.length;
    return `($1, $${n - 3}, $2, $${n - 2}, $${n - 1}, $${n}::jsonb)`;
  });
  return { sql: `INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ${tuples.join(', ')}`, values };
}

// ---- notifications (the same table as apps/worker/src/incidents/notifications.ts) -------------------------------------------

export type Audience = 'step0' | 'repeat' | 'escalation' | 'incident' | 'recovery';

const AUDIENCE: Readonly<Record<string, Audience>> = {
  opened: 'step0',
  maintenance_ended: 'step0',
  first_notice: 'step0',
  repeat: 'repeat',
  escalation: 'escalation',
  severity_raised: 'incident',
  critical_in_quiet_root: 'incident',
};

/** The payload of an outbox row of kind `notify`: keys only, never names, addresses or texts. */
export interface NotifyPayload {
  readonly v: 1;
  readonly source: 'incident';
  readonly incidentId: string;
  readonly envId: string;
  readonly severity: Severity;
  readonly reason: string;
  readonly audience: Audience;
  readonly index?: number;
  /** T-212/T-299: the decision instant (epoch ms, the database clock); the fan-out resolves who is on call at it. */
  readonly at?: number;
  /** T-212/T-299: the plan base of the incident at the decision; only on the audiences whose step index comes from the payload. */
  readonly planBase?: number;
}

/**
 * T-212 bounds of the stamps, copied once here because the API cannot import the worker: DECISION_AT_MIN/MAX mirror
 * apps/worker/src/notifier/oncall/instants.ts, PLAN_BASE_MAX mirrors apps/worker/src/notifier/core/payload.ts (keeping them equal is
 * T-240; open.test.ts pins the values).
 */
export const DECISION_AT_MIN = Date.UTC(2020, 0, 1);
export const DECISION_AT_MAX = Date.UTC(2100, 0, 1);
export const PLAN_BASE_MAX = 1_000_000;
export const isDecisionAt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= DECISION_AT_MIN && v <= DECISION_AT_MAX;
export const isPlanBase = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= PLAN_BASE_MAX;

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/**
 * The schema the notifier reads an incident message with: a copy of IncidentNotifySchema of apps/worker/src/notifier/core/payload.ts
 * (the API cannot import the worker; open.test.ts checks what it accepts and refuses; keeping it equal to the worker's is T-240). Every outbox row of this module is built through it, so a payload the
 * notifier would refuse as a defect of its writer is refused here, before COMMIT. `admins` is written by the escalation timer only.
 */
export const IncidentNotifySchema = z.strictObject({
  v: z.literal(1),
  source: z.literal('incident'),
  incidentId: UUID,
  envId: UUID,
  severity: z.enum(['warning', 'critical']),
  reason: z.string().min(1).max(64),
  audience: z.enum(['step0', 'repeat', 'escalation', 'incident', 'recovery', 'admins']),
  index: z.number().int().min(0).max(1_000_000).optional(),
  at: z.number().int().min(DECISION_AT_MIN).max(DECISION_AT_MAX).optional(),
  planBase: z.number().int().min(0).max(PLAN_BASE_MAX).optional(),
});

/** The INSERT of one incident message (the worker's IncidentStore.notify), its payload checked by the notifier's schema. */
export function outboxStatement(orgId: string, payload: NotifyPayload): Statement {
  return { sql: "INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", values: [orgId, JSON.stringify(IncidentNotifySchema.parse(payload))] };
}

/**
 * T-299: the stamp of a writer whose decision instant is the database clock (escalate.ts manualEscalate, open.ts openManual): `planBase`
 * is the plan base of the incident after the decision (core Incident.planBase); `at: true` stamps each message with the instant of its
 * "notified" event, which only a writer that decided at the database clock may ask for. A writer without a stamp (release.ts) writes
 * the payload as before: the fan-out then reads the row's created_at and the stored plan base.
 */
export interface NotifyStamp {
  readonly planBase: number;
  readonly at?: true;
}

/** What notificationsOf reports for a stamp value it left out of the payload (the worker's droppedStamp); a number, never personal data. */
export const droppedStamp = (field: 'planBase' | 'at', value: number): string => `dropped ${field}=${String(value)}`;

/**
 * One outbox row per "notified" event; a reason this code does not know goes to the current audience and is reported. With a stamp,
 * `at` goes on every message and `planBase` only where the fan-out takes the step index from the payload (step0, an escalation with
 * its index; worker notifier/core/fanout.ts): every other audience follows the stored level and base. A stamp value outside the
 * schema's bounds is left out, so the row stays readable, and reported through `unknownReason` (the plan base once per change).
 */
export function notificationsOf(
  change: {
    readonly incidentId: string;
    readonly envId: string;
    readonly severity: Severity;
    readonly events: readonly IncidentEventDraft[];
    readonly stamp?: NotifyStamp;
  },
  unknownReason: (reason: string) => void = () => undefined,
): NotifyPayload[] {
  const out: NotifyPayload[] = [];
  const { stamp } = change;
  let planBaseReported = false;
  for (const event of change.events) {
    if (event.type !== 'notified') continue;
    const reason = typeof event.data['reason'] === 'string' ? event.data['reason'] : 'unknown';
    const known = AUDIENCE[reason];
    if (known === undefined) unknownReason(reason);
    const index = event.data['index'];
    const indexed = known === 'escalation' && typeof index === 'number';
    const wantsBase = stamp !== undefined && (known === 'step0' || indexed);
    if (wantsBase && !isPlanBase(stamp.planBase) && !planBaseReported) {
      planBaseReported = true;
      unknownReason(droppedStamp('planBase', stamp.planBase));
    }
    if (stamp?.at === true && !isDecisionAt(event.at)) unknownReason(droppedStamp('at', event.at));
    out.push({
      v: 1,
      source: 'incident',
      incidentId: change.incidentId,
      envId: change.envId,
      severity: change.severity,
      reason,
      audience: known ?? 'incident',
      ...(indexed ? { index } : {}),
      ...(stamp?.at === true && isDecisionAt(event.at) ? { at: event.at } : {}),
      ...(wantsBase && isPlanBase(stamp.planBase) ? { planBase: stamp.planBase } : {}),
    });
  }
  return out;
}

// ---- answers ---------------------------------------------------------------------------------------------------------------

const iso = (value: unknown): string | null => (value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null);

/** The contract Incident of a row read with VIEW_COLUMNS (the answer is checked by the contract after the handler). */
export function incidentView(row: Row): Record<string, unknown> {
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
    ai_summary: row['ai_summary'] ?? null,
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
