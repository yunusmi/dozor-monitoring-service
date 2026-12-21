// The person-addressed planner (T-340): the parent rows of a swap notice (T-260) and of the scheduled sends (T-328) become notices, one
// child row per contact or address, written in one transaction of the company (dozor_app); the parent is marked sent by the consumer
// afterwards. Like the fan-out, a planner that runs again (its result was lost) writes only the notices that are missing (by key).
//
//   oncall_swap     the person told (payload.userId: core's addressee rule, checked by the schema), by their personal rule;
//                   no notice for a shift that started more than PersonNoticePolicy.swapNoticeWindowMs ago or has ended (owner question m3)
//   shift_reminder  the person reminded, by their personal rule; no reminder for a shift that started more than that window ago (T-369)
//   digest          the company channels routed to the event `digest`
//   slo_burn        BurnPolicy.audience of the writer: `critical_route` the channels routed to `critical`, `admins` the owners and admins
//                   of the whole company (scope all), by their critical rule
//   notice_hold     T-369: a swap notice or a reminder held through quiet hours (below)
//
// Held notices (T-369, owner 2026-12-20: delivered after quiet hours instead of dropped). A step of a swap notice or a reminder that
// quiet hours move is not written as a notice when the message is planned: the planner writes a `notice_hold` row, a child of the
// message, due at the end of quiet hours or MAX_WAIT_MS later, whichever is first (the outbox never waits longer, Q-52). When a hop is
// taken the planner checks first that the notice still matters, by the clock of the database:
//   - the shift is not long started (the same window as above), for a swap notice also not ended;
//   - a swap request is still pending (not accepted, declined, cancelled or expired meanwhile);
//   - a reminder is still about this person's shift (the schedule as core reads it; a swap or override meanwhile gave it to somebody else);
//   - the person is still a member;
// then it plans the person again from the instant of the message (their rule and contacts of now) and writes the notices that are due,
// with no wait, and, while some are not, the next hop. Every notice and every hop is a child of the message, keyed as when the message
// was first planned: whichever hop, copy or worker writes it, it exists once.
//
// A person who is no longer a member of the company gets nothing (the row is cancelled). The texts are made by the senders at send time
// (texts.ts), in the recipient's language.
import { MAX_ADMINS, OnCallError, onCallAt } from '@dozor/core/oncall';
import type { Logger } from '../../logger.ts';
import type { NotifierPolicy, Person } from '../core/audience.ts';
import type { DeliveryOutcome, MessageHandler, TakenRow } from '../core/consumer.ts';
import { childKeys, onShiftNow, type PlannedChild, writeChildren } from '../core/fanout.ts';
import { loadChannels, loadPeople, loadRoutes, loadSchedules } from '../core/load.ts';
import { MAX_HOLD_HOPS, SCOPE_TIMEOUT_MS } from '../core/params.ts';
import { type Message, type NoticeChannel, type NoticeHold, NoticeHoldSchema, type OncallSwap, type PersonMessage } from '../core/payload.ts';
import type { Query, TenantRunner } from '../core/rows.ts';
import type { ShiftReminder } from '../digest/payload.ts';
import { checkPersonNoticePolicy, type PersonNoticePolicy } from './params.ts';
import { arrangeNotices, holdKey, type NoticePlan, planChannelNotices, planPersonNotices } from './plan.ts';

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

/** The message, when it is one this planner handles as a parent (a hold is handled apart). */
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
    case 'notice_hold':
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

/**
 * T-369 ("still no notice for shifts started more than 60 min ago"): the shift of the reminder started more than `windowMs` before
 * `nowMs`. Exactly `windowMs` after the start is not stale; a time that is not a number is stale.
 */
export function reminderStale(reminder: Pick<ShiftReminder, 'shiftStart'>, nowMs: number, windowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return true;
  return nowMs - reminder.shiftStart > windowMs;
}

/** The notices that can be held: a swap notice and a shift reminder (one person each). */
type Holdable = OncallSwap | ShiftReminder;

/** Why a notice about a shift is not sent at `nowMs` by the clock alone, or null. */
function staleAt(about: Holdable, nowMs: number, windowMs: number): 'swap_notice_stale' | 'reminder_stale' | null {
  if (about.source === 'oncall_swap') return swapNoticeStale(about, nowMs, windowMs) ? 'swap_notice_stale' : null;
  return reminderStale(about, nowMs, windowMs) ? 'reminder_stale' : null;
}

/** The payload of hop `hop` of the hold of the notices of `parentId`, built through the schema the notifier reads. */
export function noticeHoldPayload(parentId: string, hop: number, atMs: number, about: Holdable): NoticeHold {
  return NoticeHoldSchema.parse({ v: 1, source: 'notice_hold', parent: parentId, key: holdKey(parentId, hop), hop, at: atMs, about });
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

/**
 * T-369: why a held notice does not matter any more (read now, in the scope of the company), or null. `problems` gets the codes of what
 * could not be judged: a schedule core cannot read or evaluate leaves the reminder to be sent (as before holds existed), reported.
 */
export async function heldNoticeGone(query: Query, orgId: string, about: Holdable, problems: Set<string>): Promise<string | null> {
  if (about.source === 'oncall_swap') {
    // Only the request asks for an answer; accepted, declined, cancelled and expired are news that stays true.
    if (about.event !== 'oncall.swap.requested') return null;
    const rows = await query('SELECT status FROM swap_requests WHERE org_id = $1 AND id = $2', [orgId, about.requestId]);
    const status = rows[0]?.['status'];
    if (status === undefined) return 'swap_gone';
    return status === 'pending' ? null : 'swap_decided';
  }
  const { schedules, problems: read } = await loadSchedules(query, orgId, about.shiftStart);
  for (const code of read) problems.add(code);
  const schedule = schedules[about.scheduleId];
  if (schedule === undefined) {
    // gone, unless it is there but unreadable (then reported above and the reminder is sent)
    if (read.length === 0) return 'schedule_gone';
    problems.add('notifier.reminder_shift_unknown');
    return null;
  }
  try {
    return onCallAt(schedule, about.shiftStart, about.layer).userId === about.userId ? null : 'shift_changed';
  } catch (error) {
    if (!(error instanceof OnCallError)) throw error;
    problems.add('notifier.reminder_shift_unknown');
    return null;
  }
}

type Planned = NoticePlan | { readonly cancel: string };

/** The message the notices belong to: their parent, the company and the instant the steps count from. */
interface Origin {
  readonly orgId: string;
  readonly parentId: string;
  readonly atMs: number;
}

export class PersonNoticePlanner implements MessageHandler {
  readonly #o: PersonPlannerOptions;

  constructor(options: PersonPlannerOptions) {
    checkPersonNoticePolicy(options.notices);
    this.#o = options;
  }

  async handle(row: TakenRow): Promise<DeliveryOutcome> {
    if (row.message.kind === 'notice_hold') return this.#hop(row, row.message.payload);
    const message = personMessage(row.message);
    if (message === null) return { kind: 'failed', reason: 'not_a_person_message' };
    const where = { orgId: row.orgId, outboxId: row.id, kind: message.kind };
    // Decided before anything is read: a deploy after a downtime sends no burst of stale swap notices (the request still expires) or
    // reminders of shifts long begun.
    if (message.kind === 'oncall_swap' || message.kind === 'shift_reminder') {
      const stale = staleAt(message.payload, row.nowMs, this.#o.notices.swapNoticeWindowMs);
      if (stale !== null) {
        this.#o.logger.info(stale === 'swap_notice_stale' ? 'notifier.swap_notice_stale' : 'notifier.reminder_stale', where);
        return { kind: 'cancelled', reason: stale };
      }
    }
    return this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, async ({ query }): Promise<DeliveryOutcome> => {
      const planned = await this.#plan(query, row, message);
      if ('cancel' in planned) return { kind: 'cancelled', reason: planned.cancel };
      const holdable = message.kind === 'oncall_swap' || message.kind === 'shift_reminder' ? message.payload : null;
      // known is empty: writeChildren leaves out what a run before wrote (notices and the first hop alike, by key)
      const arranged = arrangeNotices(planned.deliveries, { atMs: row.createdAtMs, nowMs: row.nowMs, known: new Set(), stage: 'parent', holdable: holdable !== null });
      const children: PlannedChild[] = [...arranged.now];
      if (holdable !== null && arranged.holdUntilMs !== null) {
        children.push({ payload: noticeHoldPayload(row.id, 1, row.createdAtMs, holdable), dueAtMs: arranged.holdUntilMs });
      }
      const problems = [...planned.problems, ...arranged.problems];
      if (problems.length > 0) this.#o.logger.warn('notifier.notice_problems', { ...where, problems });
      const written = await writeChildren(query, row, { deliveries: children });
      const held = arranged.holdUntilMs === null ? {} : { held: true };
      this.#o.logger.info('notifier.notices', { ...where, deliveries: arranged.now.length, ...held, written });
      return { kind: 'sent' };
    });
  }

  /** T-369: a hop of a held notice (see the head of this file). */
  async #hop(row: TakenRow, hold: NoticeHold): Promise<DeliveryOutcome> {
    const { about } = hold;
    const where = { orgId: row.orgId, outboxId: row.id, kind: 'notice_hold', hop: hold.hop };
    const stale = staleAt(about, row.nowMs, this.#o.notices.swapNoticeWindowMs);
    if (stale !== null) {
      this.#o.logger.info('notifier.held_notice_cancelled', { ...where, reason: stale });
      return { kind: 'cancelled', reason: stale };
    }
    return this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, async ({ query }): Promise<DeliveryOutcome> => {
      const problems = new Set<string>();
      const gone = await heldNoticeGone(query, row.orgId, about, problems);
      if (gone !== null) {
        this.#o.logger.info('notifier.held_notice_cancelled', { ...where, reason: gone });
        return { kind: 'cancelled', reason: gone };
      }
      const origin: Origin = { orgId: row.orgId, parentId: hold.parent, atMs: hold.at };
      const planned = await this.#people(query, origin, about, [about.userId], this.#o.notices.noticeRule, 'recipient_gone');
      if ('cancel' in planned) {
        this.#o.logger.info('notifier.held_notice_cancelled', { ...where, reason: planned.cancel });
        return { kind: 'cancelled', reason: planned.cancel };
      }
      const parent = { orgId: row.orgId, id: hold.parent };
      const known = await childKeys(query, parent);
      const arranged = arrangeNotices(planned.deliveries, { atMs: hold.at, nowMs: row.nowMs, known, stage: 'hop', holdable: true });
      for (const code of [...planned.problems, ...arranged.problems]) problems.add(code);
      const children: PlannedChild[] = [...arranged.now];
      let next = false;
      if (arranged.holdUntilMs !== null) {
        if (hold.hop >= MAX_HOLD_HOPS) problems.add('notifier.hold_hops_exhausted');
        else {
          children.push({ payload: noticeHoldPayload(hold.parent, hold.hop + 1, hold.at, about), dueAtMs: arranged.holdUntilMs });
          next = true;
        }
      }
      if (problems.size > 0) this.#o.logger.warn('notifier.notice_problems', { ...where, problems: [...problems] });
      const written = await writeChildren(query, parent, { deliveries: children });
      this.#o.logger.info('notifier.notices', { ...where, deliveries: arranged.now.length, held: next, written });
      return { kind: 'sent' };
    });
  }

  async #plan(query: Query, row: TakenRow, message: PersonMessage): Promise<Planned> {
    const origin: Origin = { orgId: row.orgId, parentId: row.id, atMs: row.createdAtMs };
    switch (message.kind) {
      case 'oncall_swap':
      case 'shift_reminder':
        return this.#people(query, origin, message.payload, [message.payload.userId], this.#o.notices.noticeRule, 'recipient_gone');
      case 'digest':
        return this.#channels(query, row, message.payload, 'digest');
      case 'slo_burn':
        // BurnPolicy.audience (digest/params.ts): an audience added there without a branch here does not compile
        switch (message.payload.audience) {
          case 'critical_route':
            return this.#channels(query, row, message.payload, 'critical');
          case 'admins':
            return this.#people(query, origin, message.payload, await loadCompanyAdmins(query, row.orgId), 'critical', 'no_admins');
        }
    }
  }

  async #people(
    query: Query,
    origin: Origin,
    about: PersonMessage['payload'],
    userIds: readonly string[],
    severity: 'warning' | 'critical',
    nobody: string,
  ): Promise<Planned> {
    const found = await loadPeople(query, origin.orgId, userIds);
    const people = userIds.flatMap((id): Person[] => {
      const person = found.get(id);
      return person === undefined ? [] : [person];
    });
    // a person who left the company (or a company without admins) is told nothing
    if (people.length === 0) return { cancel: nobody };
    const { atMs } = origin;
    // on shift as the escalation and GET /me/shift read it (load.ts): a member who left is on vacation and the one covering is on shift
    const { schedules, problems } = await loadSchedules(query, origin.orgId, atMs);
    const plan = planPersonNotices({
      parentId: origin.parentId,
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
