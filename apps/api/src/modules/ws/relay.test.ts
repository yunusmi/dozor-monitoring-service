import { EventEmitter } from 'node:events';
import type { ChannelModel, ConsumeMessage } from 'amqplib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BusMessage, RealtimeBus } from './bus.ts';
import { MAX_RELAY_BYTES, parseRelayMessage, REALTIME_EXCHANGE, RealtimeRelay, RelayMessageError, relayDelay, withHeartbeat } from './relay.ts';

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

class FakeChannel extends EventEmitter {
  readonly acked: unknown[] = [];
  consumer: ((message: ConsumeMessage | null) => void) | null = null;
  readonly calls: string[] = [];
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
const deliver = (channel: FakeChannel, content: Buffer, routingKey = 'session'): void => {
  channel.consumer?.({ content, fields: { routingKey } } as unknown as ConsumeMessage);
};

describe('RealtimeRelay', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(connect: () => Promise<FakeModel>, observe?: (url: string, options: object) => void) {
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
        }) as unknown as () => Promise<ChannelModel> },
      bus,
      logger,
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
});
