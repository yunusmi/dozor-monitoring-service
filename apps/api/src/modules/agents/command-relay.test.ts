// The command relay (T-253) over an in-memory stand-in of RabbitMQ: the topic exchange COMMANDS_EXCHANGE (queues bound with
// RUN_NOW_KEY), server-named queues that live with their connection, the default exchange that routes by queue name, and consumers
// with manual acks and a prefetch of their own (basic.qos per consumer, as RabbitMQ does for `global: false`). Several relays on one
// broker are several API processes.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../app/logger.ts';
import {
  type CommandChannel,
  type CommandConnection,
  type CommandHandler,
  type CommandMessage,
  COMMANDS_EXCHANGE,
  CommandRelay,
  encodeReply,
  encodeRequest,
  encodeTestReply,
  encodeTestRequest,
  MAX_COMMAND_BYTES,
  MAX_TEST_COMMAND_BYTES,
  MAX_TEST_WAIT_MS,
  MAX_WAITING,
  PREFETCH,
  REPLY_PREFETCH,
  parseAnyReply,
  parseReply,
  parseRequest,
  parseTestRequest,
  RUN_NOW_KEY,
  TEST_KEY,
} from './command-relay.ts';
import { AGENT_TEST_WAIT_GRACE_MS, type AgentTestOutcome, type AgentTestRequest } from './check-test.ts';
import { AgentCommands } from './commands.ts';
import { AgentRegistry, type LiveConnection, type RunNowOutcome } from './registry.ts';

interface Delivery {
  readonly exchange: string;
  readonly routingKey: string;
  readonly content: Buffer;
  readonly replyTo: unknown;
}

interface Consumer {
  readonly channel: FakeChannel;
  readonly onMessage: (message: CommandMessage | null) => void;
  /** 0: unlimited. */
  readonly prefetch: number;
  unacked: number;
}

class FakeQueue {
  readonly buffer: Delivery[] = [];
  consumer: Consumer | null = null;
  constructor(
    readonly name: string,
    readonly owner: FakeConnection,
  ) {}
}

class FakeChannel extends EventEmitter implements CommandChannel {
  readonly queues: string[] = [];
  closed = false;
  acked = 0;
  failPublish = false;
  #prefetch = 0;
  readonly #from = new WeakMap<CommandMessage, FakeQueue>();
  constructor(
    private readonly broker: FakeBroker,
    private readonly connection: FakeConnection,
  ) {
    super();
  }
  assertExchange(): Promise<unknown> {
    return Promise.resolve({});
  }
  assertQueue(): Promise<{ queue: string }> {
    const queue = this.broker.declare(this.connection);
    this.queues.push(queue.name);
    return Promise.resolve({ queue: queue.name });
  }
  bindQueue(queue: string, exchange: string, pattern: string): Promise<unknown> {
    this.broker.bindings.push({ queue, exchange, pattern });
    return Promise.resolve({});
  }
  /** Applies to the consumers started after it on this channel. */
  prefetch(count: number): Promise<unknown> {
    this.#prefetch = count;
    return Promise.resolve({});
  }
  consume(queue: string, onMessage: (message: CommandMessage | null) => void): Promise<unknown> {
    const target = this.broker.queues.get(queue);
    if (target === undefined) return Promise.reject(new Error('NOT_FOUND'));
    target.consumer = { channel: this, onMessage, prefetch: this.#prefetch, unacked: 0 };
    this.broker.channels.add(this);
    this.broker.pump(target);
    return Promise.resolve({});
  }
  publish(exchange: string, routingKey: string, content: Buffer, options: { replyTo?: string }): boolean {
    if (this.closed || this.failPublish) throw Object.assign(new Error('Channel closed'), { name: 'IllegalOperationError' });
    this.broker.route({ exchange, routingKey, content: Buffer.from(content), replyTo: options.replyTo });
    return true;
  }
  ack(message: CommandMessage): void {
    if (this.closed) throw new Error('Channel closed');
    const queue = this.#from.get(message);
    if (queue === undefined) throw new Error('PRECONDITION_FAILED - unknown delivery tag');
    this.#from.delete(message);
    this.acked += 1;
    if (queue.consumer !== null && queue.consumer.channel === this) {
      queue.consumer.unacked -= 1;
      this.broker.pump(queue);
    }
  }
  track(message: CommandMessage, queue: FakeQueue): void {
    this.#from.set(message, queue);
  }
  shut(): void {
    if (this.closed) return;
    this.closed = true;
    this.broker.channels.delete(this);
    this.emit('close');
  }
}

class FakeConnection extends EventEmitter implements CommandConnection {
  readonly channels: FakeChannel[] = [];
  closed = false;
  constructor(private readonly broker: FakeBroker) {
    super();
  }
  createChannel(): Promise<FakeChannel> {
    const channel = new FakeChannel(this.broker, this);
    this.channels.push(channel);
    return Promise.resolve(channel);
  }
  close(): Promise<void> {
    this.drop();
    return Promise.resolve();
  }
  drop(): void {
    if (this.closed) return;
    this.closed = true;
    for (const channel of this.channels) channel.shut();
    // Exclusive queues go with their connection.
    for (const [name, queue] of this.broker.queues) if (queue.owner === this) this.broker.queues.delete(name);
    this.broker.connections.delete(this);
    this.emit('close');
  }
}

class FakeBroker {
  readonly channels = new Set<FakeChannel>();
  readonly connections = new Set<FakeConnection>();
  readonly queues = new Map<string, FakeQueue>();
  readonly bindings: { queue: string; exchange: string; pattern: string }[] = [];
  readonly routed: Delivery[] = [];
  up = true;
  #names = 0;
  readonly connect = (): Promise<CommandConnection> => {
    if (!this.up) return Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    const connection = new FakeConnection(this);
    this.connections.add(connection);
    return Promise.resolve(connection);
  };
  declare(owner: FakeConnection): FakeQueue {
    this.#names += 1;
    const queue = new FakeQueue(`amq.gen-q${String(this.#names)}`, owner);
    this.queues.set(queue.name, queue);
    return queue;
  }
  route(delivery: Delivery): void {
    this.routed.push(delivery);
    for (const queue of this.queues.values()) {
      const byDefault = delivery.exchange === '' && delivery.routingKey === queue.name;
      const bound = delivery.exchange !== '' && this.bindings.some((b) => b.queue === queue.name && b.exchange === delivery.exchange && b.pattern === delivery.routingKey);
      if (byDefault || bound) this.put(queue.name, delivery);
    }
  }
  /** A message straight into one queue (a forgery, a bug, or a message the test builds). */
  put(queue: string, delivery: Delivery): void {
    const target = this.queues.get(queue);
    if (target === undefined) throw new Error(`no queue ${queue}`);
    target.buffer.push(delivery);
    this.pump(target);
  }
  /** Hands messages to the consumer of the queue while its prefetch allows. */
  pump(queue: FakeQueue): void {
    const consumer = queue.consumer;
    while (consumer !== null && queue.buffer.length > 0 && (consumer.prefetch === 0 || consumer.unacked < consumer.prefetch)) {
      const delivery = queue.buffer.shift();
      if (delivery === undefined) break;
      consumer.unacked += 1;
      const message: CommandMessage = { content: delivery.content, fields: { exchange: delivery.exchange, routingKey: delivery.routingKey }, properties: { replyTo: delivery.replyTo } };
      consumer.channel.track(message, queue);
      setImmediate(() => {
        if (consumer.channel.closed || queue.consumer !== consumer) return;
        consumer.onMessage(message);
      });
    }
  }
  /** The broker cancels the consumer of the queue (basic.cancel: the queue was deleted, a node went down): the callback gets null. */
  cancel(queue: string): void {
    const target = this.queues.get(queue);
    const consumer = target?.consumer ?? null;
    if (target === undefined || consumer === null) return;
    target.consumer = null;
    consumer.onMessage(null);
  }
  /** The queue of the n-th connected process that is bound to the exchange (its requests). */
  requestQueue(index: number): string {
    const owner = [...this.connections][index];
    const queue = [...this.queues.values()].find((q) => q.owner === owner && this.bindings.some((b) => b.queue === q.name && b.exchange === COMMANDS_EXCHANGE));
    if (queue === undefined) throw new Error(`no request queue of process ${String(index)}`);
    return queue.name;
  }
  /** Every queue of the n-th connected process. */
  queuesOf(index: number): string[] {
    const owner = [...this.connections][index];
    return [...this.queues.values()].filter((q) => q.owner === owner).map((q) => q.name);
  }
  down(): void {
    this.up = false;
    for (const connection of [...this.connections]) connection.drop();
  }
}

const logger = createLogger(() => undefined);
const relays: CommandRelay[] = [];
afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.stop();
});

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function relayOn(broker: FakeBroker, handler: CommandHandler | null, replyTimeoutMs = 300, now?: () => number): Promise<CommandRelay> {
  const relay = new CommandRelay({ url: 'amqp://broker', connect: broker.connect, replyTimeoutMs, backoff: { initialMs: 5, maxMs: 20, factor: 2 }, ...(now === undefined ? {} : { now }) }, logger);
  if (handler !== null) relay.serve(handler);
  relays.push(relay);
  relay.start();
  await until(() => relay.connected);
  return relay;
}

const ORG = randomUUID();
const AGENT = randomUUID();
const CHECK = randomUUID();
const request = { orgId: ORG, agentId: AGENT, checkId: CHECK };
const ENV = randomUUID();
const TEST_ANSWER = { ok: false, status: 503, latency_ms: 12, phases: { dns: 1, tcp: 2, tls: 3, ttfb: 4 }, body_preview: 'down', assertions: [{ name: 'status', ok: false }], error: 'status 503' };
/** A test of 50 ms: the asking process waits 50 + AGENT_TEST_WAIT_GRACE_MS. */
const TEST: AgentTestRequest = { kind: 'postgres', config: { host: 'db.internal', port: 5432, db: 'app', user: 'u', password: { secret: 'pg' }, ssl: true, reject_unauthorized: true }, envId: ENV, baseUrl: null, timeoutMs: 50 };
const testRequest = { orgId: ORG, agentId: AGENT, test: TEST };
const silent: CommandHandler = () => Promise.resolve('not_connected');
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
/** A request as another process would publish it, due `inMs` from now. */
const requestTo = (queue: string, inMs: number, body?: Buffer): Delivery => ({
  exchange: COMMANDS_EXCHANGE,
  routingKey: RUN_NOW_KEY,
  content: body ?? encodeRequest(randomUUID(), request, Date.now() + inMs),
  replyTo: queue,
});

describe('asking the other processes', () => {
  it('the process holding the agent runs it and its answer comes back; the others stay silent', async () => {
    const broker = new FakeBroker();
    const seen: unknown[] = [];
    const asking = await relayOn(broker, silent);
    await relayOn(broker, silent);
    await relayOn(broker, (r) => {
      seen.push(r);
      return Promise.resolve('sent');
    });
    expect(await asking.ask({ orgId: ORG.toUpperCase(), agentId: AGENT.toUpperCase(), checkId: CHECK.toUpperCase() })).toBe('sent');
    // Ids are lower-cased on the wire and by the holder.
    expect(seen).toEqual([request]);
    expect(asking.waiting).toBe(0);
    // One request and exactly one reply (only the holder answered), the reply through the default exchange to the asking queue.
    const replies = broker.routed.filter((d) => d.exchange === '');
    expect(replies).toHaveLength(1);
    expect(replies[0]?.routingKey).toMatch(/^amq\.gen-/);
  });

  it('every outcome of the holder reaches the asking process as it is', async () => {
    for (const outcome of ['not_assigned', 'sync_too_large', 'busy', 'rate_limited'] as const) {
      const broker = new FakeBroker();
      const asking = await relayOn(broker, silent);
      await relayOn(broker, () => Promise.resolve(outcome));
      expect(await asking.ask(request)).toBe(outcome);
    }
  });

  it('nobody holds the agent: not_connected after the reply timeout, nothing waits any more', async () => {
    const broker = new FakeBroker();
    const asking = await relayOn(broker, silent, 60);
    await relayOn(broker, silent, 60);
    const started = Date.now();
    expect(await asking.ask(request)).toBe('not_connected');
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(asking.waiting).toBe(0);
  });

  it('a failing store of the holder is answered `failed` at once, not left to the timeout', async () => {
    const broker = new FakeBroker();
    const asking = await relayOn(broker, silent, 5_000);
    const holder = await relayOn(broker, () => Promise.reject(new Error('database down')), 5_000);
    const started = Date.now();
    expect(await asking.ask(request)).toBe('failed');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(holder.dropped('handler_failed')).toBe(1);
  });

  it('a handler that throws at once is `failed` too', async () => {
    const broker = new FakeBroker();
    const asking = await relayOn(broker, silent, 5_000);
    const holder = await relayOn(
      broker,
      () => {
        throw new Error('bug');
      },
      5_000,
    );
    expect(await asking.ask(request)).toBe('failed');
    expect(holder.dropped('handler_failed')).toBe(1);
  });

  it('the first reply wins; a second holder is counted as a late reply', async () => {
    const broker = new FakeBroker();
    const asking = await relayOn(broker, silent);
    await relayOn(broker, () => Promise.resolve('sent'));
    await relayOn(broker, () => new Promise((resolve) => setTimeout(() => resolve('busy'), 20)));
    expect(await asking.ask(request)).toBe('sent');
    await until(() => asking.dropped('late_reply') === 1);
  });

  it('the asking process handles its own request too (the agent may have connected to it meanwhile)', async () => {
    const broker = new FakeBroker();
    const asking = await relayOn(broker, () => Promise.resolve('sent'));
    expect(await asking.ask(request)).toBe('sent');
  });

  it('a handled request is acknowledged after its handler ended (prefetch bounds the work)', async () => {
    const broker = new FakeBroker();
    let release: (value: 'sent') => void = () => undefined;
    let started = false;
    const asking = await relayOn(broker, silent);
    await relayOn(broker, () => {
      started = true;
      return new Promise((resolve) => (release = resolve));
    });
    const [, holderChannel] = [...broker.channels];
    const asked = asking.ask(request);
    await until(() => started);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(holderChannel?.acked).toBe(0);
    release('sent');
    expect(await asked).toBe('sent');
    await until(() => holderChannel?.acked === 1);
  });
});

describe('T-360: hanging requests, deadlines, cancelled consumers', () => {
  it('replies to this process are delivered while PREFETCH requests of others hang in its handler', async () => {
    const broker = new FakeBroker();
    const other = randomUUID();
    // Process A hangs on every request of the agent `other` (a store that never answers); the agent asked for is held by C.
    const a = await relayOn(broker, (r) => (r.agentId === other ? never() : Promise.resolve('not_connected')), 5_000);
    const b = await relayOn(broker, silent, 5_000);
    await relayOn(broker, (r) => Promise.resolve(r.agentId === AGENT ? 'sent' : 'not_connected'), 5_000);
    const hanging = Array.from({ length: PREFETCH }, () => b.ask({ orgId: ORG, agentId: other, checkId: CHECK }));
    // Every request slot of A is taken by a request that does not end.
    await until(() => broker.routed.filter((d) => d.exchange === COMMANDS_EXCHANGE).length === PREFETCH);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const started = Date.now();
    expect(await a.ask(request)).toBe('sent');
    expect(Date.now() - started).toBeLessThan(2_000);
    await a.stop();
    await b.stop();
    expect(new Set(await Promise.all(hanging))).toEqual(new Set(['unreachable']));
  });

  it('a handler still running at the deadline of its request is given up: acked, nothing answered, the next request is handled', async () => {
    const broker = new FakeBroker();
    const HANG = randomUUID();
    const quick = await relayOn(broker, silent, 100);
    const patient = await relayOn(broker, silent, 2_000);
    const holder = await relayOn(broker, (r) => (r.checkId === HANG ? never() : Promise.resolve('sent')), 2_000);
    const hanging = Array.from({ length: PREFETCH }, () => quick.ask({ orgId: ORG, agentId: AGENT, checkId: HANG }));
    await until(() => broker.routed.filter((d) => d.exchange === COMMANDS_EXCHANGE).length === PREFETCH);
    // Asked while the holder is full: handled once the hanging requests passed their deadline (100 ms), long before its own (2 s).
    const started = Date.now();
    expect(await patient.ask(request)).toBe('sent');
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(new Set(await Promise.all(hanging))).toEqual(new Set(['not_connected']));
    // The first freed slot already let the request in; under load the other deadlines may fire a little later.
    await until(() => holder.dropped('handler_timeout') === PREFETCH);
    // Only the request in time was answered.
    expect(broker.routed.filter((d) => d.exchange === '')).toHaveLength(1);
  });

  it('the request consumer takes at most PREFETCH at once and the reply consumer REPLY_PREFETCH (order of basic.qos and consume)', async () => {
    const broker = new FakeBroker();
    let started = 0;
    await relayOn(
      broker,
      () => {
        started += 1;
        return never();
      },
      2_000,
    );
    const requests = broker.requestQueue(0);
    const replies = broker.queuesOf(0).find((q) => q !== requests) ?? '';
    expect(broker.queues.get(requests)?.consumer?.prefetch).toBe(PREFETCH);
    expect(broker.queues.get(replies)?.consumer?.prefetch).toBe(REPLY_PREFETCH);
    for (let i = 0; i < PREFETCH + 5; i += 1) broker.put(requests, requestTo('amq.gen-x1', 1_000));
    await until(() => started === PREFETCH);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(started).toBe(PREFETCH);
  });

  it('a handler that fails after its deadline is counted once, as handler_timeout, not also as handler_failed', async () => {
    const broker = new FakeBroker();
    let failedLate = false;
    const holder = await relayOn(
      broker,
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => {
            failedLate = true;
            reject(new Error('database down'));
          }, 120),
        ),
      50,
    );
    broker.put(broker.requestQueue(0), requestTo('amq.gen-x1', 1_000));
    await until(() => holder.dropped('handler_timeout') === 1);
    await until(() => failedLate);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(holder.dropped('handler_failed')).toBe(0);
    expect(broker.routed).toEqual([]);
  });

  it('a deadline far in the future is cut to the reply timeout of the holder', async () => {
    const broker = new FakeBroker();
    const holder = await relayOn(broker, () => never(), 100);
    broker.put(broker.requestQueue(0), requestTo('amq.gen-x1', 3_600_000));
    await until(() => holder.dropped('handler_timeout') === 1, 1_000);
    expect(broker.routed).toEqual([]);
  });

  it('a request past its deadline is dropped as expired before the handler runs, and acked; exactly at the deadline too', async () => {
    const broker = new FakeBroker();
    const clock = { now: 1_000_000_000 };
    const calls: unknown[] = [];
    const holder = await relayOn(
      broker,
      (r) => {
        calls.push(r);
        return Promise.resolve('sent');
      },
      300,
      () => clock.now,
    );
    const queue = broker.requestQueue(0);
    const [channel] = [...broker.channels];
    broker.put(queue, requestTo('amq.gen-x1', 0, encodeRequest(randomUUID(), request, clock.now - 1)));
    broker.put(queue, requestTo('amq.gen-x1', 0, encodeRequest(randomUUID(), request, clock.now)));
    await until(() => holder.dropped('expired') === 2);
    expect(calls).toEqual([]);
    expect(broker.routed).toEqual([]);
    await until(() => channel?.acked === 2);
    // One millisecond left: it runs.
    broker.put(queue, requestTo('amq.gen-x1', 0, encodeRequest(randomUUID(), request, clock.now + 1)));
    await until(() => calls.length === 1);
  });

  it('the asking process puts its deadline (its clock + the reply timeout) into the request', async () => {
    const broker = new FakeBroker();
    const asking = await relayOn(broker, null, 300, () => 5_000_000);
    void asking.ask(request);
    await until(() => broker.routed.length === 1);
    const [sent] = broker.routed;
    const body: unknown = JSON.parse(sent?.content.toString('utf8') ?? 'null');
    expect(body).toMatchObject({ v: 2, kind: 'run_now', expires_at: 5_000_300 });
  });

  for (const which of ['request', 'reply'] as const) {
    it(`a ${which} consumer cancelled by the broker drops the connection: waiting asks end unreachable, the relay reconnects`, async () => {
      const broker = new FakeBroker();
      const asking = await relayOn(broker, silent, 5_000);
      const pending = asking.ask(request);
      await until(() => broker.routed.length === 1);
      const [first] = broker.connections;
      const queues = broker.queuesOf(0);
      const requests = broker.requestQueue(0);
      const target = which === 'request' ? requests : (queues.find((q) => q !== requests) ?? requests);
      broker.cancel(target);
      expect(await pending).toBe('unreachable');
      await until(() => first?.closed === true);
      await until(() => asking.connected && [...broker.connections].length === 1 && [...broker.connections][0] !== first);
      // The new connection works both ways.
      await relayOn(broker, () => Promise.resolve('sent'));
      expect(await asking.ask(request)).toBe('sent');
    });
  }
});

describe('without a broker', () => {
  it('before the first connect, and while the broker is away: unreachable at once', async () => {
    const broker = new FakeBroker();
    broker.up = false;
    const relay = new CommandRelay({ url: 'amqp://broker', connect: broker.connect, replyTimeoutMs: 5_000, backoff: { initialMs: 5, maxMs: 10, factor: 2 } }, logger);
    relays.push(relay);
    expect(await relay.ask(request)).toBe('unreachable');
    relay.start();
    expect(await relay.ask(request)).toBe('unreachable');
    broker.up = true;
    await until(() => relay.connected);
    await relayOn(broker, () => Promise.resolve('sent'));
    expect(await relay.ask(request)).toBe('sent');
  });

  it('a connection lost while waiting ends the waiting requests as unreachable, and the relay reconnects', async () => {
    const broker = new FakeBroker();
    const asking = await relayOn(broker, silent, 5_000);
    const pending = asking.ask(request);
    await until(() => broker.routed.length === 1);
    broker.down();
    expect(await pending).toBe('unreachable');
    expect(asking.waiting).toBe(0);
    broker.up = true;
    await until(() => asking.connected);
  });

  it('a publish that throws is unreachable and drops the connection (the reconnect brings it back)', async () => {
    const broker = new FakeBroker();
    const asking = await relayOn(broker, silent, 5_000);
    for (const channel of broker.channels) channel.failPublish = true;
    expect(await asking.ask(request)).toBe('unreachable');
    expect(asking.waiting).toBe(0);
    await until(() => asking.connected && [...broker.channels].every((c) => !c.failPublish));
  });

  it('stop ends every waiting request as unreachable; later asks are unreachable', async () => {
    const broker = new FakeBroker();
    const asking = await relayOn(broker, silent, 5_000);
    const pending = asking.ask(request);
    await asking.stop();
    expect(await pending).toBe('unreachable');
    expect(await asking.ask(request)).toBe('unreachable');
    expect(broker.connections.size).toBe(0);
  });

  it('at most MAX_WAITING requests wait; one more is busy at once', async () => {
    const broker = new FakeBroker();
    const asking = await relayOn(broker, silent, 5_000);
    const pending = Array.from({ length: MAX_WAITING }, () => asking.ask(request));
    expect(asking.waiting).toBe(MAX_WAITING);
    expect(await asking.ask(request)).toBe('busy');
    await asking.stop();
    expect(new Set(await Promise.all(pending))).toEqual(new Set(['unreachable']));
  });
});

describe('nothing from the broker is trusted', () => {
  const requestId = randomUUID();
  const expiresAt = 4_000_000_000_000;
  const wire = (fields: Record<string, unknown>): Buffer =>
    Buffer.from(JSON.stringify({ v: 2, kind: 'run_now', request_id: requestId, org_id: ORG, agent_id: AGENT, check_id: CHECK, expires_at: expiresAt, ...fields }));
  const valid = { exchange: COMMANDS_EXCHANGE, routingKey: RUN_NOW_KEY, content: encodeRequest(requestId, request, expiresAt), replyTo: 'amq.gen-x1' };

  it('parses a valid request and reply, ids lower-cased', () => {
    const upper = encodeRequest(requestId.toUpperCase(), { orgId: ORG.toUpperCase(), agentId: AGENT.toUpperCase(), checkId: CHECK.toUpperCase() }, expiresAt);
    expect(parseRequest({ fields: valid, content: upper, properties: { replyTo: 'amq.gen-x1' } })).toEqual({ request, requestId, replyTo: 'amq.gen-x1', expiresAt });
    expect(parseReply({ fields: { exchange: '', routingKey: 'amq.gen-x1' }, content: encodeReply(requestId, 'sent'), properties: {} })).toEqual({ requestId, outcome: 'sent' });
  });

  it('a request of the largest size still fits MAX_COMMAND_BYTES', () => {
    expect(encodeRequest(requestId, request, Number.MAX_SAFE_INTEGER).length).toBeLessThan(MAX_COMMAND_BYTES);
  });

  const refusals: [string, Partial<Delivery>, string][] = [
    ['too large', { content: Buffer.from(JSON.stringify({ pad: 'x'.repeat(MAX_COMMAND_BYTES) })) }, 'too_large'],
    ['not JSON', { content: Buffer.from('{nope') }, 'not_json'],
    ['an unknown field', { content: wire({ extra: 1 }) }, 'unknown_field'],
    ['a malformed id', { content: wire({ org_id: 'x' }) }, 'invalid'],
    ['the format before T-360 (v 1, no deadline)', { content: Buffer.from(JSON.stringify({ v: 1, kind: 'run_now', request_id: requestId, org_id: ORG, agent_id: AGENT, check_id: CHECK })) }, 'invalid'],
    ['another version', { content: wire({ v: 3 }) }, 'invalid'],
    ['no deadline', { content: wire({ expires_at: undefined }) }, 'invalid'],
    ['a deadline that is not an integer', { content: wire({ expires_at: 1.5 }) }, 'invalid'],
    ['a deadline as a string', { content: wire({ expires_at: String(expiresAt) }) }, 'invalid'],
    ['a negative deadline', { content: wire({ expires_at: -1 }) }, 'invalid'],
    ['a deadline beyond safe integers', { content: wire({ expires_at: 1e300 }) }, 'invalid'],
    ['another routing key', { routingKey: 'other' }, 'wrong_route'],
    ['the default exchange', { exchange: '' }, 'wrong_route'],
    ['a reply queue that is a named queue', { replyTo: 'dozor.agent.results' }, 'bad_reply_to'],
    ['no reply queue', { replyTo: undefined }, 'bad_reply_to'],
    ['a reply queue of another type', { replyTo: 42 }, 'bad_reply_to'],
  ];
  for (const [what, change, code] of refusals) {
    it(`a request with ${what} is dropped as ${code}, the handler never runs, nothing is published`, async () => {
      const broker = new FakeBroker();
      const calls: unknown[] = [];
      const holder = await relayOn(broker, (r) => {
        calls.push(r);
        return Promise.resolve('sent');
      });
      // Put into the holder's request queue directly, whatever its route says.
      broker.put(broker.requestQueue(0), { ...valid, ...change });
      await until(() => holder.dropped(code as Parameters<CommandRelay['dropped']>[0]) === 1);
      expect(calls).toEqual([]);
      expect(broker.routed).toEqual([]);
    });
  }

  it('a reply that names no waiting request, or is malformed, changes nothing', async () => {
    const broker = new FakeBroker();
    const asking = await relayOn(broker, silent, 200);
    const pending = asking.ask(request);
    const queue = broker.routed[0]?.replyTo;
    expect(typeof queue).toBe('string');
    const to = typeof queue === 'string' ? queue : '';
    broker.route({ exchange: '', routingKey: to, content: encodeReply(randomUUID(), 'sent'), replyTo: undefined });
    broker.route({ exchange: '', routingKey: to, content: Buffer.from(JSON.stringify({ v: 1, kind: 'run_now_reply', request_id: randomUUID(), outcome: 'hacked' })), replyTo: undefined });
    expect(await pending).toBe('not_connected');
    expect(asking.dropped('late_reply')).toBe(1);
    expect(asking.dropped('invalid')).toBe(1);
  });

  it('a request sent to a reply queue is not a reply, and is never run', async () => {
    const broker = new FakeBroker();
    const calls: unknown[] = [];
    const holder = await relayOn(broker, (r) => {
      calls.push(r);
      return Promise.resolve('sent');
    });
    const pending = holder.ask({ orgId: ORG, agentId: randomUUID(), checkId: CHECK });
    await until(() => broker.routed.length >= 1);
    const replyQueue = broker.routed[0]?.replyTo;
    const to = typeof replyQueue === 'string' ? replyQueue : '';
    broker.route({ exchange: '', routingKey: to, content: encodeRequest(randomUUID(), request, Date.now() + 1_000), replyTo: 'amq.gen-x1' });
    await until(() => holder.dropped('unknown_field') === 1);
    // Only its own request (another agent) reached the handler.
    await until(() => calls.length === 1);
    expect(calls).not.toContainEqual(request);
    await pending;
  });
});

/** A live connection whose runNow answers what the test says and counts the calls. */
class FakeLive implements LiveConnection {
  calls = 0;
  readonly tests: AgentTestRequest[] = [];
  testAnswer: (signal: AbortSignal | undefined) => Promise<AgentTestOutcome> = () => Promise.resolve({ outcome: 'answer', answer: TEST_ANSWER });
  constructor(
    readonly agent: { readonly agentId: string; readonly orgId: string },
    private readonly answer: RunNowOutcome = 'sent',
  ) {}
  close(): void {}
  pressureChanged(): void {}
  runNow(): Promise<RunNowOutcome> {
    this.calls += 1;
    return Promise.resolve(this.answer);
  }
  test(request: AgentTestRequest, signal?: AbortSignal): Promise<AgentTestOutcome> {
    this.tests.push(request);
    return this.testAnswer(signal);
  }
}

/** A live connection that holds every run until `release`, then answers like session.ts: not sent once the signal aborted. */
class StallingLive implements LiveConnection {
  readonly signals: AbortSignal[] = [];
  #gate: () => void = () => undefined;
  constructor(readonly agent: { readonly agentId: string; readonly orgId: string }) {}
  close(): void {}
  pressureChanged(): void {}
  async runNow(_checkId: string, signal?: AbortSignal): Promise<RunNowOutcome> {
    if (signal !== undefined) this.signals.push(signal);
    await new Promise<void>((resolve) => (this.#gate = resolve));
    return signal?.aborted === true ? 'not_connected' : 'sent';
  }
  test(): Promise<AgentTestOutcome> {
    return Promise.resolve({ outcome: 'not_connected' });
  }
  release(): void {
    this.#gate();
  }
}

describe('AgentCommands over the relay: the agent is held by another API process', () => {
  async function process_(broker: FakeBroker, now: () => number = Date.now): Promise<{ registry: AgentRegistry; commands: AgentCommands; relay: CommandRelay }> {
    const registry = new AgentRegistry();
    const relay = new CommandRelay({ url: 'amqp://broker', connect: broker.connect, replyTimeoutMs: 300 }, logger);
    relays.push(relay);
    const commands = new AgentCommands(registry, { relay, now });
    commands.onModuleInit();
    await until(() => relay.connected);
    return { registry, commands, relay };
  }

  it('process A asks, process B holds the connection and sends; the cooldown of B holds for every asking process', async () => {
    const broker = new FakeBroker();
    const a = await process_(broker);
    const b = await process_(broker);
    const c = await process_(broker);
    const live = new FakeLive({ agentId: AGENT, orgId: ORG });
    b.registry.add(AGENT, live);
    expect(await a.commands.runNow(ORG.toUpperCase(), AGENT, CHECK)).toBe('sent');
    expect(live.calls).toBe(1);
    // Another process asks for the same check within the cooldown: the holder refuses, the agent is not asked again.
    expect(await c.commands.runNow(ORG, AGENT, CHECK)).toBe('rate_limited');
    expect(await b.commands.runNow(ORG, AGENT, CHECK)).toBe('rate_limited');
    expect(live.calls).toBe(1);
  });

  it('a request that starts in time and stalls in the connection past its deadline: the connection is told, the cooldown is given back (T-360)', async () => {
    const broker = new FakeBroker();
    const b = await process_(broker);
    const live = new StallingLive({ agentId: AGENT, orgId: ORG });
    b.registry.add(AGENT, live);
    broker.put(broker.requestQueue(0), requestTo('amq.gen-x1', 60_000));
    // Started in time: the cooldown is reserved while the connection works on it.
    await until(() => live.signals.length === 1);
    expect(b.commands.cooldowns).toBe(1);
    expect(live.signals[0]?.aborted).toBe(false);
    // The reply timeout of the holder (300 ms) passes: the relay gives up and the signal of the connection aborts.
    await until(() => b.relay.dropped('handler_timeout') === 1);
    expect(live.signals[0]?.aborted).toBe(true);
    live.release();
    await until(() => b.commands.cooldowns === 0);
    expect(broker.routed).toEqual([]);
  });

  it('an ask that reached the holder after its deadline sends nothing and reserves no cooldown (T-360)', async () => {
    const broker = new FakeBroker();
    const a = await process_(broker);
    const b = await process_(broker);
    const live = new FakeLive({ agentId: AGENT, orgId: ORG });
    b.registry.add(AGENT, live);
    broker.put(broker.requestQueue(1), requestTo('amq.gen-x1', -1));
    await until(() => b.relay.dropped('expired') === 1);
    expect(live.calls).toBe(0);
    expect(b.commands.cooldowns).toBe(0);
    // Asked again in time: sent, not rate_limited.
    expect(await a.commands.runNow(ORG, AGENT, CHECK)).toBe('sent');
    expect(live.calls).toBe(1);
  });

  it('another company never reaches the agent through another process', async () => {
    const broker = new FakeBroker();
    const a = await process_(broker);
    const b = await process_(broker);
    const live = new FakeLive({ agentId: AGENT, orgId: ORG });
    b.registry.add(AGENT, live);
    expect(await a.commands.runNow(randomUUID(), AGENT, CHECK)).toBe('not_connected');
    expect(live.calls).toBe(0);
  });

  it('nobody holds it: not_connected; no broker connection: unreachable', async () => {
    const broker = new FakeBroker();
    const a = await process_(broker);
    await process_(broker);
    expect(await a.commands.runNow(ORG, AGENT, CHECK)).toBe('not_connected');
    broker.down();
    expect(await a.commands.runNow(ORG, AGENT, CHECK)).toBe('unreachable');
  });

  it('a failing store on the holder is unreachable for the asking process', async () => {
    const broker = new FakeBroker();
    const a = await process_(broker);
    const b = await process_(broker);
    const live = new FakeLive({ agentId: AGENT, orgId: ORG });
    live.runNow = () => Promise.reject(new Error('database down'));
    b.registry.add(AGENT, live);
    expect(await a.commands.runNow(ORG, AGENT, CHECK)).toBe('unreachable');
  });
});

describe('tests of drafts over the relay (T-410)', () => {
  async function process_(broker: FakeBroker): Promise<{ registry: AgentRegistry; commands: AgentCommands; relay: CommandRelay }> {
    const registry = new AgentRegistry();
    const relay = new CommandRelay({ url: 'amqp://broker', connect: broker.connect, replyTimeoutMs: 300 }, logger);
    relays.push(relay);
    const commands = new AgentCommands(registry, { relay });
    commands.onModuleInit();
    await until(() => relay.connected);
    return { registry, commands, relay };
  }

  it('process A asks, process B holds the connection: the answer of the agent comes back; the draft names secrets only', async () => {
    const broker = new FakeBroker();
    const a = await process_(broker);
    const b = await process_(broker);
    await process_(broker);
    const live = new FakeLive({ agentId: AGENT, orgId: ORG });
    b.registry.add(AGENT, live);
    expect(await a.commands.test(ORG.toUpperCase(), AGENT.toUpperCase(), TEST)).toEqual({ outcome: 'answer', answer: TEST_ANSWER });
    expect(live.tests).toEqual([TEST]);
    const sent = broker.routed.filter((d) => d.routingKey === TEST_KEY);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]?.content.toString('utf8') ?? 'null')).toMatchObject({ v: 1, kind: 'check_test', test: { config: { password: { secret: 'pg' } } } });
    // only the holder answered
    expect(broker.routed.filter((d) => d.exchange === '')).toHaveLength(1);
    expect(a.relay.testsWaiting).toBe(0);
  });

  it('every outcome of the holder reaches the asking process; a failing holder is failed', async () => {
    for (const outcome of ['busy', 'timeout', 'invalid'] as const) {
      const broker = new FakeBroker();
      const a = await process_(broker);
      const b = await process_(broker);
      const live = new FakeLive({ agentId: AGENT, orgId: ORG });
      live.testAnswer = () => Promise.resolve({ outcome });
      b.registry.add(AGENT, live);
      expect(await a.commands.test(ORG, AGENT, TEST)).toEqual({ outcome });
    }
    const broker = new FakeBroker();
    const a = await process_(broker);
    const b = await process_(broker);
    const live = new FakeLive({ agentId: AGENT, orgId: ORG });
    live.testAnswer = () => Promise.reject(new Error('bug'));
    b.registry.add(AGENT, live);
    expect(await a.commands.test(ORG, AGENT, TEST)).toEqual({ outcome: 'failed' });
  });

  it('another company never reaches the agent; nobody holds it: no_reply after the wait; no broker: unreachable', async () => {
    const broker = new FakeBroker();
    const a = await process_(broker);
    const b = await process_(broker);
    const live = new FakeLive({ agentId: AGENT, orgId: ORG });
    b.registry.add(AGENT, live);
    const started = Date.now();
    expect(await a.commands.test(randomUUID(), AGENT, TEST)).toEqual({ outcome: 'no_reply' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(TEST.timeoutMs + AGENT_TEST_WAIT_GRACE_MS - 20);
    expect(live.tests).toEqual([]);
    broker.down();
    expect(await a.commands.test(ORG, AGENT, TEST)).toEqual({ outcome: 'unreachable' });
  });

  it('an answer after the wait is dropped as a late reply; the holder gave the connection an aborting signal', async () => {
    const broker = new FakeBroker();
    const a = await process_(broker);
    const b = await process_(broker);
    const live = new FakeLive({ agentId: AGENT, orgId: ORG });
    const signals: (AbortSignal | undefined)[] = [];
    live.testAnswer = (signal) => {
      signals.push(signal);
      return new Promise((resolve) => setTimeout(() => resolve({ outcome: 'answer', answer: TEST_ANSWER }), TEST.timeoutMs + AGENT_TEST_WAIT_GRACE_MS + 200));
    };
    b.registry.add(AGENT, live);
    expect(await a.commands.test(ORG, AGENT, TEST)).toEqual({ outcome: 'no_reply' });
    // the holder gave up at the deadline of the request: nothing is answered at all
    await until(() => b.relay.dropped('handler_timeout') === 1, 3_000);
    expect(signals[0]?.aborted).toBe(true);
    expect(broker.routed.filter((d) => d.exchange === '')).toEqual([]);
  });

  it('a reply that comes after the wait is counted as late and changes nothing', async () => {
    const broker = new FakeBroker();
    const a = await process_(broker);
    const pending = a.commands.test(ORG, AGENT, TEST);
    await until(() => broker.routed.some((d) => d.routingKey === TEST_KEY));
    const asked = broker.routed.find((d) => d.routingKey === TEST_KEY);
    const replyTo = typeof asked?.replyTo === 'string' ? asked.replyTo : '';
    expect(await pending).toEqual({ outcome: 'no_reply' });
    const requestId = parseTestRequest({ fields: { exchange: COMMANDS_EXCHANGE, routingKey: TEST_KEY }, content: asked?.content ?? Buffer.alloc(0), properties: { replyTo } }).requestId;
    broker.route({ exchange: '', routingKey: replyTo, content: encodeTestReply(requestId, { outcome: 'answer', answer: TEST_ANSWER }), replyTo: undefined });
    await until(() => a.relay.dropped('late_reply') === 1);
  });

  it('a request past its deadline is dropped unread; a deadline far ahead is cut to MAX_TEST_WAIT_MS', async () => {
    const broker = new FakeBroker();
    const b = await process_(broker);
    const live = new FakeLive({ agentId: AGENT, orgId: ORG });
    const signals: AbortSignal[] = [];
    live.testAnswer = (signal) => {
      if (signal !== undefined) signals.push(signal);
      return never();
    };
    b.registry.add(AGENT, live);
    const queue = broker.requestQueue(0);
    const put = (expiresAt: number): void => broker.put(queue, { exchange: COMMANDS_EXCHANGE, routingKey: TEST_KEY, content: encodeTestRequest(randomUUID(), testRequest, expiresAt), replyTo: 'amq.gen-x1' });
    put(Date.now() - 1);
    await until(() => b.relay.dropped('expired') === 1);
    expect(live.tests).toEqual([]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      put(Date.now() + 3_600_000);
      // setImmediate is not faked: fake time stands still while the request reaches the handler
      for (let turns = 0; signals.length === 0 && turns < 1000; turns += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(signals).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(MAX_TEST_WAIT_MS - 1);
      expect(signals[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signals[0]?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    await until(() => b.relay.dropped('handler_timeout') === 1);
  });

  it('a draft too large for the broker is invalid and nothing is published', async () => {
    const broker = new FakeBroker();
    const a = await process_(broker);
    const big = { ...TEST, config: { pad: 'x'.repeat(MAX_TEST_COMMAND_BYTES) } };
    expect(await a.relay.askTest({ orgId: ORG, agentId: AGENT, test: big })).toEqual({ outcome: 'invalid' });
    for (const timeoutMs of [0, 10_001, 1.5, Number.NaN]) expect(await a.relay.askTest({ orgId: ORG, agentId: AGENT, test: { ...TEST, timeoutMs } })).toEqual({ outcome: 'invalid' });
    expect(broker.routed).toEqual([]);
  });

  describe('nothing from the broker is trusted', () => {
    const requestId = randomUUID();
    const expiresAt = 4_000_000_000_000;
    const fields = { exchange: COMMANDS_EXCHANGE, routingKey: TEST_KEY };
    const body = (change: Record<string, unknown>, test: Record<string, unknown> = {}): Buffer => {
      const base: unknown = JSON.parse(encodeTestRequest(requestId, testRequest, expiresAt).toString('utf8'));
      const object = typeof base === 'object' && base !== null ? base : {};
      const inner: unknown = Reflect.get(object, 'test');
      const original = typeof inner === 'object' && inner !== null ? inner : {};
      return Buffer.from(JSON.stringify({ ...object, test: { ...original, ...test }, ...change }));
    };
    const parse = (content: Buffer, replyTo: unknown = 'amq.gen-x1', route = fields): unknown => {
      try {
        return parseTestRequest({ fields: route, content, properties: { replyTo } });
      } catch (error) {
        return error instanceof Error ? Reflect.get(error, 'code') : error;
      }
    };

    it('parses a valid test request, ids lower-cased', () => {
      const upper = encodeTestRequest(requestId.toUpperCase(), { orgId: ORG.toUpperCase(), agentId: AGENT.toUpperCase(), test: { ...TEST, envId: ENV.toUpperCase() } }, expiresAt);
      expect(parse(upper)).toEqual({ request: testRequest, requestId, replyTo: 'amq.gen-x1', expiresAt });
    });

    it.each([
      ['another routing key', parse(body({}), 'amq.gen-x1', { exchange: COMMANDS_EXCHANGE, routingKey: RUN_NOW_KEY }), 'wrong_route'],
      ['the default exchange', parse(body({}), 'amq.gen-x1', { exchange: '', routingKey: TEST_KEY }), 'wrong_route'],
      ['a named reply queue', parse(body({}), 'dozor.agent.results'), 'bad_reply_to'],
      ['too large', parse(Buffer.from(JSON.stringify({ pad: 'x'.repeat(MAX_TEST_COMMAND_BYTES) }))), 'too_large'],
      ['an unknown field', parse(body({ extra: 1 })), 'unknown_field'],
      ['an unknown field of the test', parse(body({}, { secret_value: 'x' })), 'unknown_field'],
      ['a time-out of 0', parse(body({}, { timeout_ms: 0 })), 'invalid'],
      ['a time-out above the longest test', parse(body({}, { timeout_ms: 10_001 })), 'invalid'],
      ['a fraction of a millisecond', parse(body({}, { timeout_ms: 1.5 })), 'invalid'],
      ['a config that is not an object', parse(body({}, { config: [1] })), 'invalid'],
      ['a malformed environment', parse(body({}, { env_id: 'x' })), 'invalid'],
      ['another version', parse(body({ v: 2 })), 'invalid'],
    ])('a test request with %s is refused', (_what, got, code) => {
      expect(got).toBe(code);
    });

    it('the longest test the time-out allows (exactly 10 s) is read', () => {
      expect(parse(body({}, { timeout_ms: 10_000 }))).toMatchObject({ request: { test: { timeoutMs: 10_000 } } });
    });

    const reply = (content: Buffer): unknown => {
      try {
        return parseAnyReply({ fields: { exchange: '', routingKey: 'amq.gen-x1' }, content, properties: {} });
      } catch (error) {
        return error instanceof Error ? Reflect.get(error, 'code') : error;
      }
    };
    const replyBody = (change: Record<string, unknown>): Buffer =>
      Buffer.from(JSON.stringify({ v: 1, kind: 'check_test_reply', request_id: requestId, outcome: 'answer', answer: TEST_ANSWER, ...change }));

    it('reads replies of both kinds; an answer is checked against the contract of the answer', () => {
      expect(reply(encodeTestReply(requestId, { outcome: 'answer', answer: TEST_ANSWER }))).toEqual({ kind: 'test', requestId, outcome: { outcome: 'answer', answer: TEST_ANSWER } });
      expect(reply(encodeTestReply(requestId, { outcome: 'busy' }))).toEqual({ kind: 'test', requestId, outcome: { outcome: 'busy' } });
      expect(reply(encodeReply(requestId, 'sent'))).toEqual({ kind: 'run_now', requestId, outcome: 'sent' });
      expect(reply(replyBody({ answer: null }))).toBe('invalid');
      expect(reply(replyBody({ outcome: 'busy' }))).toBe('invalid');
      expect(reply(replyBody({ answer: { ...TEST_ANSWER, extra: 1 } }))).toBe('unknown_field');
      expect(reply(replyBody({ answer: { ...TEST_ANSWER, status: 1000 } }))).toBe('invalid');
      expect(reply(replyBody({ answer: { ...TEST_ANSWER, body_preview: 'x'.repeat(4097) } }))).toBe('invalid');
      expect(reply(replyBody({ outcome: 'hacked' }))).toBe('invalid');
      // a run_now reply keeps its own bound
      expect(reply(Buffer.from(JSON.stringify({ v: 1, kind: 'run_now_reply', request_id: requestId, outcome: 'sent', pad: 'x'.repeat(MAX_COMMAND_BYTES) })))).toBe('too_large');
      expect(parseReply({ fields: { exchange: '', routingKey: 'amq.gen-x1' }, content: encodeReply(requestId, 'sent'), properties: {} })).toEqual({ requestId, outcome: 'sent' });
    });

    it('the largest answer of the contract fits a reply', () => {
      const largest = {
        ...TEST_ANSWER,
        body_preview: '\u0001'.repeat(4096),
        error: '\u0001'.repeat(1000),
        assertions: Array.from({ length: 50 }, () => ({ name: '\u0001'.repeat(200), ok: false })),
      };
      expect(encodeTestReply(requestId, { outcome: 'answer', answer: largest }).length).toBeLessThanOrEqual(MAX_TEST_COMMAND_BYTES);
    });
  });
});
