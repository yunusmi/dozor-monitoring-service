// `check.run_now` to an agent connected to ANOTHER API process (T-253). An agent holds one WSS connection to one API process; a
// request of POST /checks/{id}/run may land on any of them. The relay asks the others over RabbitMQ:
//
//   - every API process declares the durable topic exchange COMMANDS_EXCHANGE and an exclusive, auto-delete, server-named queue of its
//     own, bound with RUN_NOW_KEY; it consumes that queue with manual acks and at most PREFETCH requests handled at once;
//   - the asking process publishes a request (non-persistent, `expiration` = the reply timeout, `reply_to` = its own queue) and waits
//     for the first reply on its own queue, sent through the default exchange, for at most `replyTimeoutMs`;
//   - a process that holds a live connection of that agent of THAT company (the handler: AgentCommands.runLocal) runs it and answers;
//     every other process stays silent. No reply in time: `not_connected`. The asking process gets its own request too and handles it
//     like any other (it asked its registry first, so it stays silent unless the agent connected to it meanwhile).
//
// Nothing from the broker is trusted. A message is size-capped (MAX_COMMAND_BYTES) and parsed with a strict schema (an unknown field
// drops it); a request must come through COMMANDS_EXCHANGE with RUN_NOW_KEY, a reply through the default exchange; `reply_to` must be a
// server-named queue (`amq.gen-...`), so a forged request cannot make a process publish into a named queue (the queue of agent results).
// The company check is the holder's: a request is run only on a connection whose agent belongs to the company the request names, so a
// forged request can at most ask an agent to run a check of its own config.sync once more, bounded by the cooldown of AgentCommands.
// Dropped messages are counted and logged once per minute per reason, never their content.
//
// Delivery is at most once: a request or reply lost with a connection ends as `not_connected` (no reply) or `unreachable` (the asking
// process lost its broker connection). Without AMQP_URL there is no relay and run_now reaches only connections of this process.
import { randomUUID } from 'node:crypto';
import { connect as amqpConnect, type Options } from 'amqplib';
import { z } from 'zod';
import { FoundationError, type Logger } from '../../app/index.ts';
import { RELAY_BACKOFF, type RelayBackoff, relayDelay, withHeartbeat } from '../ws/relay.ts';

/** Topic exchange of the commands between API processes (durable); every process binds its own queue with RUN_NOW_KEY. */
export const COMMANDS_EXCHANGE = 'dozor.agent.commands';
export const RUN_NOW_KEY = 'run_now';
/** A request or a reply is a few hundred bytes; anything bigger is dropped before it is parsed. */
export const MAX_COMMAND_BYTES = 1024;
/**
 * How long the asking process waits for the holder (INTERIM, T-253). The holder builds the agent's config.sync first (one statement of
 * the database) when it changed, so this is above the usual few milliseconds with room for a slow store.
 */
export const REPLY_TIMEOUT_MS = 5_000;
/** Requests of this process waiting for a reply at most; more are answered `busy` at once. */
export const MAX_WAITING = 1_000;
/** Requests of other processes handled at once by this one (the broker holds the rest). */
export const PREFETCH = 32;

/** What the holder answered. `failed`: its store failed while building the config.sync; nothing was sent. */
export const REMOTE_OUTCOMES = ['sent', 'not_assigned', 'sync_too_large', 'busy', 'rate_limited', 'failed'] as const;
export type RemoteOutcome = (typeof REMOTE_OUTCOMES)[number];
/** What asking gave: an answer of the holder, nobody answered in time (`not_connected`), or no broker to ask (`unreachable`). */
export type AskOutcome = RemoteOutcome | 'not_connected' | 'unreachable';

export interface RunNowRequest {
  readonly orgId: string;
  readonly agentId: string;
  readonly checkId: string;
}

/** The holder side: runs a request on a live connection of this process; `not_connected` means "not here", and nothing is answered. */
export type CommandHandler = (request: RunNowRequest) => Promise<Exclude<RemoteOutcome, 'failed'> | 'not_connected'>;

/** How AgentCommands reaches the other API processes (CommandRelay; tests may link processes in memory). */
export interface CommandFanout {
  /** The holder side: requests of other processes go to `handler`. */
  serve(handler: CommandHandler): void;
  start(): void;
  stop(): Promise<void>;
  /** Never rejects. */
  ask(request: RunNowRequest): Promise<AskOutcome>;
}

const Id = z.uuid();
const RequestWire = z.strictObject({ v: z.literal(1), kind: z.literal('run_now'), request_id: Id, org_id: Id, agent_id: Id, check_id: Id });
const ReplyWire = z.strictObject({ v: z.literal(1), kind: z.literal('run_now_reply'), request_id: Id, outcome: z.enum(REMOTE_OUTCOMES) });
/** A queue the broker named (exclusive, auto-delete): the only kind a reply may be sent to. */
const SERVER_NAMED_QUEUE = /^amq\.gen-[A-Za-z0-9_-]{1,64}$/;

/** The part of an amqplib message the relay reads. */
export interface CommandMessage {
  readonly content: Buffer;
  readonly fields: { readonly exchange: string; readonly routingKey: string };
  readonly properties: { readonly replyTo?: unknown };
}

/** The part of an amqplib channel the relay uses (amqplib's Channel satisfies it; tests pass a stand-in). */
export interface CommandChannel {
  assertExchange(exchange: string, type: string, options: Options.AssertExchange): Promise<unknown>;
  assertQueue(queue: string, options: Options.AssertQueue): Promise<{ readonly queue: string }>;
  bindQueue(queue: string, exchange: string, pattern: string): Promise<unknown>;
  prefetch(count: number): Promise<unknown>;
  consume(queue: string, onMessage: (message: CommandMessage | null) => void, options: Options.Consume): Promise<unknown>;
  publish(exchange: string, routingKey: string, content: Buffer, options: Options.Publish): boolean;
  ack(message: CommandMessage): void;
  on(event: 'error' | 'close', listener: (error?: Error) => void): unknown;
}

export interface CommandConnection {
  createChannel(): Promise<CommandChannel>;
  close(): Promise<void>;
  on(event: 'error' | 'close', listener: (error?: Error) => void): unknown;
}

export interface CommandRelayOptions {
  /** `amqp://` or `amqps://` URL (AMQP_URL). It may carry a password: it is never logged. */
  readonly url: string;
  readonly replyTimeoutMs?: number;
  readonly backoff?: RelayBackoff;
  readonly random?: () => number;
  readonly connect?: (url: string, socketOptions: object) => Promise<CommandConnection>;
  readonly now?: () => number;
}

export type CommandDropReason = 'too_large' | 'not_json' | 'invalid' | 'unknown_field' | 'wrong_route' | 'bad_reply_to' | 'late_reply' | 'handler_failed' | 'publish_failed';

class DropError extends Error {
  override readonly name = 'CommandDropError';
  constructor(readonly code: CommandDropReason) {
    super(`agent command dropped: ${code}`);
  }
}

/** Parses a body with a strict schema; the error code tells why it was refused (never its content). */
function parseWire<T>(schema: z.ZodType<T>, body: Buffer): T {
  if (body.length > MAX_COMMAND_BYTES) throw new DropError('too_large');
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    throw new DropError('not_json');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new DropError(parsed.error.issues.some((issue) => issue.code === 'unrecognized_keys') ? 'unknown_field' : 'invalid');
  return parsed.data;
}

/** A request of another process (or this one) as the holder reads it: ids lower-cased, its reply queue checked. */
export function parseRequest(message: CommandMessage): { readonly request: RunNowRequest; readonly requestId: string; readonly replyTo: string } {
  if (message.fields.exchange !== COMMANDS_EXCHANGE || message.fields.routingKey !== RUN_NOW_KEY) throw new DropError('wrong_route');
  const wire = parseWire(RequestWire, message.content);
  const replyTo = message.properties.replyTo;
  if (typeof replyTo !== 'string' || !SERVER_NAMED_QUEUE.test(replyTo)) throw new DropError('bad_reply_to');
  return { request: { orgId: wire.org_id.toLowerCase(), agentId: wire.agent_id.toLowerCase(), checkId: wire.check_id.toLowerCase() }, requestId: wire.request_id.toLowerCase(), replyTo };
}

/** A reply to a request of this process. */
export function parseReply(message: CommandMessage): { readonly requestId: string; readonly outcome: RemoteOutcome } {
  if (message.fields.exchange !== '') throw new DropError('wrong_route');
  const wire = parseWire(ReplyWire, message.content);
  return { requestId: wire.request_id.toLowerCase(), outcome: wire.outcome };
}

export function encodeRequest(requestId: string, request: RunNowRequest): Buffer {
  return Buffer.from(JSON.stringify({ v: 1, kind: 'run_now', request_id: requestId, org_id: request.orgId, agent_id: request.agentId, check_id: request.checkId }));
}

export function encodeReply(requestId: string, outcome: RemoteOutcome): Buffer {
  return Buffer.from(JSON.stringify({ v: 1, kind: 'run_now_reply', request_id: requestId, outcome }));
}

/** The class and code of an error, never its text (a URL or a credential could be in it). */
function reason(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' || typeof code === 'number' ? `${error.name}:${String(code)}` : error.name;
}

interface Outlet {
  readonly connection: CommandConnection;
  readonly channel: CommandChannel;
  readonly queue: string;
}

interface Waiting {
  readonly settle: (outcome: AskOutcome) => void;
}

const CONNECT_TIMEOUT_MS = 10_000;
const STOP_WAIT_MS = 2_000;
const DROP_LOG_INTERVAL_MS = 60_000;

export class CommandRelay implements CommandFanout {
  readonly #options: CommandRelayOptions;
  readonly #logger: Logger;
  readonly #replyTimeoutMs: number;
  #handler: CommandHandler | null = null;
  #outlet: Outlet | null = null;
  #connection: CommandConnection | null = null;
  #connecting: Promise<void> | null = null;
  #timer: NodeJS.Timeout | null = null;
  #attempt = 0;
  #started = false;
  #closed = false;
  readonly #waiting = new Map<string, Waiting>();
  readonly #drops = new Map<CommandDropReason, { count: number; since: number }>();
  readonly #totals = new Map<CommandDropReason, number>();
  #flushTimer: NodeJS.Timeout | null = null;

  constructor(options: CommandRelayOptions, logger: Logger) {
    if (!/^amqps?:\/\//.test(options.url)) throw new FoundationError('the command relay needs an amqp:// or amqps:// URL');
    const timeout = options.replyTimeoutMs ?? REPLY_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60_000) throw new FoundationError('the reply timeout of the command relay is 1..60000 ms');
    this.#options = options;
    this.#logger = logger;
    this.#replyTimeoutMs = timeout;
  }

  /** Requests of this process waiting for a reply (tests and diagnostics). */
  get waiting(): number {
    return this.#waiting.size;
  }

  get connected(): boolean {
    return this.#outlet !== null;
  }

  /** The holder side; set once, before `start`. */
  serve(handler: CommandHandler): void {
    if (this.#handler !== null) throw new FoundationError('the command relay already has a handler');
    this.#handler = handler;
  }

  /** Starts connecting in the background (never blocks the start of the API) and keeps reconnecting with backoff until `stop`. */
  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.#tryConnect();
  }

  /** Stops: the waiting requests end `unreachable`, the consumer and the connection are closed. */
  async stop(): Promise<void> {
    this.#closed = true;
    this.#outlet = null;
    this.#failWaiting();
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#flushTimer !== null) clearTimeout(this.#flushTimer);
    this.#flushTimer = null;
    this.#flushDrops();
    if (this.#connecting !== null) {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_WAIT_MS);
      });
      await Promise.race([this.#connecting.catch(() => undefined), deadline]);
      clearTimeout(timer);
    }
    const connection = this.#connection;
    this.#connection = null;
    if (connection !== null) await connection.close().catch(() => undefined);
  }

  /**
   * Asks the other API processes to run `request` on the agent's connection. Resolves with the first reply, `not_connected` when none
   * came within the reply timeout, `unreachable` without a broker connection (or when it is lost while waiting), `busy` when this
   * process already waits for MAX_WAITING replies. Never rejects.
   */
  ask(request: RunNowRequest): Promise<AskOutcome> {
    const outlet = this.#outlet;
    if (this.#closed || outlet === null) return Promise.resolve('unreachable');
    if (this.#waiting.size >= MAX_WAITING) return Promise.resolve('busy');
    const requestId = randomUUID();
    const body = encodeRequest(requestId, { orgId: request.orgId.toLowerCase(), agentId: request.agentId.toLowerCase(), checkId: request.checkId.toLowerCase() });
    return new Promise<AskOutcome>((resolve) => {
      const armed: { timer: NodeJS.Timeout | null } = { timer: null };
      const entry: Waiting = {
        settle: (outcome) => {
          if (this.#waiting.get(requestId) !== entry) return;
          this.#waiting.delete(requestId);
          if (armed.timer !== null) clearTimeout(armed.timer);
          resolve(outcome);
        },
      };
      const finish = entry.settle;
      this.#waiting.set(requestId, entry);
      armed.timer = setTimeout(() => finish('not_connected'), this.#replyTimeoutMs);
      try {
        outlet.channel.publish(COMMANDS_EXCHANGE, RUN_NOW_KEY, body, {
          contentType: 'application/json',
          persistent: false,
          // A request nobody took within the wait is worth nothing: the broker drops it.
          expiration: String(this.#replyTimeoutMs),
          replyTo: outlet.queue,
          messageId: requestId,
        });
      } catch (error) {
        this.#logger.warn('agents.command_publish_failed', { reason: reason(error) });
        finish('unreachable');
        // A closed channel: drop the connection, the reconnect brings everything back.
        if (this.#outlet === outlet) this.#outlet = null;
        void outlet.connection.close().catch(() => undefined);
      }
    });
  }

  #failWaiting(): void {
    for (const entry of [...this.#waiting.values()]) entry.settle('unreachable');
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
        this.#logger.warn('agents.command_relay_connect_failed', { attempt: this.#attempt + 1, reason: reason(error) });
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
    const connect = this.#options.connect ?? ((url: string, socketOptions: object): Promise<CommandConnection> => amqpConnect(url, socketOptions));
    const connection = await connect(withHeartbeat(this.#options.url), { timeout: CONNECT_TIMEOUT_MS, clientProperties: { connection_name: 'dozor-api-agent-commands' } });
    let lost = false;
    let outlet: Outlet | null = null;
    const onLost = (): void => {
      if (lost) return;
      lost = true;
      if (this.#connection === connection) this.#connection = null;
      if (outlet !== null && this.#outlet === outlet) {
        this.#outlet = null;
        // Their replies would come to a queue that is gone with this connection.
        this.#failWaiting();
      }
      if (!this.#closed) {
        this.#logger.warn('agents.command_relay_connection_lost', {});
        this.#schedule();
      }
    };
    connection.on('error', (error) => {
      this.#logger.warn('agents.command_relay_connection_error', { reason: reason(error) });
    });
    connection.on('close', onLost);
    try {
      const channel = await connection.createChannel();
      channel.on('error', (error) => {
        this.#logger.warn('agents.command_relay_channel_error', { reason: reason(error) });
      });
      channel.on('close', () => {
        if (!lost && !this.#closed) void connection.close().catch(() => undefined);
      });
      await channel.assertExchange(COMMANDS_EXCHANGE, 'topic', { durable: true });
      // Server-named, exclusive, auto-delete: the queue lives as long as this connection; a restarted process starts empty.
      const { queue } = await channel.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
      await channel.bindQueue(queue, COMMANDS_EXCHANGE, RUN_NOW_KEY);
      await channel.prefetch(PREFETCH);
      await channel.consume(queue, (message) => this.#receive(channel, message), { noAck: false });
      if (this.#closed) throw new FoundationError('the command relay was stopped while connecting');
      if (lost) throw new FoundationError('the connection was lost while connecting');
      this.#connection = connection;
      outlet = { connection, channel, queue };
      this.#outlet = outlet;
      this.#logger.info('agents.command_relay_connected', {});
    } catch (error) {
      lost = true;
      if (this.#connection === connection) this.#connection = null;
      await connection.close().catch(() => undefined);
      throw error;
    }
  }

  #receive(channel: CommandChannel, message: CommandMessage | null): void {
    // null: the broker cancelled the consumer; the channel closes and the reconnect follows.
    if (message === null) return;
    if (message.fields.exchange === '') {
      this.#reply(message);
      this.#ack(channel, message);
      return;
    }
    let parsed: ReturnType<typeof parseRequest>;
    try {
      parsed = parseRequest(message);
    } catch (error) {
      this.#drop(error instanceof DropError ? error.code : 'invalid');
      this.#ack(channel, message);
      return;
    }
    // Acked when handled: PREFETCH bounds the requests this process runs at once.
    void this.#handle(channel, parsed).finally(() => this.#ack(channel, message));
  }

  #reply(message: CommandMessage): void {
    let reply: ReturnType<typeof parseReply>;
    try {
      reply = parseReply(message);
    } catch (error) {
      this.#drop(error instanceof DropError ? error.code : 'invalid');
      return;
    }
    const entry = this.#waiting.get(reply.requestId);
    // A second holder, or a reply after the timeout: the first answer stands.
    if (entry === undefined) this.#drop('late_reply');
    else entry.settle(reply.outcome);
  }

  async #handle(channel: CommandChannel, parsed: ReturnType<typeof parseRequest>): Promise<void> {
    const handler = this.#handler;
    if (handler === null) return;
    let outcome: RemoteOutcome | 'not_connected';
    try {
      outcome = await handler(parsed.request);
    } catch {
      // The store of the holder failed: the asking process hears it at once instead of waiting for the timeout.
      this.#drop('handler_failed');
      outcome = 'failed';
    }
    if (outcome === 'not_connected') return;
    try {
      channel.publish('', parsed.replyTo, encodeReply(parsed.requestId, outcome), { contentType: 'application/json', persistent: false, expiration: String(this.#replyTimeoutMs) });
    } catch {
      this.#drop('publish_failed');
    }
  }

  #ack(channel: CommandChannel, message: CommandMessage): void {
    try {
      channel.ack(message);
    } catch {
      // The channel is gone; the connection loss is handled by its events.
    }
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /** Counted per reason; one line per reason per minute with the count so far. Never content. */
  #drop(code: CommandDropReason): void {
    this.#totals.set(code, (this.#totals.get(code) ?? 0) + 1);
    const now = this.#now();
    const entry = this.#drops.get(code) ?? { count: 0, since: now - DROP_LOG_INTERVAL_MS };
    entry.count += 1;
    this.#drops.set(code, entry);
    if (now - entry.since >= DROP_LOG_INTERVAL_MS) this.#flushDrop(code, entry, now);
    else this.#armFlush();
  }

  #flushDrop(code: CommandDropReason, entry: { count: number; since: number }, now: number): void {
    if (entry.count === 0) return;
    this.#logger.warn('agents.command_relay_dropped', { code, count: entry.count });
    entry.count = 0;
    entry.since = now;
  }

  #armFlush(): void {
    if (this.#flushTimer !== null || this.#closed) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      this.#flushDrops();
    }, DROP_LOG_INTERVAL_MS);
    this.#flushTimer.unref();
  }

  #flushDrops(): void {
    const now = this.#now();
    for (const [code, entry] of this.#drops) this.#flushDrop(code, entry, now);
  }

  /** Messages dropped since the start, per reason (tests and diagnostics). */
  dropped(code: CommandDropReason): number {
    return this.#totals.get(code) ?? 0;
  }
}
