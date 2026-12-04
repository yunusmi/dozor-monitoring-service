// The API process. It needs DATABASE_URL and ENCRYPTION_KEY, nothing else (PORT and HOST are optional).
import 'reflect-metadata';
import { join } from 'node:path';
import { startFromEnvironment } from './app/bootstrap.ts';
import { createLogger } from './app/logger.ts';

const logger = createLogger();
// import.meta.dirname exists in the source tree (tsx); a CommonJS bundle has none and refuses to start without its module list.
const here: unknown = import.meta.dirname;

// allowNoModules: src/modules does not exist until the first module (T-030) lands; remove the option then, so that a lost directory
// fails the start.
const modulesDir = typeof here === 'string' ? join(here, 'modules') : undefined;
startFromEnvironment(process.env, { modulesDir, allowNoModules: true, logger }).then(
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
