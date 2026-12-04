// The consumer of run jobs of this worker's cloud locations: manual ack, prefetch, one claim per run key, one result per run key.
//
// A delivery is decided in this order:
//  1. not a valid job of this location          -> dead-letter queue
//  2. past its time (the next slot is due)      -> ack, dropped
//  3. its result is already written             -> ack (a redelivery or a second copy: nothing runs, nothing is written)
//  4. its key is claimed by another consumer    -> deferred by the largest delay tier within the claim and the job's deadline (it may
//                                                  return early and defer again, or up to 1 s after expiresAt and be dropped as stale; that consumer writes the result, or it died)
//  5. run, write once, ack
// A run or write that throws releases the claim and is deferred with backoff; after `maxAttempts` it goes to the dead-letter queue.
// Deferring is a publish to the retry queue of a delay tier (confirmed) followed by the ack of the original. When that publish fails, the
// original is requeued (nack): RabbitMQ delivers it again (the quorum delivery limit bounds a loop) and the steps above make that harmless.
// A consumer channel that closes on its own, or a consumer the server cancels, is subscribed again; when that keeps failing, the
// connection is closed so the broker reconnects everything.
// Runs in flight: the prefetch per location is capped at maxRuns / locations (the runner's threads, see prefetchWithin), so the
// unacknowledged deliveries of every location together never ask the runner for more runs than it has threads.
import { randomUUID } from 'node:crypto';
import type { Channel, ChannelModel, ConsumeMessage } from 'amqplib';
import { backoffDelay, RETRY_BACKOFF } from '../backoff.ts';
import { type Broker, reason } from '../amqp/broker.ts';
import { DELAY_HEADER, delayTier, delayTierWithin, RETRY_EXCHANGE, runQueue, tierName } from '../amqp/topology.ts';
import type { Logger } from '../logger.ts';
import type { ResultWriter } from '../results/writer.ts';
import type { CheckRunner } from '../runner/runner.ts';
import type { CloudLocation } from '../schedule/slots.ts';
import type { RunClaims } from './claims.ts';
import { decodeJob, type RunJob } from './job.ts';

export const ATTEMPT_HEADER = 'x-dozor-attempt';

export type Decision =
  | { readonly kind: 'ack'; readonly reason: 'done' | 'stale' | 'duplicate' | 'gone' }
  | { readonly kind: 'dead'; readonly reason: 'invalid' | 'attempts' }
  | { readonly kind: 'defer'; readonly delayMs: number; readonly attempt: number; readonly reason: 'claimed' | 'failed' };

export interface Delivery {
  readonly body: Buffer;
  readonly location: CloudLocation;
  /** Failed attempts so far (header of a deferred copy). */
  readonly attempt: number;
}

export interface ConsumerOptions {
  readonly broker: Pick<Broker, 'onConnect' | 'publish'>;
  readonly locations: readonly CloudLocation[];
  readonly runner: CheckRunner;
  readonly writer: Pick<ResultWriter, 'exists' | 'write'>;
  readonly claims: RunClaims;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly random?: () => number;
  /** Unacknowledged deliveries per location at once (= runs in parallel per location); capped by `maxRuns`. */
  readonly prefetch?: number;
  /**
   * Runs the runner takes at once (the threads of its pool). The prefetch per location becomes min(prefetch, floor(maxRuns /
   * locations)); fewer than one run per location throws (the worker does not start). Undefined: no cap (an in-process runner).
   */
  readonly maxRuns?: number;
  readonly maxAttempts?: number;
  /** Added to the job's timeout for the abort of a run that does not stop by itself. */
  readonly marginMs?: number;
  /** Time limit of the result write (the writer's scope timeout); the claim lasts run limit + this, so it outlives the write. */
  readonly writeTimeoutMs?: number;
}

export const DEFAULT_PREFETCH = 16;

/** The runner cannot take one run per location at once: the worker must not start. */
export class RunCapacityError extends Error {
  override readonly name = 'RunCapacityError';
}

/**
 * The prefetch per location for `locations` consumers that together never have more unacknowledged deliveries (= runs) than
 * `maxRuns`: min(prefetch, floor(maxRuns / locations)). Throws RangeError for a value that is not a positive integer and
 * RunCapacityError when maxRuns is below one run per location. Without maxRuns or locations the prefetch is returned as it is.
 */
export function prefetchWithin(prefetch: number, locations: number, maxRuns: number | undefined): number {
  if (!Number.isSafeInteger(prefetch) || prefetch < 1) throw new RangeError('prefetch must be a positive integer');
  if (!Number.isSafeInteger(locations) || locations < 0) throw new RangeError('locations must be a non-negative integer');
  if (maxRuns === undefined || locations === 0) return prefetch;
  if (!Number.isSafeInteger(maxRuns) || maxRuns < 1) throw new RangeError('maxRuns must be a positive integer');
  const perLocation = Math.floor(maxRuns / locations);
  if (perLocation < 1)
    throw new RunCapacityError(
      `the check runner takes ${maxRuns} run(s) at once, fewer than the ${locations} locations of this worker: give it more memory or fewer locations`,
    );
  return Math.min(prefetch, perLocation);
}

/** Attempts to subscribe a location again before the connection is closed to force a full reconnect. */
const RESUBSCRIBE_ATTEMPTS = 3;
const RESUBSCRIBE_DELAY_MS = 250;

interface Subscription {
  readonly channel: Channel;
  readonly tag: string;
}

export class RunConsumer {
  readonly #o: ConsumerOptions;
  readonly #now: () => number;
  readonly #prefetch: number;
  readonly #token = randomUUID();
  readonly #inFlight = new Set<Promise<void>>();
  readonly #aborts = new Set<AbortController>();
  readonly #subscriptions = new Map<CloudLocation, Subscription>();
  #model: ChannelModel | null = null;
  #stopping = false;

  constructor(options: ConsumerOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#prefetch = prefetchWithin(options.prefetch ?? DEFAULT_PREFETCH, options.locations.length, options.maxRuns);
    options.broker.onConnect((model) => this.#subscribeAll(model));
  }

  /** Unacknowledged deliveries per location (after the cap of `maxRuns`). */
  get prefetch(): number {
    return this.#prefetch;
  }

  get inFlight(): number {
    return this.#inFlight.size;
  }

  /** Locations with a live consumer. */
  get subscribed(): readonly CloudLocation[] {
    return [...this.#subscriptions.keys()];
  }

  /** Stops taking deliveries, lets the runs in progress finish for `graceMs`, then aborts them (their messages are delivered again). */
  async stop(graceMs: number): Promise<void> {
    this.#stopping = true;
    const subscriptions = [...this.#subscriptions.values()];
    this.#subscriptions.clear();
    for (const { channel, tag } of subscriptions) await channel.cancel(tag).catch(() => undefined);
    const settled = Promise.allSettled([...this.#inFlight]);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([settled, new Promise((resolve) => (timer = setTimeout(resolve, graceMs)))]);
    clearTimeout(timer);
    for (const abort of this.#aborts) abort.abort();
    await Promise.allSettled([...this.#inFlight]);
  }

  /** The decision for one delivery; does everything except settling the message. */
  async decide(delivery: Delivery): Promise<Decision> {
    const job = decodeJob(delivery.body);
    if (job === null || job.location !== delivery.location) return { kind: 'dead', reason: 'invalid' };
    if (this.#now() > job.expiresAt) return { kind: 'ack', reason: 'stale' };
    const runLimitMs = job.timeoutMs + (this.#o.marginMs ?? 10_000);
    let claimed = false;
    try {
      if (await this.#o.writer.exists(job)) return { kind: 'ack', reason: 'duplicate' };
      claimed = await this.#o.claims.acquire(job.key, this.#token, runLimitMs + (this.#o.writeTimeoutMs ?? 10_000));
      if (!claimed) {
        const left = await this.#o.claims.remainingMs(job.key);
        // The largest tier that fits both the claim and the job's own deadline: rounding up could return the copy long after expiresAt.
        // A copy that comes back early finds the claim still held and defers again; because of the 1 s floor it may land up to 1 s after
        // expiresAt and is then dropped as stale.
        return {
          kind: 'defer',
          reason: 'claimed',
          attempt: delivery.attempt,
          delayMs: delayTierWithin(Math.min(left, job.expiresAt - this.#now())),
        };
      }
      const startedAt = new Date(this.#now());
      const result = await this.#run(job, runLimitMs);
      const outcome = await this.#o.writer.write(job, result, startedAt);
      return { kind: 'ack', reason: outcome === 'written' ? 'done' : outcome };
    } catch (error) {
      if (claimed) await this.#o.claims.release(job.key, this.#token).catch(() => undefined);
      this.#o.logger.error('run.failed', error, { location: job.location, kind: job.kind, attempt: delivery.attempt + 1 });
      const attempt = delivery.attempt + 1;
      if (attempt >= (this.#o.maxAttempts ?? 5)) return { kind: 'dead', reason: 'attempts' };
      return { kind: 'defer', reason: 'failed', attempt, delayMs: backoffDelay(attempt, RETRY_BACKOFF, this.#o.random) };
    }
  }

  async #run(job: RunJob, limitMs: number) {
    const abort = new AbortController();
    this.#aborts.add(abort);
    const timer = setTimeout(() => abort.abort(), limitMs);
    try {
      return await this.#o.runner.run(job, abort.signal);
    } finally {
      clearTimeout(timer);
      this.#aborts.delete(abort);
    }
  }

  async #subscribeAll(model: ChannelModel): Promise<void> {
    if (this.#stopping) return;
    this.#model = model;
    model.once('close', () => {
      if (this.#model === model) this.#model = null;
    });
    this.#subscriptions.clear();
    for (const location of this.#o.locations) await this.#subscribe(model, location);
  }

  /** One consumer channel for one location. Its own close (not caused by stop) or a cancel by the server subscribes it again. */
  async #subscribe(model: ChannelModel, location: CloudLocation): Promise<void> {
    if (this.#stopping) return;
    const channel = await model.createChannel();
    channel.on('error', (error: Error) => {
      this.#o.logger.warn('amqp.consumer_channel_error', { location, reason: reason(error) });
    });
    channel.on('close', () => {
      // Only the registered subscription counts: a channel of a failed attempt is handled by the attempt itself.
      if (this.#subscriptions.get(location)?.channel !== channel) return;
      this.#subscriptions.delete(location);
      this.#resubscribe(model, location);
    });
    try {
      await channel.prefetch(this.#prefetch);
      const { consumerTag } = await channel.consume(
        runQueue(location),
        (message) => {
          if (message === null) {
            // The server cancelled the consumer (queue deleted or moved): closing the channel subscribes again.
            this.#o.logger.warn('amqp.consumer_cancelled', { location });
            void channel.close().catch(() => undefined);
            return;
          }
          // After stop() took its in-flight snapshot nothing may start: the broker requeues the message when the channel closes.
          if (this.#stopping) return;
          this.#track(this.#handle(channel, message, location));
        },
        { noAck: false },
      );
      if (this.#stopping) {
        // stop() ran while the consumer was being set up: it cancelled the registered ones only, so this one is cancelled here.
        await channel.cancel(consumerTag).catch(() => undefined);
        await channel.close().catch(() => undefined);
        return;
      }
      this.#subscriptions.set(location, { channel, tag: consumerTag });
    } catch (error) {
      await channel.close().catch(() => undefined);
      throw error;
    }
  }

  #resubscribe(model: ChannelModel, location: CloudLocation, attempt = 1): void {
    setTimeout(() => {
      // A lost connection is the broker's business: its reconnect subscribes every location again.
      if (this.#stopping || this.#model !== model || this.#subscriptions.has(location)) return;
      this.#subscribe(model, location).then(
        () => this.#o.logger.info('amqp.consumer_resubscribed', { location }),
        (error: unknown) => {
          this.#o.logger.warn('amqp.consumer_resubscribe_failed', { location, attempt, reason: reason(error) });
          if (attempt < RESUBSCRIBE_ATTEMPTS) this.#resubscribe(model, location, attempt + 1);
          else void model.close().catch(() => undefined);
        },
      );
    }, RESUBSCRIBE_DELAY_MS * attempt);
  }

  #track(work: Promise<void>): void {
    this.#inFlight.add(work);
    void work.finally(() => this.#inFlight.delete(work));
  }

  async #handle(channel: Channel, message: ConsumeMessage, location: CloudLocation): Promise<void> {
    const header: unknown = message.properties.headers?.[ATTEMPT_HEADER];
    const attempt = typeof header === 'number' && Number.isInteger(header) && header >= 0 ? header : 0;
    let decision: Decision;
    try {
      decision = await this.decide({ body: message.content, location, attempt });
    } catch (error) {
      this.#o.logger.error('run.decide_failed', error, { location });
      decision = {
        kind: 'defer',
        reason: 'failed',
        attempt: attempt + 1,
        delayMs: backoffDelay(attempt + 1, RETRY_BACKOFF, this.#o.random),
      };
    }
    try {
      if (decision.kind === 'ack') channel.ack(message);
      else if (decision.kind === 'dead') {
        this.#o.logger.warn('run.dead_lettered', { location, reason: decision.reason });
        channel.nack(message, false, false);
      } else {
        await this.#o.broker.publish([
          {
            exchange: RETRY_EXCHANGE,
            routingKey: location,
            body: message.content,
            options: {
              persistent: true,
              contentType: 'application/json',
              headers: { [ATTEMPT_HEADER]: decision.attempt, [DELAY_HEADER]: tierName(delayTier(decision.delayMs)) },
              ...(typeof message.properties.messageId === 'string' ? { messageId: message.properties.messageId } : {}),
            },
          },
        ]);
        channel.ack(message);
      }
    } catch (error) {
      this.#o.logger.warn('run.settle_failed', { location, decision: decision.kind, reason: reason(error) });
      // Back to the queue while the channel lives; on a dead channel the broker requeues it by itself.
      try {
        channel.nack(message, false, true);
      } catch (nackError) {
        // The channel is closed: the broker requeues every unacknowledged message of it.
        this.#o.logger.warn('run.requeue_failed', { location, reason: reason(nackError) });
      }
    }
  }
}
