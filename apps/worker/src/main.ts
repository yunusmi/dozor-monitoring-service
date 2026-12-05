// The worker process. Variables: src/config.ts. SIGTERM or SIGINT stops it gracefully (no new claims or deliveries, runs in progress
// finish, the check runner's threads end, connections close); a second signal or a stop that hangs ends the process.
// Production runs the bundle dist/main.cjs with the check thread entry dist/check-child.cjs next to it (package.json build).
import { loadConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { checkRunner } from './runner/index.ts';
import { startWorker } from './worker.ts';

// The hard limit covers the whole stop (worker.ts close()), worst case of each phase:
//   producers  25 s  the passes in flight end; they run side by side, so the longest counts: the outbox relay's pass (its database
//                    scope, notifier SCOPE_TIMEOUT_MS 20 s, then the publisher confirms, 5 s); the scheduler's claim is shorter
//                    (scope 10 s + confirms 5 s), so are the sweeps and the escalation timer
//   consumers  12 s  the grace of runs and deliveries (STOP_GRACE_MS), both consumers at once; after it they are aborted
//   closing     8 s  the mailer (its sends are aborted by then; at most its close timeout, 5 s), the broker (2 s), the databases
// 45 s in total. Past it the process exits anyway: nothing is lost (claims and takes lapse, the relay claims again), at most a
// delivery is sent twice. The deployment's termination grace period must be longer than the hard limit (for example 60 s).
const STOP_GRACE_MS = 12_000;
const STOP_HARD_LIMIT_MS = 45_000;

const logger = createLogger();

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const runner = checkRunner();
  // The threads of the runner's pool: the consumer never takes more runs at once than there are threads.
  const runnerThreads = runner?.threads;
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
