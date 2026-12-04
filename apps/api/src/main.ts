// The API process. It needs DATABASE_URL and ENCRYPTION_KEY, nothing else (PORT and HOST are optional).
import 'reflect-metadata';
import { join } from 'node:path';
import { startFromEnvironment } from './app/bootstrap.ts';
import { createLogger } from './app/logger.ts';

const logger = createLogger();
// import.meta.dirname exists in the source tree (tsx); build/bundle.mjs defines a placeholder and bundles a generated module list, which
// ignores the directory.
const here: unknown = import.meta.dirname;

// A missing src/modules fails the start: a lost directory never runs an API without its modules.
const modulesDir = typeof here === 'string' ? join(here, 'modules') : undefined;
startFromEnvironment(process.env, { modulesDir, logger }).then(
  (api) => {
    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      api.close().then(
        () => process.exit(0),
        (error: unknown) => {
          logger.error('api.stop_failed', error);
          process.exit(1);
        },
      );
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  },
  (error: unknown) => {
    logger.error('api.start_failed', error);
    process.exit(1);
  },
);
