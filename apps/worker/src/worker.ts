// Composition of the worker process: scheduler, round sweep, heartbeat sweep, agent offline sweep, escalation timer, swap expiry sweep and
// janitor (T-260; dozor_system finds the work, dozor_app does it in the scope of the company; with it the scope janitor of archived
// environments, T-238, and the re-verification of confirmed domains, T-277; all of them need no leader), run consumers and the consumer of agent results (dozor_app, T-215) and the notifier (outbox relay and delivery consumer, T-052, wired by T-221) on one
// reconnecting AMQP connection. The result writer runs the incident engine. startWorker owns the check runner it is given: it closes it after
// the consumers stopped (and when the start fails). When enabled the jobs of the scheduled sends (T-328: digest, shift
// reminders, SLO burn alerts) run next to the relay (T-340); the notifier delivers their rows and the swap notices (notifier/oncall). With
// NOTIFIER_TELEGRAM=on the Telegram sender (T-300) delivers telegram rows.
import { type CloudProbeSettings, cloudDnsTransport, cloudProbeSettings, createNetworkPolicy, type DnsTransport, nodeDnsTransport } from '@dozor/checkers/cloud';
import { type AppDatabase, createAppDatabase, createSystemDatabase, type SystemDatabase } from '@dozor/database/client';
import { createMailer, type Mailer, type MailerConfig } from '@dozor/mailer/mailer';
import { Redis } from 'ioredis';
import type { FetchLike } from '@dozor/contracts/incidents/ai';
import { type AiSummaries, startAiSummaries } from './ai/summaries.ts';
import { Broker } from './amqp/broker.ts';
import { assertRealtimeTopology, REALTIME_CHANNEL } from './amqp/topology.ts';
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
import { Janitor, janitorDatabases } from './jobs/janitor/janitor.ts';
import { ANSWERED_JANITOR_PARAMS } from './jobs/janitor/params.ts';
import { ScopeJanitor } from './janitor/scopes.ts';
import { productionProofProbe, type ProofProbe } from './domains/probe.ts';
import { ReverifySweep } from './domains/sweep.ts';
import { AgentResultConsumer } from './jobs/agent-consumer.ts';
import { prefetchWithin, RunConsumer } from './jobs/consumer.ts';
import type { Logger } from './logger.ts';
import { AccountMailSender } from './notifier/account/mail.ts';
import type { AccountHandler, InviteHandler, MessageHandler, StatusHandler } from './notifier/core/consumer.ts';
import { type NotifierPolicy, type PersonNoticePolicy, type RunningNotifier, startNotifier } from './notifier/core/index.ts';
import { SHARED_BOT_INTERIM_Q114, sharedBotTokenFor } from './notifier/core/audience.ts';
import { INTERIM_NOTIFIER_POLICY, WEBHOOK_TIMEOUT_MS } from './notifier/core/params.ts';
import type { DeliveryChannel } from './notifier/core/payload.ts';
import { DigestJob, INTERIM_BURN_POLICY, INTERIM_DIGEST_POLICY, ShiftReminderJob, SloBurnJob } from './notifier/digest/index.ts';
import { EmailSender } from './notifier/email/email.ts';
import { INTERIM_PERSON_NOTICE_POLICY } from './notifier/oncall/params.ts';
import { createPushChannel, logPushStart, type PushChannel, type PushDeps, pushEnabled } from './notifier/push/index.ts';
import { PushOffHandler } from './notifier/push/off.ts';
import { InviteMailSender } from './notifier/invite/mail.ts';
import { StatusMailSender, type StatusTelegramSender, type StatusWebhookSender } from './notifier/status/mail.ts';
import { SQL_CHAT_PROBLEMS, type TelegramFetch, TelegramSender } from './notifier/telegram/index.ts';
import { WebhookSender } from './notifier/webhook/webhook.ts';
import { RealtimeRelay, realtimePublisher } from './notifier/realtime/relay.ts';
import { SwapExpirySweep } from './oncall/expiry.ts';
import { AgentResultWriter } from './results/agent-writer.ts';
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
  /** Answers of the open questions of the person-addressed notices (default INTERIM_PERSON_NOTICE_POLICY, notifier/oncall/params.ts). */
  readonly noticePolicy?: PersonNoticePolicy;
  /** Tick of the jobs of the scheduled sends (default 60 s, notifier/digest/params.ts WALK_TICK_MS). */
  readonly scheduledTickMs?: number;
  /** Tick of the outbox relay (default 1 s, notifier/core/params.ts RELAY_TICK_MS). */
  readonly relayTickMs?: number;
  /** Tick of the realtime relay (default 500 ms, notifier/realtime/relay.ts REALTIME_TICK_MS). */
  readonly realtimeTickMs?: number;
  /** Makes the mailer of the email sender from the validated SMTP config (default createMailer of @dozor/mailer). Closed by the worker. */
  readonly mailer?: (config: MailerConfig) => WorkerMailer;
  /**
   * What the public resolvers of webhook target names are asked over (default the c-ares transport of the checkers: no hosts file, no
   * search domains). Every name goes to the resolvers of WorkerConfig.cloudProbe, never the resolver of the machine (webhookDnsOf).
   */
  readonly webhookDns?: DnsTransport;
  /** Transports of the push providers (default: HTTP/2 to APNs, the global fetch for FCM). Tests pass fakes. Closed by the worker. */
  readonly push?: Pick<PushDeps, 'fetch' | 'apnsTransport'>;
  /** What the Telegram sender asks the Bot API over (default globalThis.fetch). Tests pass a fake Telegram. */
  readonly telegramFetch?: TelegramFetch;
  /** Spacing of the notifier.push_off_cancelled warning of an instance without push credentials (default 15 min, notifier/push/off.ts). */
  readonly pushOffWarnEveryMs?: number;
  /** Tick of the swap expiry sweep (default 30 s, oncall/params.ts). */
  readonly swapExpiryTickMs?: number;
  /** Tick of the janitor (default 60 s, jobs/janitor). */
  readonly janitorTickMs?: number;
  /** Pause between two runs of the scope janitor (default SCOPE_JANITOR_TICK_MS, janitor/scopes.ts). */
  readonly scopeJanitorTickMs?: number;
  /** Pause between two ticks of the domain re-verification (default 60 s, domains/sweep.ts). */
  readonly domainReverifyTickMs?: number;
  /** The look-up of a domain's proof (default productionProofProbe: the public resolvers of WorkerConfig.cloudProbe, real sockets). Tests pass fakes. */
  readonly domainProofProbe?: ProofProbe;
  /** What the AI providers are asked over (default the global fetch). Tests pass a fake provider API. */
  readonly aiFetch?: FetchLike;
  /** Pause between two passes of the AI summary sweep (default 15 s, ai/summaries.ts). */
  readonly aiTickMs?: number;
}

/**
 * The scope janitor (T-177, wired by T-238): one run every 60 s, at most SCOPE_JANITOR_COMPANIES companies a run. Sizing (T-177 review):
 * COMPANIES_SQL finds every company that has an environment archived more than 31 days ago (the rows stay after the purge), and each
 * costs one plain read in its own transaction per pass, so a run is kept small and a pass over 6000 such companies takes 10 hours; the
 * strip is not urgent (an archived id already grants nothing; it only leaves the scopes). A stop aborts the run in flight (between and
 * inside companies), so it fits the stop budget of the producers (main.ts).
 */
export const SCOPE_JANITOR_TICK_MS = 60_000;
export const SCOPE_JANITOR_COMPANIES = 10;

/** What the worker needs of the scope janitor: one bounded run that ends early when `signal` aborts (janitor/scopes.ts ScopeJanitor). */
export interface ScopeJanitorRun {
  run(signal: AbortSignal): Promise<unknown>;
}

/**
 * Runs the scope janitor every `tickMs` (the pause after a run ends) until `stop`, which aborts the run in flight (its statement is
 * cancelled, no further company is started) and waits for it to end. A run that throws (the list of companies could not be read; a
 * failed company is logged by the janitor itself) is logged and tried again next tick; the end of a run by the stop is not a failure.
 */
export class ScopeJanitorTimer {
  readonly #janitor: ScopeJanitorRun;
  readonly #logger: Logger;
  readonly #tickMs: number;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #abort: AbortController | null = null;
  #stopped = true;

  constructor(janitor: ScopeJanitorRun, logger: Logger, tickMs: number = SCOPE_JANITOR_TICK_MS) {
    if (!Number.isSafeInteger(tickMs) || tickMs < 1) throw new RangeError('scope janitor: tickMs must be a positive integer');
    this.#janitor = janitor;
    this.#logger = logger;
    this.#tickMs = tickMs;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    const abort = new AbortController();
    this.#abort = abort;
    const loop = (): void => {
      if (this.#stopped) return;
      this.#running = this.#janitor
        .run(abort.signal)
        .catch((error: unknown) => {
          if (!abort.signal.aborted) this.#logger.error('janitor.scopes_tick_failed', error);
        })
        .finally(() => {
          this.#running = null;
          if (!this.#stopped) this.#timer = setTimeout(loop, this.#tickMs);
        });
    };
    loop();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#abort?.abort();
    await this.#running;
  }
}

/**
 * The scope timeout of every janitor statement (the notifier's SCOPE_TIMEOUT_MS). A stop waits for the statement in flight only: the
 * janitor starts no step, no list of companies and no list of archived environments after it (jobs/janitor janitor.ts), so 20 s, inside
 * the 25 s of the producers (main.ts).
 */
export const JANITOR_SCOPE_TIMEOUT_MS = 20_000;

export interface RunningWorker {
  readonly scheduler: Scheduler | null;
  readonly sweeper: RoundSweeper | null;
  /** Evaluates heartbeat checks; runs with the scheduler (WORKER_SCHEDULER). */
  readonly heartbeat: HeartbeatSweep | null;
  /** Judges agents left online by a dead API process; runs with the scheduler (WORKER_SCHEDULER). */
  readonly agentSweep: AgentOfflineSweep | null;
  /** Fires due escalation steps (incidents.escalate_at); runs with the scheduler (WORKER_SCHEDULER). */
  readonly escalation: EscalationTimer | null;
  /** Expires pending swap requests whose shift has started (T-260); runs with the scheduler (WORKER_SCHEDULER). */
  readonly swapExpiry: SwapExpirySweep | null;
  /**
   * Closes orphaned incidents and deletes what the retention rules say is over (T-058, wired by T-260); runs with the scheduler
   * (config.janitor). Safe on several workers at once (they walk the same companies; every statement locks its rows SKIP LOCKED, so nothing is done
   * twice), though it does not split the work (jobs/janitor/README.md).
   */
  readonly janitor: Janitor | null;
  /**
   * Strips environments archived more than 31 days ago from the scopes of members, tokens and invites (T-177, wired by T-238); runs
   * with the janitor (scheduler instance and config.janitor). Safe on several workers at once (company row lock, SKIP LOCKED rows,
   * idempotent statements, janitor/scopes.ts).
   */
  readonly scopeJanitor: ScopeJanitorTimer | null;
  /**
   * Looks at confirmed domains again and releases a confirmation whose proof stayed gone, with its status page claims (T-277,
   * domains/README.md); runs with the scheduler (config.domainReverify). Safe on several workers at once (SKIP LOCKED stamp,
   * compare-and-set). Its stop cancels the statement and the look in flight.
   */
  readonly domainReverify: ReverifySweep | null;
  /**
   * Recomputes the AI summary of open incidents (T-082, ai/README.md); runs with the scheduler (WORKER_SCHEDULER) when at least one
   * region has a provider (config.ai), else null. Safe on several workers at once (compare-and-set on the stamp of the attempt).
   */
  readonly aiSummaries: AiSummaries | null;
  readonly consumer: RunConsumer | null;
  /**
   * Agent results handed over by the API (dozor.agent.results, T-215): stored once with the incident engine in their transaction. Every
   * worker subscribes; the queue's single active consumer makes one of them take the deliveries, the others stand by.
   */
  readonly agentResults: AgentResultConsumer;
  /** The outbox relay and the delivery consumer (WORKER_NOTIFIER). */
  readonly notifier: RunningNotifier | null;
  /**
   * The jobs of the scheduled sends (T-328, wired by T-340): the daily digest, the shift reminders and the SLO burn alerts, with the
   * INTERIM policies of notifier/digest/params.ts. null if all three are off. Every job is safe on several instances (once-only rows).
   */
  readonly scheduledSends: ScheduledSends | null;
  /**
   * Publishes the realtime outbox rows to the panel (T-287) on the broker's isolated realtime channel. Every instance runs it, whatever
   * WORKER_NOTIFIER says: every instance writes such rows (results, offline judgements), and the claim is shared (SKIP LOCKED).
   */
  readonly realtime: RealtimeRelay;
  readonly broker: Broker;
  /**
   * Graceful stop: no new claims or deliveries, runs and deliveries in progress finish within `graceMs` (default 12 s), then the runner
   * (its threads and its database), the mailer and everything else close.
   */
  close(graceMs?: number): Promise<void>;
}

const noModels = (): Record<string, never> => ({});

export interface ScheduledSends {
  readonly digest: DigestJob | null;
  readonly reminders: ShiftReminderJob | null;
  readonly burn: SloBurnJob | null;
}

/**
 * The handler of push deliveries in a deployment without a push provider (T-304): notifier/push/off.ts. Without it the delivery would
 * find no sender, wait a minute at a time and log notifier.no_sender until it expires (60 min). The interim rule is that all instances
 * of one deployment share the provider configuration (T-054, Q-17/Q-24), so no instance would ever take it: it ends at once, no attempt
 * counted, the consumer logs notifier.cancelled with this reason, and the handler counts them in a rate-limited warning (T-306).
 */
export { PUSH_OFF_REASON } from './notifier/push/off.ts';

/** What the worker must close at shutdown: handed over as soon as it exists, so a failing later step of the start closes it too. */
interface Keep {
  mailer(mailer: WorkerMailer): void;
  push(channel: PushChannel): void;
}

/** The cloud probe settings of `config`; a configuration built before T-355 has those of an empty environment. */
const cloudProbeOf = (config: WorkerConfig): CloudProbeSettings => config.cloudProbe ?? cloudProbeSettings({});

/** The resolver of webhook target names: the public resolvers of the configuration, asked over `direct` (T-355). */
export function webhookDnsOf(config: WorkerConfig, direct: DnsTransport = nodeDnsTransport): DnsTransport {
  return cloudDnsTransport(cloudProbeOf(config), direct);
}

/**
 * The senders this instance has: one per channel, the mail of status pages (T-271; only with email on and the status links set) and the
 * letters of invites (T-251; with email on and the invite settings set) and the account notices (T-427, wired by T-430: ownership_email and
 * telegram_moved_email; with email on, nothing else needed). Without email those rows wait for an instance that has it. All mail of the instance goes through ONE mailer (one SMTP pool, one close at shutdown).
 * Telegram (T-300): the sender writes the X8 banner (telegram_chat_problems, migration 0004-05) and gets the shared bot's token only when
 * SHARED_BOT_INTERIM_Q114 allows the shared bot (`all` since the answer to Q-114, T-372; `none` would leave it null). The sender writes
 * with the shared bot only to a confirmed chat (telegram.chat_unconfirmed otherwise) and to linked personal contacts.
 * Status pages (T-381): the one status sender also writes Telegram subscribers (the shared bot, when allowed and set) and webhook
 * subscribers (the webhook settings of the instance, signed with keyring secrets); it exists only with email on and the status links set.
 */
function senders(
  config: NotifierConfig,
  webhookDns: DnsTransport,
  deps: WorkerDeps,
  app: () => AppDatabase<unknown>,
  keep: Keep,
): {
  readonly channels: Partial<Record<DeliveryChannel, MessageHandler>>;
  readonly statusMail: StatusHandler | null;
  readonly inviteMail: InviteHandler | null;
  readonly accountMail: AccountHandler | null;
} {
  const handlers: Partial<Record<DeliveryChannel, MessageHandler>> = {};
  let statusMail: StatusHandler | null = null;
  let inviteMail: InviteHandler | null = null;
  let accountMail: AccountHandler | null = null;
  // T-381: the webhook settings serve the webhook channel and the webhook subscribers of status pages alike (one SSRF policy)
  let statusWebhook: StatusWebhookSender | null = null;
  if (config.webhook !== null) {
    const http = {
      dns: webhookDns,
      policy: createNetworkPolicy(config.webhook.policy),
      families: [4, 6] as const,
      schemes: config.webhook.schemes,
      timeoutMs: WEBHOOK_TIMEOUT_MS,
    };
    handlers.webhook = new WebhookSender({ app: app(), logger: deps.logger, keyring: config.webhook.keyring, http });
    statusWebhook = { http, keyring: config.webhook.keyring };
  }
  // T-381: Telegram subscribers of status pages are private chats of the shared bot (the same rule of Q-114 as the channels)
  const telegram = config.telegram ?? null;
  const telegramSettings = telegram === null ? null : telegram.settings.expose();
  const sharedBotToken = telegramSettings === null ? null : sharedBotTokenFor(SHARED_BOT_INTERIM_Q114, telegramSettings.sharedBotToken);
  const statusTelegram: StatusTelegramSender | null = sharedBotToken === null ? null : { botToken: sharedBotToken, fetch: deps.telegramFetch ?? globalThis.fetch };
  if (config.email !== null) {
    const mailer = (deps.mailer ?? createMailer)(config.email.mailer);
    keep.mailer(mailer);
    // T-485: PUBLIC_URL, the origin of the brand images of every mail (null: no layout)
    const brandOrigin = config.email.brandOrigin ?? null;
    handlers.email = new EmailSender({ app: app(), logger: deps.logger, mailer, messageIdDomain: config.email.messageIdDomain, brandOrigin });
    // status page messages of every channel (T-271 mail; T-381 Telegram and webhook): the links are read with email on only (config.ts)
    const links = config.statusLinks ?? null;
    if (links !== null) {
      statusMail = new StatusMailSender({
        app: app(),
        logger: deps.logger,
        mailer,
        links,
        messageIdDomain: config.email.messageIdDomain,
        brandOrigin,
        telegram: statusTelegram,
        webhook: statusWebhook,
      });
    }
    const invites = config.invites ?? null;
    if (invites !== null) {
      inviteMail = new InviteMailSender({ app: app(), mailer, keyring: invites.keyring, publicUrl: invites.publicUrl, messageIdDomain: config.email.messageIdDomain });
    }
    accountMail = new AccountMailSender({ app: app(), mailer, messageIdDomain: config.email.messageIdDomain, brandOrigin });
  }
  if (telegram !== null && telegramSettings !== null) {
    handlers.telegram = new TelegramSender({
      app: app(),
      logger: deps.logger,
      settings: { ...telegramSettings, sharedBotToken },
      keyring: telegram.keyring,
      fetch: deps.telegramFetch ?? globalThis.fetch,
      chatProblems: SQL_CHAT_PROBLEMS,
    });
  }
  const push = createPushChannel(config.push, { app: app(), logger: deps.logger, ...deps.push });
  if (push === null) {
    handlers.push = new PushOffHandler({ logger: deps.logger, ...(deps.pushOffWarnEveryMs === undefined ? {} : { warnEveryMs: deps.pushOffWarnEveryMs }) });
  } else {
    keep.push(push);
    handlers.push = push.sender;
  }
  return { channels: handlers, statusMail, inviteMail, accountMail };
}

/** Stops the enabled jobs together (each waits for the company in flight); the first failure is thrown after all of them stopped. */
async function stopScheduled(jobs: ScheduledSends | null): Promise<void> {
  if (jobs === null) return;
  await settleAll([jobs.digest?.stop(), jobs.reminders?.stop(), jobs.burn?.stop()]);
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
  // The realtime exchange is declared and published on a channel of its own: a refusal there never costs the runs or the pages.
  const broker = new Broker({ url: config.amqpUrl, logger, connectionName: 'dozor-worker', isolated: { [REALTIME_CHANNEL]: assertRealtimeTopology } });
  const closers: (() => Promise<void>)[] = [];
  let scheduler: Scheduler | null = null;
  let sweeper: RoundSweeper | null = null;
  let heartbeat: HeartbeatSweep | null = null;
  let agentSweep: AgentOfflineSweep | null = null;
  let escalation: EscalationTimer | null = null;
  let swapExpiry: SwapExpirySweep | null = null;
  let janitor: Janitor | null = null;
  let scopeJanitor: ScopeJanitorTimer | null = null;
  let domainReverify: ReverifySweep | null = null;
  let aiSummaries: AiSummaries | null = null;
  let consumer: RunConsumer | null = null;
  let agentResults: AgentResultConsumer | null = null;
  let notifier: RunningNotifier | null = null;
  let realtime: RealtimeRelay | null = null;
  let scheduledSends: ScheduledSends | null = null;
  let mailer: WorkerMailer | null = null;
  let pushChannel: PushChannel | null = null;
  const engine = new IncidentEngine({ logger, ...(config.cloudLocations === undefined ? {} : { cloudLocations: config.cloudLocations }) });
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
  // Next to the mailer: after the delivery consumer (its sends finished or aborted), before the databases. Closing is local (the HTTP/2
  // session of APNs is destroyed), so it adds nothing noticeable to the stop budget (main.ts).
  const closePush = async (): Promise<void> => {
    await pushChannel?.close();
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
    // Before broker.start(): it subscribes (and declares its queues) on every connect.
    agentResults = new AgentResultConsumer({
      broker,
      writer: new AgentResultWriter(app(), { engine, logger, ...(deps.now === undefined ? {} : { now: deps.now }) }),
      logger,
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    if (config.notifier !== null) {
      const handlers = senders(config.notifier, webhookDnsOf(config, deps.webhookDns), deps, app, {
        mailer: (made) => {
          mailer = made;
        },
        push: (made) => {
          pushChannel = made;
        },
      });
      // Before broker.start(): the delivery consumer subscribes on every connect. The relay claims nothing while the broker is down.
      notifier = startNotifier({
        app: app(),
        system: system(),
        broker,
        logger,
        policy: deps.notifierPolicy ?? INTERIM_NOTIFIER_POLICY,
        notices: deps.noticePolicy ?? INTERIM_PERSON_NOTICE_POLICY,
        senders: handlers.channels,
        statusMail: handlers.statusMail,
        inviteMail: handlers.inviteMail,
        accountMail: handlers.accountMail,
        relay: true,
        ...(deps.relayTickMs === undefined ? {} : { relayTickMs: deps.relayTickMs }),
      });
    }
    await broker.start();
    // On every instance (not only WORKER_NOTIFIER=on): the realtime rows are written everywhere, so they are drained everywhere.
    realtime = new RealtimeRelay({
      system: system(),
      broker: realtimePublisher(broker),
      logger,
      ...(deps.realtimeTickMs === undefined ? {} : { tickMs: deps.realtimeTickMs }),
    });
    realtime.start();
    // Where the relay runs (notifier/digest/README.md); config.ts refuses the switch without the notifier. The open choices of the jobs
    // are passed explicitly: the INTERIM policies until the owner answers.
    const digest = config.scheduledSends === true;
    const reminders = config.shiftReminders ?? digest;
    const burn = config.sloBurnAlerts ?? digest;
    if (config.notifier !== null && (digest || reminders || burn)) {
      const walk = { system: system(), app: app(), logger, ...(deps.scheduledTickMs === undefined ? {} : { tickMs: deps.scheduledTickMs }) };
      scheduledSends = {
        digest: digest ? new DigestJob({ ...walk, policy: INTERIM_DIGEST_POLICY, burnPolicy: INTERIM_BURN_POLICY }) : null,
        reminders: reminders ? new ShiftReminderJob(walk) : null,
        burn: burn ? new SloBurnJob({ ...walk, policy: INTERIM_BURN_POLICY }) : null,
      };
      scheduledSends.digest?.start();
      scheduledSends.reminders?.start();
      scheduledSends.burn?.start();
    }
    if (config.scheduler) {
      scheduler = new Scheduler({
        db: system(),
        broker,
        logger,
        ...(config.cloudLocations === undefined ? {} : { cloudLocations: config.cloudLocations }),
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
      // No leader: an incident is claimed by a compare-and-set of its attempt stamp (at most once a minute, ai/summaries.ts). null: no
      // region has a provider (config.ai), nothing runs.
      aiSummaries = startAiSummaries({
        system: system(),
        app: app(),
        logger,
        settings: config.ai ?? { ru: null, eu: null, problems: [] },
        ...(deps.aiFetch === undefined ? {} : { fetch: deps.aiFetch }),
        ...(deps.now === undefined ? {} : { now: deps.now }),
        ...(deps.aiTickMs === undefined ? {} : { tickMs: deps.aiTickMs }),
      });
      // No leader either: the request rows are locked SKIP LOCKED and written only while pending (oncall/expiry.ts).
      swapExpiry = new SwapExpirySweep({
        system: system(),
        app: app(),
        logger,
        ...(deps.swapExpiryTickMs === undefined ? {} : { tickMs: deps.swapExpiryTickMs }),
      });
      swapExpiry.start();
      const cleaning = config.janitor ?? null;
      if (cleaning !== null) {
        // The parameters are checked by the janitor (checkJanitorParams): a wrong value stops the start here.
        janitor = new Janitor({
          db: janitorDatabases(app(), system(), JANITOR_SCOPE_TIMEOUT_MS),
          logger,
          params: { ...ANSWERED_JANITOR_PARAMS, heartbeatRunsRetentionMs: cleaning.heartbeatRunsRetentionMs },
          companiesPerTick: cleaning.companiesPerTick,
          ...(deps.janitorTickMs === undefined ? {} : { tickMs: deps.janitorTickMs }),
        });
        janitor.start();
        // The same switch and instance as the janitor: the scopes are cleaned where the rest is (T-238).
        scopeJanitor = new ScopeJanitorTimer(
          new ScopeJanitor({ system: system(), app: app(), logger, companiesPerRun: SCOPE_JANITOR_COMPANIES, scopeTimeoutMs: JANITOR_SCOPE_TIMEOUT_MS }),
          logger,
          deps.scopeJanitorTickMs,
        );
        scopeJanitor.start();
      }
      const reverifying = config.domainReverify ?? null;
      if (reverifying !== null) {
        // No leader: the stamp locks the row SKIP LOCKED and the outcome is a compare-and-set on it (domains/sweep.ts).
        domainReverify = new ReverifySweep({
          system: system(),
          app: app(),
          logger,
          probe: deps.domainProofProbe ?? productionProofProbe({ denyCidrs: reverifying.denyCidrs, resolvers: cloudProbeOf(config).resolvers }),
          params: { intervalMs: reverifying.intervalMs, graceMs: reverifying.graceMs },
          ...(deps.domainReverifyTickMs === undefined ? {} : { tickMs: deps.domainReverifyTickMs }),
        });
        domainReverify.start();
      }
    }
  } catch (error) {
    await scheduler?.stop().catch(() => undefined);
    await sweeper?.stop().catch(() => undefined);
    await heartbeat?.stop().catch(() => undefined);
    await agentSweep?.stop().catch(() => undefined);
    await escalation?.stop().catch(() => undefined);
    await aiSummaries?.stop().catch(() => undefined);
    await swapExpiry?.stop().catch(() => undefined);
    await janitor?.stop().catch(() => undefined);
    await scopeJanitor?.stop().catch(() => undefined);
    await domainReverify?.stop().catch(() => undefined);
    await realtime?.stop().catch(() => undefined);
    await stopScheduled(scheduledSends).catch(() => undefined);
    // relay, then the delivery consumer (nothing was taken yet or it ends at once), then the broker
    await notifier?.stop(0).catch(() => undefined);
    await agentResults?.stop(0).catch(() => undefined);
    await broker.close().catch((closeError: unknown) => logger.error('worker.broker_close_failed', closeError));
    await closeMailer().catch((closeError: unknown) => logger.error('worker.mailer_close_failed', closeError));
    await closePush().catch((closeError: unknown) => logger.error('worker.push_close_failed', closeError));
    await closeRunner().catch((closeError: unknown) => logger.error('worker.runner_close_failed', closeError));
    for (const close of closers.reverse()) await close().catch(() => undefined);
    throw error;
  }
  const notifierInfo =
    config.notifier === null
      ? null
      : {
          email: config.notifier.email !== null,
          webhook: config.notifier.webhook !== null,
          push: pushEnabled(config.notifier.push),
          telegram: (config.notifier.telegram ?? null) !== null,
          statusEmail: config.notifier.email !== null && (config.notifier.statusLinks ?? null) !== null,
        };
  // Plain http for webhooks is an explicit choice of the deployment (the owner's, open question); it is said once at every start.
  if (config.notifier?.webhook?.schemes.includes('http:') === true) logger.warn('notifier.webhook_plain_http', {});
  if (config.notifier !== null) logPushStart(config.notifier.push, logger);
  // Q-114 (answered, T-372): `none` would keep the shared Telegram bot silent (only channels with a bot of their own paged); said once at
  // every start, only then.
  const telegram = config.notifier?.telegram ?? null;
  if (telegram !== null && SHARED_BOT_INTERIM_Q114 === 'none') logger.warn('notifier.telegram_shared_bot_off', { question: 'Q-114', use: SHARED_BOT_INTERIM_Q114 });
  // With the shared bot allowed but no TELEGRAM_BOT_TOKEN, confirmed chats and personal contacts fail (telegram.no_shared_bot): said once.
  if (telegram !== null && SHARED_BOT_INTERIM_Q114 === 'all' && telegram.settings.expose().sharedBotToken === null) logger.warn('notifier.telegram_shared_bot_missing', {});
  // The scheduled sends are off unless switched on: said once at every start of a notifier, so a deployment never misses them silently.
  if (config.notifier !== null && scheduledSends === null) logger.warn('notifier.scheduled_sends_off', {});
  // Without the status links this instance sends no status page mail: said once at every start (those rows wait for another instance).
  if (config.notifier !== null && config.notifier.email !== null && (config.notifier.statusLinks ?? null) === null) logger.warn('notifier.status_email_off', {});
  // T-546: CLOUD_LOCATIONS unset, the working locations were derived from this process. Right for one server; with several workers each
  // would derive its own list, so it is said once at every start of a worker with the scheduler.
  const locationsFrom = config.cloudLocationsFrom ?? 'set';
  if (scheduler !== null && locationsFrom !== 'set') {
    logger.warn('worker.cloud_locations_derived', {
      cloudLocations: config.cloudLocations ?? [],
      from: locationsFrom,
      hint: 'CLOUD_LOCATIONS is not set; an installation with several workers must set CLOUD_LOCATIONS to the same list on all of them',
    });
  }
  // The janitor's windows are said at every start: the heartbeat window is an interim answer (Q-120), never a silent default.
  const janitorInfo = janitor === null ? null : (config.janitor ?? null);
  // The re-verification's interval and grace are interim answers (T-277, not in the spec): said at every start, never silent.
  const reverifyConfig = domainReverify === null ? null : (config.domainReverify ?? null);
  const reverifyInfo = reverifyConfig === null ? null : { intervalMs: reverifyConfig.intervalMs, graceMs: reverifyConfig.graceMs };
  logger.info('worker.started', {
    locations: config.locations,
    scheduler: config.scheduler,
    prefetch,
    notifier: notifierInfo,
    janitor: janitorInfo,
    domainReverify: reverifyInfo,
    scheduledSends: scheduledSends !== null,
    dailyDigest: Boolean(scheduledSends?.digest),
    shiftReminders: Boolean(scheduledSends?.reminders),
    sloBurnAlerts: Boolean(scheduledSends?.burn),
    aiSummaries: aiSummaries !== null,
  });
  const started = {
    scheduler,
    sweeper,
    heartbeat,
    agentSweep,
    escalation,
    swapExpiry,
    janitor,
    scopeJanitor,
    domainReverify,
    aiSummaries,
    consumer,
    agentResults,
    notifier,
    realtime,
    scheduledSends,
  };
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
          step('worker.ai_summaries_stop_failed', () => started.aiSummaries?.stop()),
          step('worker.swap_expiry_stop_failed', () => started.swapExpiry?.stop()),
          step('worker.janitor_stop_failed', () => started.janitor?.stop()),
          step('worker.scope_janitor_stop_failed', () => started.scopeJanitor?.stop()),
          step('worker.domain_reverify_stop_failed', () => started.domainReverify?.stop()),
          step('worker.relay_stop_failed', () => started.notifier?.relay?.stop()),
          step('worker.realtime_stop_failed', () => started.realtime.stop()),
          step('worker.status_sweep_stop_failed', () => started.notifier?.sweep?.stop()),
          // each job ends its pass after the company in flight (at most one company transaction), before the databases close
          step('worker.scheduled_sends_stop_failed', () => stopScheduled(started.scheduledSends)),
        ]);
        // then the consumers stop at once, so the grace is spent once, not three times; before the runner and the databases (closers) go
        await step('worker.consumers_stop_failed', () =>
          settleAll([started.consumer?.stop(graceMs), started.agentResults.stop(graceMs), started.notifier?.consumer.stop(graceMs)]),
        );
        // after the consumers: no run or send is started any more; a run still in a thread past the grace is ended with it
        await step('worker.runner_close_failed', closeRunner);
        await step('worker.mailer_close_failed', closeMailer);
        await step('worker.push_close_failed', closePush);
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
