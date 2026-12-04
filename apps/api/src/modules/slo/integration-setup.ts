// Global setup of the database tests of the SLO and analytics modules (vitest.integration.config.ts here). The first slot of
// DOZOR_IT_DATABASES is migrated UP with the migrations of DOZOR_T149_DATABASE_PACKAGE (default: packages/database of this checkout).
// The tables these modules read (slos, check_results and its aggregates, incidents, incident_alerts) come with T-023; until it is merged,
// point the variable at a copy of packages/database of the T-023 branch. A slot without those tables fails the run: it never skips.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MAIN, url } from '../../../test/slots.ts';

const PACKAGE = process.env['DOZOR_T149_DATABASE_PACKAGE'] ?? fileURLToPath(new URL('../../../../../packages/database/', import.meta.url));

export function setup(): void {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PG|DEBUG$|NODE_ENV$|VITEST|DATABASE_)/.test(key)));
  const result = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', '../../vitest.workspace.ts', 'sequelize', 'db:migrate'],
    { cwd: PACKAGE, encoding: 'utf8', env: { ...env, DATABASE_MIGRATION_URL: url('dozor_owner', MAIN) }, timeout: 300_000, killSignal: 'SIGKILL' },
  );
  if (result.status !== 0) throw new Error(`db:migrate of ${MAIN} failed:\n${result.stdout}${result.stderr}`);
}
