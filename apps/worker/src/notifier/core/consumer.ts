// The consumer of claimed outbox rows. A delivery is handled in this order:
//  1. a body that is not a claim                 -> dropped (logged); the row, if any, is claimed again when its claim runs out
//  2. take: the claim of the message is still the claim of the row (status pending, last_attempt_at and next_retry_at as published)
//     -> the row is taken for TAKE_LEASE_MS (one conditional UPDATE); otherwise the message is a second copy or stale: dropped.
//     Of two consumers with the same message exactly one takes the row: this is what keeps two instances from sending twice.
//     A taken row past its expiry is written expired and not handled (the relay checked it, but the message may have waited).
//     This check is stricter than decideSend of the relay, on purpose: see expiredAtTake.
//  3. the handler of the message runs (fan-out, email, webhook) and says what happened; its signal aborts TAKE_MARGIN_MS before
//     the take lapses. A delivery or notice of a channel this instance has no sender for waits NO_SENDER_WAIT_MS for another instance
//     (written like a claim: no attempt counted, the expiry bounds the wait), so instances with different senders lose nothing.
//  4. core applyAttempt turns that into the next state, written only while the take still holds (status, attempts, next retry)
//  5. ack
// Postgres is the truth: every message is acked, also after an error. A row whose message is gone is claimed again by the relay
// when its claim or take runs out.
// Rows of kind status_email (T-271, notifier/status) go through the same claim, take and result; their handlers are `handlers.status`.
// So do rows of kind invite_email (T-251, notifier/invite), handled by `handlers.invite`, and the account notices ownership_email and
// telegram_moved_email (T-427, notifier/account), handled by `handlers.account`.
import { type AttemptOutcome, applyAttempt, isExpired } from '@dozor/core/notify';
import type { Channel, ChannelModel, ConsumeMessage } from 'amqplib';
import { type Broker, reason } from '../../amqp/broker.ts';
import type { Logger } from '../../logger.ts';
import { ACCOUNT_KINDS, type AccountMessage, readAccountMessage } from '../account/payload.ts';
import { INVITE_KIND, type InviteMessage, readInviteMessage } from '../invite/payload.ts';
import { readStatusMessage, STATUS_KIND, type StatusMessage } from '../status/payload.ts';
import { MAX_WAIT_MS, NO_SENDER_WAIT_MS, policyOf, SCOPE_TIMEOUT_MS, TAKE_LEASE_MS, TAKE_MARGIN_MS } from './params.ts';
import { type DeliveryChannel, type Message, type NoticeChannel, readMessage } from './payload.ts';
import { databaseNow, lease, type Query, type SystemRunner, writeState } from './rows.ts';
import { assertNotifierTopology, type Claim, decodeClaim, DELIVER_QUEUE } from './topology.ts';

export type DeliveryOutcome =
  | { readonly kind: 'sent' }
  /** Worth another attempt (bounded by the attempts and the expiry). retryAfterMs: the remote side asked for this delay. */
  | { readonly kind: 'retry'; readonly reason: string; readonly retryAfterMs?: number }
  /** Will not go away by itself: no further attempt. */
  | { readonly kind: 'failed'; readonly reason: string }
  /** The message may have arrived (mail: the body went out, the answer is missing): never retried automatically, shown as such. */
  | { readonly kind: 'unknown'; readonly reason: string }
  /** Not sent and not to be sent any more (a later personal step of an incident acknowledged meanwhile, a channel removed). */
  | { readonly kind: 'cancelled'; readonly reason: string };

/** A taken row with its message `M`. */
export interface TakenOf<M> {
  readonly orgId: string;
  readonly id: string;
  readonly kind: string;
  readonly message: M;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly createdAtMs: number;
  readonly dueAtMs: number | null;
  /** When the row was taken, by the clock of the database. */
  readonly nowMs: number;
}

/** A taken row of kind notify or webhook. */
export type TakenRow = TakenOf<Message>;
/** A taken row of kind status_email (T-271). */
export type TakenStatusRow = TakenOf<StatusMessage>;
/** A taken row of kind invite_email (T-251). */
export type TakenInviteRow = TakenOf<InviteMessage>;
/** A taken row of kind ownership_email or telegram_moved_email (T-427). */
export type TakenAccountRow = TakenOf<AccountMessage>;

export interface HandlerOf<M> {
  handle(row: TakenOf<M>, signal: AbortSignal): Promise<DeliveryOutcome>;
}

export type MessageHandler = HandlerOf<Message>;
export type StatusHandler = HandlerOf<StatusMessage>;
export type InviteHandler = HandlerOf<InviteMessage>;
export type AccountHandler = HandlerOf<AccountMessage>;

export interface StatusHandlers {
  /** A published update: its fan-out into one row per subscriber (needs only the database). */
  readonly fanout?: StatusHandler;
  /** The mail to one subscriber (needs SMTP and the link keys). */
  readonly mail?: StatusHandler;
}

export interface Handlers {
  /** Every message that is not sent on a channel: incident and round_invalid (the fan-out), the person-addressed ones (T-340 planner). */
  readonly fanout: MessageHandler;
  /**
   * One handler per channel this process can send to, for deliveries and notices (T-340) alike; a delivery or notice of another channel
   * waits (no attempt counted) for an instance that can.
   */
  readonly channels: Partial<Readonly<Record<DeliveryChannel | NoticeChannel, MessageHandler>>>;
  /** status_email rows (T-271). A missing handler is like a missing sender: the row waits (no attempt counted) for an instance that has it. */
  readonly status?: StatusHandlers;
  /** invite_email rows (T-251; needs SMTP and ENCRYPTION_KEY). A missing handler is like a missing sender: the row waits for an instance that has it. */
  readonly invite?: InviteHandler;
  /** ownership_email and telegram_moved_email rows (T-427; needs SMTP). A missing handler is like a missing sender: the row waits for an instance that has it. */
  readonly account?: AccountHandler;
}

export interface ConsumerOptions {
  readonly system: SystemRunner;
  readonly broker: Pick<Broker, 'onConnect'>;
  readonly handlers: Handlers;
  readonly logger: Logger;
  readonly prefetch?: number;
  readonly takeLeaseMs?: number;
}

export type ProcessResult = 'done' | 'invalid' | 'stale' | 'unreadable' | 'expired' | 'error';

interface Held {
  readonly lastAttemptAtMs: number;
  readonly nextRetryAtMs: number;
}

/** A taken row of one of the four families, told apart for the dispatch. */
type Taken =
  | { readonly family: 'notify'; readonly row: TakenRow }
  | { readonly family: 'status'; readonly row: TakenStatusRow }
  | { readonly family: 'invite'; readonly row: TakenInviteRow }
  | { readonly family: 'account'; readonly row: TakenAccountRow };

type Read =
  | { readonly family: 'notify'; readonly message: Message }
  | { readonly family: 'status'; readonly message: StatusMessage }
  | { readonly family: 'invite'; readonly message: InviteMessage }
  | { readonly family: 'account'; readonly message: AccountMessage };

/** A taken row without its message. */
type TakenBase = Omit<TakenOf<unknown>, 'message'>;

/** The taken row of the family of `read`. Exhaustive: a family added to Read without a branch here does not compile. */
function takenOf(read: Read, base: TakenBase): Taken {
  switch (read.family) {
    case 'status':
      return { family: 'status', row: { ...base, message: read.message } };
    case 'invite':
      return { family: 'invite', row: { ...base, message: read.message } };
    case 'account':
      return { family: 'account', row: { ...base, message: read.message } };
    case 'notify':
      return { family: 'notify', row: { ...base, message: read.message } };
  }
}

/** What the result of an attempt needs of a taken row, whatever its family. */
type TakenAny = TakenOf<{ readonly kind: string }>;

type Take = { readonly status: 'stale' } | { readonly status: 'unreadable' } | { readonly status: 'expired' } | { readonly status: 'taken'; readonly taken: Taken; readonly held: Held };

/**
 * The message of a row: status_email rows are read by notifier/status, invite_email rows by notifier/invite, the account notices by
 * notifier/account, every other kind by payload.ts.
 */
function readAny(kind: string, payload: unknown): Read | null {
  if (ACCOUNT_KINDS.includes(kind)) {
    const message = readAccountMessage(kind, payload);
    return message === null ? null : { family: 'account', message };
  }
  if (kind === STATUS_KIND) {
    const message = readStatusMessage(payload);
    return message === null ? null : { family: 'status', message };
  }
  if (kind === INVITE_KIND) {
    const message = readInviteMessage(payload);
    return message === null ? null : { family: 'invite', message };
  }
  const message = readMessage(kind, payload);
  return message === null ? null : { family: 'notify', message };
}

/** No sender here: the row waits for another instance, written like a claim (no attempt counted). */
interface Deferred {
  readonly kind: 'deferred';
  readonly reason: string;
  readonly waitMs: number;
}

/** The start of the expiry of a row, as core counts it: the creation, or the due time (at most MAX_WAIT_MS later). */
export function expiryAnchor(createdAtMs: number, dueAtMs: number | null): number {
  return dueAtMs === null || dueAtMs <= createdAtMs ? createdAtMs : createdAtMs + Math.min(dueAtMs - createdAtMs, MAX_WAIT_MS);
}

/**
 * Whether a taken row is past its expiry: core isExpired from expiryAnchor, nothing else (exactly the expiry age is still alive).
 * The relay decides with core decideSend, which adds `restartCost` (one retry delay) to the anchor of a row whose wait was restarted
 * after the clock of the database went back. The take does not, and does not run decideSend:
 *  - the claim has overwritten next_retry_at, the only trace of the restart, so the take cannot tell such a row from any other;
 *  - on the claimed row decideSend gives no restartCost when attempts > 0 (the claim is a consistent wait), so the result is the same,
 *    but it answers `wait` (the claim ends in the future), which means nothing here; when attempts = 0 and the claim ends more than
 *    the skew before the due time (only after a clock jump) it would add the whole first wait, up to MAX_WAIT_MS, and could let an
 *    expired message out.
 * So a row the relay kept alive only by restartCost, and claimed in that extra time, is expired here and never sent: after a clock
 * step back a message may be dropped up to one retry delay early, never sent late. Attempts are bounded by applyAttempt.
 */
export function expiredAtTake(createdAtMs: number, dueAtMs: number | null, nowMs: number, maxAttempts: number): boolean {
  return isExpired(expiryAnchor(createdAtMs, dueAtMs), nowMs, policyOf(maxAttempts));
}

/** The core outcome of a delivery outcome; cancelled is written apart (expired, no attempt counted). */
export function attemptOutcome(outcome: Exclude<DeliveryOutcome, { kind: 'cancelled' }>): AttemptOutcome {
  switch (outcome.kind) {
    case 'sent':
      return { kind: 'success' };
    case 'retry':
      return outcome.retryAfterMs === undefined
        ? { kind: 'failure', retryable: true }
        : { kind: 'failure', retryable: true, retryAfterMs: outcome.retryAfterMs };
    case 'failed':
    case 'unknown':
      return { kind: 'failure', retryable: false };
  }
}

const RESUBSCRIBE_DELAY_MS = 500;
const DEFAULT_PREFETCH = 8;

export class DeliveryConsumer {
  readonly #o: ConsumerOptions;
  readonly #inFlight = new Set<Promise<void>>();
  /** Aborted when the grace of a stop is over: the running handlers give up. */
  readonly #abort = new AbortController();
  #stopping = false;
  #subscription: { readonly channel: Channel; readonly tag: string } | null = null;
  #model: ChannelModel | null = null;

  constructor(options: ConsumerOptions) {
    const takeLeaseMs = options.takeLeaseMs ?? TAKE_LEASE_MS;
    if (!Number.isSafeInteger(takeLeaseMs) || takeLeaseMs <= TAKE_MARGIN_MS + SCOPE_TIMEOUT_MS) {
      throw new RangeError('takeLeaseMs must leave the handler time and the margin for writing its result');
    }
    this.#o = options;
    options.broker.onConnect((model) => this.#subscribe(model));
  }

  get inFlight(): number {
    return this.#inFlight.size;
  }

  get subscribed(): boolean {
    return this.#subscription !== null;
  }

  /** Stops taking deliveries, lets the running ones finish for `graceMs`, then aborts them. */
  async stop(graceMs: number): Promise<void> {
    this.#stopping = true;
    const subscription = this.#subscription;
    this.#subscription = null;
    if (subscription !== null) await subscription.channel.cancel(subscription.tag).catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled([...this.#inFlight]), new Promise((resolve) => (timer = setTimeout(resolve, graceMs)))]);
    clearTimeout(timer);
    this.#abort.abort();
    await Promise.allSettled([...this.#inFlight]);
  }

  /** Everything for one message body except the ack. Never throws. */
  async process(body: Buffer): Promise<ProcessResult> {
    const claim = decodeClaim(body);
    if (claim === null) {
      this.#o.logger.warn('notifier.message_invalid', {});
      return 'invalid';
    }
    const where = { orgId: claim.orgId, outboxId: claim.id };
    let take: Take;
    try {
      take = await this.#take(claim);
    } catch (error) {
      this.#o.logger.error('notifier.take_failed', error, where);
      return 'error';
    }
    // A copy of a message whose row was taken or claimed again meanwhile: nothing to do (counted, so a backlog longer than the claim shows).
    if (take.status === 'stale') this.#o.logger.info('notifier.message_stale', where);
    if (take.status !== 'taken') return take.status;
    const outcome = await this.#run(take.taken);
    try {
      await this.#finish(take.taken.row, take.held, outcome);
    } catch (error) {
      // The row stays taken; when the take runs out the relay publishes it again (one more send is possible).
      this.#o.logger.error('notifier.result_not_written', error, { ...where, outcome: outcome.kind });
      return 'error';
    }
    return 'done';
  }

  async #take(claim: Claim): Promise<Take> {
    const takeLeaseMs = this.#o.takeLeaseMs ?? TAKE_LEASE_MS;
    return this.#o.system.system(
      async ({ query }): Promise<Take> => {
        const now = await databaseNow(query);
        const rows = await lease(query, claim, now, takeLeaseMs, { lastAttemptAtMs: claim.claimedAt, nextRetryAtMs: claim.leaseUntil });
        const raw = rows[0];
        if (raw === undefined) return { status: 'stale' };
        const held: Held = { lastAttemptAtMs: now, nextRetryAtMs: now + takeLeaseMs };
        const kind = String(raw['kind']);
        const read = readAny(kind, raw['payload']);
        const createdAt = raw['created_at'];
        const dueAt = raw['due_at'];
        const attempts = raw['attempts'];
        const maxAttempts = raw['max_attempts'];
        const readable =
          read !== null &&
          createdAt instanceof Date &&
          (dueAt === null || dueAt instanceof Date) &&
          typeof attempts === 'number' &&
          typeof maxAttempts === 'number';
        if (!readable) {
          // A row nobody can deliver: failed at once, never retried. Its payload is not logged.
          this.#o.logger.error('notifier.message_unreadable', new Error('outbox row cannot be read'), { orgId: claim.orgId, outboxId: claim.id, kind });
          await failUnreadable(query, claim, typeof attempts === 'number' ? attempts : 0, held);
          return { status: 'unreadable' };
        }
        if (expiredAtTake(createdAt.getTime(), dueAt === null ? null : dueAt.getTime(), now, maxAttempts)) {
          const state = { status: 'expired', attempts, nextRetryAtMs: null, lastAttemptAtMs: held.lastAttemptAtMs, retryDelayMs: null } as const;
          const written = await writeState(query, claim, state, held);
          this.#o.logger.warn('notifier.expired', { orgId: claim.orgId, outboxId: claim.id, kind, attempts, written });
          return { status: 'expired' };
        }
        const base = {
          orgId: claim.orgId,
          id: claim.id,
          kind,
          attempts,
          maxAttempts,
          createdAtMs: createdAt.getTime(),
          dueAtMs: dueAt === null ? null : dueAt.getTime(),
          nowMs: now,
        };
        return { status: 'taken', taken: takenOf(read, base), held };
      },
      { timeoutMs: SCOPE_TIMEOUT_MS },
    );
  }

  /** The handler of a taken row, or the channel it lacks (null: no channel, a fan-out, a status row, an invite letter or an account notice). */
  #handlerOf(taken: Taken): { readonly run: ((signal: AbortSignal) => Promise<DeliveryOutcome>) | null; readonly channel: string | null } {
    if (taken.family === 'account') {
      const { row } = taken;
      const handler = this.#o.handlers.account;
      return { run: handler === undefined ? null : (signal) => handler.handle(row, signal), channel: null };
    }
    if (taken.family === 'status') {
      const { row } = taken;
      const handler = row.message.kind === 'status_delivery' ? this.#o.handlers.status?.mail : this.#o.handlers.status?.fanout;
      return { run: handler === undefined ? null : (signal) => handler.handle(row, signal), channel: null };
    }
    if (taken.family === 'invite') {
      const { row } = taken;
      const handler = this.#o.handlers.invite;
      return { run: handler === undefined ? null : (signal) => handler.handle(row, signal), channel: null };
    }
    const { row } = taken;
    const { message } = row;
    // a delivery, a notice (T-340) and a channel test (T-333, push only) are sent on their channel; everything else is fanned out or planned
    const channel = message.kind === 'delivery' || message.kind === 'notice' || message.kind === 'channel_test' ? message.payload.channel : null;
    const handler = channel === null ? this.#o.handlers.fanout : this.#o.handlers.channels[channel];
    return { run: handler === undefined ? null : (signal) => handler.handle(row, signal), channel };
  }

  async #run(taken: Taken): Promise<DeliveryOutcome | Deferred> {
    const { row } = taken;
    const where = { orgId: row.orgId, outboxId: row.id, kind: row.message.kind };
    const handler = this.#handlerOf(taken);
    if (handler.run === null) {
      this.#o.logger.warn('notifier.no_sender', { ...where, channel: handler.channel });
      return { kind: 'deferred', reason: 'no_sender', waitMs: NO_SENDER_WAIT_MS };
    }
    // the handler ends before the take lapses: its result is written while the row is still ours
    const takeLeaseMs = this.#o.takeLeaseMs ?? TAKE_LEASE_MS;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new Error('the take is about to lapse')), takeLeaseMs - TAKE_MARGIN_MS);
    const signal = AbortSignal.any([this.#abort.signal, deadline.signal]);
    try {
      return await handler.run(signal);
    } catch (error) {
      this.#o.logger.error('notifier.handler_failed', error, where);
      return { kind: 'retry', reason: 'handler_failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  async #finish(row: TakenAny, held: Held, outcome: DeliveryOutcome | Deferred): Promise<void> {
    const where = { orgId: row.orgId, outboxId: row.id, kind: row.message.kind, outcome: outcome.kind };
    await this.#o.system.system(
      async ({ query }) => {
        const now = await databaseNow(query);
        if (outcome.kind === 'deferred') {
          const state = { status: 'pending', attempts: row.attempts, nextRetryAtMs: now + outcome.waitMs, lastAttemptAtMs: now, retryDelayMs: outcome.waitMs } as const;
          const written = await writeState(query, row, state, held);
          this.#o.logger.info('notifier.deferred', { ...where, reason: outcome.reason, written });
          return;
        }
        if (outcome.kind === 'cancelled') {
          const state = { status: 'expired', attempts: row.attempts, nextRetryAtMs: null, lastAttemptAtMs: held.lastAttemptAtMs, retryDelayMs: null } as const;
          const written = await writeState(query, row, state, held);
          this.#o.logger.info('notifier.cancelled', { ...where, reason: outcome.reason, written });
          return;
        }
        const transition = applyAttempt(
          {
            status: 'pending',
            attempts: row.attempts,
            createdAtMs: row.createdAtMs,
            dueAtMs: row.dueAtMs,
            nextRetryAtMs: held.nextRetryAtMs,
            lastAttemptAtMs: held.lastAttemptAtMs,
            retryDelayMs: held.nextRetryAtMs - held.lastAttemptAtMs,
          },
          attemptOutcome(outcome),
          now,
          policyOf(row.maxAttempts),
        );
        if (transition.problems.length > 0) this.#o.logger.warn('notifier.outbox_problems', { ...where, problems: transition.problems });
        const written = await writeState(query, row, transition, held);
        const fields = { ...where, status: transition.status, attempts: transition.attempts, transition: transition.reason, written };
        const detail = outcome.kind === 'sent' ? {} : { reason: outcome.reason };
        if (!written) this.#o.logger.warn('notifier.result_lost', { ...fields, ...detail });
        else if (outcome.kind === 'unknown') this.#o.logger.warn('notifier.delivery_unknown', { ...fields, ...detail });
        else if (transition.status === 'sent') this.#o.logger.info('notifier.sent', fields);
        else this.#o.logger.warn('notifier.attempt_failed', { ...fields, ...detail });
      },
      { timeoutMs: SCOPE_TIMEOUT_MS },
    );
  }

  async #subscribe(model: ChannelModel): Promise<void> {
    if (this.#stopping) return;
    this.#model = model;
    model.once('close', () => {
      if (this.#model === model) this.#model = null;
    });
    const channel = await model.createChannel();
    channel.on('error', (error: Error) => {
      this.#o.logger.warn('amqp.consumer_channel_error', { queue: DELIVER_QUEUE, reason: reason(error) });
    });
    channel.on('close', () => {
      if (this.#subscription?.channel !== channel) return;
      this.#subscription = null;
      // A channel closed on a live connection: subscribe again; a lost connection is the broker's business (it reconnects).
      setTimeout(() => {
        if (this.#stopping || this.#model !== model || this.#subscription !== null) return;
        this.#subscribe(model).catch((error: unknown) => {
          this.#o.logger.warn('amqp.consumer_resubscribe_failed', { queue: DELIVER_QUEUE, reason: reason(error) });
          void model.close().catch(() => undefined);
        });
      }, RESUBSCRIBE_DELAY_MS);
    });
    try {
      await assertNotifierTopology(channel);
      await channel.prefetch(this.#o.prefetch ?? DEFAULT_PREFETCH);
      const { consumerTag } = await channel.consume(
        DELIVER_QUEUE,
        (message) => {
          if (message === null) {
            this.#o.logger.warn('amqp.consumer_cancelled', { queue: DELIVER_QUEUE });
            void channel.close().catch(() => undefined);
            return;
          }
          // After stop() nothing starts: the broker delivers the message again when the channel closes.
          if (this.#stopping) return;
          this.#track(this.#handle(channel, message));
        },
        { noAck: false },
      );
      if (this.#stopping) {
        await channel.cancel(consumerTag).catch(() => undefined);
        await channel.close().catch(() => undefined);
        return;
      }
      this.#subscription = { channel, tag: consumerTag };
    } catch (error) {
      await channel.close().catch(() => undefined);
      throw error;
    }
  }

  #track(work: Promise<void>): void {
    this.#inFlight.add(work);
    void work.finally(() => this.#inFlight.delete(work));
  }

  async #handle(channel: Channel, message: ConsumeMessage): Promise<void> {
    await this.process(message.content);
    try {
      channel.ack(message);
    } catch (error) {
      // The channel is gone: the broker delivers the message again, the take makes that harmless.
      this.#o.logger.warn('notifier.ack_failed', { reason: reason(error) });
    }
  }
}

async function failUnreadable(query: Query, claim: Claim, attempts: number, held: Held): Promise<void> {
  await writeState(
    query,
    claim,
    { status: 'failed', attempts, nextRetryAtMs: null, lastAttemptAtMs: held.lastAttemptAtMs, retryDelayMs: null },
    held,
  );
}
