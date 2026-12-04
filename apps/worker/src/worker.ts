// Composition of the worker process: scheduler (dozor_system) and run consumers (dozor_app) on one reconnecting AMQP connection.
import { createAppDatabase, createSystemDatabase } from '@dozor/database/client';
import { Redis } from 'ioredis';
import { Broker } from './amqp/broker.ts';
import type { WorkerConfig } from './config.ts';
import { redisClaims } from './jobs/claims.ts';
import { RunConsumer } from './jobs/consumer.ts';
import type { Logger } from './logger.ts';
import { ResultWriter } from './results/writer.ts';
import type { CheckRunner } from './runner/runner.ts';
import { Scheduler } from './schedule/scheduler.ts';

export interface WorkerDeps {
  readonly logger: Logger;
  /** Required when the worker has locations to run. T-171 provides the isolated runner. */
  readonly runner: CheckRunner | null;
  /** Prefix of the Redis keys (tests use their own). */
  readonly redisPrefix?: string;
  readonly now?: () => number;
  readonly tickMs?: number;
}

export interface RunningWorker {
  readonly scheduler: Scheduler | null;
  readonly consumer: RunConsumer | null;
  readonly broker: Broker;
  /** Graceful stop: no new claims or deliveries, runs in progress finish within `graceMs` (default 12 s), then everything closes. */
  close(graceMs?: number): Promise<void>;
}

const noModels = (): Record<string, never> => ({});

export async function startWorker(config: WorkerConfig, deps: WorkerDeps): Promise<RunningWorker> {
  const { logger } = deps;
  if (config.locations.length > 0 && deps.runner === null)
    throw new Error('WORKER_LOCATIONS is set, but no check runner is available');
  const broker = new Broker({ url: config.amqpUrl, logger, connectionName: 'dozor-worker' });
  const closers: (() => Promise<void>)[] = [];
  let scheduler: Scheduler | null = null;
  let consumer: RunConsumer | null = null;
  try {
    if (config.locations.length > 0 && deps.runner !== null) {
      const app = createAppDatabase(config.appDatabase, noModels);
      closers.push(() => app.close());
      const redis = new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2, enableOfflineQueue: true });
      redis.on('error', (error: Error) => {
        logger.warn('redis.error', { reason: error.name });
      });
      await redis.connect();
      closers.push(async () => {
        await redis.quit().catch(() => redis.disconnect());
      });
      consumer = new RunConsumer({
        broker,
        locations: config.locations,
        runner: deps.runner,
        writer: new ResultWriter(app),
        claims: redisClaims(redis, deps.redisPrefix ?? 'dozor:'),
        logger,
        prefetch: config.prefetch,
        ...(deps.now === undefined ? {} : { now: deps.now }),
      });
    }
    await broker.start();
    if (config.scheduler) {
      const system = createSystemDatabase(config.systemDatabase, noModels);
      closers.push(() => system.close());
      scheduler = new Scheduler({
        db: system,
        broker,
        logger,
        ...(deps.now === undefined ? {} : { now: deps.now }),
        ...(deps.tickMs === undefined ? {} : { tickMs: deps.tickMs }),
      });
      scheduler.start();
    }
  } catch (error) {
    await broker.close();
    for (const close of closers.reverse()) await close().catch(() => undefined);
    throw error;
  }
  logger.info('worker.started', { locations: config.locations, scheduler: config.scheduler });
  const started = { scheduler, consumer };
  let closing: Promise<void> | null = null;
  return {
    ...started,
    broker,
    close(graceMs = 12_000) {
      closing ??= (async () => {
        await started.scheduler?.stop();
        await started.consumer?.stop(graceMs);
        await broker.close();
        for (const close of closers.reverse())
          await close().catch((error: unknown) => logger.error('worker.close_failed', error));
        logger.info('worker.stopped', {});
      })();
      return closing;
    },
  };
}
