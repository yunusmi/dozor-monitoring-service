// The worker process. Variables: src/config.ts. SIGTERM or SIGINT stops it gracefully (no new claims or deliveries, runs in progress
// finish, the check runner's threads end, connections close); a second signal or a stop that hangs ends the process.
// Production runs the bundle dist/main.cjs with the check thread entry dist/check-child.cjs next to it (package.json build).
import { loadConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { checkRunner, memoryLimitBytes, poolSize } from './runner/index.ts';
import { startWorker } from './worker.ts';

// The hard limit covers the whole stop: the scheduler's claim in progress (its scope timeout, 10 s), the grace of the runs (12 s) and
// closing the connections. The deployment's termination grace period must be longer than the hard limit.
const STOP_GRACE_MS = 12_000;
const STOP_HARD_LIMIT_MS = 28_000;

const logger = createLogger();

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const runner = checkRunner();
  // The threads of the runner's pool, sized by checkRunner() from the same configuration and memory (runner/index.ts): the consumer
  // never takes more runs at once than there are threads. Computed twice (here and in checkRunner) until the runner exposes its thread
  // count: T-208.
  const runnerThreads = runner === null ? undefined : poolSize(config.prefetch * config.locations.length, memoryLimitBytes());
  const worker = await startWorker(config, { logger, runner, ...(runnerThreads === undefined ? {} : { runnerThreads }) });
  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) {
      logger.warn('worker.stop_forced', { signal });
      process.exit(1);
    }
    stopping = true;
    logger.info('worker.stopping', { signal });
    setTimeout(() => {
      logger.warn('worker.stop_timeout', {});
      process.exit(1);
    }, STOP_HARD_LIMIT_MS).unref();
    worker.close(STOP_GRACE_MS).then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error('worker.stop_failed', error);
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

main().catch((error: unknown) => {
  logger.error('worker.start_failed', error);
  process.exit(1);
});
