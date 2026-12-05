// Composition of the worker process: scheduler, round sweep, heartbeat sweep, agent offline sweep and escalation timer (dozor_system finds the work, dozor_app does it in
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
import { type AgentOfflineParams, INTERIM_AGENT_OFFLINE_PARAMS } from './agents/params.ts';
import { AgentOfflineSweep } from './agents/sweep.ts';
import { HeartbeatSweep } from './checks/heartbeat/sweep.ts';
import { RoundSweeper } from './incidents/sweep.ts';
import { redisClaims } from './jobs/claims.ts';
import { prefetchWithin, RunConsumer } from './jobs/consumer.ts';
import type { Logger } from './logger.ts';
import type { MessageHandler } from './notifier/core/consumer.ts';
import { type NotifierPolicy, type RunningNotifier, startNotifier } from './notifier/core/index.ts';
import { INTERIM_NOTIFIER_POLICY, WEBHOOK_TIMEOUT_MS } from './notifier/core/params.ts';
import type { DeliveryChannel } from './notifier/core/payload.ts';
import { EmailSender } from './notifier/email/email.ts';
import { WebhookSender } from './notifier/webhook/webhook.ts';
import { ResultWriter } from './results/writer.ts';
import { closeStateRedis } from './runner/state-store.ts';
import type { CheckRunner } from './runner/runner.ts';
import { Scheduler } from './schedule/scheduler.ts';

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
  /** Tick of the agent offline sweep (default 5 s). */
  readonly agentSweepTickMs?: number;
  /** Parameters of the agent offline sweep (default INTERIM_AGENT_OFFLINE_PARAMS, agents/params.ts). */
  readonly agentOfflineParams?: AgentOfflineParams;
  /** Tick of the escalation timer (default 5 s). */
  readonly escalationTickMs?: number;
  /** Answers of the open escalation questions (default INTERIM_ESCALATION_PARAMS, escalation/params.ts). */
  readonly escalationParams?: EscalationParams;
  /** Answers of the open notifier questions (default INTERIM_NOTIFIER_POLICY, notifier/core/params.ts). */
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
  /** Judges agents left online by a dead API process; runs with the scheduler (WORKER_SCHEDULER). */
  readonly agentSweep: AgentOfflineSweep | null;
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
  let agentSweep: AgentOfflineSweep | null = null;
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
      // QUIT within a second, else the socket is closed (like the runner's state Redis): a hung connection must not eat the stop budget.
      closers.push(() => closeStateRedis(redis));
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
      // Like the others it needs no leader: the agent row lock makes two sweeps (or the API and a sweep) open the incidents once.
      agentSweep = new AgentOfflineSweep({
        system: system(),
        app: app(),
        logger,
        params: deps.agentOfflineParams ?? INTERIM_AGENT_OFFLINE_PARAMS,
        ...(deps.agentSweepTickMs === undefined ? {} : { tickMs: deps.agentSweepTickMs }),
      });
      agentSweep.start();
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
    await agentSweep?.stop().catch(() => undefined);
    await escalation?.stop().catch(() => undefined);
    // relay, then the delivery consumer (nothing was taken yet or it ends at once), then the broker
    await notifier?.stop(0).catch(() => undefined);
    await broker.close().catch((closeError: unknown) => logger.error('worker.broker_close_failed', closeError));
    await closeMailer().catch((closeError: unknown) => logger.error('worker.mailer_close_failed', closeError));
    await closeRunner().catch((closeError: unknown) => logger.error('worker.runner_close_failed', closeError));
    for (const close of closers.reverse()) await close().catch(() => undefined);
    throw error;
  }
  const notifierInfo =
    config.notifier === null ? null : { email: config.notifier.email !== null, webhook: config.notifier.webhook !== null };
  // Plain http for webhooks is an explicit choice of the deployment (the owner's, open question); it is said once at every start.
  if (config.notifier?.webhook?.schemes.includes('http:') === true) logger.warn('notifier.webhook_plain_http', {});
  logger.info('worker.started', { locations: config.locations, scheduler: config.scheduler, prefetch, notifier: notifierInfo });
  const started = { scheduler, sweeper, heartbeat, agentSweep, escalation, consumer, notifier };
  let closing: Promise<void> | null = null;
  return {
    ...started,
    broker,
    close(graceMs = 12_000) {
      closing ??= (async () => {
        // Every step runs whatever the earlier ones did: a failure is logged and kept, the first one is thrown at the end, so a stop
        // that fails never leaves the runner, the mailer, the broker or a database open.
        const failures: unknown[] = [];
        const step = async (event: string, work: () => Promise<unknown> | undefined): Promise<void> => {
          try {
            await work();
          } catch (error) {
            failures.push(error);
            logger.error(event, error);
          }
        };
        // All producers are told to stop at once and settled together: one that hangs never delays the stop of the others, and none keeps
        // ticking (and starts a new pass) while another is awaited. The stop budget (main.ts) counts the longest of them, not the sum.
        // A producer waits for the pass in flight; the relay claims nothing more (a row it claimed and published is taken by a consumer,
        // here or elsewhere, or claimed again when its claim lapses).
        await Promise.all([
          step('worker.scheduler_stop_failed', () => started.scheduler?.stop()),
          step('worker.sweeper_stop_failed', () => started.sweeper?.stop()),
          step('worker.heartbeat_stop_failed', () => started.heartbeat?.stop()),
          step('worker.agent_sweep_stop_failed', () => started.agentSweep?.stop()),
          step('worker.escalation_stop_failed', () => started.escalation?.stop()),
          step('worker.relay_stop_failed', () => started.notifier?.relay?.stop()),
        ]);
        // then both consumers stop at once, so the grace is spent once, not twice; before the runner and the databases (closers) go
        await step('worker.consumers_stop_failed', () => settleAll([started.consumer?.stop(graceMs), started.notifier?.consumer.stop(graceMs)]));
        // after the consumers: no run or send is started any more; a run still in a thread past the grace is ended with it
        await step('worker.runner_close_failed', closeRunner);
        await step('worker.mailer_close_failed', closeMailer);
        await step('worker.broker_close_failed', () => broker.close());
        for (const close of closers.reverse()) await step('worker.close_failed', close);
        logger.info('worker.stopped', { failures: failures.length });
        // The length, not the value: a rejection with undefined is a failure too, thrown as it is.
        if (failures.length > 0) throw failures[0];
      })();
      return closing;
    },
  };
}
