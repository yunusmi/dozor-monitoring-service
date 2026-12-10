// A person opens an incident by hand (POST /incidents). It is an opening of the engine (apps/worker/src/incidents/engine.ts `open`,
// store.ts insertIncident, core/incidents opening.ts openNew) with the SAME rows: the number under FOR NO KEY UPDATE on the company row
// (DECISIONS 2026-12-05, T-050: every path that creates incidents takes it), the copy of the bound policy (Q-56 A) or the admins copy,
// the events `opened` and `notified` (reason `opened`), one outbox row of the step-0 audience (the notifier's schema), escalate_at =
// now + the wait after step 0. open.test.ts pins the rows against core's decideRound opening and the worker's statements.
//
// What differs from an opening by a check, and why:
//  - no check: kind `check` without root_check_id and without opened_round_at (the only kind the table allows besides agent_offline;
//    its constraints allow both nulls). No round ever closes it (core closeByRound matches the check), so it ends by a person's resolve.
//  - no alert row: incident_alerts are per check (BUSINESS_LOGIC 4 opening 3), so a manual incident is never grouped into a dependency
//    incident; it can be a root itself (core findRoot takes any open check incident of a failed service).
//  - the `opened` event names the person (actor) and `manual: true`, never the title.
//  - a window that mutes the service: an explicit parameter (`whileMuted`, below).
import {
  armAfter,
  type EscalationGap,
  type Incident,
  type IncidentEventDraft,
  isSuppressedByMaintenance,
  type MaintenanceWindow,
  scheduleEscalation,
  type Severity,
  type TimerCommand,
} from '@dozor/core/incidents';
import type { NewIncidentPlace } from './access.ts';
import { decisionClock, type Query, windows } from './escalate.ts';
import { type BindingMatch, type OpeningPolicy, policyForOpening } from './policy.ts';
import { eventsStatement, type NotifyPayload, notificationsOf, outboxStatement, type Statement } from './rows.ts';

/**
 * INTERIM parameters of a manual opening (open product questions, reported with T-233). Changing one is a product decision.
 *  - whileMuted: the service of the incident is in a window that suppresses alerts.
 *      `notify`: the person's explicit action pages step 0 at once (as Q-89 interim `allow` for a manual escalation); later steps wait
 *                for the window like every timer (core escalation: rearm `window`).
 *      `label`:  as the engine (BUSINESS_LOGIC 4 opening 5): the maintenance label, nobody is told. A manual incident has no check, so
 *                no round ever lifts the label: it would stay silent until somebody escalates it by hand.
 *  - checkKind: what a manual incident is matched against in policy_bindings.check_kind. null: a binding that names a check kind never
 *    binds a manual incident; bindings by service and severity do.
 */
export interface ManualOpenParams {
  readonly whileMuted: 'notify' | 'label';
  readonly checkKind: string | null;
}

export const INTERIM_MANUAL_OPEN_PARAMS: ManualOpenParams = Object.freeze({ whileMuted: 'notify' as const, checkKind: null });

export interface ManualOpeningInput {
  readonly id: string;
  /** The decision instant on the database clock (openManual reads it, T-299): the messages are stamped with it. */
  readonly at: number;
  readonly envId: string;
  readonly serviceId: string | null;
  readonly severity: Severity;
  /** The person or API token that opens it (the actor of the `opened` event). */
  readonly actorId: string;
  /** The service is in a window that suppresses alerts at `at`. */
  readonly inWindow: boolean;
  /** The wait after step 0 of the copied policy. */
  readonly gap: EscalationGap;
  readonly params: ManualOpenParams;
}

export interface ManualOpening {
  readonly incident: Incident;
  readonly events: readonly IncidentEventDraft[];
  readonly timers: readonly TimerCommand[];
  readonly payloads: readonly NotifyPayload[];
  /** A broken gap armed for now (core armAfter) and stamp values left out of a message (rows.ts droppedStamp), to be reported. */
  readonly problem: string | null;
}

/**
 * core opening.ts openNew for an incident without a check: the same columns, events and timer. Pure. The step-0 message carries the
 * decision instant and the plan base of the new incident (T-299, as the worker's agent offline sweep stamps its openings).
 */
export function decideManualOpening(input: ManualOpeningInput): ManualOpening {
  const { at, params } = input;
  const muted = input.inWindow && params.whileMuted === 'label';
  const armed = muted ? { escalateAt: null, problem: null } : armAfter(input.gap, at);
  const incident: Incident = {
    id: input.id,
    kind: 'check',
    envId: input.envId,
    rootCheckId: null,
    rootServiceId: input.serviceId,
    agentId: null,
    severity: input.severity,
    status: 'triggered',
    startedAt: at,
    ackedAt: null,
    ackedBy: null,
    resolvedAt: null,
    escalated: false,
    escalationLevel: 0,
    planBase: 0,
    lastNotifiedAt: muted ? null : at,
    lastStepAt: muted ? null : at,
    lastAlertAt: at,
    escalateAt: armed.escalateAt,
    escalationWaits: null,
    maintenance: muted,
    groupedInto: null,
    openedRoundAt: null,
    closedRoundAt: null,
  };
  const opened: IncidentEventDraft = {
    type: 'opened',
    at,
    actorId: input.actorId,
    data: { manual: true, serviceId: input.serviceId, severity: input.severity, maintenance: muted },
  };
  const events: IncidentEventDraft[] = muted ? [opened] : [opened, { type: 'notified', at, actorId: null, data: { reason: 'opened' } }];
  const timers = armed.escalateAt === null ? [] : [scheduleEscalation(incident, armed.escalateAt)];
  const dropped: string[] = [];
  const payloads = notificationsOf(
    { incidentId: incident.id, envId: incident.envId, severity: incident.severity, events, stamp: { planBase: incident.planBase, at: true } },
    (reason) => dropped.push(reason),
  );
  const problems = [armed.problem, ...dropped].filter((p): p is string => p !== null);
  return { incident, events, timers, payloads, problem: problems.length === 0 ? null : problems.join('; ') };
}

/** The worker's IncidentStore.insertIncident: the number is max + 1 of the company, under the company lock the caller holds. */
export function insertStatement(orgId: string, incident: Incident, title: string, policy: Pick<OpeningPolicy, 'policyId' | 'snapshot'>): Statement {
  const date = (v: number): Date => new Date(v);
  const t = (v: number | null): Date | null => (v === null ? null : date(v));
  const i = incident;
  return {
    sql: `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, agent_id, severity, status, title,
         started_at, acked_at, acked_by, resolved_at, escalated, escalation_level, escalation_plan_base, last_notified_at, last_step_at,
         last_alert_at, policy_id, escalate_at, escalation_waits, maintenance, grouped_into, opened_round_at, closed_round_at,
         escalation_policy_snapshot)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
         $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28::jsonb)
       RETURNING number`,
    values: [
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
    ],
  };
}

/**
 * Where a manual incident would open: the environment (KEY SHARE, the insert names it) and the service with every row of its
 * service_envs (the service row KEY SHARE, so it is not deleted while its environments decide). Ids are lower case.
 */
export async function readNewPlace(query: Query, orgId: string, envId: string, serviceId: string | null): Promise<NewIncidentPlace> {
  const [env] = await query('SELECT archived_at FROM environments WHERE org_id = $1 AND id = $2 FOR KEY SHARE', [orgId, envId]);
  const state = env === undefined ? 'missing' : env['archived_at'] === null ? 'live' : 'archived';
  if (serviceId === null) return { envId, env: state, serviceEnvIds: null };
  const service = await query('SELECT id FROM services WHERE org_id = $1 AND id = $2 FOR KEY SHARE', [orgId, serviceId]);
  if (service.length === 0) return { envId, env: state, serviceEnvIds: 'missing' };
  const envs = await query('SELECT env_id FROM service_envs WHERE org_id = $1 AND service_id = $2 ORDER BY env_id', [orgId, serviceId]);
  return { envId, env: state, serviceEnvIds: envs.map((row) => String(row['env_id'])) };
}

/** FOR NO KEY UPDATE on the company row: the openings of one company (engine, API, agent) take numbers one after the other. */
export async function serialiseOpenings(query: Query, orgId: string): Promise<boolean> {
  return (await query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [orgId])).length > 0;
}

export interface OpenManual {
  readonly query: Query;
  readonly orgId: string;
  readonly id: string;
  /**
   * The request's clock. NOT used since T-299: the opening is decided at the database clock (escalate.ts decisionClock). Optional only so
   * the controller, which still passes it, compiles; dropping it there is a follow-up outside T-299.
   */
  readonly now?: number;
  readonly envId: string;
  readonly serviceId: string | null;
  readonly severity: Severity;
  readonly title: string;
  readonly actorId: string;
  readonly newId: () => string;
  readonly params: ManualOpenParams;
}

export interface Opened {
  readonly number: number;
  readonly messages: number;
  readonly policy: OpeningPolicy;
  readonly problem: string | null;
}

/**
 * Writes a manual opening at the database clock, read first: the caller already holds the company row FOR NO KEY UPDATE
 * (serialiseOpenings) and has checked the place and the rights, so every lock wait is behind it. The audit entry is the caller's, in the
 * same transaction.
 */
export async function openManual(o: OpenManual): Promise<Opened> {
  const { query, orgId } = o;
  const now = await decisionClock(query);
  const match: BindingMatch = { serviceId: o.serviceId, checkKind: o.params.checkKind, severity: o.severity };
  const policy = await policyForOpening(query, orgId, o.envId, match);
  const open: readonly MaintenanceWindow[] = o.serviceId === null ? [] : await windows(query, orgId, now);
  const inWindow = o.serviceId !== null && isSuppressedByMaintenance(open, o.serviceId, now);
  const decided = decideManualOpening({
    id: o.id,
    at: now,
    envId: o.envId,
    serviceId: o.serviceId,
    severity: o.severity,
    actorId: o.actorId,
    inWindow,
    gap: policy.gap,
    params: o.params,
  });
  const insert = insertStatement(orgId, decided.incident, o.title, policy);
  const rows = await query(insert.sql, insert.values);
  const number = Number(rows[0]?.['number']);
  const events = eventsStatement(orgId, decided.incident.id, decided.events, o.newId);
  if (events !== null) await query(events.sql, events.values);
  for (const payload of decided.payloads) {
    const outbox = outboxStatement(orgId, payload);
    await query(outbox.sql, outbox.values);
  }
  return { number, messages: decided.payloads.length, policy, problem: decided.problem };
}
