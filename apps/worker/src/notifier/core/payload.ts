// Payloads of the outbox rows the notifier reads and writes. Every payload is read through these schemas: a row that does not match is
// a defect of its writer and fails at once (never retried, logged), it is never guessed at.
//
//   kind notify, source incident       written by the incident engine (incidents/notifications.ts): fan-out to people and channels
//   kind notify, source round_invalid  a round whose input is invalid (engine log incident.round_invalid): pages the company admins
//   kind notify, source delivery       one email to one address (a child of a fan-out)
//   kind webhook, source delivery      one webhook request to one channel (a child of a fan-out)
//   kind notify, source delivery       one push or Telegram message (a child of a fan-out; telegram since T-300)
//   kind notify, source oncall_swap    a notice of an on-call swap to one person (T-260, delivered by T-340: notifier/oncall)
//   kind notify, source digest | shift_reminder | slo_burn
//                                      the scheduled sends of T-328 (schemas in ../digest/payload.ts, delivered by T-340: notifier/oncall)
//   kind notify, source notice         one notice to one address or contact (a child of a swap notice or a scheduled send, T-340)
//   kind notify, source notice_hold    a swap notice or reminder held through quiet hours (T-369, a child of it; notifier/oncall)
//   kind notify, source channel_test   the push test of a channel to the phones of the person who asked (T-333, ../channel-test/payload.ts)
//
// Payloads hold keys; a child of an email channel also holds the address (the channel may change later, the message was meant for the
// address it had). No payload is ever logged.
import { z } from 'zod';
// DECISION_AT_* are re-exported through ../oncall/instants.ts, which ../digest/payload.ts imports too: that module never imports this
// one, so there is no import cycle and the schemas are built from set bindings whichever module is loaded first (payload.cycle.test.ts).
/** T-212: the plausible range of a decision instant (epoch ms), 2020-01-01 .. 2100-01-01; the writer uses the same bound (isDecisionAt). */
export { DECISION_AT_MAX, DECISION_AT_MIN } from '../oncall/instants.ts';
import { type IncidentNotify, IncidentNotifySchema, NOTIFY_AUDIENCES } from '@dozor/contracts/incidents';
import {
  type DigestNotify,
  DigestNotifySchema,
  readScheduledMessage,
  type ShiftReminder,
  ShiftReminderSchema,
  type SloBurn,
  SloBurnSchema,
} from '../digest/payload.ts';
import { type ChannelTestMessage, readChannelTest } from '../channel-test/payload.ts';
import { MAX_HOLD_HOPS } from './params.ts';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const epochMs = z.number().int().min(0).max(8.64e15);
const severity = z.enum(['warning', 'critical']);
const outboxId = z.string().regex(/^[1-9][0-9]{0,18}$/);

/**
 * The payload of incidents/notifications.ts (NotifyPayload) and of the API's incident writers: ONE schema in @dozor/contracts/incidents
 * (T-240), with its audiences (`admins`: the escalation could not decide its timer, reason escalation_invalid; the admins of the
 * environment are paged, not the plan) and its bounds.
 */
export { type IncidentNotify, IncidentNotifySchema, isDecisionAt, isPlanBase, PLAN_BASE_MAX } from '@dozor/contracts/incidents';
export const AUDIENCES = NOTIFY_AUDIENCES;
export type Audience = (typeof AUDIENCES)[number];

/**
 * The one payload of an incident message for every writer (incident engine, escalation timer): built through the schema the notifier
 * reads, so writer and reader cannot drift apart.
 */
export function incidentNotifyPayload(input: Omit<IncidentNotify, 'v' | 'source'>): IncidentNotify {
  return IncidentNotifySchema.parse({ v: 1, source: 'incident', ...input });
}

/** A round whose input core could not judge: the check is not monitored until somebody fixes it. */
export const RoundInvalidSchema = z.strictObject({
  v: z.literal(1),
  source: z.literal('round_invalid'),
  checkId: uuid,
  envId: uuid,
  roundAt: epochMs,
  /** The field core named (a path such as `incident.status`), never a value. */
  field: z.string().min(1).max(200),
});
export type RoundInvalid = z.infer<typeof RoundInvalidSchema>;

export const SubjectSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('incident'),
    incidentId: uuid,
    envId: uuid,
    severity,
    reason: z.string().min(1).max(64),
    audience: z.enum(AUDIENCES),
  }),
  z.strictObject({ type: z.literal('round_invalid'), checkId: uuid, envId: uuid, roundAt: epochMs, field: z.string().min(1).max(200) }),
]);
export type Subject = z.infer<typeof SubjectSchema>;

/**
 * Events of message_templates, and two pages with a built-in text only (no tenant template, no company channel): `round_invalid` (a
 * round core cannot judge) and `escalation_invalid` (the escalation policy copy of an incident is broken and its timer has stopped).
 */
export const MESSAGE_EVENTS = ['warning', 'critical', 'escalation', 'recovery', 'round_invalid', 'escalation_invalid'] as const;
export type MessageEvent = (typeof MESSAGE_EVENTS)[number];

export const TargetSchema = z.discriminatedUnion('type', [
  /** A channel of the company; `address` for an email channel (one of its addresses). */
  z.strictObject({ type: z.literal('channel'), channelId: uuid, address: z.string().min(3).max(254).optional() }),
  /** A personal contact of a member; read again at delivery (a contact removed or unverified meanwhile gets nothing). */
  z.strictObject({ type: z.literal('contact'), userId: uuid, contactId: uuid }),
]);
export type Target = z.infer<typeof TargetSchema>;

/**
 * Channels of a delivery. `telegram` (T-300): one message to a telegram channel of the company or a person's private chat (notifier/telegram);
 * the fan-out writes it for a channel with a bot of its own only while Q-114 is open (audience.ts SHARED_BOT_INTERIM_Q114). An old consumer
 * fails a telegram row as unreadable: deploy every notifier instance before the fan-out of a new one writes such rows (worker README).
 */
export const DELIVERY_CHANNELS = ['email', 'webhook', 'push', 'telegram'] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];

export const DeliverySchema = z.strictObject({
  v: z.literal(1),
  source: z.literal('delivery'),
  /** The outbox row of the fan-out. */
  parent: outboxId,
  /** Unique among the children of one parent (core notificationDedupKey). */
  key: z.string().min(1).max(1_000),
  channel: z.enum(DELIVERY_CHANNELS),
  event: z.enum(MESSAGE_EVENTS),
  subject: SubjectSchema,
  target: TargetSchema,
  /** A later step of a personal rule: not sent when the incident was acknowledged or resolved meanwhile. */
  cancelOnAck: z.boolean(),
});
export type Delivery = z.infer<typeof DeliverySchema>;

/**
 * The notices of on-call swaps (core/oncall swap.ts SwapNotification): one row of kind notify per person, written by the API (request,
 * accept; apps/api/src/modules/oncall/swaps.ts) and by the expiry sweep of the worker (src/oncall). Ids and instants only.
 * Who is told is core's rule, checked here so a row never addresses somebody outside the swap: requested and cancelled go to the person
 * asked, declined and expired to the person who asked, accepted to both (one row each).
 * Delivered by notifier/oncall (T-340): the person's channels by their personal rules, texts from core/render.ts swapNoticeTexts.
 */
export const SWAP_EVENTS = ['oncall.swap.requested', 'oncall.swap.accepted', 'oncall.swap.declined', 'oncall.swap.cancelled', 'oncall.swap.expired'] as const;
export type SwapEvent = (typeof SWAP_EVENTS)[number];

/** The person of the swap a notice of `event` goes to; `accepted` goes to both. */
const SWAP_ADDRESSEE: Readonly<Record<SwapEvent, 'from' | 'to' | 'both'>> = {
  'oncall.swap.requested': 'to',
  'oncall.swap.accepted': 'both',
  'oncall.swap.declined': 'from',
  'oncall.swap.cancelled': 'to',
  'oncall.swap.expired': 'from',
};

export const OncallSwapSchema = z
  .strictObject({
    v: z.literal(1),
    source: z.literal('oncall_swap'),
    event: z.enum(SWAP_EVENTS),
    /** The person told. */
    userId: uuid,
    requestId: uuid,
    scheduleId: uuid,
    fromUserId: uuid,
    toUserId: uuid,
    startsAt: epochMs,
    endsAt: epochMs,
  })
  .refine((p) => p.endsAt > p.startsAt && p.fromUserId !== p.toUserId, { message: 'not a swap' })
  .refine(
    (p) => {
      const to = SWAP_ADDRESSEE[p.event];
      return (to !== 'to' && p.userId === p.fromUserId) || (to !== 'from' && p.userId === p.toUserId);
    },
    { message: 'the notice is not for this person' },
  );
export type OncallSwap = z.infer<typeof OncallSwapSchema>;

/** The payload of one swap notice, built through the schema the notifier will read (writer and reader cannot drift apart). */
export function oncallSwapPayload(input: Omit<OncallSwap, 'v' | 'source'>): OncallSwap {
  return OncallSwapSchema.parse({ v: 1, source: 'oncall_swap', ...input });
}

// ---- notices: the children of a swap notice or a scheduled send (T-340) ----

/**
 * Channels a notice goes through. A webhook (a company channel with a JSON contract of its own) and a push to a company channel take
 * no notice: the webhook sender knows incident and round bodies only (outside the owns of T-340, reported as
 * notifier.channel_unsupported.webhook by the planner).
 */
export const NOTICE_CHANNELS = ['email', 'push', 'telegram'] as const;
export type NoticeChannel = (typeof NOTICE_CHANNELS)[number];

/** What a notice is about: the payload of its parent, as the parent was read (ids, codes, numbers and the digest content only). */
export const NoticeAboutSchema = z.union([OncallSwapSchema, DigestNotifySchema, ShiftReminderSchema, SloBurnSchema]);
export type NoticeAbout = OncallSwap | DigestNotify | ShiftReminder | SloBurn;

export const NoticeSchema = z.strictObject({
  v: z.literal(1),
  source: z.literal('notice'),
  /** The outbox row of the parent (the swap notice or the scheduled send). */
  parent: outboxId,
  /** Unique among the children of one parent (notifier/oncall noticeKey). */
  key: z.string().min(1).max(1_000),
  channel: z.enum(NOTICE_CHANNELS),
  about: NoticeAboutSchema,
  /** A contact of a person (swap, reminder, a burn alert to the admins) or an address of an email channel (digest, burn alert). */
  target: TargetSchema,
});
export type Notice = z.infer<typeof NoticeSchema>;

/**
 * T-369: a swap notice or a shift reminder held through quiet hours. The outbox holds a row at most MAX_WAIT_MS (Q-52), so a longer
 * wait is a chain: each hop is a row due at the next step time or MAX_WAIT_MS later, whichever is first; when it is taken the planner
 * checks again that the notice still matters (the swap still asked, the shift not long started, still this person's shift), writes the
 * notices that are due and, while some are not, the next hop. Hops and notices are all children of the first row (`parent`), so the
 * keys of its children make every notice and every hop once, whichever hop or copy writes it.
 */
export const NoticeHoldSchema = z.strictObject({
  v: z.literal(1),
  source: z.literal('notice_hold'),
  /** The outbox row of the swap notice or the reminder: the notices are its children. */
  parent: outboxId,
  /** Unique among the children of the parent (notifier/oncall holdKey). */
  key: z.string().min(1).max(1_000),
  hop: z.number().int().min(1).max(MAX_HOLD_HOPS),
  /** The instant of the parent (its created_at): delays and quiet hours count from it, as when it was first planned. */
  at: epochMs,
  about: z.union([OncallSwapSchema, ShiftReminderSchema]),
});
export type NoticeHold = z.infer<typeof NoticeHoldSchema>;

export type Message =
  | { readonly kind: 'incident'; readonly payload: IncidentNotify }
  | { readonly kind: 'round_invalid'; readonly payload: RoundInvalid }
  | { readonly kind: 'delivery'; readonly payload: Delivery }
  | { readonly kind: 'oncall_swap'; readonly payload: OncallSwap }
  | { readonly kind: 'digest'; readonly payload: DigestNotify }
  | { readonly kind: 'shift_reminder'; readonly payload: ShiftReminder }
  | { readonly kind: 'slo_burn'; readonly payload: SloBurn }
  | { readonly kind: 'notice'; readonly payload: Notice }
  /** T-369: planned again by notifier/oncall when it is due. */
  | { readonly kind: 'notice_hold'; readonly payload: NoticeHold }
  /** T-333: sent by the push sender to the phones of the person who asked (../channel-test/push.ts). */
  | ChannelTestMessage;

/** The kinds of message a person-addressed planner (notifier/oncall) turns into notices. */
export type PersonMessage = Extract<Message, { kind: 'oncall_swap' | 'digest' | 'shift_reminder' | 'slo_burn' }>;

/** The message of a row, or null when kind and payload do not fit together (an unknown source too: it fails closed). */
export function readMessage(kind: string, payload: unknown): Message | null {
  const source: unknown = typeof payload === 'object' && payload !== null ? Reflect.get(payload, 'source') : undefined;
  if (kind === 'notify' && source === 'incident') {
    const parsed = IncidentNotifySchema.safeParse(payload);
    return parsed.success ? { kind: 'incident', payload: parsed.data } : null;
  }
  if (kind === 'notify' && source === 'round_invalid') {
    const parsed = RoundInvalidSchema.safeParse(payload);
    return parsed.success ? { kind: 'round_invalid', payload: parsed.data } : null;
  }
  if ((kind === 'notify' || kind === 'webhook') && source === 'delivery') {
    const parsed = DeliverySchema.safeParse(payload);
    // a webhook goes in a row of kind webhook, every other channel in a row of kind notify
    if (!parsed.success || (parsed.data.channel === 'webhook') !== (kind === 'webhook')) return null;
    return { kind: 'delivery', payload: parsed.data };
  }
  if (kind === 'notify' && source === 'oncall_swap') {
    const parsed = OncallSwapSchema.safeParse(payload);
    return parsed.success ? { kind: 'oncall_swap', payload: parsed.data } : null;
  }
  if (kind === 'notify' && source === 'notice') {
    const parsed = NoticeSchema.safeParse(payload);
    return parsed.success ? { kind: 'notice', payload: parsed.data } : null;
  }
  if (kind === 'notify' && source === 'notice_hold') {
    const parsed = NoticeHoldSchema.safeParse(payload);
    return parsed.success ? { kind: 'notice_hold', payload: parsed.data } : null;
  }
  // T-333: the reader of the channel test module (kind notify only)
  if (source === 'channel_test') return readChannelTest(kind, payload);
  // digest, shift_reminder, slo_burn: the reader of their writer (T-328), null for anything else
  return readScheduledMessage(kind, payload);
}

/** The outbox kind of a child. */
export function kindOf(delivery: Delivery): 'notify' | 'webhook' {
  return delivery.channel === 'webhook' ? 'webhook' : 'notify';
}

/**
 * The payload that pages the company admins about a round with invalid input. The incident engine writes it with
 * `INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)` in its own transaction (see README.md in this folder).
 */
export function roundInvalidPayload(input: Omit<RoundInvalid, 'v' | 'source'>): RoundInvalid {
  return RoundInvalidSchema.parse({ v: 1, source: 'round_invalid', ...input });
}
