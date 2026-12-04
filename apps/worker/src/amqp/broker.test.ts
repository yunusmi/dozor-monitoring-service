import { EventEmitter } from 'node:events';
import type { ChannelModel } from 'amqplib';
import { describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../logger.ts';
import { Broker, BrokerUnavailableError, CONNECT_TIMEOUT_MS, withHeartbeat } from './broker.ts';

/** A connection with a confirm channel that accepts the topology and confirms (or refuses) every publish. */
class FakeModel extends EventEmitter {
  confirm: (error: Error | null) => void = () => undefined;
  readonly published: string[] = [];
  nack = false;
  readonly channel = Object.assign(new EventEmitter(), {
    assertExchange: () => Promise.resolve({}),
    assertQueue: () => Promise.resolve({}),
    bindQueue: () => Promise.resolve({}),
    publish: (
      _exchange: string,
      routingKey: string,
      _body: Buffer,
      _options: object,
      callback: (error: Error | null) => void,
    ) => {
      this.published.push(routingKey);
      queueMicrotask(() => callback(this.nack ? new Error('nack') : null));
      return true;
    },
  });
  createConfirmChannel = () => Promise.resolve(this.channel);
  close = vi.fn(() => {
    this.emit('close');
    return Promise.resolve();
  });
  /** The broker went away. */
  lose(): void {
    this.emit('close', new Error('connection lost'));
  }
}

function setup(failures = 0) {
  const models: FakeModel[] = [];
  let left = failures;
  const connect = vi.fn(() => {
    if (left > 0) {
      left -= 1;
      return Promise.reject(new Error('ECONNREFUSED'));
    }
    const model = new FakeModel();
    models.push(model);
    return Promise.resolve(model as unknown as ChannelModel);
  });
  const broker = new Broker({
    url: 'amqp://127.0.0.1',
    logger: silentLogger,
    connectionName: 'test',
    backoff: { initialMs: 1, maxMs: 4, factor: 2 },
    connect,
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
