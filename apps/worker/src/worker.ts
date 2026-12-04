// Composition of the worker process: scheduler, round sweep, heartbeat sweep and escalation timer (dozor_system finds the work, dozor_app does it in
// the scope of the company), run consumers (dozor_app) and the notifier (outbox relay and delivery consumer, T-052, wired by T-221) on one
// reconnecting AMQP connection. The result writer runs the incident engine. startWorker owns the check runner it is given: it closes it after
// the consumers stopped (and when the start fails).
import { createNetworkPolicy, type DnsTransport, nodeDnsTransport } from '@dozor/checkers/cloud';
import { type AppDatabase, createAppDatabase, createSystemDatabase, type SystemDatabase } from '@dozor/database/client';
import { createMailer, type Mailer, type MailerConfig } from '@dozor/mailer/mailer';
import { Redis } from 'ioredis';
import { Broker } from './amqp/broker.ts';
import type { NotifierConfig, WorkerConfig } from './config.ts';
import { Escalator } from './escalation/escalator.ts';
import { type EscalationParams, INTERIM_ESCALATION_PARAMS } from './escalation/params.ts';
import { EscalationTimer } from './escalation/timer.ts';
import { IncidentEngine } from './incidents/engine.ts';
import { HeartbeatSweep } from './checks/heartbeat/sweep.ts';
import { RoundSweeper } from './incidents/sweep.ts';
import { redisClaims } from './jobs/claims.ts';
import { prefetchWithin, RunConsumer } from './jobs/consumer.ts';
import type { Logger } from './logger.ts';
import type { MessageHandler } from './notifier/core/consumer.ts';
import { type NotifierPolicy, type RunningNotifier, startNotifier } from './notifier/core/index.ts';
import { WEBHOOK_TIMEOUT_MS } from './notifier/core/params.ts';
import type { DeliveryChannel } from './notifier/core/payload.ts';
import { EmailSender } from './notifier/email/email.ts';
import { WebhookSender } from './notifier/webhook/webhook.ts';
import { ResultWriter } from './results/writer.ts';
import type { CheckRunner } from './runner/runner.ts';
import { Scheduler } from './schedule/scheduler.ts';

/**
 * INTERIM answers of the open notifier questions, until the owner answers (DECISIONS, T-221). Every choice leans towards paging rather
 * than staying silent:
 *  - Q-21 `union`: the routes matrix, the channels of the policy step and the personal rules all add channels (none can hide another);
 *  - Q-30: only_on_shift mutes neither critical alerts nor a person named directly by a step; a step in quiet hours is postponed to
 *    their end, not dropped; postponed steps keep their distances (`spread`), so they do not all arrive in the same minute;
 *  - a paged person without a personal rule for the severity gets every verified contact at once (`all_verified_contacts`);
 *  - a recovery also tells the people of the last step that was sent (`current_step`).
 * TODO(T-221 review): the notifier keeps its numbers in src/notifier/core/params.ts (outside the owns of T-221); these values belong there.
 */
export const INTERIM_NOTIFIER_POLICY: NotifierPolicy = Object.freeze({
  routing: Object.freeze({ kind: 'union' }),
  shiftAndQuiet: Object.freeze({
    onlyOnShiftMutesCritical: false,
    onlyOnShiftMutesDirectlyNamed: false,
    quietHoursAction: 'postpone',
    postponedSteps: 'spread',
  }),
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
});

/** What the worker needs of a mailer: send, and close at shutdown. */
export type WorkerMailer = Pick<Mailer, 'send' | 'close'>;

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
  /** Answers of the open notifier questions (default INTERIM_NOTIFIER_POLICY). */
  readonly notifierPolicy?: NotifierPolicy;
  /** Tick of the outbox relay (default 1 s, notifier/core/params.ts RELAY_TICK_MS). */
  readonly relayTickMs?: number;
  /** Makes the mailer of the email sender from the validated SMTP config (default createMailer of @dozor/mailer). Closed by the worker. */
  readonly mailer?: (config: MailerConfig) => WorkerMailer;
  /** Resolver of webhook target names (default the c-ares transport of the checkers: no hosts file, no search domains). */
  readonly webhookDns?: DnsTransport;
}

export interface RunningWorker {
  readonly scheduler: Scheduler | null;
  readonly sweeper: RoundSweeper | null;
  /** Evaluates heartbeat checks; runs with the scheduler (WORKER_SCHEDULER). */
  readonly heartbeat: HeartbeatSweep | null;
  /** Fires due escalation steps (incidents.escalate_at); runs with the scheduler (WORKER_SCHEDULER). */
  readonly escalation: EscalationTimer | null;
  readonly consumer: RunConsumer | null;
  /** The outbox relay and the delivery consumer (WORKER_NOTIFIER). */
  readonly notifier: RunningNotifier | null;
  readonly broker: Broker;
  /**
   * Graceful stop: no new claims or deliveries, runs and deliveries in progress finish within `graceMs` (default 12 s), then the runner
   * (its threads and its database), the mailer and everything else close.
   */
  close(graceMs?: number): Promise<void>;
}

const noModels = (): Record<string, never> => ({});

/**
 * The senders this instance has. The mailer is handed to `keep` as soon as it exists, so the worker closes it also when a later step of
 * the start fails.
 */
function senders(config: NotifierConfig, deps: WorkerDeps, app: () => AppDatabase<unknown>, keep: (mailer: WorkerMailer) => void): Partial<Record<DeliveryChannel, MessageHandler>> {
  const handlers: Partial<Record<DeliveryChannel, MessageHandler>> = {};
  if (config.webhook !== null) {
    handlers.webhook = new WebhookSender({
      app: app(),
      logger: deps.logger,
      keyring: config.webhook.keyring,
      http: {
        dns: deps.webhookDns ?? nodeDnsTransport,
        policy: createNetworkPolicy(config.webhook.policy),
        families: [4, 6],
        schemes: config.webhook.schemes,
        timeoutMs: WEBHOOK_TIMEOUT_MS,
      },
    });
  }
  if (config.email !== null) {
    const mailer = (deps.mailer ?? createMailer)(config.email.mailer);
    keep(mailer);
    handlers.email = new EmailSender({ app: app(), logger: deps.logger, mailer, messageIdDomain: config.email.messageIdDomain });
  }
  return handlers;
}

/** Waits for all, then throws the first failure: one stop that fails never leaves the others running. */
async function settleAll(work: readonly (Promise<void> | undefined)[]): Promise<void> {
  const results = await Promise.allSettled(work.filter((item) => item !== undefined));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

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
  let notifier: RunningNotifier | null = null;
  let mailer: WorkerMailer | null = null;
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
  let systemDb: SystemDatabase<unknown> | null = null;
  const system = (): SystemDatabase<unknown> => {
    if (systemDb === null) {
      const created = createSystemDatabase(config.systemDatabase, noModels);
      closers.push(() => created.close());
      systemDb = created;
    }
    return systemDb;
  };
  // The mailer closes after the delivery consumer (its sends finished or aborted), before the databases.
  const closeMailer = async (): Promise<void> => {
    await mailer?.close();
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
    if (config.notifier !== null) {
      const handlers = senders(config.notifier, deps, app, (made) => {
        mailer = made;
      });
      // Before broker.start(): the delivery consumer subscribes on every connect. The relay claims nothing while the broker is down.
      notifier = startNotifier({
        app: app(),
        system: system(),
        broker,
        logger,
        policy: deps.notifierPolicy ?? INTERIM_NOTIFIER_POLICY,
        senders: handlers,
        relay: true,
        ...(deps.relayTickMs === undefined ? {} : { relayTickMs: deps.relayTickMs }),
      });
    }
    await broker.start();
    if (config.scheduler) {
      scheduler = new Scheduler({
        db: system(),
        broker,
        logger,
        ...(deps.now === undefined ? {} : { now: deps.now }),
        ...(deps.tickMs === undefined ? {} : { tickMs: deps.tickMs }),
      });
      scheduler.start();
      sweeper = new RoundSweeper({
        system: system(),
        app: app(),
        engine,
        logger,
        ...(deps.now === undefined ? {} : { now: deps.now }),
        ...(deps.sweepTickMs === undefined ? {} : { tickMs: deps.sweepTickMs }),
      });
      sweeper.start();
      heartbeat = new HeartbeatSweep({
        system: system(),
        app: app(),
        engine,
        logger,
        ...(deps.heartbeatTickMs === undefined ? {} : { tickMs: deps.heartbeatTickMs }),
      });
      heartbeat.start();
      // Several workers may sweep at once (row lock SKIP LOCKED, escalation/README.md), so it runs wherever the scheduler runs.
      escalation = new EscalationTimer({
        system: system(),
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
    // relay, then the delivery consumer (nothing was taken yet or it ends at once), then the broker
    await notifier?.stop(0).catch(() => undefined);
    await broker.close();
    await closeMailer().catch((closeError: unknown) => logger.error('worker.mailer_close_failed', closeError));
    await closeRunner().catch((closeError: unknown) => logger.error('worker.runner_close_failed', closeError));
    for (const close of closers.reverse()) await close().catch(() => undefined);
    throw error;
  }
  const notifierInfo =
    config.notifier === null ? null : { email: config.notifier.email !== null, webhook: config.notifier.webhook !== null };
  logger.info('worker.started', { locations: config.locations, scheduler: config.scheduler, prefetch, notifier: notifierInfo });
  const started = { scheduler, sweeper, heartbeat, escalation, consumer, notifier };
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
        // The relay claims nothing more (a row it claimed and published is taken by a consumer, here or elsewhere, or claimed again when
        // its claim lapses); then both consumers stop at once, so the grace is spent once, not twice.
        await started.notifier?.relay?.stop();
        await settleAll([started.consumer?.stop(graceMs), started.notifier?.consumer.stop(graceMs)]);
        // after the consumers: no run or send is started any more; a run still in a thread past the grace is ended with it
        await closeRunner().catch((error: unknown) => logger.error('worker.runner_close_failed', error));
        await closeMailer().catch((error: unknown) => logger.error('worker.mailer_close_failed', error));
        await broker.close();
        for (const close of closers.reverse())
          await close().catch((error: unknown) => logger.error('worker.close_failed', error));
        logger.info('worker.stopped', {});
      })();
      return closing;
    },
  };
}
