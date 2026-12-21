// Who gets a person-addressed message and through what (T-340): the pure part of the planner. One notice per contact or address:
//
//   persons   (a swap notice, a shift reminder, a burn alert to the admins): the person's own contacts by their personal rule, exactly as
//             an incident delivery (core planPersonalDelivery: steps, delays, quiet hours of Q-30; without a rule NotifierPolicy.withoutRule).
//             The person is named by the message, so core sees them as named directly (only_on_shift mutes them only when Q-30 says so).
//   channels  (the digest, a burn alert to the critical route): the company channels the routes matrix gives for the event (core
//             routeByMatrix), one notice per address of an email channel, one per telegram chat.
//
// A notice goes through email, push or telegram (NOTICE_CHANNELS); a webhook channel or a push channel of the company takes none and is
// reported. Data may be broken: a bad row is left out and reported (codes, never values), the rest is planned.
//
// T-369: a step that quiet hours move (or that is later than the outbox can wait) is not dropped: arrangeNotices says what is written
// now and until when the rest is held; the planner holds it with a chain of `notice_hold` rows (planner.ts).
import { MAX_RULE_STEPS, planPersonalDelivery, type PersonalChannel, routeByMatrix, type RouteRow, type UserContact } from '@dozor/core/notify';
import { type ChannelRow, coreContacts, emailAddresses, type NotifierPolicy, type Person, toCoreChannels, verifiedContact } from '../core/audience.ts';
import { MAX_DELIVERIES_PER_MESSAGE, MAX_HOLD_MS, MAX_WAIT_MS, PERSONAL_LIMITS } from '../core/params.ts';
import { type Notice, type NoticeAbout, type NoticeChannel, NOTICE_CHANNELS } from '../core/payload.ts';

export interface PlannedNotice {
  readonly payload: Notice;
  /** null: due at once. */
  readonly dueAtMs: number | null;
  /** Quiet hours moved the step (T-369: it is held and checked again when they end, arrangeNotices). */
  readonly postponed: boolean;
}

export interface NoticePlan {
  readonly deliveries: readonly PlannedNotice[];
  /** Codes to be logged (never values). */
  readonly problems: readonly string[];
}

const lengthPrefixed = (parts: readonly string[]): string => parts.map((part) => `${String(part.length)}:${part}`).join('|');

/** The key of a notice among the children of its parent: length-prefixed parts, so no value can imitate a separator. */
export function noticeKey(parentId: string, recipient: string, ruleStep: number): string {
  if (!Number.isSafeInteger(ruleStep) || ruleStep < 0) throw new RangeError('ruleStep must be a non-negative integer');
  return `notice:v1:${lengthPrefixed([parentId, recipient, String(ruleStep)])}`;
}

/** The key of hop `hop` of the hold of a parent's notices (T-369), among the children of the parent; never equal to a notice key. */
export function holdKey(parentId: string, hop: number): string {
  if (!Number.isSafeInteger(hop) || hop < 1) throw new RangeError('hop must be a positive integer');
  return `hold:v1:${lengthPrefixed([parentId, String(hop)])}`;
}

export interface ArrangeInput {
  /** The instant of the message: the steps count from it. */
  readonly atMs: number;
  /** Now, by the clock of the database (the take of the row being handled). */
  readonly nowMs: number;
  /** The keys of the children the parent has already. */
  readonly known: ReadonlySet<string>;
  /**
   * `parent`: the first planning of the message. A step that is due or only delayed by its rule is written now with its due time (as
   * before T-369); a step that quiet hours moved is held. `hop`: a hop of the hold; only what is due now is written, the rest held again.
   */
  readonly stage: 'parent' | 'hop';
  /** Whether this message can be held (swap notices and reminders); a step of another one that cannot be written now is left out. */
  readonly holdable: boolean;
}

export interface Arranged {
  /** The notices to write now. */
  readonly now: readonly PlannedNotice[];
  /** When the next hop is due (null: nothing is held). At most MAX_WAIT_MS after nowMs, never after the first held notice. */
  readonly holdUntilMs: number | null;
  readonly problems: readonly string[];
}

/**
 * T-369: which notices are written now and until when the rest is held. Notices the parent has already (by key) are left out, so a
 * planning that runs again, or a hop handled twice, writes nothing twice and holds nothing that was sent.
 */
export function arrangeNotices(notices: readonly PlannedNotice[], input: ArrangeInput): Arranged {
  const { atMs, nowMs } = input;
  if (!Number.isSafeInteger(atMs) || !Number.isSafeInteger(nowMs)) throw new RangeError('arrangeNotices needs instants');
  const problems = new Set<string>();
  const now: PlannedNotice[] = [];
  let firstHeld: number | null = null;
  for (const notice of notices) {
    if (input.known.has(notice.payload.key)) continue;
    const due = notice.dueAtMs;
    // core gives an instant or null; anything else is sent now rather than held on a time that is none
    if (due === null || !Number.isFinite(due) || due <= nowMs) {
      now.push(input.stage === 'hop' || due === null || !Number.isFinite(due) ? { ...notice, dueAtMs: null } : notice);
      continue;
    }
    // The outbox caps a wait at MAX_WAIT_MS (Q-52): a later row would arrive early.
    const fits = due - nowMs <= MAX_WAIT_MS;
    if (input.stage === 'parent' && fits && (!notice.postponed || !input.holdable)) {
      now.push(notice);
      continue;
    }
    if (!input.holdable) {
      problems.add('notifier.step_beyond_max_wait');
      continue;
    }
    if (due - atMs > MAX_HOLD_MS) {
      problems.add('notifier.step_beyond_max_hold');
      continue;
    }
    firstHeld = firstHeld === null ? due : Math.min(firstHeld, due);
  }
  const holdUntilMs = firstHeld === null ? null : Math.min(firstHeld, nowMs + MAX_WAIT_MS);
  return { now, holdUntilMs, problems: [...problems] };
}

const isNoticeChannel = (value: string): value is NoticeChannel => NOTICE_CHANNELS.some((channel) => channel === value);

class Collector {
  readonly deliveries: PlannedNotice[] = [];
  readonly problems = new Set<string>();
  readonly #keys = new Set<string>();

  add(notice: PlannedNotice): void {
    if (this.#keys.has(notice.payload.key)) return;
    if (this.deliveries.length >= MAX_DELIVERIES_PER_MESSAGE) {
      this.problems.add('notifier.too_many_deliveries');
      return;
    }
    this.#keys.add(notice.payload.key);
    this.deliveries.push(notice);
  }

  plan(): NoticePlan {
    return { deliveries: this.deliveries, problems: [...this.problems] };
  }
}

export interface PersonNoticeInput {
  readonly parentId: string;
  readonly about: NoticeAbout;
  /** The people told, as members of the company now (a person who left is not in the list: the planner reports it). */
  readonly people: readonly Person[];
  /** The personal rule that applies (user_rules.severity). */
  readonly severity: 'warning' | 'critical';
  /** The instant of the message (the outbox row's created_at): delays and quiet hours count from it. */
  readonly atMs: number;
  /** Users on call right now in some schedule of the company (for only_on_shift). */
  readonly onShift: ReadonlySet<string>;
  /** The notice channels a sender exists for in this deployment. */
  readonly channels: ReadonlySet<NoticeChannel>;
  readonly policy: Pick<NotifierPolicy, 'shiftAndQuiet' | 'withoutRule'>;
}

interface Step {
  /** The position of the step in the rule (core PlannedStep.index): the key of its notices, the same however often it is planned. */
  readonly index: number;
  readonly channel: PersonalChannel;
  readonly sendAtMs: number | null;
  readonly postponed: boolean;
  readonly contacts: readonly UserContact[];
}

/** The personal steps of one person, or null with the problem why there are none. */
function stepsOf(input: PersonNoticeInput, person: Person, contacts: readonly UserContact[], out: Collector): Step[] | null {
  const plan = planPersonalDelivery({
    rules: person.rules,
    severity: input.severity,
    atMs: input.atMs,
    timeZone: person.timeZone,
    onShift: input.onShift.has(person.userId),
    directlyNamed: true,
    contacts,
    policy: input.policy.shiftAndQuiet,
    limits: PERSONAL_LIMITS,
  });
  for (const problem of plan.problems) out.problems.add(problem.code);
  for (const error of plan.ruleErrors) out.problems.add(error.code);
  if (plan.status === 'deliver') {
    return plan.steps.map((step) => ({ index: step.index, channel: step.channel, sendAtMs: step.sendAtMs, postponed: step.postponed, contacts: step.contacts }));
  }
  if (plan.status === 'no_rule' && input.policy.withoutRule === 'all_verified_contacts') {
    const byChannel = new Map<PersonalChannel, UserContact[]>();
    for (const contact of contacts.filter(verifiedContact)) byChannel.set(contact.type, [...(byChannel.get(contact.type) ?? []), contact]);
    if (byChannel.size === 0) out.problems.add('notifier.person_without_contact');
    return [...byChannel].map(([channel, list], index) => ({ index, channel, sendAtMs: input.atMs, postponed: false, contacts: list }));
  }
  out.problems.add(`notifier.person_${plan.status}`);
  return null;
}

/** Notices to people: every contact of every step of their personal rule. */
export function planPersonNotices(input: PersonNoticeInput): NoticePlan {
  const out = new Collector();
  if (input.people.length === 0) out.problems.add('notifier.no_person');
  for (const person of input.people) {
    const { list, ids } = coreContacts(person);
    const steps = stepsOf(input, person, list, out);
    for (const step of (steps ?? []).slice(0, MAX_RULE_STEPS)) {
      if (!isNoticeChannel(step.channel) || !input.channels.has(step.channel)) {
        out.problems.add(`notifier.channel_unsupported.${step.channel}`);
        continue;
      }
      // A step later than the outbox can wait (MAX_WAIT_MS) is not left out here: arrangeNotices holds it (T-369) or reports it.
      const due = step.sendAtMs === null || step.sendAtMs <= input.atMs ? null : step.sendAtMs;
      for (const contact of step.contacts) {
        const contactId = ids.get(contact);
        if (contactId === undefined) continue;
        out.add({
          payload: {
            v: 1,
            source: 'notice',
            parent: input.parentId,
            key: noticeKey(input.parentId, `user:${person.userId}:${contactId}`, step.index),
            channel: step.channel,
            about: input.about,
            target: { type: 'contact', userId: person.userId, contactId },
          },
          dueAtMs: due,
          postponed: step.postponed,
        });
      }
    }
  }
  return out.plan();
}

export interface ChannelNoticeInput {
  readonly parentId: string;
  readonly about: NoticeAbout;
  /** The event of the routes matrix: `digest` for the digest, `critical` for a burn alert to the critical route. */
  readonly event: 'digest' | 'critical';
  readonly routes: readonly RouteRow[];
  readonly channels: readonly ChannelRow[];
  /** The notice channels a sender exists for in this deployment. */
  readonly deliverable: ReadonlySet<NoticeChannel>;
}

/** Notices to the company channels routed to the event: one per address of an email channel, one per telegram chat. */
export function planChannelNotices(input: ChannelNoticeInput): NoticePlan {
  const out = new Collector();
  const matrix = routeByMatrix(input.event, input.routes, toCoreChannels(input.channels));
  for (const problem of matrix.problems) out.problems.add(problem.code);
  if (matrix.unknownChannelIds.length > 0) out.problems.add('notifier.route_to_unknown_channel');
  if (matrix.channels.length === 0) out.problems.add(`notifier.no_channel.${input.event}`);
  const byId = new Map(input.channels.map((row) => [row.id, row]));
  const base = { v: 1 as const, source: 'notice' as const, parent: input.parentId, about: input.about };
  for (const ref of matrix.channels) {
    const row = ref.channelId === undefined ? undefined : byId.get(ref.channelId);
    if (row === undefined || !row.enabled) continue;
    if (ref.type === 'email' && input.deliverable.has('email')) {
      const { addresses, malformed } = emailAddresses(row.config);
      if (malformed) out.problems.add('notifier.email_channel_malformed');
      for (const address of addresses) {
        const key = noticeKey(input.parentId, `channel:${row.id}:${address}`, 0);
        out.add({ payload: { ...base, key, channel: 'email', target: { type: 'channel', channelId: row.id, address } }, dueAtMs: null, postponed: false });
      }
      continue;
    }
    if (ref.type === 'telegram' && input.deliverable.has('telegram')) {
      const key = noticeKey(input.parentId, `channel:${row.id}`, 0);
      out.add({ payload: { ...base, key, channel: 'telegram', target: { type: 'channel', channelId: row.id } }, dueAtMs: null, postponed: false });
      continue;
    }
    // a webhook (its JSON contract knows incidents and rounds only), a push channel of the company (no address), or no sender here
    out.problems.add(`notifier.channel_unsupported.${ref.type}`);
  }
  return out.plan();
}
