import { EventEmitter } from 'node:events';
import type { ChannelModel, ConsumeMessage } from 'amqplib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WsServerEvent } from '@dozor/contracts/ws';
import type { BusMessage, RealtimeBus } from './bus.ts';
import {
  MAX_PENDING,
  MAX_RELAY_BYTES,
  MAX_UNCONFIRMED,
  ORIGIN_HEADER,
  PENDING_MAX_AGE_MS,
  parseRelayMessage,
  REALTIME_EXCHANGE,
  RealtimeRelay,
  type RelayHooks,
  RelayMessageError,
  relayDelay,
  toWire,
  withHeartbeat,
} from './relay.ts';

const ORG = '0190A5B0-0000-7000-8000-00000000000A';
const ENV = '0190A5B0-0000-7000-8000-0000000000A1';
const USER = '0190A5B0-0000-7000-8000-0000000000C1';
const at = '2026-12-04T10:00:00.000Z';
const body = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const incident = {
  type: 'incident.opened',
  org_id: ORG,
  env_id: ENV,
  at,
  data: { incident_id: ENV, number: 1, status: 'triggered', severity: 'critical' },
};
const codeOf = (buffer: Buffer): string | undefined => {
  try {
    parseRelayMessage(buffer);
  } catch (error) {
    return error instanceof RelayMessageError ? error.code : 'other';
  }
  return undefined;
};

describe('parseRelayMessage', () => {
  it('lower-cases the ids of every kind, as the API does for its own messages', () => {
    const event = parseRelayMessage(body({ kind: 'event', event: incident }));
    expect(event).toMatchObject({ kind: 'event', event: { org_id: ORG.toLowerCase(), env_id: ENV.toLowerCase() } });
    expect(parseRelayMessage(body({ kind: 'access', org_id: ORG, user_id: USER }))).toEqual({ kind: 'access', orgId: ORG.toLowerCase(), userId: USER.toLowerCase() });
    expect(parseRelayMessage(body({ kind: 'access', org_id: ORG, user_id: null }))).toEqual({ kind: 'access', orgId: ORG.toLowerCase(), userId: null });
    expect(parseRelayMessage(body({ kind: 'session', user_id: USER }))).toEqual({ kind: 'session', userId: USER.toLowerCase() });
  });

  it('an event without environment stays company-wide', () => {
    const message = parseRelayMessage(body({ kind: 'event', event: { ...incident, env_id: null } }));
    expect(message).toMatchObject({ event: { env_id: null } });
  });

  it('drops malformed messages with a code', () => {
    expect(codeOf(Buffer.from('{not json'))).toBe('not_json');
    expect(codeOf(Buffer.from('null'))).toBe('invalid');
    expect(codeOf(body({ kind: 'nope' }))).toBe('invalid');
    expect(codeOf(body({ kind: 'access', org_id: 'abc', user_id: null }))).toBe('invalid');
    expect(codeOf(body({ kind: 'session' }))).toBe('invalid');
    expect(codeOf(body({ kind: 'event', event: { ...incident, type: 'unknown.type' } }))).toBe('invalid');
    expect(codeOf(body({ kind: 'event', event: { ...incident, data: { ...incident.data, number: 0 } } }))).toBe('invalid');
  });

  it('rejects unknown fields at every level', () => {
    expect(codeOf(body({ kind: 'session', user_id: USER, extra: 1 }))).toBe('unknown_field');
    expect(codeOf(body({ kind: 'event', event: incident, extra: 1 }))).toBe('unknown_field');
    expect(codeOf(body({ kind: 'event', event: { ...incident, extra: 1 } }))).toBe('unknown_field');
    expect(codeOf(body({ kind: 'event', event: { ...incident, data: { ...incident.data, email: 'a@b.c' } } }))).toBe('unknown_field');
  });

  it('inherited names are not known fields', () => {
    expect(codeOf(body({ kind: 'event', event: { ...incident, data: { ...incident.data, constructor: 1 } } }))).toBe('unknown_field');
    expect(codeOf(Buffer.from(`{"kind":"event","event":${JSON.stringify(incident).replace('{', '{"__proto__":{"x":1},')}}`))).toBe('unknown_field');
    expect(codeOf(Buffer.from(`{"kind":"event","event":${JSON.stringify(incident).replace('{', '{"toString":1,')}}`))).toBe('unknown_field');
  });

  it('the routing key must match the body', () => {
    const o = ORG.toLowerCase();
    const u = USER.toLowerCase();
    const code = (message: unknown, key: string): string | undefined => {
      try {
        parseRelayMessage(body(message), key);
      } catch (error) {
        return (error as RelayMessageError).code;
      }
      return undefined;
    };
    expect(code({ kind: 'event', event: incident }, `event.${o}`)).toBeUndefined();
    expect(code({ kind: 'event', event: incident }, 'event.0190a5b0-0000-7000-8000-0000000000ff')).toBe('routing_mismatch');
    expect(code({ kind: 'event', event: incident }, `access.${o}`)).toBe('routing_mismatch');
    expect(code({ kind: 'access', org_id: ORG, user_id: null }, `access.${o}`)).toBeUndefined();
    expect(code({ kind: 'access', org_id: ORG, user_id: null }, 'access.x')).toBe('routing_mismatch');
    expect(code({ kind: 'session', user_id: USER }, 'session')).toBeUndefined();
    expect(code({ kind: 'session', user_id: USER }, `session.${u}`)).toBe('routing_mismatch');
  });

  it('rejects an oversized body before parsing it', () => {
    expect(codeOf(Buffer.alloc(MAX_RELAY_BYTES + 1, 0x20))).toBe('too_large');
  });

  it('an error never carries the content', () => {
    expect.assertions(1);
    try {
      parseRelayMessage(body({ kind: 'session', user_id: 'secret-user-value' }));
    } catch (error) {
      expect(String((error as Error).message)).not.toContain('secret-user-value');
    }
  });
});

describe('withHeartbeat', () => {
  it('puts the heartbeat in the query of the URL, unless it is there', () => {
    expect(withHeartbeat('amqp://u:p@h/v')).toBe('amqp://u:p@h/v?heartbeat=15');
    expect(withHeartbeat('amqps://h/v?frameMax=1')).toBe('amqps://h/v?frameMax=1&heartbeat=15');
    expect(withHeartbeat('amqp://h/v?heartbeat=5')).toBe('amqp://h/v?heartbeat=5');
    // a password that looks like the parameter is not the parameter
    expect(withHeartbeat('amqp://u:p&heartbeat=1@h/%2f')).toBe('amqp://u:p&heartbeat=1@h/%2f?heartbeat=15');
    expect(withHeartbeat('not a url')).toBe('not a url');
  });
});

describe('relayDelay', () => {
  it('grows with the attempt, is capped and jittered into the upper half', () => {
    const backoff = { initialMs: 100, maxMs: 1000, factor: 2 };
    expect(relayDelay(1, backoff, () => 1)).toBe(100);
    expect(relayDelay(1, backoff, () => 0)).toBe(50);
    expect(relayDelay(3, backoff, () => 1)).toBe(400);
    expect(relayDelay(20, backoff, () => 1)).toBe(1000);
  });
});

// ---- the relay against a fake broker ----------------------------------------------------------------------------------------------

/** What amqplib throws from publish on a closed channel. */
const closedChannel = (): Error => Object.assign(new Error('Channel closed'), { name: 'IllegalOperationError' });

interface Published {
  readonly exchange: string;
  readonly routingKey: string;
  readonly content: Buffer;
  readonly options: { headers?: Record<string, unknown>; contentType?: string; persistent?: boolean };
  readonly confirm: (error: unknown) => void;
}

class FakeChannel extends EventEmitter {
  readonly acked: unknown[] = [];
  consumer: ((message: ConsumeMessage | null) => void) | null = null;
  readonly calls: string[] = [];
  readonly published: Published[] = [];
  /** Set to make publish throw like amqplib on a closed channel. */
  publishThrows = false;
  /** Set to make publish throw something else (a bug, a message amqplib refuses). */
  publishFails: ((routingKey: string) => Error | null) | null = null;
  publish(exchange: string, routingKey: string, content: Buffer, options: Published['options'], confirm: (error: unknown) => void): boolean {
    if (this.publishThrows) throw closedChannel();
    const failure = this.publishFails?.(routingKey) ?? null;
    if (failure !== null) throw failure;
    this.published.push({ exchange, routingKey, content, options, confirm });
    return true;
  }
  assertExchange(name: string, type: string): Promise<void> {
    this.calls.push(`exchange ${name} ${type}`);
    return Promise.resolve();
  }
  assertQueue(): Promise<{ queue: string }> {
    this.calls.push('queue');
    return Promise.resolve({ queue: 'amq.gen-1' });
  }
  bindQueue(_queue: string, exchange: string, key: string): Promise<void> {
    this.calls.push(`bind ${exchange} ${key}`);
    return Promise.resolve();
  }
  prefetch(): Promise<void> {
    return Promise.resolve();
  }
  consume(_queue: string, onMessage: (message: ConsumeMessage | null) => void): Promise<void> {
    this.consumer = onMessage;
    return Promise.resolve();
  }
  ack(message: unknown): void {
    this.acked.push(message);
  }
}
class FakeModel extends EventEmitter {
  closed = false;
  readonly channel = new FakeChannel();
  createConfirmChannel(): Promise<FakeChannel> {
    return Promise.resolve(this.channel);
  }
  close(): Promise<void> {
    this.closed = true;
    this.emit('close');
    return Promise.resolve();
  }
}
const deliver = (channel: FakeChannel, content: Buffer, routingKey = 'session', headers?: Record<string, unknown>): void => {
  channel.consumer?.({ content, fields: { routingKey }, ...(headers === undefined ? {} : { properties: { headers } }) } as unknown as ConsumeMessage);
};

describe('RealtimeRelay', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(connect: () => Promise<FakeModel>, observe?: (url: string, options: object) => void, instanceId?: string, hooks?: RelayHooks) {
    const published: BusMessage[] = [];
    const bus: RealtimeBus = { publish: (message) => published.push(message), subscribe: () => () => undefined };
    const lines: string[] = [];
    const logger = {
      info: (event: string, fields?: object) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`),
      warn: (event: string, fields?: object) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`),
      error: (event: string) => lines.push(event),
    };
    const relay = new RealtimeRelay(
      { url: 'amqp://user:pw-secret@broker/vhost', random: () => 0, backoff: { initialMs: 100, maxMs: 1000, factor: 2 }, now: () => Date.now(), connect: ((url: string, options: object) => {
          observe?.(url, options);
          return connect();
        }) as unknown as () => Promise<ChannelModel>, ...(instanceId === undefined ? {} : { instanceId }) },
      bus,
      logger,
      hooks,
    );
    return { relay, published, lines };
  }

  it('declares the topic exchange, binds an own queue, passes valid messages and drops malformed ones', async () => {
    const model = new FakeModel();
    const { relay, published, lines } = setup(() => Promise.resolve(model));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(relay.connected).toBe(true);
    expect(model.channel.calls).toEqual([`exchange ${REALTIME_EXCHANGE} topic`, 'queue', `bind ${REALTIME_EXCHANGE} #`]);

    deliver(model.channel, body({ kind: 'session', user_id: USER }));
    deliver(model.channel, body({ kind: 'session', user_id: 'secret-payload-value', extra: true }));
    deliver(model.channel, Buffer.from('garbage secret-payload-value'));
    expect(published).toEqual([{ kind: 'session', userId: USER.toLowerCase() }]);
    expect(model.channel.acked).toHaveLength(3);
    const dropped = lines.filter((line) => line.startsWith('ws.relay_message_dropped'));
    expect(dropped).toHaveLength(2);
    expect(dropped[0]).toContain('"name":"RelayMessageError"');
    expect(dropped[0]).toContain('"code":"unknown_field"');
    expect(dropped[1]).toContain('"code":"not_json"');
    expect(lines.join('\n')).not.toContain('secret-payload-value');
    expect(lines.join('\n')).not.toContain('pw-secret');
    await relay.stop();
  });

  it('reconnects with backoff after failures and after a lost connection', async () => {
    const first = new FakeModel();
    const second = new FakeModel();
    const attempts: (FakeModel | Error)[] = [new Error('down'), new Error('down'), first, second];
    const { relay, lines } = setup(() => {
      const next = attempts.shift();
      return next instanceof Error || next === undefined ? Promise.reject(next ?? new Error('none')) : Promise.resolve(next);
    });
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(relay.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(50); // first delay: 50 ms (random 0 => half of 100)
    expect(relay.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(100); // second: 100 ms (half of 200)
    expect(relay.connected).toBe(true);
    first.emit('close');
    expect(relay.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(relay.connected).toBe(true);
    expect(lines.filter((line) => line.startsWith('ws.relay_connect_failed'))).toHaveLength(2);
    await relay.stop();
  });

  it('stops cleanly: no reconnect after stop, the connection is closed', async () => {
    const model = new FakeModel();
    const connect = vi.fn(() => Promise.resolve(model));
    const { relay } = setup(connect);
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    await relay.stop();
    expect(model.closed).toBe(true);
    expect(relay.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('stop while a retry is pending cancels it', async () => {
    const connect = vi.fn(() => Promise.reject(new Error('down')));
    const { relay } = setup(connect);
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    await relay.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('passes the heartbeat in the URL and a connect timeout to connect', async () => {
    const seen: { url: string; options: Record<string, unknown> }[] = [];
    const model = new FakeModel();
    const { relay } = setup(() => Promise.resolve(model), (url, options) => seen.push({ url, options: options as Record<string, unknown> }));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen[0]?.url).toContain('heartbeat=15');
    expect(seen[0]?.options['timeout']).toBe(10_000);
    await relay.stop();
  });

  it('stop returns promptly while a connect hangs, and a late connection is closed', async () => {
    const model = new FakeModel();
    let resolveConnect: (m: FakeModel) => void = () => undefined;
    const { relay } = setup(() => new Promise<FakeModel>((resolve) => (resolveConnect = resolve)));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    let stopped = false;
    const stopping = relay.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(2_001);
    await stopping;
    expect(stopped).toBe(true);
    resolveConnect(model);
    await vi.advanceTimersByTimeAsync(0);
    expect(model.closed).toBe(true);
    expect(relay.connected).toBe(false);
  });

  it('a connection lost while declaring is never kept', async () => {
    const model = new FakeModel();
    model.channel.assertQueue = () => {
      model.emit('close');
      return Promise.resolve({ queue: 'q' });
    };
    const { relay } = setup(() => Promise.resolve(model));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(relay.connected).toBe(false);
    await relay.stop();
  });

  it('a closed channel leads to a reconnect', async () => {
    const first = new FakeModel();
    const second = new FakeModel();
    const models = [first, second];
    const { relay } = setup(() => Promise.resolve(models.shift() ?? second));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    first.channel.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(first.closed).toBe(true);
    expect(relay.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(relay.connected).toBe(true);
    await relay.stop();
  });

  it('logs drops once per code per minute with the count', async () => {
    const model = new FakeModel();
    const { relay, lines } = setup(() => Promise.resolve(model));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i += 1) deliver(model.channel, Buffer.from('garbage'));
    deliver(model.channel, body({ kind: 'nope' }));
    const dropped = () => lines.filter((line) => line.startsWith('ws.relay_message_dropped'));
    expect(dropped()).toHaveLength(2); // one per code: not_json, invalid
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dropped()).toHaveLength(3); // the 4 pending of not_json, by the timer
    expect(dropped()[2]).toContain('"count":4');
    deliver(model.channel, Buffer.from('garbage'));
    expect(dropped()).toHaveLength(3); // a new minute has just started
    await relay.stop();
  });

  it('pending drop counts are flushed by a timer and by stop', async () => {
    const model = new FakeModel();
    const { relay, lines } = setup(() => Promise.resolve(model));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    const dropped = () => lines.filter((line) => line.startsWith('ws.relay_message_dropped'));
    for (let i = 0; i < 401; i += 1) deliver(model.channel, Buffer.from('garbage'));
    expect(dropped()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dropped()).toHaveLength(2);
    expect(dropped()[1]).toContain('"count":400');
    deliver(model.channel, Buffer.from('garbage'));
    deliver(model.channel, Buffer.from('garbage'));
    await relay.stop();
    expect(dropped()[2]).toContain('"count":2');
  });

  // ---- messages of this process (T-188) ---------------------------------------------------------------------------------------------

  const SELF = '0190a5b0-0000-7000-8000-00000000ffff';
  const session: BusMessage = { kind: 'session', userId: USER.toLowerCase() };
  const decoded = (p: Published): unknown => JSON.parse(p.content.toString('utf8'));

  it('sends a message of this process to the exchange with its routing key, marked with the id of this process', async () => {
    const model = new FakeModel();
    const { relay } = setup(() => Promise.resolve(model), undefined, SELF);
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    relay.send({ kind: 'access', orgId: ORG, userId: null });
    relay.send(session);
    expect(model.channel.published.map((p) => [p.exchange, p.routingKey, p.options.headers?.[ORIGIN_HEADER], p.options.contentType])).toEqual([
      [REALTIME_EXCHANGE, `access.${ORG.toLowerCase()}`, SELF, 'application/json'],
      [REALTIME_EXCHANGE, 'session', SELF, 'application/json'],
    ]);
    expect(decoded(model.channel.published[1] as Published)).toEqual({ kind: 'session', user_id: USER.toLowerCase() });
    expect(relay.sent).toBe(2);
    await relay.stop();
  });

  it('a random id per relay when none is given', () => {
    const a = setup(() => Promise.reject(new Error('down'))).relay;
    const b = setup(() => Promise.reject(new Error('down'))).relay;
    expect(a.instanceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.instanceId).not.toBe(b.instanceId);
  });

  it('skips its own copy coming back (echo), passes copies of other processes and unmarked ones', async () => {
    const model = new FakeModel();
    const { relay, published, lines } = setup(() => Promise.resolve(model), undefined, SELF);
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    const content = body({ kind: 'session', user_id: USER });
    deliver(model.channel, content, 'session', { [ORIGIN_HEADER]: SELF });
    expect(published).toEqual([]);
    expect(relay.echoesSkipped).toBe(1);
    deliver(model.channel, content, 'session', { [ORIGIN_HEADER]: '0190a5b0-0000-7000-8000-00000000eeee' });
    deliver(model.channel, content, 'session', {});
    deliver(model.channel, content, 'session');
    // Only an exact string is this process: a byte array with the same text is somebody else's (and is parsed and checked).
    deliver(model.channel, content, 'session', { [ORIGIN_HEADER]: Buffer.from(SELF) });
    deliver(model.channel, content, 'session', { [ORIGIN_HEADER]: SELF.toUpperCase() });
    expect(published).toHaveLength(5);
    expect(relay.echoesSkipped).toBe(1);
    expect(model.channel.acked).toHaveLength(6);
    expect(lines.filter((line) => line.startsWith('ws.relay_message_dropped'))).toEqual([]);
    await relay.stop();
  });

  it('a foreign copy is still checked: the origin header never lets a malformed message through', async () => {
    const model = new FakeModel();
    const { relay, published, lines } = setup(() => Promise.resolve(model), undefined, SELF);
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    deliver(model.channel, body({ kind: 'session', user_id: 'not-an-id' }), 'session', { [ORIGIN_HEADER]: 'another' });
    expect(published).toEqual([]);
    expect(lines.some((line) => line.startsWith('ws.relay_message_dropped') && line.includes('"code":"invalid"'))).toBe(true);
    await relay.stop();
  });

  it('waits while the broker is away and sends in order once connected', async () => {
    const model = new FakeModel();
    const attempts: (FakeModel | Error)[] = [new Error('down'), model];
    const { relay } = setup(() => {
      const next = attempts.shift();
      return next instanceof FakeModel ? Promise.resolve(next) : Promise.reject(next ?? new Error('none'));
    });
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(relay.connected).toBe(false);
    relay.send({ kind: 'access', orgId: ORG, userId: USER });
    relay.send(session);
    expect(relay.pending).toBe(2);
    await vi.advanceTimersByTimeAsync(50);
    expect(relay.connected).toBe(true);
    expect(model.channel.published.map((p) => p.routingKey)).toEqual([`access.${ORG.toLowerCase()}`, 'session']);
    expect(relay.pending).toBe(0);
    await relay.stop();
  });

  it('a waiting message older than PENDING_MAX_AGE_MS is dropped and counted, never sent', async () => {
    const model = new FakeModel();
    let up = false;
    const { relay, lines } = setup(() => (up ? Promise.resolve(model) : Promise.reject(new Error('down'))));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    relay.send(session);
    await vi.advanceTimersByTimeAsync(PENDING_MAX_AGE_MS - 1_000);
    relay.send({ kind: 'access', orgId: ORG, userId: null });
    await vi.advanceTimersByTimeAsync(1_001);
    up = true;
    await vi.advanceTimersByTimeAsync(1_000); // the next attempt (backoff capped at 1 s)
    expect(relay.connected).toBe(true);
    expect(model.channel.published.map((p) => p.routingKey)).toEqual([`access.${ORG.toLowerCase()}`]);
    expect(lines.filter((line) => line.startsWith('ws.relay_publish_dropped'))).toEqual([
      'ws.relay_publish_dropped {"name":"RelayMessageError","code":"expired","count":1}',
    ]);
    await relay.stop();
  });

  it('the waiting queue is bounded: the oldest are dropped and counted', async () => {
    const { relay, lines } = setup(() => Promise.reject(new Error('down')));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < MAX_PENDING + 3; i += 1) relay.send(session);
    expect(relay.pending).toBe(MAX_PENDING);
    await relay.stop();
    const dropped = lines.filter((line) => line.startsWith('ws.relay_publish_dropped'));
    expect(dropped.join('\n')).toContain('"code":"overflow"');
    expect(dropped.reduce((sum, line) => sum + Number(/"count":(\d+)/.exec(line)?.[1] ?? 0), 0)).toBe(3);
    expect(lines.filter((line) => line.startsWith('ws.relay_pending_discarded'))).toEqual([`ws.relay_pending_discarded {"count":${MAX_PENDING}}`]);
  });

  it('at most MAX_UNCONFIRMED in flight: the rest waits for confirmations', async () => {
    const model = new FakeModel();
    const { relay } = setup(() => Promise.resolve(model));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < MAX_UNCONFIRMED + 2; i += 1) relay.send(session);
    expect(model.channel.published).toHaveLength(MAX_UNCONFIRMED);
    expect(relay.pending).toBe(2);
    model.channel.published[0]?.confirm(null);
    expect(model.channel.published).toHaveLength(MAX_UNCONFIRMED + 1);
    model.channel.published[1]?.confirm(null);
    expect(model.channel.published).toHaveLength(MAX_UNCONFIRMED + 2);
    expect(relay.pending).toBe(0);
    await relay.stop();
  });

  it('a confirmation that arrives inside publish does not send a message twice', async () => {
    const model = new FakeModel();
    const publish = model.channel.publish.bind(model.channel);
    model.channel.publish = (exchange, routingKey, content, options, confirm) => {
      const result = publish(exchange, routingKey, content, options, confirm);
      confirm(null);
      return result;
    };
    const { relay } = setup(() => Promise.resolve(model));
    relay.send(session);
    relay.send({ kind: 'access', orgId: ORG, userId: null });
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(model.channel.published.map((p) => p.routingKey)).toEqual(['session', `access.${ORG.toLowerCase()}`]);
    await relay.stop();
  });

  it('a refused message is counted and not sent again (at-most-once)', async () => {
    const model = new FakeModel();
    const { relay, lines } = setup(() => Promise.resolve(model));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    relay.send(session);
    model.channel.published[0]?.confirm(new Error('message nacked'));
    expect(model.channel.published).toHaveLength(1);
    expect(lines.some((line) => line.startsWith('ws.relay_publish_dropped') && line.includes('"code":"nacked"'))).toBe(true);
    await relay.stop();
  });

  it('a publish that throws keeps the message for the next connection, sent there once', async () => {
    const first = new FakeModel();
    const second = new FakeModel();
    const models = [first, second];
    const { relay } = setup(() => Promise.resolve(models.shift() ?? second));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    first.channel.publishThrows = true;
    relay.send(session);
    relay.send({ kind: 'access', orgId: ORG, userId: null });
    expect(relay.pending).toBe(2);
    // The relay closed that connection itself, so the reconnect follows even if the broker never reports the channel as lost.
    expect(first.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(relay.connected).toBe(true);
    expect(first.channel.published).toEqual([]);
    expect(second.channel.published.map((p) => p.routingKey)).toEqual(['session', `access.${ORG.toLowerCase()}`]);
    await relay.stop();
  });

  it('a closed channel stops publishing on it at once', async () => {
    const first = new FakeModel();
    const second = new FakeModel();
    const models = [first, second];
    const { relay } = setup(() => Promise.resolve(models.shift() ?? second));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    first.channel.emit('close');
    relay.send(session);
    expect(first.channel.published).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);
    expect(second.channel.published.map((p) => p.routingKey)).toEqual(['session']);
    await relay.stop();
  });

  it('an event too large for the other instances is not sent; nothing is sent after stop', async () => {
    const model = new FakeModel();
    const { relay, lines } = setup(() => Promise.resolve(model));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    const huge = { ...incident, org_id: ORG.toLowerCase(), env_id: ENV.toLowerCase(), data: { ...incident.data, pad: 'x'.repeat(MAX_RELAY_BYTES) } };
    relay.send({ kind: 'event', event: huge as unknown as WsServerEvent });
    expect(model.channel.published).toEqual([]);
    expect(lines.some((line) => line.startsWith('ws.relay_publish_dropped') && line.includes('"code":"too_large"'))).toBe(true);
    expect(lines.join('\n')).not.toContain('xxxxxxxx');
    await relay.stop();
    relay.send(session);
    expect(model.channel.published).toEqual([]);
    expect(relay.pending).toBe(0);
  });
});

describe('RealtimeRelay: review round 1 of T-188', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function make(connect: () => Promise<FakeModel>, onResume?: () => void) {
    const lines: string[] = [];
    const log = (event: string, fields?: object): void => {
      lines.push(`${event} ${JSON.stringify(fields ?? {})}`);
    };
    const relay = new RealtimeRelay(
      { url: 'amqp://broker/v', random: () => 0, backoff: { initialMs: 100, maxMs: 1000, factor: 2 }, now: () => Date.now(), connect: connect as unknown as () => Promise<ChannelModel> },
      { publish: () => undefined, subscribe: () => () => undefined },
      { info: log, warn: log, error: (event: string) => lines.push(event) },
      onResume === undefined ? {} : { onResume },
    );
    return { relay, lines };
  }
  const session: BusMessage = { kind: 'session', userId: USER.toLowerCase() };
  const dropped = (lines: readonly string[], code: string): number =>
    lines.filter((line) => line.startsWith('ws.relay_publish_dropped') && line.includes(`"code":"${code}"`)).reduce((sum, line) => sum + Number(/"count":(\d+)/.exec(line)?.[1] ?? 0), 0);

  it('a message sent after stop is counted and logged as closed, never silent', async () => {
    const model = new FakeModel();
    const { relay, lines } = make(() => Promise.resolve(model));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    await relay.stop();
    relay.send(session);
    relay.send(session);
    expect(model.channel.published).toEqual([]);
    expect(dropped(lines, 'closed')).toBe(1); // the first at once, the second with the next minute
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dropped(lines, 'closed')).toBe(2);
  });

  it('a publish that throws anything but a closed channel drops that message as internal; the rest goes on, no reconnect', async () => {
    const model = new FakeModel();
    model.channel.publishFails = (key) => (key === 'session' ? new TypeError('bad message') : null);
    const connect = vi.fn(() => Promise.resolve(model));
    const { relay, lines } = make(connect);
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    relay.send(session);
    relay.send({ kind: 'access', orgId: ORG, userId: null });
    expect(model.channel.published.map((p) => p.routingKey)).toEqual([`access.${ORG.toLowerCase()}`]);
    expect(relay.pending).toBe(0);
    expect(dropped(lines, 'internal')).toBe(1);
    expect(model.closed).toBe(false);
    expect(connect).toHaveBeenCalledTimes(1);
    // The slot of the dropped message is free again: MAX_UNCONFIRMED is not eaten by failures.
    model.channel.publishFails = null;
    for (let i = 0; i < MAX_UNCONFIRMED - 1; i += 1) relay.send(session);
    expect(model.channel.published).toHaveLength(MAX_UNCONFIRMED);
    expect(relay.pending).toBe(0);
    await relay.stop();
  });

  it('a confirmation inside a publish that then throws (channel closed): requeued and sent once later, never counted as nacked', async () => {
    const first = new FakeModel();
    const second = new FakeModel();
    const models = [first, second];
    let late: ((error: unknown) => void) | null = null;
    first.channel.publish = (_exchange, _key, _content, _options, confirm) => {
      confirm(new Error('message nacked'));
      late = confirm;
      throw closedChannel();
    };
    const { relay, lines } = make(() => Promise.resolve(models.shift() ?? second));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    relay.send(session);
    expect(relay.pending).toBe(1);
    // A callback of the failed call that comes even later changes nothing either.
    (late as ((error: unknown) => void) | null)?.(new Error('message nacked'));
    await vi.advanceTimersByTimeAsync(50);
    expect(second.channel.published.map((p) => p.routingKey)).toEqual(['session']);
    expect(dropped(lines, 'nacked')).toBe(0);
    expect(relay.sent).toBe(1);
    await relay.stop();
  });

  it('a nack that arrives inside a publish that returns is counted once', async () => {
    const model = new FakeModel();
    model.channel.publish = (_exchange, _key, _content, _options, confirm) => {
      confirm(new Error('message nacked'));
      confirm(new Error('message nacked'));
      return true;
    };
    const { relay, lines } = make(() => Promise.resolve(model));
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    relay.send(session);
    expect(dropped(lines, 'nacked')).toBe(1);
    expect(relay.sent).toBe(1);
    await relay.stop();
  });

  it('onResume runs after a connect that ended a gap (lost connection, failed attempt), not after a first connect at once', async () => {
    const models = [new FakeModel(), new FakeModel(), new FakeModel()];
    const outcomes: (FakeModel | Error)[] = [models[0] as FakeModel, models[1] as FakeModel, new Error('down'), models[2] as FakeModel];
    const resumes = vi.fn();
    const { relay } = make(() => {
      const next = outcomes.shift();
      return next instanceof FakeModel ? Promise.resolve(next) : Promise.reject(next ?? new Error('none'));
    }, resumes);
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(relay.connected).toBe(true);
    expect(resumes).not.toHaveBeenCalled();
    models[0]?.emit('close');
    await vi.advanceTimersByTimeAsync(50);
    expect(relay.connected).toBe(true);
    expect(resumes).toHaveBeenCalledTimes(1);
    models[1]?.emit('close');
    await vi.advanceTimersByTimeAsync(50); // fails
    expect(resumes).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(relay.connected).toBe(true);
    expect(resumes).toHaveBeenCalledTimes(2);
    await relay.stop();
  });

  it('a first connect after failed attempts (the broker was down at start) resumes too; a failing onResume is logged, the relay stays up', async () => {
    const model = new FakeModel();
    const outcomes: (FakeModel | Error)[] = [new Error('down'), model];
    const { relay, lines } = make(
      () => {
        const next = outcomes.shift();
        return next instanceof FakeModel ? Promise.resolve(next) : Promise.reject(next ?? new Error('none'));
      },
      () => {
        throw new Error('hub gone');
      },
    );
    relay.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(relay.connected).toBe(true);
    expect(lines).toContain('ws.relay_resume_failed');
    relay.send(session);
    expect(model.channel.published).toHaveLength(1);
    await relay.stop();
  });

  it('a consumer cancelled by the broker (null message) drops the connection and reconnects, never a silently dead feed (T-360)', async () => {
    const first = new FakeModel();
    const second = new FakeModel();
    const models = [first, second];
    const resumes = vi.fn();
    const { relay, lines } = make(() => Promise.resolve(models.shift() ?? second), resumes);
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(relay.connected).toBe(true);
    first.channel.consumer?.(null);
    // At once: nothing more is published on the cancelled connection, and it is closed.
    relay.send(session);
    expect(first.channel.published).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.closed).toBe(true);
    expect(relay.connected).toBe(false);
    expect(lines.some((line) => line.startsWith('ws.relay_consumer_cancelled'))).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(relay.connected).toBe(true);
    // The feed had a gap: the connections check their access again; the waiting message goes out on the new connection.
    expect(resumes).toHaveBeenCalledTimes(1);
    expect(second.channel.published).toHaveLength(1);
    // The new consumer works.
    const received = second.channel.acked.length;
    deliver(second.channel, body({ kind: 'session', user_id: USER }));
    expect(second.channel.acked).toHaveLength(received + 1);
    await relay.stop();
  });

  it('a cancel after stop does nothing more', async () => {
    const model = new FakeModel();
    const connect = vi.fn(() => Promise.resolve(model));
    const { relay } = make(connect);
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    await relay.stop();
    model.channel.consumer?.(null);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(1);
  });
});

describe('toWire', () => {
  it('is read back by parseRelayMessage as the same message, with its routing key, lower-cased', () => {
    const event = parseRelayMessage(body({ kind: 'event', event: incident }));
    const messages: BusMessage[] = [
      event,
      { kind: 'access', orgId: ORG, userId: USER },
      { kind: 'access', orgId: ORG, userId: null },
      { kind: 'session', userId: USER },
    ];
    for (const message of messages) {
      const wire = toWire(message);
      const lower = message.kind === 'access' ? { ...message, orgId: message.orgId.toLowerCase(), userId: message.userId?.toLowerCase() ?? null } : message.kind === 'session' ? { ...message, userId: message.userId.toLowerCase() } : message;
      expect(parseRelayMessage(wire.body, wire.routingKey)).toEqual(lower);
    }
    expect(toWire({ kind: 'access', orgId: ORG, userId: null }).routingKey).toBe(`access.${ORG.toLowerCase()}`);
    expect(toWire(event).routingKey).toBe(`event.${ORG.toLowerCase()}`);
    expect(toWire({ kind: 'session', userId: USER }).routingKey).toBe('session');
  });
});
