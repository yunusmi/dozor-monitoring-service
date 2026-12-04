// The consumer on its channels: settling, requeue on a failed deferral, and subscribing again after a channel closes or is cancelled.
import { EventEmitter } from 'node:events';
import type { ChannelModel, ConsumeMessage } from 'amqplib';
import { describe, expect, it, vi } from 'vitest';
import { Broker } from '../amqp/broker.ts';
import { DELAY_HEADER, RETRY_EXCHANGE } from '../amqp/topology.ts';
import { silentLogger } from '../logger.ts';
import { inProcessRunner, type RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { memoryClaims } from './claims.ts';
import { RunConsumer } from './consumer.ts';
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
  prefetch = () => Promise.resolve({});
  consume = (queue: string, onMessage: (message: ConsumeMessage | null) => void) => {
    this.queue = queue;
    this.onMessage = onMessage;
    return Promise.resolve({ consumerTag: `tag-${queue}` });
  };
  cancel = () => Promise.resolve({});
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

async function setup(run: (job: RunJob) => Promise<RunResult> = () => Promise.resolve(ok)) {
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
    locations: ['fra'],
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

  it('does not subscribe again after stop', async () => {
    const { model, consumer, broker } = await setup();
    await consumer.stop(100);
    await model.consumers()[0]!.close();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(model.channels).toHaveLength(1);
    await broker.close();
  });
});
