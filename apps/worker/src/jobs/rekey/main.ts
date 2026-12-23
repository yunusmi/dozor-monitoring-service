// Entry of the rekey job: `node dist/rekey.cjs [--dry-run] [--batch <n>] [--org <uuid>]...` in the worker image (./dozor.sh rotate-key),
// `pnpm --filter @dozor/worker exec tsx src/jobs/rekey/main.ts ...` in development. See cli.ts for the arguments and the environment.
// SIGINT or SIGTERM stops it: the statement in flight is cancelled and its page (one transaction) rolls back; what committed stays.
import { createAppDatabase, createSystemDatabase } from '@dozor/database/client';
import { createLogger } from '../../logger.ts';
import { openDatabases, runCli } from './cli.ts';

const noModels = (): Record<string, never> => ({});
const logger = createLogger();
const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());

runCli(process.argv.slice(2), process.env, {
  out: (line) => process.stdout.write(`${line}\n`),
  logger,
  open: (environment) =>
    openDatabases(createAppDatabase(environment.app, noModels), createSystemDatabase(environment.system, noModels), stop.signal),
  signal: stop.signal,
}).then(
  (code) => process.exit(code),
  (error: unknown) => {
    logger.error('rekey.crashed', error);
    process.exit(1);
  },
);
