// The consumer on its channels: settling, requeue on a failed deferral, and subscribing again after a channel closes or is cancelled.
import { EventEmitter } from 'node:events';
import type { ChannelModel, ConsumeMessage } from 'amqplib';
import { describe, expect, it, vi } from 'vitest';
import { Broker, DEFAULT_CONFIRM_TIMEOUT_MS } from '../amqp/broker.ts';
import { DEFAULT_SCOPE_TIMEOUT_MS } from '../schedule/scheduler.ts';
import { DELAY_HEADER, RETRY_EXCHANGE } from '../amqp/topology.ts';
import { silentLogger } from '../logger.ts';
import { inProcessRunner, type RunResult } from '../runner/runner.ts';
import { type CloudLocation, runKey } from '../schedule/slots.ts';
import { memoryClaims } from './claims.ts';
import { DEFAULT_PREFETCH, RunConsumer } from './consumer.ts';
import { encodeJob, type RunJob } from './job.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const NOW = 1_000_000;
const job: RunJob = {
  v: 1,
  key: runKey(ORG, CHECK, ENV, 'fra', NOW),
  orgId: ORG,
  checkId: CHECK,
  envId: ENV,
  location: 'fra',
  kind: 'http',
  slotAt: NOW,
  expiresAt: NOW + 30_000,
  timeoutMs: 5_000,
};
const ok: RunResult = { outcome: 'ok', latencyMs: 1, status: 200, error: null, payload: null };

type Confirm = 'ack' | 'nack' | 'never';

class FakeChannel extends EventEmitter {
  readonly acked: unknown[] = [];
  readonly nacked: { message: unknown; requeue: boolean | undefined }[] = [];
  readonly published: { exchange: string; headers: unknown }[] = [];
  onMessage: ((message: ConsumeMessage | null) => void) | null = null;
  queue: string | null = null;
  closed = false;
  constructor(private readonly confirm: () => Confirm) {
    super();
  }
  assertExchange = () => Promise.resolve({});
  assertQueue = () => Promise.resolve({});
  bindQueue = () => Promise.resolve({});
  readonly prefetched: number[] = [];
  prefetch = (count: number) => {
    this.prefetched.push(count);
    return Promise.resolve({});
  };
  consume = (queue: string, onMessage: (message: ConsumeMessage | null) => void) => {
    this.queue = queue;
    this.onMessage = onMessage;
    return Promise.resolve({ consumerTag: `tag-${queue}` });
  };
  cancel: (tag: string) => Promise<object> = () => Promise.resolve({});
  ack = (message: unknown) => {
    this.#open();
    this.acked.push(message);
  };
  nack = (message: unknown, _all?: boolean, requeue?: boolean) => {
    this.#open();
    this.nacked.push({ message, requeue });
  };
  publish = (
    exchange: string,
    _key: string,
    _body: Buffer,
    options: { headers?: unknown },
    callback: (e: Error | null) => void,
  ) => {
    this.published.push({ exchange, headers: options.headers });
    const mode = this.confirm();
    if (mode !== 'never') queueMicrotask(() => callback(mode === 'nack' ? new Error('nack') : null));
    return true;
  };
  close = () => {
    this.closed = true;
    this.emit('close');
    return Promise.resolve();
  };
  #open(): void {
    if (this.closed) throw new Error('Channel closed');
  }
}

class FakeModel extends EventEmitter {
  confirm: Confirm = 'ack';
  readonly channels: FakeChannel[] = [];
  readonly publisher = new FakeChannel(() => this.confirm);
  createConfirmChannel = () => Promise.resolve(this.publisher);
  createChannel = () => {
    const channel = new FakeChannel(() => this.confirm);
    this.channels.push(channel);
    return Promise.resolve(channel);
  };
  close = vi.fn(() => {
    this.emit('close');
    return Promise.resolve();
  });
  consumers(): FakeChannel[] {
    return this.channels.filter((channel) => !channel.closed && channel.onMessage !== null);
  }
}

interface SetupOptions {
  readonly locations?: readonly CloudLocation[];
  readonly prefetch?: number;
  readonly maxRuns?: number;
}

async function setup(run: (job: RunJob) => Promise<RunResult> = () => Promise.resolve(ok), options: SetupOptions = {}) {
  const model = new FakeModel();
  const broker = new Broker({
    url: 'amqp://127.0.0.1',
    logger: silentLogger,
    connectionName: 'test',
    confirmTimeoutMs: 30,
    connect: () => Promise.resolve(model as unknown as ChannelModel),
  });
  const consumer = new RunConsumer({
    broker,
    locations: options.locations ?? ['fra'],
    ...(options.prefetch === undefined ? {} : { prefetch: options.prefetch }),
    ...(options.maxRuns === undefined ? {} : { maxRuns: options.maxRuns }),
    runner: inProcessRunner(run),
    writer: { exists: () => Promise.resolve(false), write: () => Promise.resolve('written' as const) },
    claims: memoryClaims(() => NOW),
    logger: silentLogger,
    now: () => NOW,
    random: () => 0,
  });
  await broker.start();
  return { model, broker, consumer };
}

const delivery = (): ConsumeMessage =>
  ({ content: encodeJob(job), fields: {}, properties: { headers: {}, messageId: job.key } }) as unknown as ConsumeMessage;

async function deliver(channel: FakeChannel, consumer: RunConsumer): Promise<ConsumeMessage> {
  const message = delivery();
  channel.onMessage?.(message);
  await vi.waitFor(() => expect(consumer.inFlight).toBe(0));
  return message;
}

const failing = () => Promise.reject(new Error('runner crashed'));

describe('claimed copies', () => {
  const build = (nowMs: number) => {
    const claims = memoryClaims(() => nowMs);
    const consumer = new RunConsumer({
      broker: new Broker({ url: 'amqp://127.0.0.1', logger: silentLogger, connectionName: 'test' }),
      locations: ['fra'],
      runner: inProcessRunner(() => Promise.resolve(ok)),
      writer: { exists: () => Promise.resolve(false), write: () => Promise.resolve('written' as const) },
      claims,
      logger: silentLogger,
      now: () => nowMs,
    });
    return { claims, consumer };
  };
  const body = encodeJob(job);

  it('is deferred by the largest tier within the claim and never past expiresAt', async () => {
    const { claims, consumer } = build(NOW);
    await claims.acquire(job.key, 'other', 40_000); // claim outlives the job (30 s): the deadline limits
    expect(await consumer.decide({ body, location: 'fra', attempt: 0 })).toMatchObject({ kind: 'defer', reason: 'claimed', delayMs: 15_000 });
  });

  it('is deferred by a shorter tier when the claim ends sooner, at least 1 s', async () => {
    const { claims, consumer } = build(NOW);
    await claims.acquire(job.key, 'other', 7_000);
    expect(await consumer.decide({ body, location: 'fra', attempt: 0 })).toMatchObject({ delayMs: 5_000 });
    const second = build(NOW + 29_900);
    await second.claims.acquire(job.key, 'other', 60_000);
    expect(await second.consumer.decide({ body, location: 'fra', attempt: 0 })).toMatchObject({ delayMs: 1_000 });
  });
});

describe('timeouts', () => {
  it('the publisher confirm timeout is shorter than the scheduler claim scope', () => {
    expect(DEFAULT_CONFIRM_TIMEOUT_MS).toBeLessThan(DEFAULT_SCOPE_TIMEOUT_MS);
  });
});

describe('RunConsumer on its channel', () => {
  it('acknowledges a run that was written', async () => {
    const { model, consumer, broker } = await setup();
    const channel = model.consumers()[0]!;
    expect(channel.queue).toBe('dozor.run.fra');
    const message = await deliver(channel, consumer);
    expect(channel.acked).toEqual([message]);
    await broker.close();
  });

  it('defers a failed run into the retry tier and acknowledges the original', async () => {
    const { model, consumer, broker } = await setup(failing);
    const channel = model.consumers()[0]!;
    await deliver(channel, consumer);
    expect(model.publisher.published).toEqual([
      { exchange: RETRY_EXCHANGE, headers: { 'x-dozor-attempt': 1, [DELAY_HEADER]: '1s' } },
    ]);
    expect(channel.acked).toHaveLength(1);
    await broker.close();
  });

  it('requeues the message when the deferral is not confirmed', async () => {
    const { model, consumer, broker } = await setup(failing);
    model.confirm = 'nack';
    const channel = model.consumers()[0]!;
    const message = await deliver(channel, consumer);
    expect(channel.acked).toHaveLength(0);
    expect(channel.nacked).toEqual([{ message, requeue: true }]);
    await broker.close();
  });

  it('requeues the message when the confirm times out', async () => {
    const { model, consumer, broker } = await setup(failing);
    model.confirm = 'never';
    const channel = model.consumers()[0]!;
    const message = await deliver(channel, consumer);
    expect(channel.nacked).toEqual([{ message, requeue: true }]);
    await broker.close();
  });

  it('subscribes again when its channel closes on its own', async () => {
    const { model, consumer, broker } = await setup();
    const first = model.consumers()[0]!;
    first.emit('error', Object.assign(new Error('PRECONDITION_FAILED'), { code: 406 }));
    await first.close();
    await vi.waitFor(() => expect(model.consumers()).toHaveLength(1));
    const second = model.consumers()[0]!;
    expect(second).not.toBe(first);
    expect(second.queue).toBe('dozor.run.fra');
    expect(consumer.subscribed).toEqual(['fra']);
    const message = await deliver(second, consumer);
    expect(second.acked).toEqual([message]);
    await broker.close();
  });

  it('subscribes again when the server cancels the consumer', async () => {
    const { model, consumer, broker } = await setup();
    const first = model.consumers()[0]!;
    first.onMessage?.(null);
    await vi.waitFor(() => expect(first.closed).toBe(true));
    await vi.waitFor(() => expect(model.consumers()).toHaveLength(1));
    expect(model.consumers()[0]).not.toBe(first);
    expect(consumer.subscribed).toEqual(['fra']);
    await broker.close();
  });

  it('registers no consumer when stop runs while the consumer is being set up', async () => {
    const model = new FakeModel();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const cancelled: string[] = [];
    model.createChannel = () => {
      const channel = new FakeChannel(() => model.confirm);
      channel.consume = (queue: string, onMessage: (message: ConsumeMessage | null) => void) => {
        channel.queue = queue;
        channel.onMessage = onMessage;
        return gate.then(() => ({ consumerTag: `tag-${queue}` }));
      };
      channel.cancel = (tag: string) => {
        cancelled.push(tag);
        return Promise.resolve({});
      };
      model.channels.push(channel);
      return Promise.resolve(channel);
    };
    const broker = new Broker({
      url: 'amqp://127.0.0.1',
      logger: silentLogger,
      connectionName: 'test',
      connect: () => Promise.resolve(model as unknown as ChannelModel),
    });
    const consumer = new RunConsumer({
      broker,
      locations: ['fra'],
      runner: inProcessRunner(() => Promise.resolve(ok)),
      writer: { exists: () => Promise.resolve(false), write: () => Promise.resolve('written' as const) },
      claims: memoryClaims(() => NOW),
      logger: silentLogger,
      now: () => NOW,
    });
    const started = broker.start();
    await vi.waitFor(() => expect(model.channels).toHaveLength(1));
    await consumer.stop(50);
    release();
    await started;
    expect(cancelled).toEqual(['tag-dozor.run.fra']);
    expect(model.channels[0]!.closed).toBe(true);
    expect(consumer.subscribed).toEqual([]);
    await broker.close();
  });

  it('does not handle a message delivered after stop', async () => {
    const { model, consumer, broker } = await setup();
    const channel = model.consumers()[0]!;
    await consumer.stop(50);
    channel.onMessage?.(delivery());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(consumer.inFlight).toBe(0);
    expect(channel.acked).toHaveLength(0);
    await broker.close();
  });

  it('does not subscribe again after stop', async () => {
    const { model, consumer, broker } = await setup();
    await consumer.stop(100);
    await model.consumers()[0]!.close();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(model.channels).toHaveLength(1);
    await broker.close();
  });
});

describe('prefetch within the runner threads (T-171 review N1)', () => {
  it('every location channel gets the capped prefetch: all locations together never exceed the threads', async () => {
    const { model, consumer, broker } = await setup(undefined, { locations: ['fra', 'hel', 'msk'], prefetch: 16, maxRuns: 10 });
    expect(consumer.prefetch).toBe(3);
    const channels = model.consumers();
    expect(channels.map((channel) => channel.queue).sort()).toEqual(['dozor.run.fra', 'dozor.run.hel', 'dozor.run.msk']);
    for (const channel of channels) expect(channel.prefetched).toEqual([3]);
    expect(channels.reduce((sum, channel) => sum + (channel.prefetched[0] ?? 0), 0)).toBeLessThanOrEqual(10);
    await broker.close();
  });

  it('a channel subscribed again keeps the capped prefetch', async () => {
    const { model, consumer, broker } = await setup(undefined, { locations: ['fra', 'hel'], prefetch: 16, maxRuns: 9 });
    const first = model.consumers().find((channel) => channel.queue === 'dozor.run.fra')!;
    await first.close();
    await vi.waitFor(() => expect(model.consumers()).toHaveLength(2));
    const second = model.consumers().find((channel) => channel.queue === 'dozor.run.fra')!;
    expect(second).not.toBe(first);
    expect(second.prefetched).toEqual([4]);
    expect(consumer.subscribed.length).toBe(2);
    await broker.close();
  });

  it('without a cap the prefetch is what was asked (default 16)', async () => {
    const asked = await setup(undefined, { prefetch: 5 });
    expect(asked.model.consumers()[0]!.prefetched).toEqual([5]);
    await asked.broker.close();
    const plain = await setup();
    expect(plain.model.consumers()[0]!.prefetched).toEqual([DEFAULT_PREFETCH]);
    await plain.broker.close();
  });
});
