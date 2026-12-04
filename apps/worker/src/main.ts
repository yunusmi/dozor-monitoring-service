// The worker process. Variables: src/config.ts. SIGTERM or SIGINT stops it gracefully (no new claims or deliveries, runs in progress
// finish, connections close); a second signal or a stop that hangs ends the process.
import { loadConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { checkRunner } from './runner/index.ts';
import { startWorker } from './worker.ts';

const STOP_GRACE_MS = 20_000;
const STOP_HARD_LIMIT_MS = 30_000;

const logger = createLogger();

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const worker = await startWorker(config, { logger, runner: checkRunner() });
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
