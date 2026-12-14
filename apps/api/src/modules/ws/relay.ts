// The relay from RabbitMQ to the bus of this API process (T-172). The worker commits a fact (a check result, an incident, an
// escalation) and publishes it to the topic exchange `dozor.realtime`; every API instance binds an exclusive auto-delete queue of its
// own and passes each message to the in-process bus, where the gateway delivers it to its connections (README.md, "Feeding from the
// worker"). Nothing from the network is trusted: a body is size-capped, parsed with a strict schema, an event is validated by its
// contract, and ids are lower-cased as the API does for its own events. A message that fails any of it is dropped (acked, never
// requeued) and counted by reason (one log line per reason per minute), never by content. Only the ids of the envelope are
// lower-cased: the worker must send lower-case ids inside `data` too. Delivery is at-most-once: clients refetch on every reconnect.
//
// T-188: the relay also sends what THIS process commits (`send`, called by ClusterBus after the local delivery) to the same exchange,
// marked with the random id of this process in the header ORIGIN_HEADER. Its own queue receives that copy too and drops it unread
// (echo suppression), so the publishing instance delivers each message once. While the broker is away the messages wait in a bounded
// queue for a while (MAX_PENDING, PENDING_MAX_AGE_MS); older ones are dropped and counted, the periodic recheck covers them.
import { randomUUID } from 'node:crypto';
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

/** AMQP header with the id of the API process that sent the message; a process drops the messages that carry its own id. */
export const ORIGIN_HEADER = 'x-dozor-origin';
/** Outgoing messages waiting for the broker (not connected, or too many unconfirmed): the oldest beyond this are dropped. */
export const MAX_PENDING = 1_000;
/** A waiting message older than this is dropped: the periodic recheck (120 s) and the refetch on reconnect have covered it by then. */
export const PENDING_MAX_AGE_MS = 120_000;
/** Messages published and not yet confirmed by the broker; beyond this, new ones wait in the pending queue. */
export const MAX_UNCONFIRMED = 1_000;

export type RelayDropReason = 'too_large' | 'not_json' | 'invalid' | 'unknown_field' | 'routing_mismatch';
/** Why an outgoing message of this process never reached the broker. */
export type RelaySendDropReason = 'too_large' | 'overflow' | 'expired' | 'nacked' | 'internal' | 'closed';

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

/** A bus message of this process in the wire format above (the inverse of parseRelayMessage), with its routing key. */
export function toWire(message: BusMessage): { readonly routingKey: string; readonly body: Buffer } {
  switch (message.kind) {
    case 'event':
      return { routingKey: `event.${message.event.org_id.toLowerCase()}`, body: Buffer.from(JSON.stringify({ kind: 'event', event: message.event })) };
    case 'access':
      return {
        routingKey: `access.${message.orgId.toLowerCase()}`,
        body: Buffer.from(JSON.stringify({ kind: 'access', org_id: message.orgId.toLowerCase(), user_id: message.userId === null ? null : message.userId.toLowerCase() })),
      };
    case 'session':
      return { routingKey: 'session', body: Buffer.from(JSON.stringify({ kind: 'session', user_id: message.userId.toLowerCase() })) };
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
  /** The id of this process in ORIGIN_HEADER (tests); by default a random UUID per relay. */
  readonly instanceId?: string;
}

/** The connection a message of this process is published on, and how many of its messages the broker has not confirmed yet. */
interface Outlet {
  readonly model: ChannelModel;
  readonly channel: ConfirmChannel;
  unconfirmed: number;
}

interface Pending {
  readonly routingKey: string;
  readonly body: Buffer;
  readonly at: number;
}

/** Hooks of the module (module.ts): `onResume` runs after a connect that ended a gap in the feed. */
export interface RelayHooks {
  readonly onResume?: () => void;
}

/** amqplib throws IllegalOperationError from publish on a closed or closing channel. */
function channelClosed(error: unknown): boolean {
  return error instanceof Error && error.name === 'IllegalOperationError';
}

type DropEvent = 'ws.relay_message_dropped' | 'ws.relay_publish_dropped';
interface DropCount {
  readonly event: DropEvent;
  readonly code: string;
  readonly name: string;
  count: number;
  since: number;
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
  readonly #drops = new Map<string, DropCount>();
  #flushTimer: NodeJS.Timeout | null = null;
  #started = false;
  #closed = false;
  /** Where messages of this process go; null while not connected. */
  #outlet: Outlet | null = null;
  readonly #pending: Pending[] = [];
  #echoes = 0;
  #sent = 0;
  /** The feed had a gap (a lost connection or a failed attempt): the next connect calls `onResume`. */
  #gap = false;
  readonly #hooks: RelayHooks;
  /** The id of this process in ORIGIN_HEADER: not a secret, a forged copy can only make this process skip a message. */
  readonly instanceId: string;

  constructor(options: RelayOptions, bus: RealtimeBus, logger: Logger, hooks: RelayHooks = {}) {
    this.#options = options;
    this.#bus = bus;
    this.#logger = logger;
    this.#hooks = hooks;
    this.instanceId = options.instanceId ?? randomUUID();
  }

  get connected(): boolean {
    return this.#model !== null;
  }

  /** Own messages that came back from the broker and were skipped (tests and diagnostics). */
  get echoesSkipped(): number {
    return this.#echoes;
  }

  /** Own messages handed to the broker (tests and diagnostics). */
  get sent(): number {
    return this.#sent;
  }

  /** Own messages waiting for the broker (tests and diagnostics). */
  get pending(): number {
    return this.#pending.length;
  }

  /**
   * Sends a message this process committed to the other instances. Never throws and never blocks: without a broker connection (or
   * with too many unconfirmed messages) it waits in a bounded queue; this process has already delivered it to its own connections.
   */
  send(message: BusMessage): void {
    if (this.#closed) {
      // After stop (shutdown): counted, so that a change committed while requests drain is not lost silently.
      this.#drop('ws.relay_publish_dropped', 'closed', 'RelayMessageError');
      return;
    }
    let wire: { readonly routingKey: string; readonly body: Buffer };
    try {
      wire = toWire(message);
    } catch (error) {
      this.#drop('ws.relay_publish_dropped', 'internal', error instanceof Error ? error.name : typeof error);
      return;
    }
    // The other instances would drop it as too large: not sent at all.
    if (wire.body.length > MAX_RELAY_BYTES) {
      this.#drop('ws.relay_publish_dropped', 'too_large', 'RelayMessageError');
      return;
    }
    const now = this.#now();
    // The queue is in time order: expired ones are at its head.
    for (let head = this.#pending[0]; head !== undefined && now - head.at > PENDING_MAX_AGE_MS; head = this.#pending[0]) {
      this.#pending.shift();
      this.#drop('ws.relay_publish_dropped', 'expired', 'RelayMessageError');
    }
    if (this.#pending.length >= MAX_PENDING) {
      this.#pending.shift();
      this.#drop('ws.relay_publish_dropped', 'overflow', 'RelayMessageError');
    }
    this.#pending.push({ ...wire, at: now });
    this.#flushPending();
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /** Publishes waiting messages, oldest first, while connected and below MAX_UNCONFIRMED. */
  #flushPending(): void {
    const outlet = this.#outlet;
    if (outlet === null) return;
    const now = this.#now();
    while (this.#pending.length > 0 && outlet.unconfirmed < MAX_UNCONFIRMED && this.#outlet === outlet) {
      const next = this.#pending.shift();
      if (next === undefined) break;
      if (now - next.at > PENDING_MAX_AGE_MS) {
        this.#drop('ws.relay_publish_dropped', 'expired', 'RelayMessageError');
        continue;
      }
      // Taken from the queue and counted before the call, so that a confirmation arriving at once cannot publish it a second time.
      outlet.unconfirmed += 1;
      // A confirmation that arrives inside the call is held until the call returned: if the call then throws, the message's fate is
      // decided here (requeued or dropped), never also counted as nacked.
      const call = { running: true, settled: false, early: false, earlyError: undefined as unknown };
      const settle = (error: unknown): void => {
        if (call.settled) return;
        call.settled = true;
        outlet.unconfirmed -= 1;
        // At-most-once, like the rest of the feed: a refused message is counted, not sent again.
        if (error !== null && error !== undefined) this.#drop('ws.relay_publish_dropped', 'nacked', error instanceof Error ? error.name : typeof error);
        if (this.#outlet === outlet) this.#flushPending();
      };
      try {
        outlet.channel.publish(
          REALTIME_EXCHANGE,
          next.routingKey,
          next.body,
          { contentType: 'application/json', persistent: false, headers: { [ORIGIN_HEADER]: this.instanceId } },
          (error: unknown) => {
            if (!call.running) settle(error);
            else if (!call.early) {
              call.early = true;
              call.earlyError = error;
            }
          },
        );
      } catch (error) {
        call.running = false;
        call.settled = true;
        outlet.unconfirmed -= 1;
        if (!channelClosed(error)) {
          // Anything else is about this message (or a bug): it is dropped, so one bad message cannot hold the queue.
          this.#drop('ws.relay_publish_dropped', 'internal', error instanceof Error ? error.name : typeof error);
          continue;
        }
        // The channel is closing: the message goes back to the head of the queue for the next connection, this outlet is not used
        // again, and the connection is closed so that the reconnect follows in any case.
        this.#pending.unshift(next);
        if (this.#outlet === outlet) this.#outlet = null;
        this.#logger.warn('ws.relay_publish_failed', { reason: reason(error) });
        void outlet.model.close().catch(() => undefined);
        return;
      }
      call.running = false;
      this.#sent += 1;
      if (call.early) settle(call.earlyError);
    }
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
    this.#outlet = null;
    // Own messages still waiting are not sent any more: the other instances fall back to their periodic recheck.
    if (this.#pending.length > 0) this.#logger.warn('ws.relay_pending_discarded', { count: this.#pending.length });
    this.#pending.length = 0;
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
        this.#gap = true;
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
    let outlet: Outlet | null = null;
    const onLost = (): void => {
      if (lost) return;
      lost = true;
      if (this.#model === model) this.#model = null;
      if (outlet !== null && this.#outlet === outlet) this.#outlet = null;
      if (!this.#closed) {
        this.#gap = true;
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
        // Nothing more is published on it; waiting messages wait for the next connection.
        if (outlet !== null && this.#outlet === outlet) this.#outlet = null;
        if (!lost && !this.#closed) void model.close().catch(() => undefined);
      });
      // The broker cancelled the consumer (its queue was deleted): the channel stays open but the feed is dead, so the connection is
      // dropped and the reconnect declares everything again (a gap: onResume follows).
      const cancelled = (): void => {
        if (lost || this.#closed) return;
        this.#logger.warn('ws.relay_consumer_cancelled', {});
        if (outlet !== null && this.#outlet === outlet) this.#outlet = null;
        void model.close().catch(() => undefined);
      };
      await this.#declare(channel, cancelled);
      if (this.#closed) throw new FoundationError('the relay was stopped while connecting');
      if (lost) throw new FoundationError('the connection was lost while connecting');
      this.#model = model;
      outlet = { model, channel, unconfirmed: 0 };
      this.#outlet = outlet;
      this.#logger.info('ws.relay_connected', {});
      // What this process committed while the broker was away goes out now (oldest first, the expired ones are dropped).
      this.#flushPending();
      // What other instances sent during the gap never reached this one (its queue lived only while it was connected): its own
      // connections check their access again now, spread over a few seconds, instead of at the next periodic recheck.
      if (this.#gap) {
        this.#gap = false;
        try {
          this.#hooks.onResume?.();
        } catch (error) {
          this.#logger.error('ws.relay_resume_failed', error);
        }
      }
    } catch (error) {
      lost = true;
      if (this.#model === model) this.#model = null;
      await model.close().catch(() => undefined);
      throw error;
    }
  }

  async #declare(channel: ConfirmChannel, cancelled: () => void): Promise<void> {
    await channel.assertExchange(REALTIME_EXCHANGE, 'topic', { durable: true });
    // Server-named, exclusive, auto-delete: a queue lives as long as this connection, so a restarted instance never replays old
    // events (clients refetch on reconnect anyway).
    const queue = await channel.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
    await channel.bindQueue(queue.queue, REALTIME_EXCHANGE, REALTIME_BINDING);
    await channel.prefetch(PREFETCH);
    await channel.consume(queue.queue, (message) => {
      // null: the broker cancelled the consumer (basic.cancel); the channel does not close by itself.
      if (message === null) cancelled();
      else this.#handle(channel, message);
    });
  }

  #handle(channel: ConfirmChannel, message: ConsumeMessage): void {
    if (this.#isOwn(message)) {
      // This process delivered it to its own connections when it was committed: not a second time.
      this.#echoes += 1;
    } else {
      try {
        this.#bus.publish(parseRelayMessage(message.content, message.fields.routingKey));
      } catch (error) {
        this.#drop('ws.relay_message_dropped', error instanceof RelayMessageError ? error.code : 'internal', error instanceof Error ? error.name : typeof error);
      }
    }
    try {
      channel.ack(message);
    } catch {
      // The channel is gone; the connection loss is handled by its events.
    }
  }

  /** Only an exact string equal to the id of this process: anything else (none, another type) is a message of somebody else. */
  #isOwn(message: ConsumeMessage): boolean {
    // Read defensively: whatever the broker hands over, a missing part means "not ours", never an exception in the consumer.
    const properties: unknown = Reflect.get(message, 'properties');
    if (typeof properties !== 'object' || properties === null) return false;
    const headers: unknown = Reflect.get(properties, 'headers');
    if (typeof headers !== 'object' || headers === null) return false;
    const origin: unknown = Reflect.get(headers, ORIGIN_HEADER);
    return typeof origin === 'string' && origin === this.instanceId;
  }

  /**
   * Counted per log event and code; one line per code per minute with the count so far (a flood of bad messages cannot flood the log).
   * Never content. Events: `ws.relay_message_dropped` (incoming), `ws.relay_publish_dropped` (own messages that never reached the broker).
   */
  #drop(event: DropEvent, code: string, name: string): void {
    const now = this.#now();
    const key = `${event} ${code}`;
    const entry = this.#drops.get(key) ?? { event, code, count: 0, since: now - DROP_LOG_INTERVAL_MS, name };
    entry.count += 1;
    this.#drops.set(key, entry);
    if (now - entry.since >= DROP_LOG_INTERVAL_MS) this.#flushDrop(entry, now);
    else this.#armFlush();
  }

  #flushDrop(entry: DropCount, now: number): void {
    if (entry.count === 0) return;
    this.#logger.warn(entry.event, { name: entry.name, code: entry.code, count: entry.count });
    entry.count = 0;
    entry.since = now;
  }

  /** Counts that are still pending when the minute ends are logged by a timer (unref'd), not lost when no further drop comes. */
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
    const now = this.#now();
    for (const entry of this.#drops.values()) this.#flushDrop(entry, now);
  }
}
