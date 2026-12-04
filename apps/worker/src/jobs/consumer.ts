// The consumer of run jobs of this worker's cloud locations: manual ack, prefetch, one claim per run key, one result per run key.
//
// A delivery is decided in this order:
//  1. not a valid job of this location          -> dead-letter queue
//  2. past its time (the next slot is due)      -> ack, dropped
//  3. its result is already written             -> ack (a redelivery or a second copy: nothing runs, nothing is written)
//  4. its key is claimed by another consumer    -> deferred until the claim ends (that consumer writes the result, or it died)
//  5. run, write once, ack
// A run or write that throws releases the claim and is deferred with backoff; after `maxAttempts` it goes to the dead-letter queue.
// Deferring is a publish to the delay queue (confirmed) followed by the ack of the original. Anything that fails between leaves the
// message unacknowledged: RabbitMQ delivers it again and the steps above make that harmless.
import { randomUUID } from 'node:crypto';
import type { Channel, ChannelModel, ConsumeMessage } from 'amqplib';
import { backoffDelay, RETRY_BACKOFF } from '../backoff.ts';
import type { Broker } from '../amqp/broker.ts';
import { DELAY_EXCHANGE, runQueue } from '../amqp/topology.ts';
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
  /** Unacknowledged deliveries per location at once (= runs in parallel per location). */
  readonly prefetch?: number;
  readonly maxAttempts?: number;
  /** Added to the job's timeout for the claim and for the abort of a run that does not stop by itself. */
  readonly marginMs?: number;
}

const MIN_DEFER_MS = 1_000;
const MAX_DEFER_MS = 60_000;

export class RunConsumer {
  readonly #o: ConsumerOptions;
  readonly #now: () => number;
  readonly #token = randomUUID();
  readonly #inFlight = new Set<Promise<void>>();
  readonly #aborts = new Set<AbortController>();
  #channels: { channel: Channel; tag: string }[] = [];
  #stopping = false;

  constructor(options: ConsumerOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    options.broker.onConnect((model) => this.#subscribe(model));
  }

  get inFlight(): number {
    return this.#inFlight.size;
  }

  /** Stops taking deliveries, lets the runs in progress finish for `graceMs`, then aborts them (their messages are delivered again). */
  async stop(graceMs: number): Promise<void> {
    this.#stopping = true;
    for (const { channel, tag } of this.#channels) await channel.cancel(tag).catch(() => undefined);
    this.#channels = [];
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
    const marginMs = this.#o.marginMs ?? 10_000;
    let claimed = false;
    try {
      if (await this.#o.writer.exists(job)) return { kind: 'ack', reason: 'duplicate' };
      claimed = await this.#o.claims.acquire(job.key, this.#token, job.timeoutMs + marginMs);
      if (!claimed) {
        const left = await this.#o.claims.remainingMs(job.key);
        return {
          kind: 'defer',
          reason: 'claimed',
          attempt: delivery.attempt,
          delayMs: clamp(left + 250, MIN_DEFER_MS, MAX_DEFER_MS),
        };
      }
      const startedAt = new Date(this.#now());
      const result = await this.#run(job, job.timeoutMs + marginMs);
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

  async #subscribe(model: ChannelModel): Promise<void> {
    if (this.#stopping) return;
    const channels: { channel: Channel; tag: string }[] = [];
    for (const location of this.#o.locations) {
      const channel = await model.createChannel();
      channel.on('error', () => undefined); // the connection reports and reconnects; a channel error alone is logged there
      await channel.prefetch(this.#o.prefetch ?? 16);
      const { consumerTag } = await channel.consume(
        runQueue(location),
        (message) => {
          if (message !== null) this.#track(this.#handle(channel, message, location));
        },
        { noAck: false },
      );
      channels.push({ channel, tag: consumerTag });
    }
    this.#channels = channels;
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
            exchange: DELAY_EXCHANGE,
            routingKey: location,
            body: message.content,
            options: {
              persistent: true,
              contentType: 'application/json',
              expiration: String(Math.round(decision.delayMs)),
              headers: { [ATTEMPT_HEADER]: decision.attempt },
              ...(typeof message.properties.messageId === 'string' ? { messageId: message.properties.messageId } : {}),
            },
          },
        ]);
        channel.ack(message);
      }
    } catch (error) {
      // The channel or the broker is gone: the message stays unacknowledged and comes back.
      this.#o.logger.warn('run.settle_failed', {
        location,
        decision: decision.kind,
        reason: error instanceof Error ? error.name : typeof error,
      });
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
