// The slot databases of the API tests on the dev stand. Only the stand (127.0.0.1:54329) and only slot names can be reached.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const HOST = '127.0.0.1';
export const PORT = 54329;
/** Development passwords of infra/dev/README.md: they exist on the local stand only. */
export const PASSWORDS = { dozor_owner: 'dev-only-owner', dozor_app: 'dev-only-app' } as const;
export const DATABASE_PACKAGE = fileURLToPath(new URL('../../../packages/database/', import.meta.url));
const CLI_TIMEOUT_MS = 300_000;

function slots(): readonly [string, string] {
  const names = (process.env['DOZOR_IT_DATABASES'] ?? 'dozor_t251,dozor_t252').split(',');
  const [first, second] = names;
  if (names.length !== 2 || first === undefined || second === undefined || first === second || !names.every((n) => /^dozor_t\d{1,4}[a-z]?$/.test(n))) {
    throw new Error('DOZOR_IT_DATABASES must name two different slot databases such as dozor_t251,dozor_t252');
  }
  return [first, second];
}
export const DATABASES = slots();
export const MAIN = DATABASES[0];

export const url = (role: keyof typeof PASSWORDS, database: string = MAIN): string =>
  `postgresql://${role}:${PASSWORDS[role]}@${HOST}:${PORT}/${database}`;

/** sequelize-cli exactly as the db:* scripts of @dozor/database run it, with a time limit. */
export function cli(database: string, command: string): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PG|DEBUG$|NODE_ENV$|VITEST|DATABASE_)/.test(key)));
  const result = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', '../../vitest.workspace.ts', 'sequelize', command],
    { cwd: DATABASE_PACKAGE, encoding: 'utf8', env: { ...env, DATABASE_MIGRATION_URL: url('dozor_owner', database) }, timeout: CLI_TIMEOUT_MS, killSignal: 'SIGKILL' },
  );
  if (result.status !== 0) throw new Error(`sequelize-cli ${command} on ${database} failed:\n${result.stdout}${result.stderr}${result.error === undefined ? '' : ' (timed out)'}`);
  return result.stdout;
}

/** Back one step at a time until nothing is applied, then all migrations again. */
export function migrateFresh(database: string): void {
  for (let step = 0; step < 50; step += 1) {
    if (!/^up /m.test(cli(database, 'db:migrate:status'))) {
      cli(database, 'db:migrate');
      return;
    }
    cli(database, 'db:migrate:undo');
  }
  throw new Error(`migrations of ${database} could not all be taken back`);
}
