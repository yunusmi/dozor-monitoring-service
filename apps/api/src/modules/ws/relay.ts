// The relay from RabbitMQ to the bus of this API process (T-172). The worker commits a fact (a check result, an incident, an
// escalation) and publishes it to the topic exchange `dozor.realtime`; every API instance binds an exclusive auto-delete queue of its
// own and passes each message to the in-process bus, where the gateway delivers it to its connections (README.md, "Feeding from the
// worker"). Nothing from the network is trusted: a body is size-capped, parsed with a strict schema, an event is validated by its
// contract, and ids are lower-cased as the API does for its own events. A message that fails any of it is dropped (acked, never
// requeued) and counted by reason (one log line per reason per minute), never by content. Only the ids of the envelope are
// lower-cased: the worker must send lower-case ids inside `data` too. Delivery is at-most-once: clients refetch on every reconnect.
import { type ChannelModel, type ConfirmChannel, type ConsumeMessage, connect as amqpConnect } from 'amqplib';
import { z } from 'zod';
import { WsServerEvent } from '@dozor/contracts/ws';
import { FoundationError, type Logger } from '../../app/index.ts';
import type { BusMessage, RealtimeBus } from './bus.ts';
import { validateEvent } from './publisher.ts';

/** Topic exchange of the realtime feed (durable). Routing keys: `event.<org_id>`, `access.<org_id>`, `session`; the queue binds `#`. */
export const REALTIME_EXCHANGE = 'dozor.realtime';
export const REALTIME_BINDING = '#';
/** A message is a few hundred bytes; anything bigger is refused before it is parsed. */
export const MAX_RELAY_BYTES = 16 * 1024;

export type RelayDropReason = 'too_large' | 'not_json' | 'invalid' | 'unknown_field' | 'routing_mismatch';

export class RelayMessageError extends Error {
  override readonly name = 'RelayMessageError';
  constructor(readonly code: RelayDropReason) {
    super(`realtime relay message dropped: ${code}`);
  }
}

const Id = z.uuid();
// The wire format of the worker (snake_case, like the contracts): `event` is a WsServerEvent as the web client reads it.
const WireMessage = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('event'), event: z.unknown() }),
  z.strictObject({ kind: z.literal('access'), org_id: Id, user_id: Id.nullable() }),
  z.strictObject({ kind: z.literal('session'), user_id: Id }),
]);

/** True when every key of `raw` (at any depth) is also in `known`: the schema of an event strips what it does not know. */
function sameKeys(raw: unknown, known: unknown): boolean {
  if (Array.isArray(raw)) return Array.isArray(known) && raw.length === known.length && raw.every((item, i) => sameKeys(item, known[i]));
  if (typeof raw !== 'object' || raw === null) return true;
  if (typeof known !== 'object' || known === null) return false;
  const kept = known as Record<string, unknown>;
  return Object.keys(raw).every((key) => Object.hasOwn(kept, key) && sameKeys((raw as Record<string, unknown>)[key], kept[key]));
}

/** A body from the broker as a bus message with lower-case ids. Throws RelayMessageError; its text never carries the body. */
export function parseRelayMessage(body: Buffer, routingKey?: string): BusMessage {
  if (body.length > MAX_RELAY_BYTES) throw new RelayMessageError('too_large');
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    throw new RelayMessageError('not_json');
  }
  const wire = WireMessage.safeParse(json);
  if (!wire.success) throw new RelayMessageError(wire.error.issues.some((issue) => issue.code === 'unrecognized_keys') ? 'unknown_field' : 'invalid');
  const message = wire.data;
  // The routing key is part of the contract with the worker: it must say what the body says (a mismatch is a bug or a forgery).
  if (routingKey !== undefined) {
    const expected = message.kind === 'session' ? 'session' : message.kind === 'access' ? `access.${message.org_id.toLowerCase()}` : null;
    if (expected !== null && routingKey.toLowerCase() !== expected) throw new RelayMessageError('routing_mismatch');
  }
  switch (message.kind) {
    case 'access':
      return { kind: 'access', orgId: message.org_id.toLowerCase(), userId: message.user_id === null ? null : message.user_id.toLowerCase() };
    case 'session':
      return { kind: 'session', userId: message.user_id.toLowerCase() };
    case 'event': {
      const parsed = WsServerEvent.safeParse(message.event);
      if (!parsed.success) throw new RelayMessageError('invalid');
      if (!sameKeys(message.event, parsed.data)) throw new RelayMessageError('unknown_field');
      const valid = validateEvent(parsed.data);
      if (routingKey !== undefined && routingKey.toLowerCase() !== `event.${valid.org_id}`) throw new RelayMessageError('routing_mismatch');
      return { kind: 'event', event: valid };
    }
  }
}

export interface RelayBackoff {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly factor: number;
}
export const RELAY_BACKOFF: RelayBackoff = { initialMs: 250, maxMs: 30_000, factor: 2 };

/** Full jitter in [ceiling/2, ceiling]; `attempt` is 1-based. */
export function relayDelay(attempt: number, backoff: RelayBackoff, random: () => number): number {
  const ceiling = Math.min(backoff.maxMs, backoff.initialMs * backoff.factor ** (Math.max(1, attempt) - 1));
  const r = random();
  const unit = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0;
  return Math.round(ceiling / 2 + (ceiling / 2) * unit);
}

export interface RelayOptions {
  /** `amqp://` or `amqps://` URL (AMQP_URL). It may carry a password: it is never logged. */
  readonly url: string;
  readonly backoff?: RelayBackoff;
  readonly random?: () => number;
  readonly connect?: (url: string, socketOptions: object) => Promise<ChannelModel>;
  readonly now?: () => number;
}

const HEARTBEAT_S = 15;
/** Socket connect timeout: amqplib arms none by default, and a broker that drops packets would hold a connect for minutes. */
const CONNECT_TIMEOUT_MS = 10_000;
/** `stop` waits this long for a connect in flight; a late connection is closed when it arrives. */
const STOP_WAIT_MS = 2_000;
const DROP_LOG_INTERVAL_MS = 60_000;

/** amqplib reads the heartbeat from the query of the URL only. */
export function withHeartbeat(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url; // amqplib refuses it with its own error
  }
  if (parsed.searchParams.has('heartbeat')) return url;
  // Appended to the text, so that credentials, host and vhost keep their exact encoding; the first `?` starts the query (a `?` in
  // the credentials would have to be percent-encoded).
  return `${url}${url.includes('?') ? '&' : '?'}heartbeat=${HEARTBEAT_S}`;
}
/** Unacknowledged messages per consumer: a burst is worked off in order, memory stays bounded. */
const PREFETCH = 200;

/** The class and code of an error, never its text (a URL or a credential could be in it). */
function reason(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' || typeof code === 'number' ? `${error.name}:${String(code)}` : error.name;
}

export class RealtimeRelay {
  readonly #options: RelayOptions;
  readonly #bus: RealtimeBus;
  readonly #logger: Logger;
  #model: ChannelModel | null = null;
  #timer: NodeJS.Timeout | null = null;
  #connecting: Promise<void> | null = null;
  #attempt = 0;
  readonly #drops = new Map<string, { count: number; since: number; name: string }>();
  #flushTimer: NodeJS.Timeout | null = null;
  #started = false;
  #closed = false;

  constructor(options: RelayOptions, bus: RealtimeBus, logger: Logger) {
    this.#options = options;
    this.#bus = bus;
    this.#logger = logger;
  }

  get connected(): boolean {
    return this.#model !== null;
  }

  /** Starts connecting in the background (it never blocks the start of the API) and keeps reconnecting with backoff until `stop`. */
  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.#tryConnect();
  }

  /** Stops reconnecting, cancels the consumer and closes the connection. Messages not yet handled stay with the broker (at-most-once). */
  async stop(): Promise<void> {
    this.#closed = true;
    if (this.#flushTimer !== null) clearTimeout(this.#flushTimer);
    this.#flushTimer = null;
    this.#flushDrops();
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#connecting !== null) {
      // A connect may hang (a silent broker): do not wait for it for long. When it ends later, #closed makes it close itself.
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_WAIT_MS);
      });
      await Promise.race([this.#connecting.catch(() => undefined), deadline]);
      clearTimeout(timer);
    }
    const model = this.#model;
    this.#model = null;
    if (model !== null) await model.close().catch(() => undefined);
  }

  #tryConnect(): void {
    if (this.#closed || this.#connecting !== null) return;
    this.#connecting = this.#connectOnce().then(
      () => {
        this.#connecting = null;
        this.#attempt = 0;
      },
      (error: unknown) => {
        this.#connecting = null;
        this.#logger.warn('ws.relay_connect_failed', { attempt: this.#attempt + 1, reason: reason(error) });
        this.#schedule();
      },
    );
  }

  #schedule(): void {
    if (this.#closed || this.#timer !== null) return;
    this.#attempt += 1;
    const delay = relayDelay(this.#attempt, this.#options.backoff ?? RELAY_BACKOFF, this.#options.random ?? Math.random);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#tryConnect();
    }, delay);
  }

  async #connectOnce(): Promise<void> {
    const connect = this.#options.connect ?? ((url: string, socketOptions: object) => amqpConnect(url, socketOptions));
    const model = await connect(withHeartbeat(this.#options.url), { timeout: CONNECT_TIMEOUT_MS, clientProperties: { connection_name: 'dozor-api-realtime-relay' } });
    let lost = false;
    const onLost = (): void => {
      if (lost) return;
      lost = true;
      if (this.#model === model) this.#model = null;
      if (!this.#closed) {
        this.#logger.warn('ws.relay_connection_lost', {});
        this.#schedule();
      }
    };
    model.on('error', (error: Error) => {
      this.#logger.warn('ws.relay_connection_error', { reason: reason(error) });
    });
    model.on('close', onLost);
    try {
      const channel = await model.createConfirmChannel();
      channel.on('error', (error: Error) => {
        this.#logger.warn('ws.relay_channel_error', { reason: reason(error) });
      });
      // A lost channel on a live connection: drop the connection, the reconnect brings everything back.
      channel.on('close', () => {
        if (!lost && !this.#closed) void model.close().catch(() => undefined);
      });
      await this.#declare(channel);
      if (this.#closed) throw new FoundationError('the relay was stopped while connecting');
      if (lost) throw new FoundationError('the connection was lost while connecting');
      this.#model = model;
      this.#logger.info('ws.relay_connected', {});
    } catch (error) {
      lost = true;
      if (this.#model === model) this.#model = null;
      await model.close().catch(() => undefined);
      throw error;
    }
  }

  async #declare(channel: ConfirmChannel): Promise<void> {
    await channel.assertExchange(REALTIME_EXCHANGE, 'topic', { durable: true });
    // Server-named, exclusive, auto-delete: a queue lives as long as this connection, so a restarted instance never replays old
    // events (clients refetch on reconnect anyway).
    const queue = await channel.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
    await channel.bindQueue(queue.queue, REALTIME_EXCHANGE, REALTIME_BINDING);
    await channel.prefetch(PREFETCH);
    await channel.consume(queue.queue, (message) => {
      this.#handle(channel, message);
    });
  }

  #handle(channel: ConfirmChannel, message: ConsumeMessage | null): void {
    // null: the broker cancelled the consumer (queue deleted); the channel closes and the reconnect follows.
    if (message === null) return;
    try {
      this.#bus.publish(parseRelayMessage(message.content, message.fields.routingKey));
    } catch (error) {
      this.#drop(error instanceof RelayMessageError ? error.code : 'internal', error instanceof Error ? error.name : typeof error);
    }
    try {
      channel.ack(message);
    } catch {
      // The channel is gone; the connection loss is handled by its events.
    }
  }

  /** Counted per code; one line per code per minute with the count so far (a flood of bad messages cannot flood the log). Never content. */
  #drop(code: string, name: string): void {
    const now = (this.#options.now ?? Date.now)();
    const entry = this.#drops.get(code) ?? { count: 0, since: now - DROP_LOG_INTERVAL_MS, name };
    entry.count += 1;
    this.#drops.set(code, entry);
    if (now - entry.since >= DROP_LOG_INTERVAL_MS) this.#flushDrop(code, entry, now);
    else this.#armFlush();
  }

  #flushDrop(code: string, entry: { count: number; since: number; name: string }, now: number): void {
    if (entry.count === 0) return;
    this.#logger.warn('ws.relay_message_dropped', { name: entry.name, code, count: entry.count });
    entry.count = 0;
    entry.since = now;
  }

  /** Counts that are still pending when the minute ends are logged by a timer, not lost when no further drop comes. */
  #armFlush(): void {
    if (this.#flushTimer !== null) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      this.#flushDrops();
      if ([...this.#drops.values()].some((entry) => entry.count > 0)) this.#armFlush();
    }, DROP_LOG_INTERVAL_MS);
    this.#flushTimer.unref();
  }

  #flushDrops(): void {
    const now = (this.#options.now ?? Date.now)();
    for (const [code, entry] of this.#drops) this.#flushDrop(code, entry, now);
  }
}
