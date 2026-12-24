// Entry of the operators registry command (cli.ts): `pnpm --filter @dozor/api exec tsx src/modules/admin/cli/main.ts <command>` on a
// machine with the source tree; see scripts/operator/README.md. Errors other than a refusal go to the redacting logger, never raw.
import { createOperatorDatabase } from '@dozor/database/client';
import { defineOperatorModels } from '@dozor/database/models/operator';
import { createLogger } from '../../../app/logger.ts';
import { runCli } from './cli.ts';

const logger = createLogger();

runCli(process.argv.slice(2), process.env, {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  open: (options) => createOperatorDatabase(options, defineOperatorModels),
}).then(
  (code) => process.exit(code),
  (error: unknown) => {
    logger.error('operator_cli.failed', error);
    process.exit(1);
  },
);
