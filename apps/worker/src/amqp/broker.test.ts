import { EventEmitter } from 'node:events';
import type { ChannelModel } from 'amqplib';
import { describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../logger.ts';
import { DELIVER_QUEUE } from '../notifier/core/topology.ts';
import { Broker, type BrokerOptions, BrokerUnavailableError, CONNECT_TIMEOUT_MS, withHeartbeat } from './broker.ts';

type Confirm = (error: Error | null) => void;

/**
 * A confirm channel that accepts the topology and confirms (or nacks) every publish, unless `refuse` is set: then, like RabbitMQ with
 * ACCESS_REFUSED, the broker closes the channel instead of confirming. As amqplib does, a close fails every unconfirmed callback.
 */
function fakeChannel(model: FakeModel) {
  const channel = Object.assign(new EventEmitter(), {
    closed: false,
    refuse: false,
    unconfirmed: [] as Confirm[],
    assertExchange: () => Promise.resolve({}),
    assertQueue: (queue: string) => {
      model.declared.push({ queue, connected: model.probe() });
      return Promise.resolve({});
    },
    bindQueue: () => Promise.resolve({}),
    publish: (
      _exchange: string,
      routingKey: string,
      _body: Buffer,
      _options: object,
      callback: Confirm,
    ) => {
      model.published.push(routingKey);
      channel.unconfirmed.push(callback);
      queueMicrotask(() => {
        if (channel.refuse) {
          channel.shut(Object.assign(new Error('ACCESS_REFUSED'), { code: 403 }));
          return;
        }
        const index = channel.unconfirmed.indexOf(callback);
        if (index < 0) return;
        channel.unconfirmed.splice(index, 1);
        callback(model.nack ? new Error('nack') : null);
      });
      return true;
    },
    close: vi.fn(() => {
      channel.shut();
      return Promise.resolve();
    }),
    /** Closed (by the broker, or by close()): emits close once, failing every unconfirmed callback (amqplib channel.js). */
    shut(error?: Error): void {
      if (channel.closed) return;
      channel.closed = true;
      if (error !== undefined) channel.emit('error', error);
      const lost = channel.unconfirmed.splice(0);
      for (const callback of lost) callback(new Error('channel closed'));
      channel.emit('close');
    },
  });
  return channel;
}

/** A connection whose first channel is the publisher; every further one (isolated channels) is kept in `channels`. */
class FakeModel extends EventEmitter {
  readonly published: string[] = [];
  /** Every queue declared on a channel of this connection, and whether the broker counted as connected at that moment (`probe`). */
  readonly declared: { queue: string; connected: boolean }[] = [];
  probe: () => boolean = () => false;
  nack = false;
  readonly channels: ReturnType<typeof fakeChannel>[] = [];
  get channel(): ReturnType<typeof fakeChannel> {
    return this.channels[0] ?? this.#first;
  }
  readonly #first = fakeChannel(this);
  createConfirmChannel = vi.fn(() => {
    const channel = this.channels.length === 0 ? this.#first : fakeChannel(this);
    this.channels.push(channel);
    return Promise.resolve(channel);
  });
  close = vi.fn(() => {
    for (const channel of this.channels) channel.shut();
    this.emit('close');
    return Promise.resolve();
  });
  /** The broker went away. */
  lose(): void {
    for (const channel of this.channels) channel.shut();
    this.emit('close', new Error('connection lost'));
  }
}

function setup(failures = 0, isolated?: BrokerOptions['isolated']) {
  const models: FakeModel[] = [];
  let left = failures;
  const connect = vi.fn(() => {
    if (left > 0) {
      left -= 1;
      return Promise.reject(new Error('ECONNREFUSED'));
    }
    const model = new FakeModel();
    model.probe = () => broker.connected;
    models.push(model);
    return Promise.resolve(model as unknown as ChannelModel);
  });
  const broker = new Broker({
    url: 'amqp://127.0.0.1',
    logger: silentLogger,
    connectionName: 'test',
    backoff: { initialMs: 1, maxMs: 4, factor: 2 },
    connect,
    ...(isolated === undefined ? {} : { isolated }),
  });
  return { broker, connect, models };
}

const message = { exchange: 'dozor.run', routingKey: 'fra', body: Buffer.from('{}'), options: {} };

describe('Broker', () => {
  it('retries the first connection with backoff, then runs every setup', async () => {
    const { broker, connect, models } = setup(3);
    const ran = vi.fn(() => Promise.resolve());
    broker.onConnect(ran);
    await broker.start();
    expect(connect).toHaveBeenCalledTimes(4);
    expect(ran).toHaveBeenCalledTimes(1);
    expect(broker.connected).toBe(true);
    await broker.publish([message, message]);
    expect(models[0]?.published).toEqual(['fra', 'fra']);
    await broker.close();
  });

  it('reconnects after a lost connection and runs the setups again', async () => {
    const { broker, models } = setup();
    const ran = vi.fn(() => Promise.resolve());
    broker.onConnect(ran);
    await broker.start();
    models[0]?.lose();
    expect(broker.connected).toBe(false);
    await expect(broker.publish([message])).rejects.toThrow(BrokerUnavailableError);
    await vi.waitFor(() => expect(broker.connected).toBe(true));
    expect(models).toHaveLength(2);
    expect(ran).toHaveBeenCalledTimes(2);
    await broker.publish([message]);
    expect(models[1]?.published).toEqual(['fra']);
    await broker.close();
  });

  it('declares the notifier queue before it counts as connected, on every connect (T-354)', async () => {
    const { broker, models } = setup();
    // what a setup (the delivery consumer) finds declared when it starts: the relay may already publish by then
    const seen: string[][] = [];
    broker.onConnect(() => {
      seen.push(models.at(-1)!.declared.map((d) => d.queue));
      return Promise.resolve();
    });
    await broker.start();
    models[0]?.lose();
    await vi.waitFor(() => expect(broker.connected).toBe(true));
    expect(models).toHaveLength(2);
    for (const model of models) {
      const notify = model.declared.filter((d) => d.queue === DELIVER_QUEUE);
      expect(notify).toEqual([{ queue: DELIVER_QUEUE, connected: false }]);
    }
    expect(seen).toHaveLength(2);
    for (const queues of seen) expect(queues).toContain(DELIVER_QUEUE);
    await broker.close();
  });

  it('fails a publish the broker does not confirm', async () => {
    const { broker, models } = setup();
    await broker.start();
    models[0]!.nack = true;
    await expect(broker.publish([message])).rejects.toThrow(BrokerUnavailableError);
    await broker.close();
  });

  it('a setup that fails closes the connection and is tried again', async () => {
    const { broker, models } = setup();
    let calls = 0;
    broker.onConnect(() => (calls++ === 0 ? Promise.reject(new Error('PRECONDITION_FAILED')) : Promise.resolve()));
    await broker.start();
    expect(models).toHaveLength(2);
    expect(models[0]?.close).toHaveBeenCalled();
    await broker.close();
  });

  it('does not reconnect after close', async () => {
    const { broker, connect, models } = setup();
    await broker.start();
    await broker.close();
    models[0]?.lose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(connect).toHaveBeenCalledTimes(1);
  });
});

describe('withHeartbeat', () => {
  it('adds the heartbeat to a URL without a query', () => {
    expect(withHeartbeat('amqp://127.0.0.1')).toContain('heartbeat=15');
    expect(new URL(withHeartbeat('amqp://u:p@host:5672/%2F')).searchParams.get('heartbeat')).toBe('15');
  });

  it('keeps an existing query, credentials, vhost and amqps', () => {
    const url = new URL(withHeartbeat('amqps://user:s3cret@host:5671/vh?frameMax=0x1000&channelMax=5'));
    expect(url.protocol).toBe('amqps:');
    expect(url.username).toBe('user');
    expect(url.password).toBe('s3cret');
    expect(url.pathname).toBe('/vh');
    expect(url.searchParams.get('frameMax')).toBe('0x1000');
    expect(url.searchParams.get('channelMax')).toBe('5');
    expect(url.searchParams.get('heartbeat')).toBe('15');
  });

  it('lets an explicit heartbeat in the URL win', () => {
    const url = 'amqp://host/?heartbeat=30&x=1';
    expect(withHeartbeat(url)).toBe(url);
    expect(withHeartbeat('amqp://host/?heartbeat=0')).toBe('amqp://host/?heartbeat=0');
  });

  it('is not fooled by a password containing "&heartbeat="', () => {
    const url = new URL(withHeartbeat('amqp://user:pa%26heartbeat%3D99ss@host/'));
    expect(url.searchParams.get('heartbeat')).toBe('15');
    expect(decodeURIComponent(url.password)).toBe('pa&heartbeat=99ss');
    const raw = new URL(withHeartbeat('amqp://user:pa&heartbeat=99ss@host/'));
    expect(raw.searchParams.get('heartbeat')).toBe('15');
    expect(raw.password).toContain('heartbeat');
  });

  it('leaves an unparsable URL to amqplib', () => {
    expect(withHeartbeat('not a url')).toBe('not a url');
  });
});

describe('Broker connect arguments', () => {
  it('passes the heartbeat in the URL and a socket timeout', async () => {
    const { broker, connect } = setup();
    await broker.start();
    const [url, socketOptions] = connect.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(new URL(url).searchParams.get('heartbeat')).toBe('15');
    expect(socketOptions).not.toHaveProperty('heartbeat');
    expect(socketOptions.timeout).toBe(CONNECT_TIMEOUT_MS);
    expect(socketOptions.clientProperties).toEqual({ connection_name: 'test' });
    await broker.close();
  });

  it('close does not hang on a connect that never settles', async () => {
    const broker = new Broker({
      url: 'amqp://127.0.0.1',
      logger: silentLogger,
      connectionName: 'test',
      connect: () => new Promise<ChannelModel>(() => undefined),
    });
    const started = broker.start();
    started.catch(() => undefined);
    // Fake timers are installed only after start(): the connect is already pending (it needs no timer), and only the timer that
    // close() arms for its bound must be fake, so the test advances time instead of really waiting 2 s.
    vi.useFakeTimers();
    try {
      const closing = broker.close();
      await vi.advanceTimersByTimeAsync(5_000);
      await closing;
      await expect(started).rejects.toThrow(BrokerUnavailableError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes a connection that arrives after close gave up waiting, and does not reconnect', async () => {
    const model = new FakeModel();
    let arrive: (m: ChannelModel) => void = () => undefined;
    const connect = vi.fn(() => new Promise<ChannelModel>((resolve) => (arrive = resolve)));
    const broker = new Broker({ url: 'amqp://127.0.0.1', logger: silentLogger, connectionName: 'test', backoff: { initialMs: 1, maxMs: 4, factor: 2 }, connect });
    const started = broker.start();
    started.catch(() => undefined);
    vi.useFakeTimers();
    try {
      const closing = broker.close();
      await vi.advanceTimersByTimeAsync(5_000);
      await closing;
    } finally {
      vi.useRealTimers();
    }
    expect(model.close).not.toHaveBeenCalled();
    arrive(model as unknown as ChannelModel);
    await vi.waitFor(() => expect(model.close).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(connect).toHaveBeenCalledTimes(1);
    expect(broker.connected).toBe(false);
  });
});

describe('Broker confirms', () => {
  it('fails a publish whose confirm never arrives', async () => {
    const model = new FakeModel();
    model.channel.publish = (_e: string, routingKey: string) => {
      model.published.push(routingKey);
      return true;
    };
    const broker = new Broker({
      url: 'amqp://127.0.0.1',
      logger: silentLogger,
      connectionName: 'test',
      confirmTimeoutMs: 20,
      connect: () => Promise.resolve(model as unknown as ChannelModel),
    });
    await broker.start();
    await expect(broker.publish([message])).rejects.toThrow('the broker did not confirm in time');
    await broker.close();
  });

  it('can publish from a setup (consumers may defer their first deliveries at once)', async () => {
    const { broker } = setup();
    broker.onConnect(() => broker.publish([message]));
    await broker.start();
    await broker.close();
  });
});

describe('Broker isolated channels (T-287)', () => {
  const realtime = { exchange: 'dozor.realtime', routingKey: 'event.org', body: Buffer.from('{}'), options: {} };

  /** A broker whose isolated backoff is exact (random 1: the delay is the ceiling 100, 200, 400 ... ms). */
  function exact(isolated: BrokerOptions['isolated']) {
    const models: FakeModel[] = [];
    const connect = vi.fn(() => {
      const model = new FakeModel();
      models.push(model);
      return Promise.resolve(model as unknown as ChannelModel);
    });
    const broker = new Broker({
      url: 'amqp://127.0.0.1',
      logger: silentLogger,
      connectionName: 'test',
      backoff: { initialMs: 100, maxMs: 10_000, factor: 2 },
      random: () => 1,
      connect,
      ...(isolated === undefined ? {} : { isolated }),
    });
    return { broker, connect, models };
  }

  it('opens each isolated channel on connect with its setup, apart from the publisher', async () => {
    const declared = vi.fn(() => Promise.resolve());
    const { broker, models } = setup(0, { realtime: declared });
    await broker.start();
    const model = models[0]!;
    expect(model.channels).toHaveLength(2);
    expect(declared).toHaveBeenCalledWith(model.channels[1]);
    expect(broker.connectedOn('realtime')).toBe(true);
    const onMain = vi.spyOn(model.channels[0]!, 'publish');
    const onIsolated = vi.spyOn(model.channels[1]!, 'publish');
    await broker.publishOn('realtime', [realtime]);
    expect(onIsolated).toHaveBeenCalledTimes(1);
    expect(onMain).not.toHaveBeenCalled();
    expect(() => broker.connectedOn('other')).toThrow(RangeError);
    await broker.close();
    expect(broker.connectedOn('realtime')).toBe(false);
  });

  it('a refused publish closes only the isolated channel: connection, publisher and consumers stay up; it comes back alone after a backoff', async () => {
    const declared = vi.fn(() => Promise.resolve());
    const { broker, connect, models } = exact({ realtime: declared });
    const consumers = vi.fn(() => Promise.resolve());
    broker.onConnect(consumers);
    await broker.start();
    const model = models[0]!;
    model.channels[1]!.refuse = true;
    vi.useFakeTimers();
    try {
      // fails at once, through the unconfirmed callback amqplib fails on close (not at the 5 s confirm timeout)
      await expect(broker.publishOn('realtime', [realtime])).rejects.toThrow('the broker did not confirm a message');
      expect(broker.connectedOn('realtime')).toBe(false);
      await expect(broker.publishOn('realtime', [realtime])).rejects.toThrow('the channel is not open');
      expect(broker.connected).toBe(true);
      expect(model.close).not.toHaveBeenCalled();
      await broker.publish([message]);
      await vi.advanceTimersByTimeAsync(100);
    } finally {
      vi.useRealTimers();
    }
    expect(broker.connectedOn('realtime')).toBe(true);
    expect(model.channels).toHaveLength(3);
    expect(declared).toHaveBeenCalledTimes(2);
    expect(consumers).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
    await broker.publishOn('realtime', [realtime]);
    await broker.close();
  });

  it('the backoff grows while the broker keeps refusing and starts over after a confirmed publish', async () => {
    const { broker, models } = exact({ realtime: () => Promise.resolve() });
    await broker.start();
    const model = models[0]!;
    const current = () => model.channels[model.channels.length - 1]!;
    /** Refuses one publish on the open channel, then measures when the channel is back: `ms` later, not a millisecond sooner. */
    const refusedThenBackAfter = async (ms: number): Promise<void> => {
      current().refuse = true;
      await expect(broker.publishOn('realtime', [realtime])).rejects.toThrow(BrokerUnavailableError);
      const before = model.channels.length;
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(model.channels).toHaveLength(before);
      expect(broker.connectedOn('realtime')).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(model.channels).toHaveLength(before + 1);
      expect(broker.connectedOn('realtime')).toBe(true);
    };
    vi.useFakeTimers();
    try {
      await refusedThenBackAfter(100);
      await refusedThenBackAfter(200);
      await refusedThenBackAfter(400);
      await broker.publishOn('realtime', [realtime]);
      await refusedThenBackAfter(100);
    } finally {
      vi.useRealTimers();
    }
    await broker.close();
  });

  it('a setup the broker refuses never fails the connect: the channel is retried alone with backoff until it succeeds', async () => {
    let refusals = 2;
    const declared = vi.fn(() => (refusals-- > 0 ? Promise.reject(Object.assign(new Error('ACCESS_REFUSED'), { code: 403 })) : Promise.resolve()));
    const { broker, connect, models } = setup(0, { realtime: declared });
    await broker.start();
    expect(broker.connected).toBe(true);
    expect(broker.connectedOn('realtime')).toBe(false);
    await vi.waitFor(() => expect(broker.connectedOn('realtime')).toBe(true));
    expect(declared).toHaveBeenCalledTimes(3);
    expect(models[0]!.channels[1]!.close).toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(models[0]!.close).not.toHaveBeenCalled();
    await broker.close();
  });

  it('goes down with a lost connection and comes back with the next one, without a warning or a retry of its own', async () => {
    const declared = vi.fn(() => Promise.resolve());
    const warned: string[] = [];
    const models: FakeModel[] = [];
    const broker = new Broker({
      url: 'amqp://127.0.0.1',
      logger: { ...silentLogger, warn: (event: string) => void warned.push(event) },
      connectionName: 'test',
      backoff: { initialMs: 1, maxMs: 4, factor: 2 },
      connect: () => {
        const model = new FakeModel();
        models.push(model);
        return Promise.resolve(model as unknown as ChannelModel);
      },
      isolated: { realtime: declared },
    });
    await broker.start();
    models[0]!.lose();
    await Promise.resolve();
    expect(warned).toEqual(['amqp.connection_lost']);
    expect(broker.connectedOn('realtime')).toBe(false);
    await expect(broker.publishOn('realtime', [realtime])).rejects.toThrow(BrokerUnavailableError);
    await vi.waitFor(() => expect(broker.connectedOn('realtime')).toBe(true));
    expect(models).toHaveLength(2);
    expect(declared).toHaveBeenCalledTimes(2);
    // opened once per connection: no retry of the first connection's channel ran beside the reconnect
    expect(models[0]!.createConfirmChannel).toHaveBeenCalledTimes(2);
    expect(warned).not.toContain('amqp.isolated_channel_closed');
    await broker.close();
  });

  it('an open stuck on a lost connection never blocks the open on the next one', async () => {
    let calls = 0;
    const stuck: { release?: () => void } = {};
    // 1st: refused at connect; 2nd (the retry on the first connection): hangs; 3rd (the next connection): fine
    const declared = vi.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error('ACCESS_REFUSED'));
      if (calls === 2) return new Promise<void>((resolve) => (stuck.release = resolve));
      return Promise.resolve();
    });
    const { broker, models } = exact({ realtime: declared });
    // fake from the start: the retry of the refused setup is armed during the connect
    vi.useFakeTimers();
    try {
      await broker.start();
      await vi.advanceTimersByTimeAsync(100);
      expect(declared).toHaveBeenCalledTimes(2);
      models[0]!.lose();
      // the reconnect (100 ms) opens the channel on the new connection although the old open is still pending
      await vi.advanceTimersByTimeAsync(100);
    } finally {
      vi.useRealTimers();
    }
    expect(models).toHaveLength(2);
    expect(declared).toHaveBeenCalledTimes(3);
    expect(broker.connectedOn('realtime')).toBe(true);
    const open = models[1]!.channels[1]!;
    // the stuck open finishes late: it never replaces the channel of the current connection
    stuck.release?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await broker.publishOn('realtime', [realtime]);
    expect(models[1]!.channels[1]).toBe(open);
    await broker.close();
  });

  it('no retry timer survives close()', async () => {
    const { broker, models } = exact({ realtime: () => Promise.resolve() });
    await broker.start();
    vi.useFakeTimers();
    try {
      models[0]!.channels[1]!.shut(new Error('ACCESS_REFUSED'));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await broker.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(models[0]!.createConfirmChannel).toHaveBeenCalledTimes(2);
  });

  it('close() while an open awaits its setup: the channel is closed, never kept, no retry is left', async () => {
    const pending: { finish?: () => void } = {};
    const declared = vi.fn(() => new Promise<void>((resolve) => (pending.finish = resolve)));
    const { broker, models } = exact({ realtime: declared });
    const started = broker.start();
    started.catch(() => undefined);
    await vi.waitFor(() => expect(declared).toHaveBeenCalledTimes(1));
    const closing = broker.close();
    pending.finish?.();
    await closing;
    await expect(started).rejects.toThrow(BrokerUnavailableError);
    const isolated = models[0]!.channels[1]!;
    expect(isolated.close).toHaveBeenCalled();
    expect(broker.connectedOn('realtime')).toBe(false);
    expect(models[0]!.close).toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(models[0]!.createConfirmChannel).toHaveBeenCalledTimes(2);
  });
});
