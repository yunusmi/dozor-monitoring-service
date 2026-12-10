// The command relay (T-253) over an in-memory stand-in of RabbitMQ: the topic exchange COMMANDS_EXCHANGE (queues bound with
// RUN_NOW_KEY), server-named queues that live with their connection, and the default exchange that routes by queue name. Several
// relays on one broker are several API processes.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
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
  MAX_COMMAND_BYTES,
  MAX_WAITING,
  parseReply,
  parseRequest,
  RUN_NOW_KEY,
} from './command-relay.ts';
import { AgentCommands } from './commands.ts';
import { AgentRegistry, type LiveConnection, type RunNowOutcome } from './registry.ts';

interface Delivery {
  readonly exchange: string;
  readonly routingKey: string;
  readonly content: Buffer;
  readonly replyTo: unknown;
}

class FakeChannel extends EventEmitter implements CommandChannel {
  queue: string | null = null;
  consumer: ((message: CommandMessage | null) => void) | null = null;
  closed = false;
  acked = 0;
  failPublish = false;
  constructor(private readonly broker: FakeBroker) {
    super();
  }
  assertExchange(): Promise<unknown> {
    return Promise.resolve({});
  }
  assertQueue(): Promise<{ queue: string }> {
    this.queue = this.broker.name();
    return Promise.resolve({ queue: this.queue });
  }
  bindQueue(queue: string, exchange: string, pattern: string): Promise<unknown> {
    this.broker.bindings.push({ queue, exchange, pattern });
    return Promise.resolve({});
  }
  prefetch(): Promise<unknown> {
    return Promise.resolve({});
  }
  consume(_queue: string, onMessage: (message: CommandMessage | null) => void): Promise<unknown> {
    this.consumer = onMessage;
    this.broker.channels.add(this);
    return Promise.resolve({});
  }
  publish(exchange: string, routingKey: string, content: Buffer, options: { replyTo?: string }): boolean {
    if (this.closed || this.failPublish) throw Object.assign(new Error('Channel closed'), { name: 'IllegalOperationError' });
    this.broker.route({ exchange, routingKey, content: Buffer.from(content), replyTo: options.replyTo });
    return true;
  }
  ack(): void {
    if (this.closed) throw new Error('Channel closed');
    this.acked += 1;
  }
  deliver(delivery: Delivery): void {
    setImmediate(() => {
      if (this.closed) return;
      this.consumer?.({ content: delivery.content, fields: { exchange: delivery.exchange, routingKey: delivery.routingKey }, properties: { replyTo: delivery.replyTo } });
    });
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
    const channel = new FakeChannel(this.broker);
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
    this.broker.connections.delete(this);
    this.emit('close');
  }
}

class FakeBroker {
  readonly channels = new Set<FakeChannel>();
  readonly connections = new Set<FakeConnection>();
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
  name(): string {
    this.#names += 1;
    return `amq.gen-q${String(this.#names)}`;
  }
  route(delivery: Delivery): void {
    this.routed.push(delivery);
    for (const channel of this.channels) {
      if (channel.queue === null) continue;
      const byDefault = delivery.exchange === '' && delivery.routingKey === channel.queue;
      const bound = delivery.exchange !== '' && this.bindings.some((b) => b.queue === channel.queue && b.exchange === delivery.exchange && b.pattern === delivery.routingKey);
      if (byDefault || bound) channel.deliver(delivery);
    }
  }
  /** A message from somebody else straight into every queue bound to the exchange (a forgery or a bug). */
  inject(delivery: Delivery): void {
    this.route(delivery);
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

async function relayOn(broker: FakeBroker, handler: CommandHandler | null, replyTimeoutMs = 300): Promise<CommandRelay> {
  const relay = new CommandRelay({ url: 'amqp://broker', connect: broker.connect, replyTimeoutMs, backoff: { initialMs: 5, maxMs: 20, factor: 2 } }, logger);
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
const silent: CommandHandler = () => Promise.resolve('not_connected');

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
  const valid = { exchange: COMMANDS_EXCHANGE, routingKey: RUN_NOW_KEY, content: encodeRequest(requestId, request), replyTo: 'amq.gen-x1' };

  it('parses a valid request and reply, ids lower-cased', () => {
    const upper = encodeRequest(requestId.toUpperCase(), { orgId: ORG.toUpperCase(), agentId: AGENT.toUpperCase(), checkId: CHECK.toUpperCase() });
    expect(parseRequest({ fields: valid, content: upper, properties: { replyTo: 'amq.gen-x1' } })).toEqual({ request, requestId, replyTo: 'amq.gen-x1' });
    expect(parseReply({ fields: { exchange: '', routingKey: 'amq.gen-x1' }, content: encodeReply(requestId, 'sent'), properties: {} })).toEqual({ requestId, outcome: 'sent' });
  });

  const refusals: [string, Partial<Delivery>, string][] = [
    ['too large', { content: Buffer.from(JSON.stringify({ pad: 'x'.repeat(MAX_COMMAND_BYTES) })) }, 'too_large'],
    ['not JSON', { content: Buffer.from('{nope') }, 'not_json'],
    ['an unknown field', { content: Buffer.from(JSON.stringify({ v: 1, kind: 'run_now', request_id: requestId, org_id: ORG, agent_id: AGENT, check_id: CHECK, extra: 1 })) }, 'unknown_field'],
    ['a malformed id', { content: Buffer.from(JSON.stringify({ v: 1, kind: 'run_now', request_id: requestId, org_id: 'x', agent_id: AGENT, check_id: CHECK })) }, 'invalid'],
    ['another version', { content: Buffer.from(JSON.stringify({ v: 2, kind: 'run_now', request_id: requestId, org_id: ORG, agent_id: AGENT, check_id: CHECK })) }, 'invalid'],
    ['another routing key', { routingKey: 'other' }, 'wrong_route'],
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
      const delivery = { ...valid, ...change };
      // The routing key decides which queues get it; a wrong key is put into the holder's queue directly.
      const channel = [...broker.channels][0];
      channel?.deliver(delivery);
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
    broker.inject({ exchange: '', routingKey: to, content: encodeReply(randomUUID(), 'sent'), replyTo: undefined });
    broker.inject({ exchange: '', routingKey: to, content: Buffer.from(JSON.stringify({ v: 1, kind: 'run_now_reply', request_id: randomUUID(), outcome: 'hacked' })), replyTo: undefined });
    expect(await pending).toBe('not_connected');
    expect(asking.dropped('late_reply')).toBe(1);
    expect(asking.dropped('invalid')).toBe(1);
  });

  it('a request through the default exchange is read as a reply and dropped', async () => {
    const broker = new FakeBroker();
    const calls: unknown[] = [];
    const holder = await relayOn(broker, (r) => {
      calls.push(r);
      return Promise.resolve('sent');
    });
    const queue = [...broker.channels][0]?.queue ?? '';
    broker.inject({ exchange: '', routingKey: queue, content: encodeRequest(randomUUID(), request), replyTo: 'amq.gen-x1' });
    await until(() => holder.dropped('unknown_field') === 1);
    expect(calls).toEqual([]);
  });
});

/** A live connection whose runNow answers what the test says and counts the calls. */
class FakeLive implements LiveConnection {
  calls = 0;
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
}

describe('AgentCommands over the relay: the agent is held by another API process', () => {
  async function process_(broker: FakeBroker, now: () => number = Date.now): Promise<{ registry: AgentRegistry; commands: AgentCommands }> {
    const registry = new AgentRegistry();
    const relay = new CommandRelay({ url: 'amqp://broker', connect: broker.connect, replyTimeoutMs: 300 }, logger);
    relays.push(relay);
    const commands = new AgentCommands(registry, { relay, now });
    commands.onModuleInit();
    await until(() => relay.connected);
    return { registry, commands };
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
