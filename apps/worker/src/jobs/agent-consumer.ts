// The consumer of agent results (T-215): dozor.agent.results -> AgentResultWriter (results/agent-writer.ts) -> ack.
//
// The queue has a single active consumer (jobs/agent-result.ts): every worker subscribes, the broker delivers to one of them and moves
// to the next when its channel closes. Within the active consumer, results of one check are written one after another in the order of
// the queue, which is the order the API received them in; results of different checks are written side by side, up to the prefetch.
// So the incident engine sees the rounds of a check in order (it never creates a round older than one it decided).
//
// A delivery is decided in this order:
//  1. not a valid message (size, JSON, schema)        -> dead-letter queue (nack, no requeue), never retried
//  2. written / duplicate / extra run / not assigned  -> ack (a redelivered message changes nothing: the writer de-duplicates)
//  3. the write throws (database down, a conflict that did not settle, an engine error) -> tried again in this process with backoff, the
//     check's later results waiting behind it; after `attempts` tries the message goes back to the queue (nack, requeue). The queue's
//     delivery limit (20) moves a message that keeps failing to the dead-letter queue: it is kept there 7 days, never dropped silently.
// Nothing is acknowledged before its transaction committed. A crash, a stop past the grace or a lost channel leaves the message
// unacknowledged: the broker delivers it again, and the writer de-duplicates it.
import type { Channel, ChannelModel, ConsumeMessage } from 'amqplib';
import { backoffDelay, type BackoffOptions, RETRY_BACKOFF } from '../backoff.ts';
import { type Broker, reason } from '../amqp/broker.ts';
import type { Logger } from '../logger.ts';
import type { AgentResultWriter, AgentWriteOutcome } from '../results/agent-writer.ts';
import { AGENT_RESULTS_QUEUE, type AgentResult, assertAgentResultTopology, decodeAgentResult } from './agent-result.ts';

export interface AgentResultConsumerOptions {
  readonly broker: Pick<Broker, 'onConnect'>;
  readonly writer: Pick<AgentResultWriter, 'write'>;
  readonly logger: Logger;
  /** Unacknowledged deliveries at once (results written side by side, one at a time per check). Default 32. */
  readonly prefetch?: number;
  /** Tries of one delivery in this process before it goes back to the queue. Default 6 (about a minute with RETRY_BACKOFF). */
  readonly attempts?: number;
  readonly backoff?: BackoffOptions;
  readonly random?: () => number;
  readonly now?: () => number;
}

export const DEFAULT_AGENT_PREFETCH = 32;
export const DEFAULT_AGENT_ATTEMPTS = 6;
/** Outcome counts are logged at most this often. */
const COUNT_LOG_EVERY_MS = 60_000;
const RESUBSCRIBE_ATTEMPTS = 3;
const RESUBSCRIBE_DELAY_MS = 250;

interface Subscription {
  readonly channel: Channel;
  readonly tag: string;
}

type Settle = 'ack' | 'dead' | 'requeue' | 'leave';

export class AgentResultConsumer {
  readonly #o: AgentResultConsumerOptions;
  readonly #prefetch: number;
  readonly #now: () => number;
  /** The last write of each check (org/check), so that its next result waits for it. */
  readonly #chains = new Map<string, Promise<void>>();
  readonly #inFlight = new Set<Promise<void>>();
  /** Ends the backoff waits at stop (the message is left unacknowledged and delivered again). */
  readonly #abort = new AbortController();
  #subscription: Subscription | null = null;
  /** Channels that closed: a delivery of one of them cannot be acknowledged any more. */
  readonly #closedChannels = new WeakSet<Channel>();
  #model: ChannelModel | null = null;
  #stopping = false;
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

  /** Outcomes since start (tests and diagnostics). */
  count(key: AgentWriteOutcome | 'invalid' | 'requeued' | 'failed'): number {
    return this.#counts.get(key) ?? 0;
  }

  /**
   * Stops taking deliveries and starting writes; writes in progress finish within `graceMs` (each is bounded by the writer's scope
   * timeout). Waits between tries end at once; a message not acknowledged stays with the broker and is delivered again (to this worker
   * after a restart, or to another one).
   */
  async stop(graceMs: number): Promise<void> {
    this.#stopping = true;
    this.#abort.abort();
    const subscription = this.#subscription;
    this.#subscription = null;
    if (subscription !== null) await subscription.channel.cancel(subscription.tag).catch(() => undefined);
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
    try {
      await assertAgentResultTopology(channel);
      await channel.prefetch(this.#prefetch);
      const { consumerTag } = await channel.consume(
        AGENT_RESULTS_QUEUE,
        (message) => {
          if (message === null) {
            this.#o.logger.warn('amqp.consumer_cancelled', { queue: AGENT_RESULTS_QUEUE });
            void channel.close().catch(() => undefined);
            return;
          }
          // After stop() took its in-flight snapshot nothing may start: the broker delivers it again when the channel closes.
          if (this.#stopping) return;
          this.#accept(channel, message);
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
      this.#settle(channel, message, 'dead');
      return;
    }
    const key = `${result.org_id}/${result.check_id}`;
    const before = this.#chains.get(key) ?? Promise.resolve();
    const work = before.then(() => this.#handle(channel, message, result));
    this.#chains.set(key, work);
    this.#inFlight.add(work);
    void work.finally(() => {
      this.#inFlight.delete(work);
      if (this.#chains.get(key) === work) this.#chains.delete(key);
    });
  }

  /** Never rejects. */
  async #handle(channel: Channel, message: ConsumeMessage, result: AgentResult): Promise<void> {
    const attempts = this.#o.attempts ?? DEFAULT_AGENT_ATTEMPTS;
    for (let attempt = 1; ; attempt += 1) {
      // A channel that closed meanwhile cannot acknowledge any more: its messages are with the broker again. After stop() no write
      // starts (neither a next try nor a delivery waiting behind its check): what is not acknowledged is delivered again.
      if (this.#stopping || this.#closed(channel)) {
        this.#settle(channel, message, 'leave');
        return;
      }
      try {
        const outcome = await this.#o.writer.write(result);
        this.#note(outcome);
        this.#settle(channel, message, 'ack');
        return;
      } catch (error) {
        this.#note('failed');
        this.#o.logger.error('agent_result.write_failed', error, { checkId: result.check_id, envId: result.env_id, attempt });
        if (attempt >= attempts) {
          this.#note('requeued');
          this.#settle(channel, message, 'requeue');
          return;
        }
        await this.#wait(backoffDelay(attempt, this.#o.backoff ?? RETRY_BACKOFF, this.#o.random));
      }
    }
  }

  #closed(channel: Channel): boolean {
    return this.#closedChannels.has(channel);
  }

  #wait(ms: number): Promise<void> {
    const signal = this.#abort.signal;
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }

  #settle(channel: Channel, message: ConsumeMessage, how: Settle): void {
    if (how === 'leave') return;
    try {
      if (how === 'ack') channel.ack(message);
      else channel.nack(message, false, how === 'requeue');
    } catch (error) {
      // The channel is closed: the broker has every unacknowledged message of it back and delivers it again.
      this.#o.logger.warn('agent_result.settle_failed', { settle: how, reason: reason(error) });
    }
  }

  #note(key: string): void {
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
