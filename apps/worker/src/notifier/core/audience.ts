// Who gets a message, and through what: the pure part of the fan-out. Rules of core/notify (routing matrix, step channels, personal
// rules, quiet hours) and core/oncall (targets -> people) decide; this file only puts their answers together into one delivery per
// address. Data may be broken: a bad row is left out and reported, the rest is delivered.
//
// Open product questions are explicit parameters without a default (NotifierPolicy): Q-21 (how the sources combine), Q-30 (shift and
// quiet hours), and two readings of this file (a paged person without a personal rule; whether the paged people hear of a recovery).
// Q-114 (whether the shared Telegram bot may write to a chat nobody proved the company owns) is SharedBotUse below.
import {
  type Channel,
  type ChannelRef,
  combineRouting,
  MAX_RULE_STEPS,
  notificationDedupKey,
  type NotifyEvent,
  type PersonalChannel,
  type PlannedStep,
  planPersonalDelivery,
  personalChannelRefs,
  type RouteRow,
  routeByMatrix,
  routeByPolicyStep,
  type RoutingStrategy,
  type ShiftAndQuietPolicy,
  type UserContact,
  type UserRule,
} from '@dozor/core/notify';
import type { Recipient, Target as OncallTarget } from '@dozor/core/oncall';
import { MAX_DELIVERIES_PER_MESSAGE, MAX_WAIT_MS, PERSONAL_LIMITS, RECOVERY_WITHOUT_CHOICE_INTERIM } from './params.ts';
import { channelAddress } from '../telegram/sender.ts';
import { type Delivery, type DeliveryChannel, DELIVERY_CHANNELS, type MessageEvent, type Subject } from './payload.ts';

export interface NotifierPolicy {
  /** Q-21 (open): how the routes matrix, the channels of the policy step and the personal rules combine. */
  readonly routing: RoutingStrategy;
  /** Q-30 (open): only-on-shift and quiet hours. */
  readonly shiftAndQuiet: ShiftAndQuietPolicy;
  /** A paged person without a personal rule for the severity: every verified contact at once, or nothing (then reported). */
  readonly withoutRule: 'all_verified_contacts' | 'nothing';
  /** A recovery goes along the recovery routes; `current_step` also tells the people of the last step that was sent. */
  readonly recoveryPeople: 'current_step' | 'none';
  /**
   * T-416 (open, T-392 report): a paged person who never chose the M5 Recovery switch (Person.recovery null) hears of a recovery
   * (`deliver`) or not (`skip`). Absent: RECOVERY_WITHOUT_CHOICE_INTERIM of params.ts. A person's own choice always rules.
   */
  readonly recoveryWithoutChoice?: RecoveryWithoutChoice;
}

export type RecoveryWithoutChoice = 'deliver' | 'skip';

/** Whether a paged person hears of a recovery through their contacts: their own switch, else the policy for those who never chose. */
export function hearsRecovery(person: Pick<Person, 'recovery'>, withoutChoice: RecoveryWithoutChoice): boolean {
  if (person.recovery === true || person.recovery === false) return person.recovery;
  return withoutChoice === 'deliver';
}

/**
 * The page of the admins when the escalation policy copy of an incident is broken (audience `admins`, event `escalation_invalid`).
 * Q-103 is OPEN: the answer of the owner is a change of the two values of ADMINS_PAGE_INTERIM_Q103 and nothing else.
 */
export interface AdminsPagePolicy {
  /** `personal_rules`: the personal rules of each admin apply (quiet hours, severity rules, Q-21 / Q-30). `whatever_their_rules`: every verified contact at once, like the round_invalid page. */
  readonly adminsPageRules: 'personal_rules' | 'whatever_their_rules';
  /** `incident`: the severity of the incident picks the personal rule. `critical`: always as a critical message. */
  readonly adminsPageSeverity: 'incident' | 'critical';
}

/** INTERIM Q-103: personal rules apply and the severity of the incident is used. */
export const ADMINS_PAGE_INTERIM_Q103: AdminsPagePolicy = { adminsPageRules: 'personal_rules', adminsPageSeverity: 'incident' };

/**
 * What the shared Dozor bot (TELEGRAM_BOT_TOKEN, INTERIM Q-11) may be used for by the notifier.
 *   `none`: nothing. A telegram channel is paged only when it has a bot of its own (config `bot_token: {secret}`); a channel of the shared
 *           bot is left out and reported as `notifier.telegram_shared_bot_channel`, a personal telegram contact (always the shared bot) as
 *           `notifier.telegram_shared_bot_contact`. Codes only: never a chat id or a text.
 *   `all`:  channels of the shared bot and personal contacts are paged too (the composition then gives the sender the shared token).
 */
export type SharedBotUse = 'none' | 'all';

/**
 * Q-114 (T-053 review I4), answered by the owner on 2026-12-20 (T-372): a chat of a channel on the shared bot is used only after a
 * one-time code of the channel was posted inside it (apps/api telegram chat-proof.ts); then the shared bot delivers channels and personal
 * contacts (linked by the person, T-302; the last account owns a Telegram id, T-371). So the shared bot is used for `all`: a channel whose
 * chat is not confirmed is left out by the fan-out (`notifier.telegram_chat_unconfirmed`) and refused again by the sender at every send
 * (`telegram.chat_unconfirmed`). worker.ts reads this value for the token of the sender; `NOTICE_SENDERS` in core/index.ts lists telegram.
 * `none` stays possible (an operator without a shared bot gets the same result from an unset TELEGRAM_BOT_TOKEN).
 */
export const SHARED_BOT_INTERIM_Q114: SharedBotUse = 'all';

/** The token of the shared bot the Telegram sender gets: none unless `use` allows the shared bot (a second line behind the fan-out). */
export function sharedBotTokenFor(use: SharedBotUse, token: string | null): string | null {
  return use === 'all' ? token : null;
}

export interface ChannelRow {
  readonly id: string;
  readonly type: string;
  readonly enabled: boolean;
  readonly config: unknown;
}

export interface ContactRow {
  readonly id: string;
  readonly type: string;
  readonly value: string;
  readonly verifiedAtMs: number | null;
}

export interface Person {
  readonly userId: string;
  readonly timeZone: string;
  /** user_rules of the company, already in the shape of core (delay_s read as delayS). */
  readonly rules: readonly UserRule[];
  readonly contacts: readonly ContactRow[];
  /**
   * T-416: the M5 Recovery switch of the member in this company (user_notification_settings.notify_recovery); null or absent: never
   * chose (NotifierPolicy.recoveryWithoutChoice decides). Read by the incident fan-out for a recovery only.
   */
  readonly recovery?: boolean | null;
}

export interface PlannedDelivery {
  readonly payload: Delivery;
  /** null: due at once. */
  readonly dueAtMs: number | null;
}

export interface Plan {
  readonly deliveries: readonly PlannedDelivery[];
  /** Codes to be logged (never values). */
  readonly problems: readonly string[];
}

export interface IncidentPlanInput {
  readonly orgId: string;
  readonly parentId: string;
  readonly subject: Extract<Subject, { type: 'incident' }>;
  /** `escalation_invalid`: a page of the admins only, never along the routes of the company (see planAdminsOfIncident). */
  readonly event: (NotifyEvent & MessageEvent) | 'escalation_invalid';
  readonly severity: 'warning' | 'critical';
  readonly atMs: number;
  readonly channels: readonly ChannelRow[];
  readonly routes: readonly RouteRow[];
  /** Targets of the step of the plan this message is about; null when no step applies (a recovery without people). */
  readonly stepTargets: readonly OncallTarget[] | null;
  /** The people of those targets (core resolveTargets). */
  readonly recipients: readonly Recipient[];
  readonly people: ReadonlyMap<string, Person>;
  /** Users on call right now in some schedule of the company (for only_on_shift). */
  readonly onShift: ReadonlySet<string>;
  /** Channels this notifier can deliver to. */
  readonly senders: ReadonlySet<DeliveryChannel>;
  readonly policy: NotifierPolicy;
  /**
   * T-268: users who snoozed the incident, still snoozed now, when the audience and the severity of the message are ones a snooze mutes
   * (fan-out SnoozePolicy; Q-40, T-385: never a critical message); empty or missing otherwise. They are left out of the people (reported as `notifier.person_snoozed`); company channels
   * and every other person are paged as before.
   */
  readonly snoozed?: ReadonlySet<string>;
  /** What the shared Dozor bot may be used for; absent: SHARED_BOT_INTERIM_Q114 (answered, T-372). */
  readonly sharedBot?: SharedBotUse;
}

const isDeliveryChannel = (value: string): value is DeliveryChannel => DELIVERY_CHANNELS.some((channel) => channel === value);
const CHANNEL_TYPES = ['telegram', 'email', 'webhook', 'push'] as const;
type ChannelType = (typeof CHANNEL_TYPES)[number];
const channelType = (value: string): ChannelType | null => CHANNEL_TYPES.find((type) => type === value) ?? null;

/** Addresses of an email channel (contracts EmailConfig: 1..20 addresses); anything else is reported and left out. */
export function emailAddresses(config: unknown): { readonly addresses: readonly string[]; readonly malformed: boolean } {
  const list: unknown = typeof config === 'object' && config !== null ? Reflect.get(config, 'addresses') : undefined;
  if (!Array.isArray(list)) return { addresses: [], malformed: true };
  const addresses = list.filter((value): value is string => typeof value === 'string' && value.length >= 3 && value.length <= 254);
  return { addresses: [...new Set(addresses)].slice(0, 20), malformed: addresses.length !== list.length || list.length > 20 };
}

class Collector {
  readonly deliveries: PlannedDelivery[] = [];
  readonly problems = new Set<string>();
  readonly #keys = new Set<string>();

  add(delivery: PlannedDelivery): void {
    if (this.#keys.has(delivery.payload.key)) return;
    if (this.deliveries.length >= MAX_DELIVERIES_PER_MESSAGE) {
      this.problems.add('notifier.too_many_deliveries');
      return;
    }
    this.#keys.add(delivery.payload.key);
    this.deliveries.push(delivery);
  }

  plan(): Plan {
    return { deliveries: this.deliveries, problems: [...this.problems] };
  }
}

interface Common {
  readonly orgId: string;
  readonly parentId: string;
  readonly subject: Subject;
  readonly event: MessageEvent;
  readonly senders: ReadonlySet<DeliveryChannel>;
  readonly sharedBot: SharedBotUse;
}

const subjectId = (subject: Subject): string =>
  subject.type === 'incident' ? subject.incidentId : `${subject.checkId}:${subject.envId}:${subject.roundAt}`;

function dedupKey(c: Common, recipient: string, ruleStep: number): string {
  return notificationDedupKey({
    orgId: c.orgId,
    subjectId: `${subjectId(c.subject)}#${c.parentId}`,
    // the events of the dedup key are those of core; a round_invalid page is a critical message, a broken policy copy an escalation
    event: c.event === 'round_invalid' ? 'critical' : c.event === 'escalation_invalid' ? 'escalation' : c.event,
    recipient,
    deviceId: null,
    step: 0,
    ruleStep,
    repeat: 0,
  });
}

/** One delivery per address of a company channel. */
function addChannel(c: Common, out: Collector, channel: ChannelRow): void {
  if (!channel.enabled) return;
  const type = channelType(channel.type);
  if (type === null) {
    out.problems.add('notifier.channel_malformed');
    return;
  }
  // T-364, owner question: a push channel of the company has no address (contracts PushConfig is empty) and the handoff does not say
  // whose devices it rings. It is reported with its own code, whatever its config and the senders of this instance, and gets nothing;
  // the paged people still get push through their own push contacts. Never read as an email channel.
  if (type === 'push') {
    out.problems.add('notifier.push_channel_unsupported');
    return;
  }
  if (!isDeliveryChannel(type) || !c.senders.has(type)) {
    out.problems.add(`notifier.channel_unsupported.${type}`);
    return;
  }
  const base = { v: 1 as const, source: 'delivery' as const, parent: c.parentId, event: c.event, subject: c.subject, cancelOnAck: false };
  if (type === 'webhook') {
    const key = dedupKey(c, `channel:${channel.id}`, 0);
    out.add({ payload: { ...base, key, channel: 'webhook', target: { type: 'channel', channelId: channel.id } }, dueAtMs: null });
    return;
  }
  if (type === 'telegram') {
    // the config as the sender reads it (contracts TelegramConfig): the chat, its forum topic, and the bot that writes to it
    const read = channelAddress(channel.config);
    if (read === 'malformed') {
      out.problems.add('notifier.telegram_channel_malformed');
      return;
    }
    if (read.botSecret === null && c.sharedBot !== 'all') {
      out.problems.add('notifier.telegram_shared_bot_channel');
      return;
    }
    // T-372 (Q-114): the shared bot writes only to a chat confirmed with a code of the channel (code only, never the chat id)
    if (!read.chatConfirmed) {
      out.problems.add('notifier.telegram_chat_unconfirmed');
      return;
    }
    const key = dedupKey(c, `channel:${channel.id}`, 0);
    out.add({ payload: { ...base, key, channel: 'telegram', target: { type: 'channel', channelId: channel.id } }, dueAtMs: null });
    return;
  }
  // only email is left here (unknown types and push returned above)
  const { addresses, malformed } = emailAddresses(channel.config);
  if (malformed) out.problems.add('notifier.email_channel_malformed');
  for (const address of addresses) {
    const key = dedupKey(c, `channel:${channel.id}:${address}`, 0);
    out.add({ payload: { ...base, key, channel: 'email', target: { type: 'channel', channelId: channel.id, address } }, dueAtMs: null });
  }
}

const isPersonal = (type: string): type is PersonalChannel => type === 'push' || type === 'telegram' || type === 'email';

/** The personal contacts of a person in the shape of core, with the id of each (the target of a delivery). */
export function coreContacts(person: Person): { readonly list: UserContact[]; readonly ids: Map<UserContact, string> } {
  const ids = new Map<UserContact, string>();
  const list: UserContact[] = [];
  for (const row of person.contacts) {
    if (!isPersonal(row.type)) continue;
    const contact: UserContact = { type: row.type, value: row.value, verifiedAtMs: row.verifiedAtMs };
    ids.set(contact, row.id);
    list.push(contact);
  }
  return { list, ids };
}

interface PersonSteps {
  readonly userId: string;
  readonly steps: readonly { readonly index: number; readonly step: PlannedStep }[];
  readonly ids: ReadonlyMap<UserContact, string>;
}

/** A contact verified at a readable instant. */
export const verifiedContact = (contact: { readonly verifiedAtMs: number | null }): boolean =>
  contact.verifiedAtMs !== null && Number.isFinite(contact.verifiedAtMs);

/** The personal steps of one paged person, or null with the problem why there are none. */
function personSteps(input: IncidentPlanInput, recipient: Extract<Recipient, { type: 'user' }>, out: Collector): PersonSteps | null {
  const person = input.people.get(recipient.userId);
  if (person === undefined) {
    out.problems.add('notifier.person_unknown');
    return null;
  }
  const { list, ids } = coreContacts(person);
  const plan = planPersonalDelivery({
    rules: person.rules,
    severity: input.severity,
    atMs: input.atMs,
    timeZone: person.timeZone,
    onShift: input.onShift.has(recipient.userId),
    directlyNamed: recipient.via === null && recipient.fallback === undefined,
    contacts: list,
    policy: input.policy.shiftAndQuiet,
    limits: PERSONAL_LIMITS,
  });
  for (const problem of plan.problems) out.problems.add(problem.code);
  for (const error of plan.ruleErrors) out.problems.add(error.code);
  if (plan.status === 'deliver') return { userId: recipient.userId, steps: plan.steps.map((step, index) => ({ index, step })), ids };
  if (plan.status === 'no_rule' && input.policy.withoutRule === 'all_verified_contacts') {
    const byChannel = new Map<PersonalChannel, UserContact[]>();
    for (const contact of list.filter(verifiedContact)) byChannel.set(contact.type, [...(byChannel.get(contact.type) ?? []), contact]);
    const steps = [...byChannel].map(([channel, contacts], index) => ({
      index,
      step: { index, channel, delayS: 0, sendAtMs: input.atMs, postponed: false, contacts },
    }));
    if (steps.length === 0) out.problems.add('notifier.person_without_contact');
    return { userId: recipient.userId, steps, ids };
  }
  out.problems.add(`notifier.person_${plan.status}`);
  return null;
}

/** The company channels in the shape of core; a row of an unknown type is left out (core reports nothing for it). */
export function toCoreChannels(rows: readonly ChannelRow[]): Channel[] {
  const out: Channel[] = [];
  for (const row of rows) {
    const type = channelType(row.type);
    if (type !== null) out.push({ id: row.id, type, enabled: row.enabled });
  }
  return out;
}

/** Deliveries of an incident message. */
export function planIncident(input: IncidentPlanInput): Plan {
  const out = new Collector();
  const c: Common = {
    orgId: input.orgId,
    parentId: input.parentId,
    subject: input.subject,
    event: input.event,
    senders: input.senders,
    sharedBot: input.sharedBot ?? SHARED_BOT_INTERIM_Q114,
  };
  if (input.event === 'escalation_invalid') return planAdminsOfIncident(input, out, c);
  const event = input.event;
  const channels = toCoreChannels(input.channels);
  const matrix = routeByMatrix(event, input.routes, channels);
  for (const problem of matrix.problems) out.problems.add(problem.code);
  if (matrix.unknownChannelIds.length > 0) out.problems.add('notifier.route_to_unknown_channel');
  const stepTargets =
    input.stepTargets === null ? null : input.stepTargets.flatMap((t) => (t.type === 'channel' ? [{ type: 'channel' as const, id: t.channelId }] : []));
  const step = stepTargets === null ? null : routeByPolicyStep(stepTargets, channels);
  for (const problem of step?.problems ?? []) out.problems.add(problem.code);

  const paged: PersonSteps[] = [];
  const withoutChoice = input.policy.recoveryWithoutChoice ?? RECOVERY_WITHOUT_CHOICE_INTERIM;
  for (const recipient of input.recipients) {
    if (recipient.type === 'nobody') out.problems.add(`notifier.nobody.${recipient.reason}`);
    if (recipient.type !== 'user' || recipient.muted) continue;
    if (input.snoozed?.has(recipient.userId) === true) {
      out.problems.add('notifier.person_snoozed');
      continue;
    }
    // T-416: a person who switched recovery messages off hears of none through their contacts; the company channels of the recovery
    // routes are paged all the same (they never depend on the people).
    const person = input.people.get(recipient.userId);
    if (event === 'recovery' && person !== undefined && !hearsRecovery(person, withoutChoice)) {
      out.problems.add('notifier.person_recovery_off');
      continue;
    }
    const steps = personSteps(input, recipient, out);
    if (steps !== null) paged.push(steps);
  }
  const personal: ChannelRef[] = [];
  for (const person of paged) {
    const refs = personalChannelRefs({ status: 'deliver', steps: person.steps.map((s) => s.step), skipped: [], problems: [], ruleErrors: [] });
    for (const ref of refs) if (!personal.some((known) => known.type === ref.type)) personal.push(ref);
  }
  const routing = combineRouting(
    { matrix: matrix.channels, ...(step === null ? {} : { step: step.channels }), ...(paged.length === 0 ? {} : { personal }) },
    input.policy.routing,
    channels,
  );
  for (const problem of routing.problems) out.problems.add(problem.code);
  if (routing.status === 'no_channel') {
    out.problems.add(`notifier.no_channel.${routing.reason}`);
    return out.plan();
  }
  const byId = new Map(input.channels.map((row) => [row.id, row]));
  for (const ref of routing.channels) {
    if (ref.channelId === undefined) continue;
    const row = byId.get(ref.channelId);
    if (row !== undefined) addChannel(c, out, row);
  }
  const allowed = new Set(routing.channels.filter((ref) => ref.channelId === undefined).map((ref) => ref.type));
  for (const person of paged) addPerson(c, out, person, allowed, input.atMs);
  return out.plan();
}

/**
 * The admins of an incident whose policy copy is broken (event escalation_invalid). No company channel is paged, not by the routes
 * matrix, not by a step, whatever the routes of the company say for `escalation` (as round_invalid: a page for the admins, not a
 * message of the incident); the admins hear it through their personal rules (INTERIM Q-103, AdminsPagePolicy).
 */
function planAdminsOfIncident(input: IncidentPlanInput, out: Collector, c: Common): Plan {
  if (input.recipients.every((recipient) => recipient.type !== 'user')) out.problems.add('notifier.no_admins');
  const paged: PersonSteps[] = [];
  for (const recipient of input.recipients) {
    if (recipient.type !== 'user' || recipient.muted) continue;
    const steps = personSteps(input, recipient, out);
    if (steps !== null) paged.push(steps);
  }
  const allowed = new Set(paged.flatMap((person) => person.steps.map((s) => s.step.channel)));
  for (const person of paged) addPerson(c, out, person, allowed, input.atMs);
  return out.plan();
}

function addPerson(c: Common, out: Collector, person: PersonSteps, allowed: ReadonlySet<string>, atMs: number): void {
  for (const { index, step } of person.steps.slice(0, MAX_RULE_STEPS)) {
    if (!allowed.has(step.channel)) continue;
    if (!isDeliveryChannel(step.channel) || !c.senders.has(step.channel)) {
      out.problems.add(`notifier.channel_unsupported.${step.channel}`);
      continue;
    }
    // a person's private chat is written by the shared bot only
    if (step.channel === 'telegram' && c.sharedBot !== 'all') {
      out.problems.add('notifier.telegram_shared_bot_contact');
      continue;
    }
    const due = step.sendAtMs === null || step.sendAtMs <= atMs ? null : step.sendAtMs;
    // The outbox caps a wait at MAX_WAIT_MS (Q-52): a step later than that (postponed past long quiet hours) would arrive early.
    if (due !== null && due - atMs > MAX_WAIT_MS) {
      out.problems.add('notifier.step_beyond_max_wait');
      continue;
    }
    for (const contact of step.contacts) {
      const contactId = person.ids.get(contact);
      if (contactId === undefined) continue;
      out.add({
        payload: {
          v: 1,
          source: 'delivery',
          parent: c.parentId,
          key: dedupKey(c, `user:${person.userId}:${contactId}`, index),
          channel: step.channel,
          event: c.event,
          subject: c.subject,
          target: { type: 'contact', userId: person.userId, contactId },
          cancelOnAck: due !== null,
        },
        dueAtMs: due,
      });
    }
  }
}

export interface AdminPlanInput {
  readonly orgId: string;
  readonly parentId: string;
  readonly subject: Subject;
  /** The page: a round that core cannot judge, or (Q-103 `whatever_their_rules`) a broken escalation policy copy. */
  readonly event: 'round_invalid' | 'escalation_invalid';
  readonly admins: readonly Person[];
  readonly senders: ReadonlySet<DeliveryChannel>;
  /** What the shared Dozor bot may be used for; absent: SHARED_BOT_INTERIM_Q114 (answered, T-372). */
  readonly sharedBot?: SharedBotUse;
}

/** A page of the company admins: every verified contact of every admin, at once, whatever their rules (a check is not monitored). */
export function planAdminPage(input: AdminPlanInput): Plan {
  const out = new Collector();
  const c: Common = {
    orgId: input.orgId,
    parentId: input.parentId,
    subject: input.subject,
    event: input.event,
    senders: input.senders,
    sharedBot: input.sharedBot ?? SHARED_BOT_INTERIM_Q114,
  };
  if (input.admins.length === 0) out.problems.add('notifier.no_admins');
  for (const admin of input.admins) {
    const verified = admin.contacts.filter(verifiedContact);
    if (verified.length === 0) out.problems.add('notifier.person_without_contact');
    for (const contact of verified) {
      if (!isDeliveryChannel(contact.type) || !input.senders.has(contact.type)) {
        out.problems.add(`notifier.channel_unsupported.${contact.type}`);
        continue;
      }
      if (contact.type === 'telegram' && c.sharedBot !== 'all') {
        out.problems.add('notifier.telegram_shared_bot_contact');
        continue;
      }
      out.add({
        payload: {
          v: 1,
          source: 'delivery',
          parent: c.parentId,
          key: dedupKey(c, `user:${admin.userId}:${contact.id}`, 0),
          channel: contact.type,
          event: input.event,
          subject: input.subject,
          target: { type: 'contact', userId: admin.userId, contactId: contact.id },
          cancelOnAck: false,
        },
        dueAtMs: null,
      });
    }
  }
  return out.plan();
}
