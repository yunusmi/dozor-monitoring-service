// Composition of the worker process: scheduler, round sweep, heartbeat sweep and escalation timer (dozor_system finds the work, dozor_app does it in
// the scope of the company) and run consumers (dozor_app) on one reconnecting AMQP connection. The result writer runs the incident
// engine. startWorker owns the check runner it is given: it closes it after the consumers stopped (and when the start fails).
import { type AppDatabase, createAppDatabase, createSystemDatabase } from '@dozor/database/client';
import { Redis } from 'ioredis';
import { Broker } from './amqp/broker.ts';
import type { WorkerConfig } from './config.ts';
import { Escalator } from './escalation/escalator.ts';
import { type EscalationParams, INTERIM_ESCALATION_PARAMS } from './escalation/params.ts';
import { EscalationTimer } from './escalation/timer.ts';
import { IncidentEngine } from './incidents/engine.ts';
import { HeartbeatSweep } from './checks/heartbeat/sweep.ts';
import { RoundSweeper } from './incidents/sweep.ts';
import { redisClaims } from './jobs/claims.ts';
import { prefetchWithin, RunConsumer } from './jobs/consumer.ts';
import type { Logger } from './logger.ts';
import { ResultWriter } from './results/writer.ts';
import type { CheckRunner } from './runner/runner.ts';
import { Scheduler } from './schedule/scheduler.ts';

export interface WorkerDeps {
  readonly logger: Logger;
  /** Required when the worker has locations to run (src/runner/index.ts checkRunner()). Closed by the worker. */
  readonly runner: CheckRunner | null;
  /**
   * Runs the runner takes at once (the threads of its pool, runner/index.ts poolSize). The prefetch per location is capped at
   * runnerThreads / locations so runs never wait for a thread; below one per location the worker refuses to start. Undefined: no
   * cap (an in-process runner of tests).
   */
  readonly runnerThreads?: number;
  /** Prefix of the Redis keys (tests use their own). */
  readonly redisPrefix?: string;
  readonly now?: () => number;
  readonly tickMs?: number;
  /** Tick of the round sweep (default 5 s). */
  readonly sweepTickMs?: number;
  /** Tick of the heartbeat sweep (default 1 s). */
  readonly heartbeatTickMs?: number;
  /** Tick of the escalation timer (default 5 s). */
  readonly escalationTickMs?: number;
  /** Answers of the open escalation questions (default INTERIM_ESCALATION_PARAMS, escalation/params.ts). */
  readonly escalationParams?: EscalationParams;
}

export interface RunningWorker {
  readonly scheduler: Scheduler | null;
  readonly sweeper: RoundSweeper | null;
  /** Evaluates heartbeat checks; runs with the scheduler (WORKER_SCHEDULER). */
  readonly heartbeat: HeartbeatSweep | null;
  /** Fires due escalation steps (incidents.escalate_at); runs with the scheduler (WORKER_SCHEDULER). */
  readonly escalation: EscalationTimer | null;
  readonly consumer: RunConsumer | null;
  readonly broker: Broker;
  /**
   * Graceful stop: no new claims or deliveries, runs in progress finish within `graceMs` (default 12 s), then the runner (its
   * threads and its database) and everything else closes.
   */
  close(graceMs?: number): Promise<void>;
}

const noModels = (): Record<string, never> => ({});

export async function startWorker(config: WorkerConfig, deps: WorkerDeps): Promise<RunningWorker> {
  const { logger } = deps;
  const closeRunner = async (): Promise<void> => {
    await deps.runner?.close?.();
  };
  let prefetch = config.prefetch;
  try {
    if (config.locations.length > 0 && deps.runner === null)
      throw new Error('WORKER_LOCATIONS is set, but no check runner is available');
    // Before any connection: a worker that cannot run one check per location at once does not start.
    prefetch = prefetchWithin(config.prefetch, config.locations.length, deps.runnerThreads);
  } catch (error) {
    await closeRunner().catch((closeError: unknown) => logger.error('worker.runner_close_failed', closeError));
    throw error;
  }
  if (prefetch < config.prefetch)
    logger.warn('worker.prefetch_capped', { prefetch, wanted: config.prefetch, locations: config.locations.length, runnerThreads: deps.runnerThreads });
  const broker = new Broker({ url: config.amqpUrl, logger, connectionName: 'dozor-worker' });
  const closers: (() => Promise<void>)[] = [];
  let scheduler: Scheduler | null = null;
  let sweeper: RoundSweeper | null = null;
  let heartbeat: HeartbeatSweep | null = null;
  let escalation: EscalationTimer | null = null;
  let consumer: RunConsumer | null = null;
  const engine = new IncidentEngine({ logger });
  let appDb: AppDatabase<unknown> | null = null;
  const app = (): AppDatabase<unknown> => {
    if (appDb === null) {
      const created = createAppDatabase(config.appDatabase, noModels);
      closers.push(() => created.close());
      appDb = created;
    }
    return appDb;
  };
  try {
    if (config.locations.length > 0 && deps.runner !== null) {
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
        writer: new ResultWriter(app(), { engine, logger, ...(deps.now === undefined ? {} : { now: deps.now }) }),
        claims: redisClaims(redis, deps.redisPrefix ?? 'dozor:'),
        logger,
        prefetch,
        ...(deps.runnerThreads === undefined ? {} : { maxRuns: deps.runnerThreads }),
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
      sweeper = new RoundSweeper({
        system,
        app: app(),
        engine,
        logger,
        ...(deps.now === undefined ? {} : { now: deps.now }),
        ...(deps.sweepTickMs === undefined ? {} : { tickMs: deps.sweepTickMs }),
      });
      sweeper.start();
      heartbeat = new HeartbeatSweep({
        system,
        app: app(),
        engine,
        logger,
        ...(deps.heartbeatTickMs === undefined ? {} : { tickMs: deps.heartbeatTickMs }),
      });
      heartbeat.start();
      // Several workers may sweep at once (row lock SKIP LOCKED, escalation/README.md), so it runs wherever the scheduler runs.
      escalation = new EscalationTimer({
        system,
        app: app(),
        escalator: new Escalator({ params: deps.escalationParams ?? INTERIM_ESCALATION_PARAMS, logger }),
        logger,
        ...(deps.now === undefined ? {} : { now: deps.now }),
        ...(deps.escalationTickMs === undefined ? {} : { tickMs: deps.escalationTickMs }),
      });
      escalation.start();
    }
  } catch (error) {
    await scheduler?.stop().catch(() => undefined);
    await sweeper?.stop().catch(() => undefined);
    await heartbeat?.stop().catch(() => undefined);
    await escalation?.stop().catch(() => undefined);
    await broker.close();
    await closeRunner().catch((closeError: unknown) => logger.error('worker.runner_close_failed', closeError));
    for (const close of closers.reverse()) await close().catch(() => undefined);
    throw error;
  }
  logger.info('worker.started', { locations: config.locations, scheduler: config.scheduler, prefetch });
  const started = { scheduler, sweeper, heartbeat, escalation, consumer };
  let closing: Promise<void> | null = null;
  return {
    ...started,
    broker,
    close(graceMs = 12_000) {
      closing ??= (async () => {
        await started.scheduler?.stop();
        await started.sweeper?.stop();
        await started.heartbeat?.stop();
        // waits for a pass in flight; before the consumers, the runner and the databases (closers) go
        await started.escalation?.stop();
        await started.consumer?.stop(graceMs);
        // after the consumer: no run is started any more; a run still in a thread past the grace is ended with it
        await closeRunner().catch((error: unknown) => logger.error('worker.runner_close_failed', error));
        await broker.close();
        for (const close of closers.reverse())
          await close().catch((error: unknown) => logger.error('worker.close_failed', error));
        logger.info('worker.stopped', {});
      })();
      return closing;
    },
  };
}
