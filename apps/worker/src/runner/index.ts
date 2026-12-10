// Where the process gets its check runner: the isolated runner of src/runner/isolated.ts for a worker with WORKER_LOCATIONS, none for
// a scheduler-only worker (startWorker needs a runner only when there are locations to run).
//
// Isolation: worker threads (node:worker_threads), one run per thread at a time. Chosen over child processes because every failure
// a check can cause in our own JavaScript checkers (no native addons) is contained by a thread: a throw or process.exit ends the
// thread, terminate() stops even a loop that never yields, resourceLimits bound the V8 heap (ERR_WORKER_OUT_OF_MEMORY ends the
// thread). A thread starts in well under a second and shares the process (a loaded check thread holds ~30 MB of V8 heap, ~60 MB
// allocated), where a process per run would also pay a Node start and its own runtime each time.
//
// Memory: the pool is sized by a budget of RUN_MEMORY_BUDGET_MB per thread from the memory of the container
// (process.constrainedMemory(), else os.totalmem()) after PROCESS_RESERVE_MB for the worker itself, and never beyond the runs the
// consumer can have at once (WORKER_PREFETCH x locations). The heap cap of a thread (CHECK_RESOURCE_LIMITS) is above the budget so a
// single run may spike; memory outside the V8 heap (Buffers) is not capped per thread, only bounded by what the checkers read. What a thread does not contain: a crash of
// native code (none of the checkers has any) and memory outside the V8 heap (the checkers bound what they read: bodies, frames).
//
// Environment read here, besides src/config.ts: ENCRYPTION_KEY (the keyring of the API, to decrypt the secrets a check references).
import { existsSync } from 'node:fs';
import { totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { cloudProbeSettings } from '@dozor/checkers/cloud';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createAppDatabase } from '@dozor/database/client';
import { Redis } from 'ioredis';
import { CheckLoader } from '../checks/load.ts';
import { CLOUD_NETWORK, cloudNetwork, type NetworkProfile } from '../checks/rules.ts';
import { loadConfig } from '../config.ts';
import { createLogger, type Logger } from '../logger.ts';
import { IsolatedRunner, type IsolatedRunnerOptions } from './isolated.ts';
import { ThreadPool } from './pool.ts';
import { checkStatePrefix, closeStateRedis, redisStateStore } from './state-store.ts';

export { type CheckRunner, inProcessRunner, type RunResult } from './runner.ts';
export { IsolatedRunner, KILL_GRACE_MS } from './isolated.ts';
export { ThreadPool, PoolClosedError, type PoolOutcome } from './pool.ts';
export { type CheckerStateStore, memoryStateStore, redisStateStore, type StateKey, type StateWrite } from './state-store.ts';

/** Prefix of the Redis keys of the checker states by default: the one of the run claims (worker.ts). */
export const DEFAULT_REDIS_PREFIX = 'dozor:';
/** One log line about the Redis connection of the states per this period, at most (it reconnects every few seconds while away). */
const REDIS_ERROR_LOG_MS = 60_000;

/** Heap of one check thread. A check that needs more is stopped (no_data check_memory_limit). */
export const CHECK_RESOURCE_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 });
/** What one busy check thread may take on average (heap of the loaded checkers ~30 MB, a run, Buffers). */
export const RUN_MEMORY_BUDGET_MB = 64;
/** Kept for the worker itself (consumer, scheduler, database pools, the main heap). */
export const PROCESS_RESERVE_MB = 512;
const MAX_THREADS = 256;
const MiB = 1024 * 1024;

/** Memory of this process's container in bytes: the cgroup limit when there is one, else the machine's. */
export function memoryLimitBytes(constrained: number | undefined = process.constrainedMemory(), total: number = totalmem()): number {
  return constrained !== undefined && Number.isFinite(constrained) && constrained > 0 && constrained < total ? constrained : total;
}

/** Threads of the pool: what the memory budget allows, at least one, at most the runs that can be in flight. */
export function poolSize(wantedRuns: number, memoryBytes: number): number {
  const byMemory = Math.floor((memoryBytes / MiB - PROCESS_RESERVE_MB) / RUN_MEMORY_BUDGET_MB);
  return Math.max(1, Math.min(MAX_THREADS, wantedRuns, byMemory));
}

/**
 * The entry of a check thread next to the running program: dist/check-child.cjs beside dist/main.cjs (the build must emit it),
 * src/runner/child.ts beside src/main.ts in dev.
 */
export function childEntry(mainFile: string | undefined = process.argv[1]): string {
  if (mainFile === undefined) throw new Error('the check thread entry cannot be found: no main file');
  return mainFile.endsWith('.cjs') ? join(dirname(mainFile), 'check-child.cjs') : join(dirname(mainFile), 'runner', 'child.ts');
}

export interface CheckRunnerOptions {
  readonly logger?: Logger;
  /** The thread entry; default: childEntry(). */
  readonly entry?: string | URL;
  /** Node options of the threads; default: those of the process. */
  readonly execArgv?: readonly string[];
  /** Prefix of the Redis keys of the checker states; default DEFAULT_REDIS_PREFIX (tests use their own). */
  readonly redisPrefix?: string;
}

/** The isolated runner that knows the size of its pool: the consumer caps its prefetch by it. */
export class SizedRunner extends IsolatedRunner {
  /** Threads of the pool (poolSize), the runs the runner takes at once. */
  readonly threads: number;
  /** The network every task of this runner runs under (the cloud of the deployment, checkRunner). */
  readonly network: NetworkProfile;

  constructor(threads: number, options: IsolatedRunnerOptions) {
    super(options);
    this.threads = threads;
    this.network = options.network ?? CLOUD_NETWORK;
  }
}

/**
 * The Redis client of the checker states, apart from that of the run claims: it fails fast (no offline queue, one retry) so a run never
 * waits for a Redis that is away; the store then works per process. It connects in the background and reconnects by itself. Errors are
 * logged by name only (a driver message may carry the address), at most once per REDIS_ERROR_LOG_MS.
 */
function statesRedis(url: string, logger: Logger): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectionName: 'dozor-runner-states' });
  let loggedAt = Number.NEGATIVE_INFINITY;
  redis.on('error', (error: Error) => {
    const now = Date.now();
    if (now - loggedAt < REDIS_ERROR_LOG_MS) return;
    loggedAt = now;
    logger.warn('runner.states_redis_error', { reason: error.name });
  });
  return redis;
}

/**
 * The runner of this process, or null when it has no locations to run. Throws (and the worker does not start) when the environment
 * is invalid, ENCRYPTION_KEY is missing or wrong, or the thread entry is not there.
 */
export function checkRunner(env: Readonly<Record<string, string | undefined>> = process.env, options: CheckRunnerOptions = {}): SizedRunner | null {
  const config = loadConfig(env);
  if (config.locations.length === 0) return null;
  // KeyringError names the problem and the entry, never a part of the key
  const keyring = parseKeyring(env['ENCRYPTION_KEY']);
  const entry = options.entry ?? childEntry();
  if (!existsSync(entry)) throw new Error(`the check thread entry is missing: ${String(entry)}`);
  const prefix = options.redisPrefix ?? DEFAULT_REDIS_PREFIX;
  checkStatePrefix(prefix);
  const logger = options.logger ?? createLogger();
  const wanted = config.prefetch * config.locations.length;
  const memory = memoryLimitBytes();
  const size = poolSize(wanted, memory);
  // fewer threads than runs in flight: the rest wait for a thread within the consumer's time (a smaller WORKER_PREFETCH avoids it)
  logger.info('runner.pool', { threads: size, runsInFlight: wanted, memoryMb: Math.round(memory / MiB), budgetMb: RUN_MEMORY_BUDGET_MB });
  const db = createAppDatabase({ ...config.appDatabase, applicationName: 'dozor-runner' }, () => ({}));
  const pool = new ThreadPool({
    entry,
    ...(options.execArgv === undefined ? {} : { execArgv: options.execArgv }),
    size,
    resourceLimits: CHECK_RESOURCE_LIMITS,
  });
  // last, after every check that can throw: nothing is left connecting
  const redis = statesRedis(config.redisUrl, logger);
  const states = redisStateStore(redis, { logger, prefix });
  return new SizedRunner(size, {
    loader: new CheckLoader({ db, keyring, logger }),
    pool,
    logger,
    states,
    // the deny list and the public resolvers of CLOUD_PROBE_* (loadConfig refused them above when they are invalid) cross into the
    // thread with every task: the thread has no environment of its own
    network: cloudNetwork(config.cloudProbe ?? cloudProbeSettings({})),
    onClose: async () => {
      try {
        await db.close();
      } finally {
        // QUIT within QUIT_TIMEOUT_MS, else the socket is closed: a Redis that is away never holds up the shutdown
        await closeStateRedis(redis);
      }
    },
  });
}
