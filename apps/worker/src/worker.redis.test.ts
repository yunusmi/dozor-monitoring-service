// The worker's Redis closer is bounded (T-298): a QUIT that never answers ends in disconnect().
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerConfig } from './config.ts';
import type { Logger } from './logger.ts';

const h = vi.hoisted(() => ({ quit: 'hang', disconnects: 0, quits: 0 }));

vi.mock('ioredis', () => ({
  Redis: class {
    on(): this {
      return this;
    }
    connect(): Promise<void> {
      return Promise.resolve();
    }
    quit(): Promise<string> {
      h.quits += 1;
      return h.quit === 'hang' ? new Promise<string>(() => undefined) : Promise.resolve('OK');
    }
    disconnect(): void {
      h.disconnects += 1;
    }
  },
}));
vi.mock('./amqp/broker.ts', () => ({ Broker: class { onConnect(): void {} start(): Promise<void> { return Promise.resolve(); } close(): Promise<void> { return Promise.resolve(); } } }));
vi.mock('@dozor/database/client', () => ({
  createAppDatabase: () => ({ close: () => Promise.resolve() }),
  createSystemDatabase: () => ({ close: () => Promise.resolve() }),
}));
vi.mock('./jobs/consumer.ts', () => ({
  prefetchWithin: (prefetch: number) => prefetch,
  RunConsumer: class { async stop(): Promise<void> {} },
}));

const { startWorker } = await import('./worker.ts');

const config = {
  appDatabase: {},
  systemDatabase: {},
  amqpUrl: 'amqp://localhost',
  redisUrl: 'redis://localhost',
  locations: ['eu'],
  scheduler: false,
  prefetch: 4,
  notifier: null,
} as unknown as WorkerConfig;
const logger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const deps = { logger, runner: { close: () => Promise.resolve() } as never, runnerThreads: 4 };

afterEach(() => {
  vi.useRealTimers();
  h.disconnects = 0;
  h.quits = 0;
});

describe('worker close(): Redis', () => {
  it('disconnects when QUIT does not answer within the timeout', async () => {
    h.quit = 'hang';
    const worker = await startWorker(config, deps);
    vi.useFakeTimers();
    const closing = worker.close(10);
    await vi.advanceTimersByTimeAsync(1_500);
    await closing;
    expect(h.quits).toBe(1);
    expect(h.disconnects).toBe(1);
  });

  it('does not disconnect when QUIT answers', async () => {
    h.quit = 'ok';
    const worker = await startWorker(config, deps);
    await worker.close(10);
    expect(h.quits).toBe(1);
    expect(h.disconnects).toBe(0);
  });
});
