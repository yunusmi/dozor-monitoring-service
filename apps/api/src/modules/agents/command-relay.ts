// `check.run_now` to an agent connected to ANOTHER API process (T-253). An agent holds one WSS connection to one API process; a
// request of POST /checks/{id}/run may land on any of them. The relay asks the others over RabbitMQ:
//
//   - every API process declares the durable topic exchange COMMANDS_EXCHANGE and two exclusive, auto-delete, server-named queues of
//     its own: one for requests, bound with RUN_NOW_KEY, consumed with manual acks and at most PREFETCH requests handled at once; one
//     for replies to this process, not bound, with a consumer of its own (prefetch is per consumer), so that replies never wait behind
//     requests of others that hang (T-360);
//   - the asking process publishes a request (non-persistent, `expiration` = the reply timeout, `reply_to` = its reply queue) with its
//     deadline `expires_at` (its wall clock + the reply timeout, epoch ms) and waits for the first reply, sent through the default
//     exchange, for at most `replyTimeoutMs`;
//   - a process that holds a live connection of that agent of THAT company (the handler: AgentCommands.runLocal) runs it and answers;
//     every other process stays silent. No reply in time: `not_connected`. The asking process gets its own request too and handles it
//     like any other (it asked its registry first, so it stays silent unless the agent connected to it meanwhile).
//   - a request at or past its deadline is dropped unread by the handler (`expired`): the asking process has given up, so nothing is
//     sent to the agent and no cooldown is reserved for it. A handler still running at the deadline (at most the reply timeout of the
//     holder, whatever the request says) is given up: the request is acked, nothing is answered (`handler_timeout`), and the signal
//     of the handler aborts, so the connection does not send it later (its queue or the config.sync build was slower). The deadline is a
//     wall-clock time of another process: clocks of the API processes are assumed to agree well within the reply timeout (NTP); a
//     holder whose clock is ahead by more than that drops every request of the others.
//   - a consumer cancelled by the broker (basic.cancel: its queue was deleted) closes the connection, and the reconnect follows.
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
//
// Tests of drafts (T-410, check-test.ts) take the same way under TEST_KEY: the request carries the draft (kind, config, environment,
// address, time-out) and is bounded by MAX_TEST_COMMAND_BYTES; the config names secrets only, never a value (the API reads none for
// it). The asking process waits testWaitMs of the test (no reply: `no_reply`); the holder runs it until the deadline of the request,
// at most MAX_TEST_WAIT_MS whatever the request says, and answers with the agent's answer, which a strict schema checks again here.
// The company check is the holder's, as for run_now; the answer is matched to the request by the request id of the asking process,
// and the agent's own answer was matched by the holder to a request id it made for that connection (session.ts).
import { randomUUID } from 'node:crypto';
import { connect as amqpConnect, type Options } from 'amqplib';
import { z } from 'zod';
import { FoundationError, type Logger } from '../../app/index.ts';
import { RELAY_BACKOFF, type RelayBackoff, relayDelay, withHeartbeat } from '../ws/relay.ts';
import { AgentTestAnswer, type AgentTestOutcome, type AgentTestRequest, testWaitMs, validTestTimeout } from './check-test.ts';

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
/** Replies to this process taken at once at most; each is acked as soon as it is read, so this only paces a flood. */
export const REPLY_PREFETCH = 64;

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

/**
 * The holder side: runs a request on a live connection of this process; `not_connected` means "not here", and nothing is answered.
 * `signal` aborts at the deadline of the request: a handler that sees it aborted must neither send nor reserve anything.
 */
export type CommandHandler = (request: RunNowRequest, signal: AbortSignal) => Promise<Exclude<RemoteOutcome, 'failed'> | 'not_connected'>;

/** Routing key of a test of a draft (T-410). */
export const TEST_KEY = 'check_test';
/** A test request carries a config (64 KiB of JSON at most); a reply carries the agent's answer (a preview of 4096 characters). */
export const MAX_TEST_COMMAND_BYTES = 128 * 1024;
/** The longest a holder runs a test request, whatever its deadline says (the longest test and its grace, with room). */
export const MAX_TEST_WAIT_MS = 15_000;

export interface TestRelayRequest {
  readonly orgId: string;
  readonly agentId: string;
  readonly test: AgentTestRequest;
}

/**
 * What asking for a test gave: the answer of the agent, an outcome of the holder (`failed`: it failed before the agent was asked),
 * nobody answered within the wait (`no_reply`), no broker to ask (`unreachable`), or a draft too large to send (`invalid`).
 */
export type TestAskOutcome =
  | { readonly outcome: 'answer'; readonly answer: AgentTestAnswer }
  | { readonly outcome: 'busy' | 'timeout' | 'invalid' | 'failed' | 'no_reply' | 'unreachable' };

/** The holder side of a test: `not_connected` means "not here", and nothing is answered. */
export type TestHandler = (request: TestRelayRequest, signal: AbortSignal) => Promise<AgentTestOutcome>;

/** How AgentCommands reaches the other API processes (CommandRelay; tests may link processes in memory). */
export interface CommandFanout {
  /** The holder side: requests of other processes go to `handler`. */
  serve(handler: CommandHandler): void;
  /** The holder side of tests (T-410). */
  serveTest(handler: TestHandler): void;
  start(): void;
  stop(): Promise<void>;
  /** Never rejects. */
  ask(request: RunNowRequest): Promise<AskOutcome>;
  /** Never rejects. */
  askTest(request: TestRelayRequest): Promise<TestAskOutcome>;
}

const Id = z.uuid();
// v 2 (T-360) carries the deadline; a request of v 1 (no deadline) is refused as invalid.
const RequestWire = z.strictObject({ v: z.literal(2), kind: z.literal('run_now'), request_id: Id, org_id: Id, agent_id: Id, check_id: Id, expires_at: z.int().min(0) });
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
  /** Wall clock, epoch ms (Date.now): the deadlines of requests are compared across processes. */
  readonly now?: () => number;
}

/** `expired`: a request at or past its deadline when it arrived; `handler_timeout`: a handler still running at the deadline. */
export type CommandDropReason =
  | 'too_large'
  | 'not_json'
  | 'invalid'
  | 'unknown_field'
  | 'wrong_route'
  | 'bad_reply_to'
  | 'expired'
  | 'late_reply'
  | 'handler_failed'
  | 'handler_timeout'
  | 'publish_failed';

class DropError extends Error {
  override readonly name = 'CommandDropError';
  constructor(readonly code: CommandDropReason) {
    super(`agent command dropped: ${code}`);
  }
}

// A test (T-410). The draft is checked again by the holder's session against the protocol (CheckTest) before anything is sent, so the
// config is only an object here; its size is bounded by the message.
const TestWire = z.strictObject({
  kind: z.string().min(1).max(32),
  config: z.record(z.string(), z.unknown()),
  env_id: Id,
  base_url: z.string().max(2048).nullable(),
  timeout_ms: z.int().refine(validTestTimeout),
});
const TestRequestWire = z.strictObject({ v: z.literal(1), kind: z.literal('check_test'), request_id: Id, org_id: Id, agent_id: Id, expires_at: z.int().min(0), test: TestWire });
const TEST_REPLY_OUTCOMES = ['answer', 'busy', 'timeout', 'invalid', 'failed'] as const;
const TestReplyWire = z
  .strictObject({ v: z.literal(1), kind: z.literal('check_test_reply'), request_id: Id, outcome: z.enum(TEST_REPLY_OUTCOMES), answer: AgentTestAnswer.nullable() })
  .refine((reply) => (reply.outcome === 'answer') === (reply.answer !== null));

function parseJson(body: Buffer, maxBytes: number): unknown {
  if (body.length > maxBytes) throw new DropError('too_large');
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new DropError('not_json');
  }
}

function checkWire<T>(schema: z.ZodType<T>, json: unknown): T {
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new DropError(parsed.error.issues.some((issue) => issue.code === 'unrecognized_keys') ? 'unknown_field' : 'invalid');
  return parsed.data;
}

/** Parses a body with a strict schema; the error code tells why it was refused (never its content). */
function parseWire<T>(schema: z.ZodType<T>, body: Buffer, maxBytes = MAX_COMMAND_BYTES): T {
  return checkWire(schema, parseJson(body, maxBytes));
}

/** A test request as the holder reads it: ids lower-cased, its reply queue checked. */
export function parseTestRequest(message: CommandMessage): { readonly request: TestRelayRequest; readonly requestId: string; readonly replyTo: string; readonly expiresAt: number } {
  if (message.fields.exchange !== COMMANDS_EXCHANGE || message.fields.routingKey !== TEST_KEY) throw new DropError('wrong_route');
  const wire = parseWire(TestRequestWire, message.content, MAX_TEST_COMMAND_BYTES);
  const replyTo = message.properties.replyTo;
  if (typeof replyTo !== 'string' || !SERVER_NAMED_QUEUE.test(replyTo)) throw new DropError('bad_reply_to');
  const { test } = wire;
  return {
    request: {
      orgId: wire.org_id.toLowerCase(),
      agentId: wire.agent_id.toLowerCase(),
      test: { kind: test.kind, config: test.config, envId: test.env_id.toLowerCase(), baseUrl: test.base_url, timeoutMs: test.timeout_ms },
    },
    requestId: wire.request_id.toLowerCase(),
    replyTo,
    expiresAt: wire.expires_at,
  };
}

export function encodeTestRequest(requestId: string, request: TestRelayRequest, expiresAt: number): Buffer {
  const { test } = request;
  return Buffer.from(
    JSON.stringify({
      v: 1,
      kind: 'check_test',
      request_id: requestId,
      org_id: request.orgId,
      agent_id: request.agentId,
      expires_at: expiresAt,
      test: { kind: test.kind, config: test.config, env_id: test.envId, base_url: test.baseUrl, timeout_ms: test.timeoutMs },
    }),
  );
}

type TestReplyOutcome = Exclude<TestAskOutcome, { readonly outcome: 'no_reply' | 'unreachable' }>;

export function encodeTestReply(requestId: string, outcome: TestReplyOutcome): Buffer {
  const answer = outcome.outcome === 'answer' ? outcome.answer : null;
  return Buffer.from(JSON.stringify({ v: 1, kind: 'check_test_reply', request_id: requestId, outcome: outcome.outcome, answer }));
}

/** A reply to a request of this process, of either kind (a test reply may be larger than a run_now reply). */
export function parseAnyReply(
  message: CommandMessage,
): { readonly kind: 'run_now'; readonly requestId: string; readonly outcome: RemoteOutcome } | { readonly kind: 'test'; readonly requestId: string; readonly outcome: TestReplyOutcome } {
  if (message.fields.exchange !== '') throw new DropError('wrong_route');
  const json = parseJson(message.content, MAX_TEST_COMMAND_BYTES);
  const kind: unknown = typeof json === 'object' && json !== null && !Array.isArray(json) ? Reflect.get(json, 'kind') : undefined;
  if (kind !== 'check_test_reply') {
    // a run_now reply keeps its own bound
    if (message.content.length > MAX_COMMAND_BYTES) throw new DropError('too_large');
    const reply = checkWire(ReplyWire, json);
    return { kind: 'run_now', requestId: reply.request_id.toLowerCase(), outcome: reply.outcome };
  }
  const wire = checkWire(TestReplyWire, json);
  const requestId = wire.request_id.toLowerCase();
  if (wire.outcome === 'answer') {
    if (wire.answer === null) throw new DropError('invalid');
    return { kind: 'test', requestId, outcome: { outcome: 'answer', answer: wire.answer } };
  }
  return { kind: 'test', requestId, outcome: { outcome: wire.outcome } };
}

/** A request of another process (or this one) as the holder reads it: ids lower-cased, its reply queue checked. */
export function parseRequest(message: CommandMessage): { readonly request: RunNowRequest; readonly requestId: string; readonly replyTo: string; readonly expiresAt: number } {
  if (message.fields.exchange !== COMMANDS_EXCHANGE || message.fields.routingKey !== RUN_NOW_KEY) throw new DropError('wrong_route');
  const wire = parseWire(RequestWire, message.content);
  const replyTo = message.properties.replyTo;
  if (typeof replyTo !== 'string' || !SERVER_NAMED_QUEUE.test(replyTo)) throw new DropError('bad_reply_to');
  return {
    request: { orgId: wire.org_id.toLowerCase(), agentId: wire.agent_id.toLowerCase(), checkId: wire.check_id.toLowerCase() },
    requestId: wire.request_id.toLowerCase(),
    replyTo,
    expiresAt: wire.expires_at,
  };
}

/** A reply to a request of this process. */
export function parseReply(message: CommandMessage): { readonly requestId: string; readonly outcome: RemoteOutcome } {
  if (message.fields.exchange !== '') throw new DropError('wrong_route');
  const wire = parseWire(ReplyWire, message.content);
  return { requestId: wire.request_id.toLowerCase(), outcome: wire.outcome };
}

/** `expiresAt`: the deadline of the request, epoch ms of the asking process. */
export function encodeRequest(requestId: string, request: RunNowRequest, expiresAt: number): Buffer {
  return Buffer.from(
    JSON.stringify({ v: 2, kind: 'run_now', request_id: requestId, org_id: request.orgId, agent_id: request.agentId, check_id: request.checkId, expires_at: expiresAt }),
  );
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
  /** The reply queue of this process (`reply_to` of its requests). */
  readonly replies: string;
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
  #testHandler: TestHandler | null = null;
  #outlet: Outlet | null = null;
  #connection: CommandConnection | null = null;
  #connecting: Promise<void> | null = null;
  #timer: NodeJS.Timeout | null = null;
  #attempt = 0;
  #started = false;
  #closed = false;
  readonly #waiting = new Map<string, Waiting>();
  /** Test requests of this process waiting for a reply (T-410), bounded by MAX_WAITING too. */
  readonly #testWaiting = new Map<string, (outcome: TestAskOutcome) => void>();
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

  /** Test requests of this process waiting for a reply (tests and diagnostics). */
  get testsWaiting(): number {
    return this.#testWaiting.size;
  }

  get connected(): boolean {
    return this.#outlet !== null;
  }

  /** The holder side; set once, before `start`. */
  serve(handler: CommandHandler): void {
    if (this.#handler !== null) throw new FoundationError('the command relay already has a handler');
    this.#handler = handler;
  }

  /** The holder side of tests; set once, before `start`. */
  serveTest(handler: TestHandler): void {
    if (this.#testHandler !== null) throw new FoundationError('the command relay already has a test handler');
    this.#testHandler = handler;
  }

  /**
   * Asks the other API processes to run a test on the agent's connection. Resolves with the first reply, `no_reply` when none came
   * within testWaitMs of the test, `unreachable` without a broker connection (or when it is lost while waiting), `busy` when this
   * process already waits for MAX_WAITING test replies, `invalid` for a request above MAX_TEST_COMMAND_BYTES (nothing is sent).
   * Never rejects.
   */
  askTest(request: TestRelayRequest): Promise<TestAskOutcome> {
    const outlet = this.#outlet;
    if (this.#closed || outlet === null) return Promise.resolve({ outcome: 'unreachable' });
    if (!validTestTimeout(request.test.timeoutMs)) return Promise.resolve({ outcome: 'invalid' });
    if (this.#testWaiting.size >= MAX_WAITING) return Promise.resolve({ outcome: 'busy' });
    const requestId = randomUUID();
    const wait = testWaitMs(request.test.timeoutMs);
    const body = encodeTestRequest(requestId, { ...request, orgId: request.orgId.toLowerCase(), agentId: request.agentId.toLowerCase() }, this.#now() + wait);
    if (body.length > MAX_TEST_COMMAND_BYTES) return Promise.resolve({ outcome: 'invalid' });
    return new Promise<TestAskOutcome>((resolve) => {
      const armed: { timer: NodeJS.Timeout | null } = { timer: null };
      const settle = (outcome: TestAskOutcome): void => {
        if (this.#testWaiting.get(requestId) !== settle) return;
        this.#testWaiting.delete(requestId);
        if (armed.timer !== null) clearTimeout(armed.timer);
        resolve(outcome);
      };
      this.#testWaiting.set(requestId, settle);
      armed.timer = setTimeout(() => settle({ outcome: 'no_reply' }), wait);
      try {
        outlet.channel.publish(COMMANDS_EXCHANGE, TEST_KEY, body, {
          contentType: 'application/json',
          persistent: false,
          expiration: String(wait),
          replyTo: outlet.replies,
          messageId: requestId,
        });
      } catch (error) {
        this.#logger.warn('agents.command_publish_failed', { reason: reason(error) });
        settle({ outcome: 'unreachable' });
        if (this.#outlet === outlet) this.#outlet = null;
        void outlet.connection.close().catch(() => undefined);
      }
    });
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
    const expiresAt = this.#now() + this.#replyTimeoutMs;
    const body = encodeRequest(requestId, { orgId: request.orgId.toLowerCase(), agentId: request.agentId.toLowerCase(), checkId: request.checkId.toLowerCase() }, expiresAt);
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
          replyTo: outlet.replies,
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
    for (const settle of [...this.#testWaiting.values()]) settle({ outcome: 'unreachable' });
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
      // The broker cancelled a consumer (its queue was deleted): the channel stays open but nothing more arrives on that queue, so the
      // connection is dropped and the reconnect declares everything again.
      const cancelled = (): void => {
        if (lost || this.#closed) return;
        this.#logger.warn('agents.command_relay_consumer_cancelled', {});
        if (outlet !== null && this.#outlet === outlet) {
          this.#outlet = null;
          this.#failWaiting();
        }
        void connection.close().catch(() => undefined);
      };
      await channel.assertExchange(COMMANDS_EXCHANGE, 'topic', { durable: true });
      // Server-named, exclusive, auto-delete: the queues live as long as this connection; a restarted process starts empty.
      const requests = await channel.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
      await channel.bindQueue(requests.queue, COMMANDS_EXCHANGE, RUN_NOW_KEY);
      await channel.bindQueue(requests.queue, COMMANDS_EXCHANGE, TEST_KEY);
      // Not bound: only replies sent to it by name. A queue and a consumer of their own, so replies never wait behind requests.
      const replies = await channel.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
      // basic.qos without `global` applies to each consumer started after it on this channel.
      await channel.prefetch(PREFETCH);
      await channel.consume(requests.queue, (message) => (message === null ? cancelled() : this.#request(channel, message)), { noAck: false });
      await channel.prefetch(REPLY_PREFETCH);
      await channel.consume(replies.queue, (message) => (message === null ? cancelled() : this.#reply(channel, message)), { noAck: false });
      if (this.#closed) throw new FoundationError('the command relay was stopped while connecting');
      if (lost) throw new FoundationError('the connection was lost while connecting');
      this.#connection = connection;
      outlet = { connection, channel, replies: replies.queue };
      this.#outlet = outlet;
      this.#logger.info('agents.command_relay_connected', {});
    } catch (error) {
      lost = true;
      if (this.#connection === connection) this.#connection = null;
      await connection.close().catch(() => undefined);
      throw error;
    }
  }

  /** A message of the request queue. */
  #request(channel: CommandChannel, message: CommandMessage): void {
    if (message.fields.routingKey === TEST_KEY) {
      this.#testRequest(channel, message);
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
    // Time left, capped by the reply timeout of this process (a forged deadline far ahead holds a slot no longer). A NaN clock fails
    // closed: the request is dropped.
    const left = Math.min(parsed.expiresAt - this.#now(), this.#replyTimeoutMs);
    if (!(left > 0)) {
      // The asking process has given up: running it now would only use the agent's cooldown for nobody.
      this.#drop('expired');
      this.#ack(channel, message);
      return;
    }
    // Acked when handled or at its deadline: PREFETCH bounds the requests this process runs at once, a hanging one only until then.
    void this.#handle(channel, parsed, left).finally(() => this.#ack(channel, message));
  }

  /** A test request of the request queue (T-410): like a run_now request, with the test handler and the bound of tests. */
  #testRequest(channel: CommandChannel, message: CommandMessage): void {
    let parsed: ReturnType<typeof parseTestRequest>;
    try {
      parsed = parseTestRequest(message);
    } catch (error) {
      this.#drop(error instanceof DropError ? error.code : 'invalid');
      this.#ack(channel, message);
      return;
    }
    // A NaN clock fails closed (dropped); a deadline further ahead than any test may wait is cut to MAX_TEST_WAIT_MS.
    const left = Math.min(parsed.expiresAt - this.#now(), MAX_TEST_WAIT_MS);
    if (!(left > 0)) {
      this.#drop('expired');
      this.#ack(channel, message);
      return;
    }
    void this.#handleTest(channel, parsed, left).finally(() => this.#ack(channel, message));
  }

  async #handleTest(channel: CommandChannel, parsed: ReturnType<typeof parseTestRequest>, left: number): Promise<void> {
    const handler = this.#testHandler;
    if (handler === null) return;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), left);
    timer.unref();
    const expired = new Promise<'expired'>((resolve) => deadline.signal.addEventListener('abort', () => resolve('expired'), { once: true }));
    const given = { up: false };
    const failed = (): TestReplyOutcome => {
      if (!given.up) this.#drop('handler_failed');
      return { outcome: 'failed' };
    };
    let run: Promise<AgentTestOutcome | TestReplyOutcome>;
    try {
      run = handler(parsed.request, deadline.signal).catch(failed);
    } catch {
      run = Promise.resolve(failed());
    }
    const outcome = await Promise.race([run, expired]);
    clearTimeout(timer);
    if (outcome === 'expired') {
      given.up = true;
      this.#drop('handler_timeout');
      return;
    }
    if (outcome.outcome === 'not_connected') return;
    const reply: TestReplyOutcome = outcome.outcome === 'answer' ? outcome : { outcome: outcome.outcome };
    try {
      channel.publish('', parsed.replyTo, encodeTestReply(parsed.requestId, reply), { contentType: 'application/json', persistent: false, expiration: String(MAX_TEST_WAIT_MS) });
    } catch {
      this.#drop('publish_failed');
    }
  }

  /** A message of the reply queue; acked at once. */
  #reply(channel: CommandChannel, message: CommandMessage): void {
    this.#ack(channel, message);
    let reply: ReturnType<typeof parseAnyReply>;
    try {
      reply = parseAnyReply(message);
    } catch (error) {
      this.#drop(error instanceof DropError ? error.code : 'invalid');
      return;
    }
    // A second holder, or a reply after the timeout: the first answer stands.
    if (reply.kind === 'test') {
      const settle = this.#testWaiting.get(reply.requestId);
      if (settle === undefined) this.#drop('late_reply');
      else settle(reply.outcome);
      return;
    }
    const entry = this.#waiting.get(reply.requestId);
    if (entry === undefined) this.#drop('late_reply');
    else entry.settle(reply.outcome);
  }

  async #handle(channel: CommandChannel, parsed: ReturnType<typeof parseRequest>, left: number): Promise<void> {
    const handler = this.#handler;
    if (handler === null) return;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), left);
    timer.unref();
    const expired = new Promise<'expired'>((resolve) => deadline.signal.addEventListener('abort', () => resolve('expired'), { once: true }));
    // The store of the holder failed: the asking process hears it at once instead of waiting for the timeout. A failure after the
    // deadline was already counted as handler_timeout, not twice.
    const given = { up: false };
    const failed = (): 'failed' => {
      if (!given.up) this.#drop('handler_failed');
      return 'failed';
    };
    let run: Promise<RemoteOutcome | 'not_connected'>;
    try {
      run = handler(parsed.request, deadline.signal).catch(failed);
    } catch {
      run = Promise.resolve(failed());
    }
    const outcome = await Promise.race([run, expired]);
    clearTimeout(timer);
    if (outcome === 'expired') {
      // The asking process has given up; whatever the handler still does is not answered (its end is not awaited). The handler got
      // the aborted signal: the connection sends nothing more for it (session.ts runNow).
      given.up = true;
      this.#drop('handler_timeout');
      return;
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
