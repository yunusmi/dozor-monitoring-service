// Where the process gets its check runner: the isolated runner of src/runner/isolated.ts for a worker with WORKER_LOCATIONS, none for
// a scheduler-only worker (startWorker needs a runner only when there are locations to run).
//
// Isolation: worker threads (node:worker_threads), one run per thread at a time. Chosen over child processes because every failure
// a check can cause in our own JavaScript checkers (no native addons) is contained by a thread: a throw or process.exit ends the
// thread, terminate() stops even a loop that never yields, resourceLimits bound the V8 heap (ERR_WORKER_OUT_OF_MEMORY ends the
// thread). A thread starts in milliseconds and costs a few MB, so every run of the prefetch window has one (WORKER_PREFETCH x
// locations), where a process per run would cost a Node start (~50 ms, ~40 MB) each time. What a thread does not contain: a crash of
// native code (none of the checkers has any) and memory outside the V8 heap (the checkers bound what they read: bodies, frames).
//
// Environment read here, besides src/config.ts: ENCRYPTION_KEY (the keyring of the API, to decrypt the secrets a check references).
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createAppDatabase } from '@dozor/database/client';
import { CheckLoader } from '../checks/load.ts';
import { loadConfig } from '../config.ts';
import { createLogger, type Logger } from '../logger.ts';
import { IsolatedRunner } from './isolated.ts';
import { ThreadPool } from './pool.ts';
import type { CheckRunner } from './runner.ts';

export { type CheckRunner, inProcessRunner, type RunResult } from './runner.ts';
export { IsolatedRunner, KILL_GRACE_MS } from './isolated.ts';
export { ThreadPool, PoolClosedError, type PoolOutcome } from './pool.ts';

/** Heap of one check thread. A check that needs more is stopped (no_data check_memory_limit). */
export const CHECK_RESOURCE_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 });
const MAX_THREADS = 256;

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
}

/**
 * The runner of this process, or null when it has no locations to run. Throws (and the worker does not start) when the environment
 * is invalid, ENCRYPTION_KEY is missing or wrong, or the thread entry is not there.
 */
export function checkRunner(env: Readonly<Record<string, string | undefined>> = process.env, options: CheckRunnerOptions = {}): CheckRunner | null {
  const config = loadConfig(env);
  if (config.locations.length === 0) return null;
  // KeyringError names the problem and the entry, never a part of the key
  const keyring = parseKeyring(env['ENCRYPTION_KEY']);
  const entry = options.entry ?? childEntry();
  if (!existsSync(entry)) throw new Error(`the check thread entry is missing: ${String(entry)}`);
  const logger = options.logger ?? createLogger();
  const db = createAppDatabase({ ...config.appDatabase, applicationName: 'dozor-runner' }, () => ({}));
  const pool = new ThreadPool({
    entry,
    ...(options.execArgv === undefined ? {} : { execArgv: options.execArgv }),
    size: Math.min(MAX_THREADS, config.prefetch * config.locations.length),
    resourceLimits: CHECK_RESOURCE_LIMITS,
  });
  return new IsolatedRunner({ loader: new CheckLoader({ db, keyring, logger }), pool, logger, onClose: () => db.close() });
}
