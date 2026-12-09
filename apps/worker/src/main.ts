// The worker process. Variables: src/config.ts. SIGTERM or SIGINT stops it gracefully (no new claims or deliveries, runs in progress
// finish, the check runner's threads end, connections close); a second signal or a stop that hangs ends the process.
// Production runs the bundle dist/main.cjs with the check thread entry dist/check-child.cjs next to it (package.json build).
import { loadConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { checkRunner } from './runner/index.ts';
import { startWorker } from './worker.ts';

// The hard limit covers the whole stop (worker.ts close()), worst case of each phase. The phases run one after another; inside the
// first one every producer is told to stop at once (Promise.all), so only the longest of them counts, not their sum:
//   producers  25 s  max of: the outbox relay's pass (database scope, notifier SCOPE_TIMEOUT_MS 20 s, then the publisher confirms, 5 s);
//                    the scheduler's claim (scope 10 s + confirms 5 s); the sweeps and the escalation timer (shorter);
//                    the swap expiry sweep (T-260: the company in flight, one scope of 20 s; the pass ends after it);
//                    the janitor (T-260: the statement in flight and at worst its two list statements, 3 x JANITOR_SCOPE_TIMEOUT_MS
//                    8 s = 24 s, worker.ts)
//   consumers  12 s  the grace of runs and deliveries (STOP_GRACE_MS), both consumers at once; after it they are aborted
//   closing    18 s  in order: runner.close() 6 s (threads terminated, its database ended, its Redis QUIT 1 s), the mailer 5 s (its close
//                    timeout; its sends are aborted by then), the broker 2 s, the databases and Redis 5 s (the worker's Redis QUIT 1 s)
// 25 + 12 + 18 = 55 s in the worst case, and the hard limit is 60 s: 5 s of slack for what the estimates miss
// (T-293: raised from 45 s, which left no room for runner.close(); T-298: from 55 s, which had no slack; the estimates of the closing
// phase are ceilings of the timeouts in the code, not measurements). Past it the process exits anyway: nothing is lost (claims and takes lapse, the relay
// claims again), at most a delivery is sent twice. The deployment's termination grace period must be longer than the hard limit
// (for example 75 s).
const STOP_GRACE_MS = 12_000;
const STOP_HARD_LIMIT_MS = 60_000;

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
