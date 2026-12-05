// The fan-out of an incident message or a round_invalid page: in one transaction of the company (dozor_app) the people and channels
// are found (audience.ts) and one child row per delivery is written to the outbox. The parent is marked sent by the consumer afterwards.
// Children carry the parent id and a key unique among its children; a fan-out that runs again (its result was lost) writes only the
// children that are missing, so a parent never makes two copies of one delivery.
import { lookupStep, OnCallError, onCallAt, type Recipient, resolveTargets, type Schedule, type Target } from '@dozor/core/oncall';
import type { Logger } from '../../logger.ts';
import { ADMINS_PAGE_INTERIM_Q103, type AdminsPagePolicy, type NotifierPolicy, type Plan, planAdminPage, planIncident } from './audience.ts';
import type { DeliveryOutcome, MessageHandler, TakenRow } from './consumer.ts';
import { loadAdmins, loadChannels, loadIncident, loadPeople, loadRoutes, loadSchedules } from './load.ts';
import { SCOPE_TIMEOUT_MS } from './params.ts';
import { type Audience, type DeliveryChannel, type IncidentNotify, kindOf, type RoundInvalid } from './payload.ts';
import type { Query, TenantRunner } from './rows.ts';

export interface FanoutOptions {
  readonly app: TenantRunner;
  readonly logger: Logger;
  readonly policy: NotifierPolicy;
  /** Channels with a sender in this deployment; deliveries to other channels are not written (reported). */
  readonly senders: ReadonlySet<DeliveryChannel>;
  /** INTERIM Q-103 (open): how the admins page of a broken policy copy is sent. Default ADMINS_PAGE_INTERIM_Q103. */
  readonly adminsPage?: AdminsPagePolicy;
}

/** The template event of an audience; `admins` has its own event with a built-in text (escalation_invalid). */
export function eventOf(
  audience: Audience,
  severity: 'warning' | 'critical',
): 'warning' | 'critical' | 'escalation' | 'recovery' | 'escalation_invalid' {
  if (audience === 'admins') return 'escalation_invalid';
  if (audience === 'escalation') return 'escalation';
  if (audience === 'recovery') return 'recovery';
  return severity;
}

/** The global step index whose targets hear of this message, or null (nobody of the plan). */
export function stepIndexOf(payload: IncidentNotify, incident: { planBase: number; escalationLevel: number }, policy: NotifierPolicy): number | null {
  switch (payload.audience) {
    case 'step0':
      return incident.planBase;
    case 'escalation':
      return payload.index ?? incident.escalationLevel;
    case 'repeat':
    case 'incident':
      return incident.escalationLevel;
    case 'admins':
      return null; // no step: the targets are the admins (#incident)
    case 'recovery':
      return policy.recoveryPeople === 'current_step' ? incident.escalationLevel : null;
  }
}

export class FanoutHandler implements MessageHandler {
  readonly #o: FanoutOptions;

  constructor(options: FanoutOptions) {
    this.#o = options;
  }

  async handle(row: TakenRow): Promise<DeliveryOutcome> {
    const { message } = row;
    if (message.kind === 'delivery') return { kind: 'failed', reason: 'not_a_fanout' };
    return this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, async ({ query }) => {
      const plan =
        message.kind === 'incident' ? await this.#incident(query, row, message.payload) : await this.#roundInvalid(query, row, message.payload);
      if (plan === null) return { kind: 'cancelled', reason: 'incident_gone' };
      const where = { orgId: row.orgId, outboxId: row.id, kind: message.kind };
      if (plan.problems.length > 0) this.#o.logger.warn('notifier.fanout_problems', { ...where, problems: plan.problems });
      const written = await writeChildren(query, row, plan);
      this.#o.logger.info('notifier.fanout', { ...where, deliveries: plan.deliveries.length, written });
      return { kind: 'sent' };
    });
  }

  async #incident(query: Query, row: TakenRow, payload: IncidentNotify): Promise<Plan | null> {
    const incident = await loadIncident(query, row.orgId, payload.incidentId);
    if (incident === null) return null;
    // T-212: who is on call is judged at the decision instant, not when the relay got to the row. A row written before T-212 has no
    // `at`: it falls back to the row's created_at (the instant the decision was written), never to the time of sending.
    const at = payload.at ?? row.createdAtMs;
    // The plan base of the payload belongs to the index of the payload: it is used only where the index comes from the payload (step0, an
    // escalation with its index). Every other audience follows the current level of the incident, so it reads the stored base too.
    const fromPayload = payload.audience === 'step0' || (payload.audience === 'escalation' && payload.index !== undefined);
    const planBase = fromPayload ? (payload.planBase ?? incident.planBase) : incident.planBase;
    const index = stepIndexOf(payload, { ...incident, planBase }, this.#o.policy);
    const admins = await loadAdmins(query, row.orgId, incident.envId);
    const problems: string[] = [];
    let targets: Target[] | null = null;
    if (payload.audience === 'admins') {
      // The escalation could not decide its timer (escalation_invalid): the admins of the environment are paged, whatever the plan says.
      problems.push('notifier.escalation_invalid');
      targets = admins.map((userId): Target => ({ type: 'user', userId }));
    } else if (index !== null) {
      try {
        targets = [...(lookupStep(incident.snapshot, index, { planBase: Math.min(planBase, index) })?.targets ?? [])];
      } catch (error) {
        if (!(error instanceof OnCallError)) throw error;
        // A damaged copy of the policy never silences an incident: the admins are paged (Q-40) and the problem is reported.
        problems.push(`notifier.policy_unreadable.${error.code}`);
        targets = admins.map((userId): Target => ({ type: 'user', userId }));
      }
    }
    const adminsPage = this.#o.adminsPage ?? ADMINS_PAGE_INTERIM_Q103;
    // INTERIM Q-103: the admins page is a critical message only when the owner says so; by default the severity of the incident rules.
    const severity = payload.audience === 'admins' && adminsPage.adminsPageSeverity === 'critical' ? 'critical' : payload.severity;
    if (payload.audience === 'admins' && adminsPage.adminsPageRules === 'whatever_their_rules') {
      const people = await loadPeople(query, row.orgId, admins);
      const page = planAdminPage({
        orgId: row.orgId,
        parentId: row.id,
        subject: { type: 'incident', incidentId: payload.incidentId, envId: payload.envId, severity, reason: payload.reason, audience: payload.audience },
        event: 'escalation_invalid',
        admins: admins.flatMap((id) => {
          const person = people.get(id);
          return person === undefined ? [] : [person];
        }),
        senders: this.#o.senders,
      });
      return { deliveries: page.deliveries, problems: [...problems, ...page.problems] };
    }
    const schedules = await loadSchedules(query, row.orgId, at);
    const recipients: Recipient[] =
      targets === null ? [] : [...resolveTargets(targets, at, { schedules, severity, onNobody: 'notify_admins', admins }).recipients];
    const userIds = recipients.flatMap((r) => (r.type === 'user' ? [r.userId] : []));
    const plan = planIncident({
      orgId: row.orgId,
      parentId: row.id,
      subject: {
        type: 'incident',
        incidentId: payload.incidentId,
        envId: payload.envId,
        severity,
        reason: payload.reason,
        audience: payload.audience,
      },
      event: eventOf(payload.audience, severity),
      severity,
      atMs: at,
      channels: await loadChannels(query, row.orgId),
      routes: await loadRoutes(query, row.orgId),
      stepTargets: targets,
      recipients,
      people: await loadPeople(query, row.orgId, userIds),
      onShift: onShiftNow(schedules, at),
      senders: this.#o.senders,
      policy: this.#o.policy,
    });
    return { deliveries: plan.deliveries, problems: [...problems, ...plan.problems] };
  }

  async #roundInvalid(query: Query, row: TakenRow, payload: RoundInvalid): Promise<Plan> {
    const admins = await loadAdmins(query, row.orgId, payload.envId);
    const people = await loadPeople(query, row.orgId, admins);
    return planAdminPage({
      orgId: row.orgId,
      parentId: row.id,
      subject: { type: 'round_invalid', checkId: payload.checkId, envId: payload.envId, roundAt: payload.roundAt, field: payload.field },
      event: 'round_invalid',
      admins: admins.flatMap((id) => {
        const person = people.get(id);
        return person === undefined ? [] : [person];
      }),
      senders: this.#o.senders,
    });
  }
}

/** Users on call right now in a layer of any schedule; a schedule core cannot read adds nobody. */
export function onShiftNow(schedules: Readonly<Record<string, Schedule>>, at: number): Set<string> {
  const out = new Set<string>();
  for (const schedule of Object.values(schedules)) {
    for (const kind of ['primary', 'secondary'] as const) {
      try {
        const who = onCallAt(schedule, at, kind);
        if (who.userId !== null) out.add(who.userId);
      } catch (error) {
        if (!(error instanceof OnCallError)) throw error;
      }
    }
  }
  return out;
}

/** Writes the children that do not exist yet (by key). The ids of children are above the parent's (one sequence), hence the range. */
export async function writeChildren(query: Query, parent: Pick<TakenRow, 'orgId' | 'id'>, plan: Plan): Promise<number> {
  if (plan.deliveries.length === 0) return 0;
  // Every insert that references orgs takes FOR KEY SHARE on the row (backend rules).
  await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [parent.orgId]);
  const existing = await query(
    `SELECT payload->>'key' AS key FROM outbox WHERE org_id = $1 AND id > $2 AND payload->>'source' = 'delivery' AND payload->>'parent' = $3`,
    [parent.orgId, parent.id, parent.id],
  );
  const known = new Set(existing.map((row) => String(row['key'])));
  let written = 0;
  for (const delivery of plan.deliveries) {
    if (known.has(delivery.payload.key)) continue;
    await query('INSERT INTO outbox (org_id, kind, payload, due_at) VALUES ($1, $2, $3::jsonb, $4)', [
      parent.orgId,
      kindOf(delivery.payload),
      JSON.stringify(delivery.payload),
      delivery.dueAtMs === null ? null : new Date(delivery.dueAtMs),
    ]);
    written += 1;
  }
  return written;
}
