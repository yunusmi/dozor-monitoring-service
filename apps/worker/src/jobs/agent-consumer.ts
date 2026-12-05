// The consumer of agent results (T-215): dozor.agent.results -> AgentResultWriter (results/agent-writer.ts) -> ack.
//
// The queue has a single active consumer (jobs/agent-result.ts): every worker subscribes, the broker delivers to one of them and moves
// to the next when its channel closes. Within the active consumer, results of one check are written one after another in the order the
// broker delivered them; results of different checks are written side by side, up to the prefetch. The order holds while a message is
// delivered once: a message that goes back to the queue (requeued after a failure or at stop, or with a lost channel) can come back
// after later results of its check. The incident engine then ignores its round when a later round of the check was already decided, so
// it never creates a round older than one it decided; the result itself is still stored.
//
// Across workers (review N4): the broker moves the single active consumer to another worker not only when a channel closes but also
// when the active one cancels its subscription, as a pause (3 below) does, while the paused worker still holds its unacknowledged
// messages. The other worker then writes later results of the same checks while the first one still holds earlier ones, which it
// writes (or returns) when the database answers again: within one check, an earlier result may be written after a later one, by
// either worker. The due-row lock keeps the two writers of a check apart, the writer's de-duplication keeps each run once, and the
// engine ignores the late round as above. Rollout, the dead-letter replay and the outage that dead-letters ponged results:
// apps/worker/README.md, "Agent results".
//
// A delivery is decided in this order:
//  1. not a valid message (size, JSON, schema)        -> dead-letter queue (nack, no requeue), never retried
//  2. written / duplicate / extra run / not assigned  -> ack (a redelivered message changes nothing: the writer de-duplicates)
//  3. the database cannot be reached -> the consumer pauses: it cancels its subscription, so no new delivery comes, and keeps the
//     messages it holds, unacknowledged, trying them again with backoff (these tries do not count: every return to the queue, a requeue
//     or a closed channel, counts toward the queue's delivery limit, and a message past the limit is dead-lettered although its agent
//     already got the pong). Unreachable is only what certainly is: a lost or refused connection (code `connection` without SQLSTATE,
//     class 08, 57P01-57P03), or a timeout without SQLSTATE (the pool's or the scope's own) after which the database does not answer a
//     SELECT 1 within PROBE_TIMEOUT_MS; a slow write against a live database is an ordinary failure (4). One message is held at most
//     `maxHoldMs` (10 minutes) in total, then its failures are ordinary ones. The first write that succeeds resumes the subscription, and
//     so does the last delivery of the channel leaving it in any other way (it was requeued): a pause never outlives what it holds.
//     Only a delivery of the subscribed channel pauses it: one of a channel that closed (the broker reconnected before its write
//     failed) is with the broker again and is left, never held, so it cannot pause the new subscription, which holds nothing (T-318).
//  4. any other failure of the write (a conflict that did not settle, an engine error) -> back to the queue at once (nack, requeue)
//     when later results of its check wait behind it, so one check never holds the prefetch; otherwise tried again in this process with
//     backoff (a result of the same check arriving meanwhile cuts the wait short and sends it back) and after `attempts` tries back to
//     the queue. The delivery limit (20) moves a message that keeps failing to the dead-letter queue: it is kept there 7 days, never
//     dropped silently.
// Nothing is acknowledged before its transaction committed. A crash, a stop past the grace or a lost channel leaves the message
// unacknowledged: the broker delivers it again, and the writer de-duplicates it.
import type { Channel, ChannelModel, ConsumeMessage } from 'amqplib';
import { DbError } from '@dozor/database/client';
import { backoffDelay, type BackoffOptions, RETRY_BACKOFF } from '../backoff.ts';
import { type Broker, reason } from '../amqp/broker.ts';
import type { Logger } from '../logger.ts';
import { type AgentResultWriter, type AgentWriteOutcome, PROBE_TIMEOUT_MS } from '../results/agent-writer.ts';
import { AGENT_RESULTS_QUEUE, type AgentResult, assertAgentResultTopology, decodeAgentResult } from './agent-result.ts';

export interface AgentResultConsumerOptions {
  readonly broker: Pick<Broker, 'onConnect'>;
  /** `answers` probes the database after a timeout without SQLSTATE; without it such a timeout is an ordinary failure. */
  readonly writer: Pick<AgentResultWriter, 'write'> & Partial<Pick<AgentResultWriter, 'answers'>>;
  readonly logger: Logger;
  /** Unacknowledged deliveries at once (results written side by side, one at a time per check). Default 32. */
  readonly prefetch?: number;
  /** Tries of one delivery in this process before it goes back to the queue. Default 6 (about a minute with RETRY_BACKOFF). */
  readonly attempts?: number;
  readonly backoff?: BackoffOptions;
  /** Waits between tries while the database cannot be reached. Default DB_DOWN_BACKOFF. */
  readonly downBackoff?: BackoffOptions;
  /** Time one message is held at most, in total, while the database cannot be reached. Default MAX_HOLD_MS (10 minutes). */
  readonly maxHoldMs?: number;
  readonly random?: () => number;
  readonly now?: () => number;
}

export const DEFAULT_AGENT_PREFETCH = 32;
export const DEFAULT_AGENT_ATTEMPTS = 6;
export const DB_DOWN_BACKOFF: BackoffOptions = { initialMs: 1_000, maxMs: 30_000, factor: 2 };
export const MAX_HOLD_MS = 10 * 60_000;
/** Outcomes counted by the consumer (tests and diagnostics). */
export type AgentConsumerCount = AgentWriteOutcome | 'invalid' | 'requeued' | 'failed' | 'unreachable' | 'paused' | 'resumed';
/** Outcome counts are logged at most this often. */
const COUNT_LOG_EVERY_MS = 60_000;
const RESUBSCRIBE_ATTEMPTS = 3;
const RESUBSCRIBE_DELAY_MS = 250;

/**
 * The connection to the database certainly failed or was lost: a socket or driver connection error (no SQLSTATE), class 08 (connection
 * exception) or 57P01-57P03 (the server shuts down or cannot connect now). Not 28 (credentials), 53 (resources) or other 57 codes, and
 * no timeout: the database may have answered.
 */
export function isConnectionLost(error: unknown): boolean {
  if (!(error instanceof DbError) || error.code !== 'connection') return false;
  const state = error.sqlState;
  return state === null || state.startsWith('08') || state === '57P01' || state === '57P02' || state === '57P03';
}

/** A timeout without SQLSTATE: no connection from the pool in time, or the scope's own timeout. The database may be down or slow. */
export function isTimeoutWithoutState(error: unknown): boolean {
  return error instanceof DbError && error.code === 'timeout' && error.sqlState === null;
}

interface Subscription {
  readonly channel: Channel;
  readonly listener: (message: ConsumeMessage | null) => void;
  /** null while paused. */
  tag: string | null;
}

/**
 * One delivery taken: `waiting` behind the earlier results of its check, `writing`, `retrying` (between tries after a failure),
 * `holding` (between tries while the database cannot be reached) or `settled`.
 */
interface Delivery {
  readonly channel: Channel;
  readonly message: ConsumeMessage;
  readonly key: string;
  state: 'waiting' | 'writing' | 'retrying' | 'holding' | 'settled';
  /** Ends the current wait between tries. */
  wake: (() => void) | null;
}

type Settle = 'ack' | 'dead' | 'requeue';

export class AgentResultConsumer {
  readonly #o: AgentResultConsumerOptions;
  readonly #prefetch: number;
  readonly #now: () => number;
  /** The last write of each check (org/check), so that its next result waits for it. */
  readonly #chains = new Map<string, Promise<void>>();
  readonly #inFlight = new Set<Promise<void>>();
  /** Deliveries taken and not settled yet. */
  readonly #pending = new Set<Delivery>();
  /** Ends the waits between tries at stop. */
  readonly #abort = new AbortController();
  #subscription: Subscription | null = null;
  /** Channels that closed: a delivery of one of them cannot be acknowledged any more. */
  readonly #closedChannels = new WeakSet<Channel>();
  #model: ChannelModel | null = null;
  #stopping = false;
  /** The database could not be reached: the subscription is cancelled until a write succeeds. */
  #paused = false;
  /** Cancels and resumes of the subscription, one after another. */
  #flow: Promise<void> = Promise.resolve();
  readonly #counts = new Map<string, number>();
  #lastCountLog = 0;

  constructor(options: AgentResultConsumerOptions) {
    const prefetch = options.prefetch ?? DEFAULT_AGENT_PREFETCH;
    if (!Number.isSafeInteger(prefetch) || prefetch < 1) throw new RangeError('prefetch must be a positive integer');
    this.#o = options;
    this.#prefetch = prefetch;
    this.#now = options.now ?? Date.now;
    this.#lastCountLog = this.#now();
    options.broker.onConnect((model) => this.#subscribe(model));
  }

  get prefetch(): number {
    return this.#prefetch;
  }

  get inFlight(): number {
    return this.#inFlight.size;
  }

  get subscribed(): boolean {
    return this.#subscription !== null;
  }

  /** True while the database cannot be reached and no delivery is taken. */
  get paused(): boolean {
    return this.#paused;
  }

  /** Outcomes since start (tests and diagnostics). */
  count(key: AgentConsumerCount): number {
    return this.#counts.get(key) ?? 0;
  }

  /**
   * Stops taking deliveries and starting writes. Deliveries not being written (waiting behind their check, or between tries) go back to
   * the queue at once; writes in progress finish within `graceMs` (each is bounded by the writer's scope timeout). A message not
   * acknowledged by then stays with the broker and is delivered again (to this worker after a restart, or to another one).
   */
  async stop(graceMs: number): Promise<void> {
    this.#stopping = true;
    const subscription = this.#subscription;
    this.#subscription = null;
    if (subscription !== null && subscription.tag !== null) {
      await subscription.channel.cancel(subscription.tag).catch(() => undefined);
    }
    for (const delivery of this.#pending) {
      if (delivery.state === 'writing') continue;
      this.#settle(delivery, 'requeue');
    }
    this.#abort.abort();
    const settled = Promise.allSettled([...this.#inFlight]);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([settled, new Promise((resolve) => (timer = setTimeout(resolve, graceMs)))]);
    clearTimeout(timer);
    this.#logCounts(true);
  }

  async #subscribe(model: ChannelModel): Promise<void> {
    if (this.#stopping) return;
    this.#model = model;
    model.once('close', () => {
      if (this.#model === model) this.#model = null;
    });
    this.#subscription = null;
    // A new channel holds nothing: its first delivery tries the database again.
    this.#paused = false;
    const channel = await model.createChannel();
    channel.on('error', (error: Error) => {
      this.#o.logger.warn('amqp.consumer_channel_error', { queue: AGENT_RESULTS_QUEUE, reason: reason(error) });
    });
    channel.on('close', () => {
      this.#closedChannels.add(channel);
      if (this.#subscription?.channel !== channel) return;
      this.#subscription = null;
      this.#resubscribe(model);
    });
    const listener = (message: ConsumeMessage | null): void => {
      if (message === null) {
        this.#o.logger.warn('amqp.consumer_cancelled', { queue: AGENT_RESULTS_QUEUE });
        void channel.close().catch(() => undefined);
        return;
      }
      this.#accept(channel, message);
    };
    try {
      await assertAgentResultTopology(channel);
      await channel.prefetch(this.#prefetch);
      const { consumerTag } = await channel.consume(AGENT_RESULTS_QUEUE, listener, { noAck: false });
      if (this.#stopping) {
        await channel.cancel(consumerTag).catch(() => undefined);
        await channel.close().catch(() => undefined);
        return;
      }
      this.#subscription = { channel, listener, tag: consumerTag };
    } catch (error) {
      await channel.close().catch(() => undefined);
      throw error;
    }
  }

  #resubscribe(model: ChannelModel, attempt = 1): void {
    setTimeout(() => {
      if (this.#stopping || this.#model !== model || this.#subscription !== null) return;
      this.#subscribe(model).then(
        () => this.#o.logger.info('amqp.consumer_resubscribed', { queue: AGENT_RESULTS_QUEUE }),
        (error: unknown) => {
          this.#o.logger.warn('amqp.consumer_resubscribe_failed', { queue: AGENT_RESULTS_QUEUE, attempt, reason: reason(error) });
          if (attempt < RESUBSCRIBE_ATTEMPTS) this.#resubscribe(model, attempt + 1);
          else void model.close().catch(() => undefined);
        },
      );
    }, RESUBSCRIBE_DELAY_MS * attempt);
  }

  /** Puts the delivery behind the last one of its check (deliveries of other checks are not held up). */
  #accept(channel: Channel, message: ConsumeMessage): void {
    const result = decodeAgentResult(message.content);
    if (result === null) {
      this.#note('invalid');
      this.#o.logger.warn('agent_result.dead_lettered', { reason: 'invalid' });
      this.#nack(channel, message, false);
      return;
    }
    const delivery: Delivery = { channel, message, key: `${result.org_id}/${result.check_id}`, state: 'waiting', wake: null };
    // After stop() began nothing may start: the message goes back to the queue (it was in the prefetch before the cancel took effect).
    if (this.#stopping) {
      this.#nack(channel, message, true);
      return;
    }
    // A result of its check waiting between tries after a failure goes back to the queue now and makes room for this one.
    for (const earlier of this.#pending) if (earlier.key === delivery.key && earlier.state === 'retrying') earlier.wake?.();
    this.#pending.add(delivery);
    const before = this.#chains.get(delivery.key) ?? Promise.resolve();
    const work = before.then(() => this.#handle(delivery, result));
    this.#chains.set(delivery.key, work);
    this.#inFlight.add(work);
    void work.finally(() => {
      this.#inFlight.delete(work);
      this.#pending.delete(delivery);
      if (this.#chains.get(delivery.key) === work) this.#chains.delete(delivery.key);
    });
  }

  /** Never rejects. */
  async #handle(delivery: Delivery, result: AgentResult): Promise<void> {
    const attempts = this.#o.attempts ?? DEFAULT_AGENT_ATTEMPTS;
    const maxHoldMs = this.#o.maxHoldMs ?? MAX_HOLD_MS;
    let failures = 0;
    let unreachable = 0;
    /** When this message was first held, for the hold limit. */
    let heldSince: number | null = null;
    for (;;) {
      // Settled meanwhile (at stop). A channel that closed cannot acknowledge any more: its messages are with the broker again.
      if (delivery.state === 'settled') return;
      if (this.#closed(delivery.channel)) {
        delivery.state = 'settled';
        // Not through #settle (nothing to acknowledge), but a pause must not outlive what it holds all the same.
        this.#resumeWhenEmpty();
        return;
      }
      if (this.#stopping) {
        this.#settle(delivery, 'requeue');
        return;
      }
      if (failures > 0 && this.#waitingBehind(delivery)) {
        this.#requeue(delivery);
        return;
      }
      delivery.state = 'writing';
      try {
        const outcome = await this.#o.writer.write(result);
        this.#note(outcome);
        this.#settle(delivery, 'ack');
        this.#resume();
        return;
      } catch (error) {
        const overHeld = heldSince !== null && this.#now() - heldSince >= maxHoldMs;
        if (!overHeld && (await this.#unreachable(error, result.org_id))) {
          heldSince ??= this.#now();
          unreachable += 1;
          this.#note('unreachable');
          if (unreachable === 1) {
            this.#o.logger.warn('agent_result.database_unreachable', { checkId: result.check_id, reason: reason(error) });
          }
          // A delivery of a channel that closed (the broker reconnected first, T-318) is with the broker again: it leaves at the top
          // of the loop, and it must not pause the subscription of the new channel, which holds nothing that could resume it.
          if (this.#closed(delivery.channel)) continue;
          if (delivery.channel === this.#subscription?.channel) this.#pause();
          delivery.state = 'holding';
          await this.#wait(delivery, backoffDelay(Math.min(unreachable, 32), this.#o.downBackoff ?? DB_DOWN_BACKOFF, this.#o.random));
          continue;
        }
        if (overHeld && unreachable > 0) {
          this.#o.logger.warn('agent_result.hold_limit', { checkId: result.check_id, held: unreachable });
          unreachable = 0;
        }
        failures += 1;
        this.#note('failed');
        this.#o.logger.error('agent_result.write_failed', error, { checkId: result.check_id, envId: result.env_id, attempt: failures });
        if (failures >= attempts) {
          this.#requeue(delivery);
          return;
        }
        if (this.#waitingBehind(delivery)) continue;
        delivery.state = 'retrying';
        await this.#wait(delivery, backoffDelay(failures, this.#o.backoff ?? RETRY_BACKOFF, this.#o.random));
      }
    }
  }

  /** The failure of a write means the database cannot be reached (see the header, 3). Never throws. */
  async #unreachable(error: unknown, orgId: string): Promise<boolean> {
    if (isConnectionLost(error)) return true;
    if (!isTimeoutWithoutState(error) || this.#o.writer.answers === undefined) return false;
    return !(await this.#o.writer.answers(orgId, PROBE_TIMEOUT_MS).catch(() => false));
  }

  /** Later results of the same check were taken and wait behind this one. */
  #waitingBehind(delivery: Delivery): boolean {
    for (const other of this.#pending) if (other !== delivery && other.key === delivery.key) return true;
    return false;
  }

  #requeue(delivery: Delivery): void {
    this.#note('requeued');
    this.#settle(delivery, 'requeue');
  }

  /** Cancels the subscription: the messages held stay unacknowledged and are tried again; nothing new is delivered. */
  #pause(): void {
    if (this.#paused || this.#stopping) return;
    this.#paused = true;
    this.#note('paused');
    this.#o.logger.warn('agent_result.paused', { queue: AGENT_RESULTS_QUEUE });
    this.#applyFlow();
  }

  /** A write succeeded: the database answers, the subscription is resumed. */
  #resume(): void {
    if (!this.#paused || this.#stopping) return;
    this.#paused = false;
    this.#note('resumed');
    this.#o.logger.info('agent_result.resumed', { queue: AGENT_RESULTS_QUEUE });
    this.#applyFlow();
  }

  /** Brings the subscription to the state wanted (#paused), after the earlier changes. */
  #applyFlow(): void {
    this.#flow = this.#flow.then(async () => {
      const subscription = this.#subscription;
      if (subscription === null || this.#stopping || this.#closed(subscription.channel)) return;
      try {
        if (this.#paused && subscription.tag !== null) {
          const tag = subscription.tag;
          subscription.tag = null;
          await subscription.channel.cancel(tag);
        } else if (!this.#paused && subscription.tag === null) {
          const { consumerTag } = await subscription.channel.consume(AGENT_RESULTS_QUEUE, subscription.listener, { noAck: false });
          subscription.tag = consumerTag;
          if (this.#stopping || this.#subscription !== subscription) await subscription.channel.cancel(consumerTag);
        }
      } catch (error) {
        // The channel failed: its close resubscribes, with a new channel that consumes from the start.
        this.#o.logger.warn('agent_result.flow_failed', { paused: this.#paused, reason: reason(error) });
      }
    });
  }

  #closed(channel: Channel): boolean {
    return this.#closedChannels.has(channel);
  }

  #wait(delivery: Delivery, ms: number): Promise<void> {
    const signal = this.#abort.signal;
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      delivery.wake = done;
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        delivery.wake = null;
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }

  #settle(delivery: Delivery, how: Settle): void {
    if (delivery.state === 'settled') return;
    delivery.state = 'settled';
    delivery.wake?.();
    if (!this.#closed(delivery.channel)) {
      if (how === 'ack') this.#ack(delivery.channel, delivery.message);
      else this.#nack(delivery.channel, delivery.message, how === 'requeue');
    }
    this.#resumeWhenEmpty();
  }

  /** Paused and nothing of the subscribed channel is left to try: no write could resume it, so the subscription resumes now. */
  #resumeWhenEmpty(): void {
    if (!this.#paused) return;
    const channel = this.#subscription?.channel;
    if (channel === undefined) return;
    for (const delivery of this.#pending) if (delivery.channel === channel && delivery.state !== 'settled') return;
    this.#resume();
  }

  #ack(channel: Channel, message: ConsumeMessage): void {
    try {
      channel.ack(message);
    } catch (error) {
      // The channel is closed: the broker has every unacknowledged message of it back and delivers it again.
      this.#o.logger.warn('agent_result.settle_failed', { settle: 'ack', reason: reason(error) });
    }
  }

  #nack(channel: Channel, message: ConsumeMessage, requeue: boolean): void {
    try {
      channel.nack(message, false, requeue);
    } catch (error) {
      this.#o.logger.warn('agent_result.settle_failed', { settle: requeue ? 'requeue' : 'dead', reason: reason(error) });
    }
  }

  #note(key: AgentConsumerCount): void {
    this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
    this.#logCounts(false);
  }

  /** The outcomes as counts, at most once per interval (never a result's content). */
  #logCounts(force: boolean): void {
    const now = this.#now();
    if (!force && now - this.#lastCountLog < COUNT_LOG_EVERY_MS) return;
    this.#lastCountLog = now;
    if (this.#counts.size === 0) return;
    this.#o.logger.info('agent_result.counts', Object.fromEntries(this.#counts));
  }
}
