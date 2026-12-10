// Agent results to the worker (T-215). The incident engine lives in the worker, so the API does not store an agent result itself: it
// reads it (results.ts: outcome, time, bounds), publishes it to the durable queue dozor.agent.results with a publisher confirm, and the
// session acknowledges the agent (pong) only after the broker confirmed every result received before the ping. The worker
// (apps/worker/src/jobs/agent-consumer.ts, results/agent-writer.ts) stores it once and runs the engine in the same transaction.
//
// - A confirm means the broker has the message on disk in a quorum queue; the pong still means durable storage.
// - Published through the default exchange with `mandatory`: a queue that does not exist (the worker declares it) returns the message,
//   and a returned message fails like a nacked one. A full queue (reject-publish) nacks it. Neither is ever confirmed to the agent.
// - Not connected, nacked, returned, a channel lost before the confirm, or no confirm within CONFIRM_TIMEOUT_MS: the publish fails, the
//   session closes the connection with 1011 and sends no pong; the agent sends its unacknowledged results again after reconnecting.
//   Only right after start (an API restart, when agents reconnect at once) a result waits for the first broker connect, within the
//   same CONFIRM_TIMEOUT_MS from its publish call, instead of failing `not_connected` at once (T-318); waiting results are published
//   in the order of their calls as soon as the connection is there. A waiting result that times out fails the later waiting results
//   of its agent with it (T-320): the agent sends them all again after reconnecting, so none of them is published after it fails.
//   A result the broker took but whose confirm was lost is then sent twice; the worker de-duplicates on (check, env, agent, at).
// - Memory is bounded while the broker is slow: during a connection.blocked (a memory or disk alarm of RabbitMQ)
//   a publish fails at once (`blocked`) without writing; and the bytes handed to publish and not yet confirmed (also those amqplib
//   still buffers before the socket, and those waiting for the first connect), of the whole process, are capped (MAX_IN_FLIGHT_BYTES,
//   `overloaded`). Written bytes count until the broker confirms or nacks them or the channel closes, not until the confirm timeout
//   of their session; waiting bytes until they are written or their wait fails.
// - Results of one connection are published in the order they were received, on one channel (the queue keeps that order).
// - The message names the company and the agent as authenticated at the upgrade; the worker checks them against the agent row.
// - Nothing of a result is logged; failures are logged as counts by reason, once per minute.
import { AGENT_RESULTS_QUEUE, type AgentResultMessage, agentResultId, MAX_AGENT_RESULT_BYTES } from '@dozor/contracts/agents';
import { type ChannelModel, type ConfirmChannel, connect as amqpConnect, type ConsumeMessage } from 'amqplib';
import type { Logger } from '../../app/index.ts';
import { RELAY_BACKOFF, type RelayBackoff, relayDelay, withHeartbeat } from '../ws/relay.ts';
import type { AgentParams } from './params.ts';
import { type ReadResult, readResult, type ResultMessage } from './results.ts';
import { type AgentPrincipal, payloadOf, type WriteOutcome } from './store.ts';

export { AGENT_RESULTS_QUEUE, MAX_AGENT_RESULT_BYTES };
/** A publish without a confirm this long fails: a blocked broker (memory or disk alarm) never holds a pong. */
export const CONFIRM_TIMEOUT_MS = 5_000;
/** Bytes of messages written to the broker and not confirmed yet, of the whole process, at most (a blocked broker never grows the heap). */
export const MAX_IN_FLIGHT_BYTES = 16 * 1024 * 1024;
/** Header with the number of a publish on its channel: a returned message is matched to its publish by it. */
export const PUBLISH_SEQ_HEADER = 'x-dozor-seq';

const CONNECT_TIMEOUT_MS = 10_000;
const STOP_WAIT_MS = 2_000;
const LOG_EVERY_MS = 60_000;

export class ResultsUnavailableError extends Error {
  override readonly name = 'ResultsUnavailableError';
  constructor(readonly code: 'not_connected' | 'blocked' | 'overloaded' | 'nacked' | 'returned' | 'channel_closed' | 'timeout' | 'stopped') {
    super(`agent result not confirmed: ${code}`);
  }
}

/** The message of one result: the shared wire format (contracts AgentResultMessage, v 1), which the worker reads. */
export type AgentResultWire = AgentResultMessage;

/** The message of a read result; ids lower-cased as the store wrote them. Never larger than MAX_AGENT_RESULT_BYTES. */
export function toWire(agent: AgentPrincipal, message: ResultMessage, result: ReadResult, receivedAt: number, droppedKeys: number): AgentResultWire {
  return {
    v: 1,
    org_id: agent.orgId.toLowerCase(),
    agent_id: agent.agentId.toLowerCase(),
    check_id: message.check_id.toLowerCase(),
    env_id: message.env_id.toLowerCase(),
    at: result.at,
    received_at: receivedAt,
    outcome: result.outcome,
    latency_ms: result.latencyMs,
    status: result.status,
    error: result.error,
    payload: payloadOf(message.payload, droppedKeys, result.atFromAgent),
  };
}

export function encodeWire(wire: AgentResultWire): Buffer {
  const body = Buffer.from(JSON.stringify(wire), 'utf8');
  if (body.length <= MAX_AGENT_RESULT_BYTES) return body;
  // Not reached with the bounds of payloadOf (40,000 bytes) and the error (1000 characters); a defence, never a refused result.
  const outcome = wire.payload?.['outcome'];
  return Buffer.from(JSON.stringify({ ...wire, payload: { ...(outcome === undefined ? {} : { outcome }), details_dropped: true } }), 'utf8');
}

/** The id of one run (AMQP message-id), the same for the worker (contracts agentResultId). */
export const wireId = (wire: AgentResultWire): string => agentResultId(wire);

export interface HandoffOptions {
  /** `amqp://` or `amqps://` URL (AMQP_URL). It may carry a password: it is never logged. */
  readonly url: string;
  readonly logger: Logger;
  readonly backoff?: RelayBackoff;
  readonly random?: () => number;
  readonly connect?: (url: string, socketOptions: object) => Promise<ChannelModel>;
  readonly confirmTimeoutMs?: number;
  /** Default MAX_IN_FLIGHT_BYTES. */
  readonly maxInFlightBytes?: number;
  readonly now?: () => number;
}

/** A message waiting for the first connect (publish). */
interface Waiter {
  /** The order key of its publish (the agent of the session), null without one. */
  readonly order: string | null;
  readonly send: (outlet: Outlet) => void;
  readonly fail: (code: 'not_connected' | 'stopped') => void;
}

interface Outlet {
  readonly model: ChannelModel;
  readonly channel: ConfirmChannel;
  /** Numbers of publishes the broker returned (no queue); their confirm follows the return and fails them. */
  readonly returned: Set<number>;
  seq: number;
  /** The broker blocked the connection (connection.blocked: a resource alarm); it reads nothing we write until unblocked. */
  blocked: boolean;
}

/** The class and code of an error, never its text (a URL or a credential could be in it). */
function reason(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' || typeof code === 'number' ? `${error.name}:${String(code)}` : error.name;
}

/** One reconnecting AMQP connection of this process with a confirm channel, for agent results only. */
export class ResultHandoff {
  readonly #o: HandoffOptions;
  #outlet: Outlet | null = null;
  #connecting: Promise<void> | null = null;
  #timer: NodeJS.Timeout | null = null;
  #attempt = 0;
  #started = false;
  #closed = false;
  readonly #failures = new Map<string, number>();
  #lastLog = 0;
  /** Bytes handed to publish (written, or waiting for the first connect) and not confirmed, nacked or failed yet. */
  #inFlightBytes = 0;
  /** The connection has been made once since start: from then on a publish never waits for one. */
  #everConnected = false;
  /** Messages waiting for the first connect, in the order of their publish calls (a Set keeps insertion order). */
  readonly #waiting = new Set<Waiter>();

  constructor(options: HandoffOptions) {
    this.#o = options;
  }

  get connected(): boolean {
    return this.#outlet !== null;
  }

  /** Bytes handed to publish and not settled yet, also those waiting for the first connect (tests, metrics). */
  get inFlightBytes(): number {
    return this.#inFlightBytes;
  }

  /** Connects in the background (never blocks the start of the API) and reconnects with backoff until `stop`. */
  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.#tryConnect();
  }

  /** Ends the connection; publishes still waiting for a confirm or for the first connect fail (their sessions send no pong). */
  async stop(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    const waiting = [...this.#waiting];
    this.#waiting.clear();
    for (const waiter of waiting) waiter.fail('stopped');
    if (this.#connecting !== null) {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_WAIT_MS);
      });
      await Promise.race([this.#connecting.catch(() => undefined), deadline]);
      clearTimeout(timer);
    }
    const outlet = this.#outlet;
    this.#outlet = null;
    this.#flushLog(true);
    if (outlet !== null) await outlet.model.close().catch(() => undefined);
  }

  /**
   * Publishes one message; resolves when the broker confirmed it, rejects with ResultsUnavailableError otherwise (never with anything
   * else, and always within the confirm timeout of the call). Until the first connect after `start` (an API restart: agents reconnect
   * at once, the broker connection is still being made) a message waits for it, within the same timeout, and is published in the
   * order of the calls as soon as the connection is there; it fails `not_connected` when the timeout passes first. After the first
   * connect a lost connection fails a publish at once.
   *
   * `order`: messages with the same key are never published out of order (T-320). When a waiting one fails its timeout, those
   * waiting after it with the same key fail with it (`not_connected`): its session closes on the failure and the agent sends them
   * again after it, so publishing them later would put the queue in the order r2, r1, r2. Without a key a waiter fails alone.
   */
  publish(body: Buffer, messageId: string, order: string | null = null): Promise<void> {
    const outlet = this.#outlet;
    if (this.#closed) return Promise.reject(this.#failed('stopped'));
    const firstConnect = outlet === null && this.#started && !this.#everConnected;
    if (outlet === null && !firstConnect) return Promise.reject(this.#failed('not_connected'));
    if (outlet?.blocked === true) return Promise.reject(this.#failed('blocked'));
    if (this.#inFlightBytes + body.length > (this.#o.maxInFlightBytes ?? MAX_IN_FLIGHT_BYTES)) return Promise.reject(this.#failed('overloaded'));
    return new Promise<void>((resolve, reject) => {
      let done = false;
      /** Where and with which number it was written; null while it waits for the first connect. */
      let sent: { readonly outlet: Outlet; readonly seq: number } | null = null;
      const finish = (code: ResultsUnavailableError['code'] | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (sent !== null) sent.outlet.returned.delete(sent.seq);
        if (code === null) resolve();
        else reject(this.#failed(code));
      };
      // Counted from the call until amqplib settles it (confirm, nack, or the channel closing), whatever the session's timeout did;
      // a message that waits for the first connect counts too, and is released when it fails before it was written.
      let counted = true;
      this.#inFlightBytes += body.length;
      const release = (): void => {
        if (!counted) return;
        counted = false;
        this.#inFlightBytes -= body.length;
      };
      const waiter: Waiter = {
        order,
        send: (target) => this.#write(target, body, messageId, release, finish, (at) => (sent = at)),
        fail: (code) => {
          release();
          finish(code);
        },
      };
      const timer = setTimeout(() => {
        if (sent !== null) {
          finish('timeout');
          return;
        }
        this.#timedOut(waiter);
      }, this.#o.confirmTimeoutMs ?? CONFIRM_TIMEOUT_MS);
      timer.unref();
      if (outlet === null) this.#waiting.add(waiter);
      else waiter.send(outlet);
    });
  }

  /**
   * A waiter whose wait for the first connect timed out fails `not_connected`, and with it every waiter queued after it with the same
   * order key, in their order (T-320): none of them may be written after the one that failed.
   */
  #timedOut(waiter: Waiter): void {
    const failing: Waiter[] = [];
    let after = false;
    for (const other of this.#waiting) {
      if (other === waiter) after = true;
      if (other === waiter || (after && waiter.order !== null && other.order === waiter.order)) failing.push(other);
    }
    // Not waiting any more (written or failed clears its timer, so not reached): it still fails, its promise never stays unsettled.
    if (!after) {
      waiter.fail('not_connected');
      return;
    }
    for (const other of failing) this.#waiting.delete(other);
    for (const other of failing) other.fail('not_connected');
  }

  /** Writes one message on the channel of `outlet`; `finish` settles the publish, `release` its bytes. */
  #write(
    outlet: Outlet,
    body: Buffer,
    messageId: string,
    release: () => void,
    finish: (code: ResultsUnavailableError['code'] | null) => void,
    written: (at: { readonly outlet: Outlet; readonly seq: number }) => void,
  ): void {
    if (outlet.blocked) {
      release();
      finish('blocked');
      return;
    }
    outlet.seq += 1;
    const seq = outlet.seq;
    written({ outlet, seq });
    try {
      // A full socket buffer (publish returns false) does not refuse the next publishes: a burst after a restart passes amqplib's
      // 1024 frames in one tick on a healthy broker, and every buffered byte already counts toward MAX_IN_FLIGHT_BYTES.
      outlet.channel.publish(
        '',
        AGENT_RESULTS_QUEUE,
        body,
        {
          persistent: true,
          mandatory: true,
          contentType: 'application/json',
          messageId,
          timestamp: Math.floor(this.#now() / 1000),
          headers: { [PUBLISH_SEQ_HEADER]: seq },
        },
        (error: unknown) => {
          release();
          // amqplib: 'message nacked' for a nack, 'channel closed' for a channel lost before the confirm.
          if (error !== null && error !== undefined) finish(error instanceof Error && error.message === 'message nacked' ? 'nacked' : 'channel_closed');
          else finish(outlet.returned.has(seq) ? 'returned' : null);
        },
      );
    } catch (error) {
      // amqplib throws IllegalOperationError on a closed or closing channel: the reconnect follows.
      release();
      finish('channel_closed');
      this.#lost(outlet, error);
    }
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  #failed(code: ResultsUnavailableError['code']): ResultsUnavailableError {
    this.#failures.set(code, (this.#failures.get(code) ?? 0) + 1);
    this.#flushLog(false);
    return new ResultsUnavailableError(code);
  }

  #flushLog(force: boolean): void {
    const now = this.#now();
    if (this.#failures.size === 0 || (!force && now - this.#lastLog < LOG_EVERY_MS)) return;
    this.#lastLog = now;
    this.#o.logger.warn('agents.results_not_confirmed', Object.fromEntries(this.#failures));
    this.#failures.clear();
  }

  #lost(outlet: Outlet, error: unknown): void {
    if (this.#outlet !== outlet) return;
    this.#outlet = null;
    this.#o.logger.warn('agents.results_channel_lost', { reason: reason(error) });
    void outlet.model.close().catch(() => undefined);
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
        this.#o.logger.warn('agents.results_connect_failed', { attempt: this.#attempt + 1, reason: reason(error) });
        this.#schedule();
      },
    );
  }

  #schedule(): void {
    if (this.#closed || this.#timer !== null) return;
    this.#attempt += 1;
    const delay = relayDelay(this.#attempt, this.#o.backoff ?? RELAY_BACKOFF, this.#o.random ?? Math.random);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#tryConnect();
    }, delay);
    this.#timer.unref();
  }

  async #connectOnce(): Promise<void> {
    const connect = this.#o.connect ?? ((url: string, socketOptions: object) => amqpConnect(url, socketOptions));
    const model = await connect(withHeartbeat(this.#o.url), {
      timeout: CONNECT_TIMEOUT_MS,
      clientProperties: { connection_name: 'dozor-api-agent-results' },
    });
    let outlet: Outlet | null = null;
    let blocked = false;
    // A resource alarm of the broker (memory, disk): it stops reading this connection; publishes fail at once until it is lifted.
    model.on('blocked', () => {
      blocked = true;
      if (outlet !== null) outlet.blocked = true;
      this.#o.logger.warn('agents.results_blocked', {});
    });
    model.on('unblocked', () => {
      blocked = false;
      if (outlet !== null) outlet.blocked = false;
      this.#o.logger.info('agents.results_unblocked', {});
    });
    model.on('error', (error: Error) => {
      this.#o.logger.warn('agents.results_connection_error', { reason: reason(error) });
    });
    model.on('close', () => {
      if (outlet !== null && this.#outlet === outlet) this.#outlet = null;
      if (!this.#closed) {
        this.#o.logger.warn('agents.results_connection_lost', {});
        this.#schedule();
      }
    });
    try {
      const channel = await model.createConfirmChannel();
      const returned = new Set<number>();
      channel.on('error', (error: Error) => {
        this.#o.logger.warn('agents.results_channel_error', { reason: reason(error) });
      });
      // A lost channel on a live connection: the connection is closed, the reconnect brings both back.
      channel.on('close', () => {
        if (!this.#closed) void model.close().catch(() => undefined);
      });
      // The broker returns a mandatory message it could not route (no queue) before it confirms it.
      channel.on('return', (message: ConsumeMessage) => {
        const seq: unknown = message.properties.headers?.[PUBLISH_SEQ_HEADER];
        if (typeof seq === 'number') returned.add(seq);
      });
      if (this.#closed) throw new ResultsUnavailableError('stopped');
      outlet = { model, channel, returned, seq: 0, blocked };
      this.#outlet = outlet;
      this.#everConnected = true;
      this.#o.logger.info('agents.results_connected', {});
      // What waited for the first connect is written now, in order, before any later publish can be.
      const waiting = [...this.#waiting];
      this.#waiting.clear();
      for (const waiter of waiting) waiter.send(outlet);
    } catch (error) {
      await model.close().catch(() => undefined);
      throw error;
    }
  }
}

/** What the session hands a result to. `queued`: the result is with the broker once `confirmed` resolves. */
export type Submitted =
  | { readonly outcome: WriteOutcome; readonly confirmed?: undefined }
  | { readonly outcome: 'queued'; readonly confirmed: Promise<void>; readonly bytes: number };

export interface ResultSink {
  submit(agent: AgentPrincipal, message: ResultMessage, receivedAt: number, droppedKeys: number): Promise<Submitted>;
}

/** The sink of a process with a broker: read here, published for the worker. */
export class BrokerResultSink implements ResultSink {
  constructor(
    private readonly handoff: Pick<ResultHandoff, 'publish'>,
    private readonly params: AgentParams,
  ) {}

  submit(agent: AgentPrincipal, message: ResultMessage, receivedAt: number, droppedKeys: number): Promise<Submitted> {
    const reading = readResult(message, receivedAt, { maxSkewMs: this.params.maxSkewMs, maxAgeMs: this.params.maxResultAgeMs });
    if (!reading.ok) return Promise.resolve({ outcome: reading.reason });
    const wire = toWire(agent, message, reading.result, receivedAt, droppedKeys);
    const body = encodeWire(wire);
    // Ordered by the agent (one connection per agent, a replaced one is closed): a waiter that fails takes the later ones with it.
    const confirmed = this.handoff.publish(body, wireId(wire), `${wire.org_id}/${wire.agent_id}`);
    // Marked as handled at once: the session takes the failure (no pong, 1011) when it tracks the promise.
    confirmed.catch(() => undefined);
    return Promise.resolve({ outcome: 'queued', confirmed, bytes: body.length });
  }
}

/**
 * The results of this process: the handoff and its sink, or neither (no broker). Started with the application, stopped in
 * onApplicationShutdown, which Nest runs after the HTTP server and the gateway closed: no session publishes any more by then.
 */
export class AgentResults {
  readonly sink: ResultSink | null;

  constructor(
    readonly handoff: ResultHandoff | null,
    params: AgentParams,
  ) {
    this.sink = handoff === null ? null : new BrokerResultSink(handoff, params);
  }

  onModuleInit(): void {
    this.handoff?.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.handoff?.stop();
  }
}
