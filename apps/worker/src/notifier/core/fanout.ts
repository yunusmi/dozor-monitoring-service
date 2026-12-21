// The fan-out of an incident message or a round_invalid page: in one transaction of the company (dozor_app) the people and channels
// are found (audience.ts) and one child row per delivery is written to the outbox. The parent is marked sent by the consumer afterwards.
// Every other message is refused here (not_a_fanout): the person-addressed messages (swap notices, digests, reminders, burn alerts) go
// to notifier/oncall through the router of index.ts, the children to their senders.
// Children carry the parent id and a key unique among its children; a fan-out that runs again (its result was lost) writes only the
// children that are missing, so a parent never makes two copies of one delivery.
import { lookupStep, OnCallError, onCallAt, type Recipient, resolveTargets, type Schedule, type Target } from '@dozor/core/oncall';
import { uuidv7 } from '@dozor/database/client';
import { adminsInstead } from '../../escalation/resolver.ts';
import type { Logger } from '../../logger.ts';
import { publishAutoUpdates, triggers } from '../status/auto.ts';
import { AUTO_UPDATE_PARAMS, type AutoUpdateParams } from '../status/params.ts';
import { ADMINS_PAGE_INTERIM_Q103, type AdminsPagePolicy, type NotifierPolicy, type Plan, planAdminPage, planIncident } from './audience.ts';
import type { DeliveryOutcome, MessageHandler, TakenRow } from './consumer.ts';
import { loadAdmins, loadChannels, loadIncident, loadPeople, loadRoutes, loadSchedules, membersAmong } from './load.ts';
import { isPage, PageRecordError, plannedPages, recordPages } from './pages.ts';
import { SCOPE_TIMEOUT_MS } from './params.ts';
import { type Audience, type Delivery, type DeliveryChannel, type IncidentNotify, kindOf, type Notice, type NoticeHold, type RoundInvalid } from './payload.ts';
import type { Query, SavepointScope, SavepointTenantRunner } from './rows.ts';

export interface FanoutOptions {
  /** The scope of the company needs a savepoint: the record of who was paged (T-380) is written in one. */
  readonly app: SavepointTenantRunner;
  readonly logger: Logger;
  readonly policy: NotifierPolicy;
  /** Channels with a sender in this deployment; deliveries to other channels are not written (reported). */
  readonly senders: ReadonlySet<DeliveryChannel>;
  /** INTERIM Q-103 (open): how the admins page of a broken policy copy is sent. Default ADMINS_PAGE_INTERIM_Q103. */
  readonly adminsPage?: AdminsPagePolicy;
  /** OPEN (T-268): which messages a snooze mutes. Default SNOOZE_INTERIM. */
  readonly snooze?: SnoozePolicy;
  /** The automatic status page update of a Critical incident (T-268, ../status/auto.ts); null: never written. Default AUTO_UPDATE_PARAMS. */
  readonly statusAuto?: AutoUpdateParams | null;
  /** Ids of the rows the automatic update writes (tests give a sequence). Default uuidv7. */
  readonly newId?: () => string;
}

/**
 * A snooze (POST /incidents/{id}/snooze, T-268, BUSINESS_LOGIC 4) mutes the REPEATS of an incident to the person who snoozed it, until
 * its end time; it never stops the escalation: the timer, its steps and every other person go on. OPEN: which messages are repeats.
 * Q-40 (owner, 2026-12-03): a snooze mutes only the NON-CRITICAL notifications of that person (T-385).
 */
export interface SnoozePolicy {
  /**
   * The audiences a snoozed person is left out of. INTERIM: `repeat` (the repeats of the cooldown) and `escalation` (the next steps and
   * the repeated cycles of the plan, when they name that person again). Never muted: `step0` (the first notice), `incident` (a
   * severity raise: news, not a repeat), `recovery` (the end) and `admins` (a broken policy copy: a page for the admins).
   */
  readonly mutes: readonly Audience[];
  /**
   * The severities of the message (the severity the personal rules are picked by, as quiet hours read it) a snooze mutes. Q-40:
   * `warning` only; a critical repeat or escalation step reaches the snoozed person. A message must match both lists to be muted.
   */
  readonly severities: readonly ('warning' | 'critical')[];
}

export const SNOOZE_INTERIM: SnoozePolicy = Object.freeze({
  mutes: Object.freeze(['repeat', 'escalation'] as const),
  severities: Object.freeze(['warning'] as const),
});

/** Whether a snooze leaves its person out of this message (both the audience and the severity are ones the policy mutes). */
export function snoozeMutes(policy: SnoozePolicy, audience: Audience, severity: 'warning' | 'critical'): boolean {
  return policy.mutes.includes(audience) && policy.severities.includes(severity);
}

/**
 * The people who snoozed this incident and are still snoozed now (the clock of the database, the clock the API wrote the end with).
 * A row whose end has passed means "not snoozed" (incident_snoozes, T-310). Bounded by the people of the company.
 */
export async function snoozedPeople(query: Query, orgId: string, incidentId: string): Promise<Set<string>> {
  const rows = await query('SELECT user_id FROM incident_snoozes WHERE org_id = $1 AND incident_id = $2 AND until > now()', [orgId, incidentId]);
  return new Set(rows.map((row) => row['user_id']).filter((id): id is string => typeof id === 'string'));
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
    if (message.kind !== 'incident' && message.kind !== 'round_invalid') return { kind: 'failed', reason: 'not_a_fanout' };
    const outcome = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, async (scope) => {
      const { query } = scope;
      const plan =
        message.kind === 'incident' ? await this.#incident(query, row, message.payload) : await this.#roundInvalid(query, row, message.payload);
      if (plan === null) return { kind: 'cancelled' as const, reason: 'incident_gone' };
      const where = { orgId: row.orgId, outboxId: row.id, kind: message.kind };
      if (plan.problems.length > 0) this.#o.logger.warn('notifier.fanout_problems', { ...where, problems: plan.problems });
      const written = await writeChildren(query, row, plan);
      const paged = message.kind === 'incident' && isPage(message.payload.audience) ? await this.#recordPages(scope, row, message.payload, plan) : 0;
      this.#o.logger.info('notifier.fanout', { ...where, deliveries: plan.deliveries.length, written, paged });
      return { kind: 'sent' as const };
    });
    // The people are paged (committed) before the status page is touched: a status page problem never holds back a page. A failure here
    // throws (retry): the run again writes no child twice (by key) and no update twice (once per incident and page, auto.ts).
    if (outcome.kind === 'sent' && message.kind === 'incident') await this.#statusAuto(row, message.payload);
    return outcome;
  }

  /**
   * T-380: who was paged, in the transaction of the deliveries but inside a savepoint. The record is for the analytics and must never stop
   * a page: any failure (a worker deployed before migration 0004-16, a bad value, anything) rolls back to the savepoint, is logged with
   * its code only, and the deliveries commit as before. On success the record commits with them.
   */
  async #recordPages(scope: SavepointScope, row: TakenRow, payload: IncidentNotify, plan: Plan): Promise<number> {
    try {
      return await scope.savepoint(() =>
        recordPages(scope.query, {
          orgId: row.orgId,
          messageId: row.id,
          incidentId: payload.incidentId,
          pages: plannedPages(plan.deliveries, payload.at ?? row.createdAtMs),
        }),
      );
    } catch (error) {
      const failure = PageRecordError.of(error);
      this.#o.logger.error('notifier.page_record_failed', failure, { orgId: row.orgId, outboxId: row.id, code: failure.code, sqlState: failure.sqlState });
      return 0;
    }
  }

  async #statusAuto(row: TakenRow, payload: IncidentNotify): Promise<void> {
    const params = this.#o.statusAuto === undefined ? AUTO_UPDATE_PARAMS : this.#o.statusAuto;
    if (params === null || !triggers(payload, params)) return;
    const outcome = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) =>
      publishAutoUpdates(query, row.orgId, payload, this.#o.newId ?? uuidv7, params),
    );
    const where = { orgId: row.orgId, outboxId: row.id, incidentId: payload.incidentId };
    if (outcome.kind === 'skipped') this.#o.logger.info('notifier.status_auto_skipped', { ...where, reason: outcome.reason });
    if (outcome.kind === 'done') this.#o.logger.info('notifier.status_auto', { ...where, pages: outcome.written.length, problems: outcome.problems });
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
    // The targets come from the step of the plan (not the admins put in its place): direct users who left are taken out (below).
    let fromPlan = false;
    if (payload.audience === 'admins') {
      // The escalation could not decide its timer (escalation_invalid): the admins of the environment are paged, whatever the plan says.
      problems.push('notifier.escalation_invalid');
      targets = admins.map((userId): Target => ({ type: 'user', userId }));
    } else if (index !== null) {
      try {
        targets = [...(lookupStep(incident.snapshot, index, { planBase: Math.min(planBase, index) })?.targets ?? [])];
        fromPlan = true;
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
    // The schedules as the escalation reads them (load.ts): a layer member who left is on vacation and the next member covers, both for
    // who is paged through a schedule and for who is on shift (only_on_shift).
    const { schedules, problems: scheduleProblems } = await loadSchedules(query, row.orgId, at);
    problems.push(...scheduleProblems);
    let recipients: Recipient[] = [];
    if (targets !== null) {
      const { reachable, departed } = fromPlan ? await withoutDeparted(query, row.orgId, targets) : { reachable: targets, departed: 0 };
      if (departed > 0) problems.push('notifier.departed_targets');
      // As the escalation resolver: a step whose every target left pages the admins in their place (Q-40), shaped as core's fallback.
      recipients =
        reachable.length === 0 && departed > 0
          ? adminsInstead(admins).recipients
          : [...resolveTargets(reachable, at, { schedules, severity, onNobody: 'notify_admins', admins }).recipients];
    }
    // T-268: a person who snoozed the incident hears no repeat of it until the snooze ends (the escalation itself goes on).
    // T-385 (Q-40): only a non-critical message is muted; a critical one never reads the snoozes.
    const muted = snoozeMutes(this.#o.snooze ?? SNOOZE_INTERIM, payload.audience, severity);
    const snoozed = muted ? await snoozedPeople(query, row.orgId, payload.incidentId) : new Set<string>();
    const userIds = recipients.flatMap((r) => (r.type === 'user' && !snoozed.has(r.userId) ? [r.userId] : []));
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
      snoozed,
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

/**
 * The targets of a step without the direct users who are no longer members of the company (or whose id can never be one), as the
 * escalation resolver takes them out before resolving; `departed` counts them (reported, never their ids).
 */
export async function withoutDeparted(query: Query, orgId: string, targets: readonly Target[]): Promise<{ reachable: Target[]; departed: number }> {
  const direct = [...new Set(targets.flatMap((t) => (t.type === 'user' ? [t.userId] : [])))];
  if (direct.length === 0) return { reachable: [...targets], departed: 0 };
  const members = await membersAmong(query, orgId, direct);
  return {
    reachable: targets.filter((t) => t.type !== 'user' || members.has(t.userId)),
    departed: direct.filter((userId) => !members.has(userId)).length,
  };
}

/**
 * Users on call right now in a layer of any schedule; a schedule core cannot read adds nobody. The schedules must come from
 * loadSchedules (members who left on vacation), the same reading as the escalation and GET /me/shift.
 */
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

/**
 * A child row to write: a delivery of an incident or round_invalid fan-out, a notice of a person-addressed message (notifier/oncall), or
 * the hold of such a notice through quiet hours (T-369).
 */
export interface PlannedChild {
  readonly payload: Delivery | Notice | NoticeHold;
  /** null: due at once. */
  readonly dueAtMs: number | null;
}

const childKind = (payload: Delivery | Notice | NoticeHold): 'notify' | 'webhook' => (payload.source === 'delivery' ? kindOf(payload) : 'notify');

/**
 * The keys of the children of a parent row, every kind of child (deliveries, notices, holds). The ids of children are above the parent's
 * (one sequence), hence the range.
 */
export async function childKeys(query: Query, parent: Pick<TakenRow, 'orgId' | 'id'>): Promise<Set<string>> {
  const existing = await query(
    `SELECT payload->>'key' AS key FROM outbox
      WHERE org_id = $1 AND id > $2 AND payload->>'source' IN ('delivery', 'notice', 'notice_hold') AND payload->>'parent' = $3`,
    [parent.orgId, parent.id, parent.id],
  );
  return new Set(existing.map((row) => String(row['key'])));
}

/** Writes the children that do not exist yet (by key). */
export async function writeChildren(query: Query, parent: Pick<TakenRow, 'orgId' | 'id'>, plan: { readonly deliveries: readonly PlannedChild[] }): Promise<number> {
  if (plan.deliveries.length === 0) return 0;
  // Every insert that references orgs takes FOR KEY SHARE on the row (backend rules).
  await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [parent.orgId]);
  const known = await childKeys(query, parent);
  let written = 0;
  for (const delivery of plan.deliveries) {
    if (known.has(delivery.payload.key)) continue;
    await query('INSERT INTO outbox (org_id, kind, payload, due_at) VALUES ($1, $2, $3::jsonb, $4)', [
      parent.orgId,
      childKind(delivery.payload),
      JSON.stringify(delivery.payload),
      delivery.dueAtMs === null ? null : new Date(delivery.dueAtMs),
    ]);
    written += 1;
  }
  return written;
}
