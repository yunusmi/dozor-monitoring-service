// Payloads of the outbox rows the notifier reads and writes. Every payload is read through these schemas: a row that does not match is
// a defect of its writer and fails at once (never retried, logged), it is never guessed at.
//
//   kind notify, source incident       written by the incident engine (incidents/notifications.ts): fan-out to people and channels
//   kind notify, source round_invalid  a round whose input is invalid (engine log incident.round_invalid): pages the company admins
//   kind notify, source delivery       one email to one address (a child of a fan-out)
//   kind webhook, source delivery      one webhook request to one channel (a child of a fan-out)
//   kind notify, source oncall_swap    a notice of an on-call swap to one person (T-260): schema and builder only, not read yet (below)
//
// Payloads hold keys; a child of an email channel also holds the address (the channel may change later, the message was meant for the
// address it had). No payload is ever logged.
import { z } from 'zod';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const epochMs = z.number().int().min(0).max(8.64e15);
const severity = z.enum(['warning', 'critical']);
const outboxId = z.string().regex(/^[1-9][0-9]{0,18}$/);

/** `admins`: the escalation could not decide its timer (reason escalation_invalid); the admins of the environment are paged, not the plan. */
export const AUDIENCES = ['step0', 'repeat', 'escalation', 'incident', 'recovery', 'admins'] as const;
export type Audience = (typeof AUDIENCES)[number];

/** T-212: the plausible range of a decision instant (epoch ms), 2020-01-01 .. 2100-01-01; the writer uses the same bound (isDecisionAt). */
export const DECISION_AT_MIN = Date.UTC(2020, 0, 1);
export const DECISION_AT_MAX = Date.UTC(2100, 0, 1);
export const isDecisionAt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= DECISION_AT_MIN && v <= DECISION_AT_MAX;
export const PLAN_BASE_MAX = 1_000_000;
export const isPlanBase = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= PLAN_BASE_MAX;

/** The payload of incidents/notifications.ts (NotifyPayload). */
export const IncidentNotifySchema = z.strictObject({
  v: z.literal(1),
  source: z.literal('incident'),
  incidentId: uuid,
  envId: uuid,
  severity,
  reason: z.string().min(1).max(64),
  audience: z.enum(AUDIENCES),
  index: z.number().int().min(0).max(1_000_000).optional(),
  /**
   * T-212: the decision instant (epoch ms) that wrote the message: who is on call is resolved at it, not when the relay sends. Optional:
   * a row written before T-212 has none and falls back to the outbox row's created_at. An old consumer rejects a payload that has it
   * (strict schema); see the deploy note in escalation/README.md.
   */
  at: z.number().int().min(DECISION_AT_MIN).max(DECISION_AT_MAX).optional(),
  /** T-212: the plan base of the incident at the decision (core Incident.planBase, T-051); absent: the stored one is read. */
  planBase: z.number().int().min(0).max(PLAN_BASE_MAX).optional(),
});
export type IncidentNotify = z.infer<typeof IncidentNotifySchema>;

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

export const DELIVERY_CHANNELS = ['email', 'webhook', 'push'] as const;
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

export type Message =
  | { readonly kind: 'incident'; readonly payload: IncidentNotify }
  | { readonly kind: 'round_invalid'; readonly payload: RoundInvalid }
  | { readonly kind: 'delivery'; readonly payload: Delivery };

/** The message of a row, or null when kind and payload do not fit together. */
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
  return null;
}

/**
 * The notices of on-call swaps (core/oncall swap.ts SwapNotification): one row of kind notify per person, written by the API (request,
 * accept; apps/api/src/modules/oncall/swaps.ts) and by the expiry sweep of the worker (src/oncall). Ids and instants only.
 * Who is told is core's rule, checked here so a row never addresses somebody outside the swap: requested and cancelled go to the person
 * asked, declined and expired to the person who asked, accepted to both (one row each).
 * NOT DELIVERED YET (T-260): readMessage does not read this source, so such a row still fails as unreadable (fail closed). Delivering it
 * needs a swap subject in the senders (email, push, telegram) and in the fan-out, which are outside the owns of T-260 (see its report).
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
