// The person-addressed planner (T-340): the parent rows of a swap notice (T-260) and of the scheduled sends (T-328) become notices, one
// child row per contact or address, written in one transaction of the company (dozor_app); the parent is marked sent by the consumer
// afterwards. Like the fan-out, a planner that runs again (its result was lost) writes only the notices that are missing (by key).
//
//   oncall_swap     the person told (payload.userId: core's addressee rule, checked by the schema), by their personal rule;
//                   no notice for a shift that started more than PersonNoticePolicy.swapNoticeWindowMs ago or has ended (owner question m3)
//   shift_reminder  the person reminded, by their personal rule
//   digest          the company channels routed to the event `digest`
//   slo_burn        BurnPolicy.audience of the writer: `critical_route` the channels routed to `critical`, `admins` the owners and admins
//                   of the whole company (scope all), by their critical rule
//
// A person who is no longer a member of the company gets nothing (the row is cancelled). The texts are made by the senders at send time
// (texts.ts), in the recipient's language.
import type { Logger } from '../../logger.ts';
import type { NotifierPolicy, Person } from '../core/audience.ts';
import type { DeliveryOutcome, MessageHandler, TakenRow } from '../core/consumer.ts';
import { onShiftNow, writeChildren } from '../core/fanout.ts';
import { loadChannels, loadPeople, loadRoutes, loadSchedules } from '../core/load.ts';
import { SCOPE_TIMEOUT_MS } from '../core/params.ts';
import type { Message, NoticeChannel, OncallSwap, PersonMessage } from '../core/payload.ts';
import type { Query, TenantRunner } from '../core/rows.ts';
import { MAX_ADMINS } from '@dozor/core/oncall';
import { checkPersonNoticePolicy, type PersonNoticePolicy } from './params.ts';
import { type NoticePlan, planChannelNotices, planPersonNotices } from './plan.ts';

export interface PersonPlannerOptions {
  readonly app: TenantRunner;
  readonly logger: Logger;
  /** Q-21 / Q-30 and the reading of a person without a rule: the same answers as the incident deliveries. */
  readonly policy: NotifierPolicy;
  /** The open choices of the notices (params.ts); INTERIM_PERSON_NOTICE_POLICY until the owner answers. */
  readonly notices: PersonNoticePolicy;
  /** The notice channels that have a sender in this deployment (any instance); a notice to another channel is not written (reported). */
  readonly channels: ReadonlySet<NoticeChannel>;
}

/** The message, when it is one this planner handles. */
export function personMessage(message: Message): PersonMessage | null {
  switch (message.kind) {
    case 'oncall_swap':
    case 'digest':
    case 'shift_reminder':
    case 'slo_burn':
      return message;
    case 'incident':
    case 'round_invalid':
    case 'delivery':
    case 'notice':
    case 'channel_test':
      return null;
  }
}

/**
 * Owner question m3: the shift of the swap started more than `windowMs` before `nowMs`, or has ended. Exactly `windowMs` after the start
 * is not stale. A time that is not a number is stale (no notice rather than a notice decided on nothing).
 */
export function swapNoticeStale(swap: Pick<OncallSwap, 'startsAt' | 'endsAt'>, nowMs: number, windowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return true;
  return nowMs >= swap.endsAt || nowMs - swap.startsAt > windowMs;
}

/** Owners and admins of the whole company (scope all): the people of a burn alert with the audience `admins` (an SLO has no environment). */
export async function loadCompanyAdmins(query: Query, orgId: string): Promise<string[]> {
  const rows = await query(
    `SELECT user_id FROM memberships WHERE org_id = $1 AND role IN ('owner', 'admin') AND scope_kind = 'all'
      ORDER BY role = 'owner' DESC, user_id LIMIT $2`,
    [orgId, MAX_ADMINS],
  );
  return rows.map((row) => String(row['user_id']));
}

type Planned = NoticePlan | { readonly cancel: string };

export class PersonNoticePlanner implements MessageHandler {
  readonly #o: PersonPlannerOptions;

  constructor(options: PersonPlannerOptions) {
    checkPersonNoticePolicy(options.notices);
    this.#o = options;
  }

  async handle(row: TakenRow): Promise<DeliveryOutcome> {
    const message = personMessage(row.message);
    if (message === null) return { kind: 'failed', reason: 'not_a_person_message' };
    const where = { orgId: row.orgId, outboxId: row.id, kind: message.kind };
    // Decided before anything is read: a deploy after a downtime sends no burst of stale swap notices (the request still expires).
    if (message.kind === 'oncall_swap' && swapNoticeStale(message.payload, row.nowMs, this.#o.notices.swapNoticeWindowMs)) {
      this.#o.logger.info('notifier.swap_notice_stale', where);
      return { kind: 'cancelled', reason: 'swap_notice_stale' };
    }
    return this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, async ({ query }): Promise<DeliveryOutcome> => {
      const planned = await this.#plan(query, row, message);
      if ('cancel' in planned) return { kind: 'cancelled', reason: planned.cancel };
      if (planned.problems.length > 0) this.#o.logger.warn('notifier.notice_problems', { ...where, problems: planned.problems });
      const written = await writeChildren(query, row, planned);
      this.#o.logger.info('notifier.notices', { ...where, deliveries: planned.deliveries.length, written });
      return { kind: 'sent' };
    });
  }

  async #plan(query: Query, row: TakenRow, message: PersonMessage): Promise<Planned> {
    switch (message.kind) {
      case 'oncall_swap':
      case 'shift_reminder':
        return this.#people(query, row, message.payload, [message.payload.userId], this.#o.notices.noticeRule, 'recipient_gone');
      case 'digest':
        return this.#channels(query, row, message.payload, 'digest');
      case 'slo_burn':
        // BurnPolicy.audience (digest/params.ts): an audience added there without a branch here does not compile
        switch (message.payload.audience) {
          case 'critical_route':
            return this.#channels(query, row, message.payload, 'critical');
          case 'admins':
            return this.#people(query, row, message.payload, await loadCompanyAdmins(query, row.orgId), 'critical', 'no_admins');
        }
    }
  }

  async #people(
    query: Query,
    row: TakenRow,
    about: PersonMessage['payload'],
    userIds: readonly string[],
    severity: 'warning' | 'critical',
    nobody: string,
  ): Promise<Planned> {
    const found = await loadPeople(query, row.orgId, userIds);
    const people = userIds.flatMap((id): Person[] => {
      const person = found.get(id);
      return person === undefined ? [] : [person];
    });
    // a person who left the company (or a company without admins) is told nothing
    if (people.length === 0) return { cancel: nobody };
    const atMs = row.createdAtMs;
    // on shift as the escalation and GET /me/shift read it (load.ts): a member who left is on vacation and the one covering is on shift
    const { schedules, problems } = await loadSchedules(query, row.orgId, atMs);
    const plan = planPersonNotices({
      parentId: row.id,
      about,
      people,
      severity,
      atMs,
      onShift: onShiftNow(schedules, atMs),
      channels: this.#o.channels,
      policy: this.#o.policy,
    });
    return problems.length === 0 ? plan : { ...plan, problems: [...plan.problems, ...problems] };
  }

  async #channels(query: Query, row: TakenRow, about: PersonMessage['payload'], event: 'digest' | 'critical'): Promise<Planned> {
    return planChannelNotices({
      parentId: row.id,
      about,
      event,
      routes: await loadRoutes(query, row.orgId),
      channels: await loadChannels(query, row.orgId),
      deliverable: this.#o.channels,
    });
  }
}
