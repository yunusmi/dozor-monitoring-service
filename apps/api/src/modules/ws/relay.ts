// The relay from RabbitMQ to the bus of this API process (T-172). The worker commits a fact (a check result, an incident, an
// escalation) and publishes it to the topic exchange `dozor.realtime`; every API instance binds an exclusive auto-delete queue of its
// own and passes each message to the in-process bus, where the gateway delivers it to its connections (README.md, "Feeding from the
// worker"). Nothing from the network is trusted: a body is size-capped, parsed with a strict schema, an event is validated by its
// contract, and ids are lower-cased as the API does for its own events. A message that fails any of it is dropped (acked, never
// requeued) and logged by reason only, never by content. Delivery is at-most-once: clients refetch on every reconnect.
import { type ChannelModel, type ConfirmChannel, type ConsumeMessage, connect as amqpConnect } from 'amqplib';
import { z } from 'zod';
import { WsServerEvent } from '@dozor/contracts/ws';
import type { Logger } from '../../app/index.ts';
import type { BusMessage, RealtimeBus } from './bus.ts';
import { validateEvent } from './publisher.ts';

/** Topic exchange of the realtime feed (durable). Routing keys: `event.<org_id>`, `access.<org_id>`, `session`; the queue binds `#`. */
export const REALTIME_EXCHANGE = 'dozor.realtime';
export const REALTIME_BINDING = '#';
/** A message is a few hundred bytes; anything bigger is refused before it is parsed. */
export const MAX_RELAY_BYTES = 16 * 1024;

export type RelayDropReason = 'too_large' | 'not_json' | 'invalid' | 'unknown_field';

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
  return Object.keys(raw).every((key) => key in kept && sameKeys((raw as Record<string, unknown>)[key], kept[key]));
}

/** A body from the broker as a bus message with lower-case ids. Throws RelayMessageError; its text never carries the body. */
export function parseRelayMessage(body: Buffer): BusMessage {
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
  switch (message.kind) {
    case 'access':
      return { kind: 'access', orgId: message.org_id.toLowerCase(), userId: message.user_id === null ? null : message.user_id.toLowerCase() };
    case 'session':
      return { kind: 'session', userId: message.user_id.toLowerCase() };
    case 'event': {
      const parsed = WsServerEvent.safeParse(message.event);
      if (!parsed.success) throw new RelayMessageError('invalid');
      if (!sameKeys(message.event, parsed.data)) throw new RelayMessageError('unknown_field');
      return { kind: 'event', event: validateEvent(parsed.data) };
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
}

const HEARTBEAT_S = 15;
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
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#connecting?.catch(() => undefined);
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
    const model = await connect(this.#options.url, { heartbeat: HEARTBEAT_S, clientProperties: { connection_name: 'dozor-api-realtime-relay' } });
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
      if (this.#closed) throw new Error('closed while connecting');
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
      this.#bus.publish(parseRelayMessage(message.content));
    } catch (error) {
      // Name and code only: never the body, the ids or the error text.
      const code = error instanceof RelayMessageError ? error.code : 'internal';
      this.#logger.warn('ws.relay_message_dropped', { name: error instanceof Error ? error.name : typeof error, code });
    }
    try {
      channel.ack(message);
    } catch {
      // The channel is gone; the connection loss is handled by its events.
    }
  }
}
