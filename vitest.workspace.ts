// Shared Vitest config and source guard of the monorepo (the file name is fixed by the T-020 owns).
//
// Config: packages without their own vitest.config.ts run `vitest run --config ../../vitest.workspace.ts`; apps merge it into
// their vitest.config.ts.
//  - Source is every script file in a sub-directory of the package (not only src/); it is found through symlinks and by its real
//    path. Root-level files (configs) and migrations/seeders (sequelize-cli, .cjs) are not source.
//  - A package without source is green; a package with source but without one test is red (no passWithNoTests loophole).
//  - Test files are found anywhere in the package (`*.test.*`, `*.spec.*`, every script extension). Only apps/web/e2e (Playwright)
//    is excluded; an e2e folder in any other package is red.
//  - `.only` fails (allowOnly false); skipped and todo tests fail a normal run. A focused run works (`pnpm test -- -t <name>`; plain `pnpm test -t` is swallowed by pnpm): the tests filtered out by the name are not reported as skipped. `.skip`/`.todo` stay red in a normal run.
//  - Source this toolchain cannot check is red with a message: .jsx, .mdx and .js/.mjs/.cjs under src/.
//  - Tests run in node; `.tsx` tests run in jsdom when the package has jsdom (a `// @vitest-environment` docblock still wins).
//  - One worker thread per package (pool threads, maxWorkers 1) and turbo concurrency 4: on a loaded machine several forked jsdom
//    workers per package timed out at start (vitest's own 60 s start timeout is not configurable). packages/ui: red before, green after.
//
// CLI (run by package scripts through `node --experimental-strip-types`):
//   guard      exit 1 when the package contains unsupported source (typecheck)
//   has-source exit 1 when the package holds source, 0 when it does not (`build` skips an empty package with `|| ...`)
//   sequelize <cmd> [args]  sequelize-cli for packages/database (db:* scripts); refuses production, see sequelizeConnection()
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Reporter, TestModule } from 'vitest/node';
import { defineConfig } from 'vitest/config';

const SOURCE = /\.(?:[cm]?[jt]sx?|astro|mdx)$/i;
const DECLARATION = /\.d\.[cm]?ts$/i;
const PLAIN_JS = /\.(?:[cm]?js)$/i;
const UNSUPPORTED = /\.(?:jsx|mdx)$/i;
// Only at the package root: `src/dist` or `src/coverage` are source.
const ROOT_SKIPPED = new Set(['node_modules', 'dist', 'coverage', '.turbo', '.astro']);
// sequelize-cli files (.cjs: its loader cannot import ES modules) are not part of the typed source.
const ROOT_NOT_SOURCE = new Set(['migrations', 'seeders']);

interface Entry {
  file: string;
  /** Path relative to the package root, with `/` separators. */
  rel: string;
}

function packageRoot(): string {
  return realpathSync.native(process.cwd());
}

function isWeb(root: string): boolean {
  try {
    return (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: string }).name === '@dozor/web';
  } catch {
    return false;
  }
}

/** Script files below the package root (not the root files themselves), symlinks followed, no loops. */
function walk(root: string): Entry[] {
  const found: Entry[] = [];
  const seen = new Set<string>([root]);
  const visit = (dir: string, top: boolean): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules') continue;
      if (top && (ROOT_SKIPPED.has(entry) || ROOT_NOT_SOURCE.has(entry))) continue;
      const file = join(dir, entry);
      let stat;
      try {
        stat = statSync(file);
      } catch {
        continue; // a dangling symlink
      }
      if (stat.isDirectory()) {
        const real = realpathSync.native(file);
        if (seen.has(real)) continue;
        seen.add(real);
        visit(file, false);
      } else if (!top && SOURCE.test(entry) && !DECLARATION.test(entry)) {
        found.push({ file, rel: relative(root, file).split(sep).join('/') });
      }
    }
  };
  visit(root, true);
  return found;
}

export function hasSource(root: string = packageRoot()): boolean {
  const web = isWeb(root);
  return walk(root).some((entry) => !(web && entry.rel.startsWith('e2e/')));
}

export function unsupportedSource(root: string = packageRoot()): string[] {
  const web = isWeb(root);
  const bad: string[] = [];
  for (const entry of walk(root)) {
    const segments = entry.rel.split('/');
    if (UNSUPPORTED.test(entry.rel)) bad.push(entry.rel);
    else if (segments[0]?.toLowerCase() === 'src' && PLAIN_JS.test(entry.rel)) bad.push(entry.rel);
    else if (segments.slice(0, -1).some((s) => s.toLowerCase() === 'e2e') && !(web && segments[0] === 'e2e')) bad.push(entry.rel);
  }
  return [...bad, ...badMigrationFiles(root)];
}

/**
 * sequelize-cli loads migrations/ and seeders/ with plain require() and its umzug pattern only matches .cjs/.js/.cts/.ts;
 * .mjs is skipped silently and an ES-module .js fails. Everything there must be a .cjs file, otherwise it is red.
 */
export function badMigrationFiles(root: string = packageRoot()): string[] {
  const bad: string[] = [];
  // umzug does not walk sub-folders, so a folder is refused too; dot-files are refused like every other non-.cjs file.
  for (const dir of ROOT_NOT_SOURCE) {
    if (!existsSync(join(root, dir))) continue;
    for (const name of readdirSync(join(root, dir))) {
      if (statSync(join(root, dir, name)).isDirectory() || !name.endsWith('.cjs')) bad.push(`${dir}/${name}`);
    }
  }
  return bad;
}

export function unsupportedMessage(files: string[]): string {
  return (
    `Unsupported source, not covered by typecheck, lint or tests: ${files.join(', ')}. ` +
    '.jsx and .mdx are not allowed (use .tsx), JavaScript under src/ is not allowed (use .ts), ' +
    'files directly in migrations/ and seeders/ must be .cjs, no sub-folders, no dot-files (sequelize-cli skips the rest silently), ' +
    'an e2e/ folder is only allowed in apps/web.'
  );
}

/** A focused run (`vitest run -t name`) skips the other tests on purpose. */
function focusedRun(argv: readonly string[]): boolean {
  return argv.some(
    (arg) =>
      arg === '-t' || arg.startsWith('-t=') || arg.startsWith('--testNamePattern') || arg.startsWith('--test-name-pattern'),
  );
}

const noSkippedTests: Reporter = {
  onTestRunEnd(testModules: ReadonlyArray<TestModule>) {
    if (focusedRun(process.argv)) return;
    const skipped: string[] = [];
    for (const testModule of testModules) {
      for (const test of testModule.children.allTests()) {
        if (test.result().state === 'skipped') skipped.push(test.fullName);
      }
    }
    if (skipped.length > 0) {
      console.error(`Skipped or todo tests are red in this repository:\n  ${skipped.join('\n  ')}`);
      process.exitCode = 1;
    }
  },
};

function hasJsdom(root: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { devDependencies?: Record<string, string> };
    return manifest.devDependencies?.jsdom !== undefined;
  } catch {
    return false;
  }
}

// ---- db:* scripts (sequelize-cli) --------------------------------------------------------------------------------------------
// The owner runs production migrations by hand: the db:* scripts only work against a local development database.
// The URL is parsed ONCE here (WHATWG); the connection that is judged is the connection that is used: the CLI gets discrete
// parameters through a generated config module and the environment of the child (never argv), so it cannot parse the URL a
// second way, cannot fall back to config/config.* or PG* variables, and never prints the password ("Parsed url" is not logged).
export const LOCAL_DB_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];
// `postgres` is the compose service name of the dev stand. On a host machine it is just a DNS name that could resolve anywhere,
// so it is allowed only when the script itself runs inside a container (/.dockerenv or the container variable).
export const COMPOSE_DB_HOSTS: readonly string[] = ['postgres'];
export function insideContainer(env: Record<string, string | undefined> = process.env): boolean {
  return existsSync('/.dockerenv') || (env.container ?? '') !== '';
}
export const SEQUELIZE_COMMANDS: readonly string[] = ['db:migrate', 'db:migrate:undo', 'db:seed:all', 'db:migrate:status'];

export interface DbConnection {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

export function sequelizeConnection(
  env: Record<string, string | undefined>,
  inContainer: boolean = insideContainer(env),
): { connection: DbConnection } | { refusal: string } {
  const nodeEnv = (env.NODE_ENV ?? '').toLowerCase();
  if (nodeEnv !== '' && nodeEnv !== 'development' && nodeEnv !== 'test') return { refusal: `NODE_ENV=${nodeEnv}` };
  const raw = env.DATABASE_MIGRATION_URL ?? '';
  if (raw === '') return { refusal: 'DATABASE_MIGRATION_URL is not set' };
  if ([...raw].some((char) => char === '\\' || char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)) {
    return { refusal: 'the database URL contains a backslash, whitespace or a control character' };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { refusal: 'DATABASE_MIGRATION_URL is not a valid URL' };
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return { refusal: 'the database URL is not postgres://' };
  const allowed = inContainer ? [...LOCAL_DB_HOSTS, ...COMPOSE_DB_HOSTS] : LOCAL_DB_HOSTS;
  if (!allowed.includes(url.hostname))
    return { refusal: `the database host "${url.hostname}" is not in the local list (${allowed.join(', ')})` };
  if (url.search !== '' || url.hash !== '') return { refusal: 'the database URL must not carry a query or a fragment' };
  if (!/^\/[^/]+$/.test(url.pathname)) return { refusal: 'the database URL has no database name' };
  let user: string;
  let password: string;
  let database: string;
  try {
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return { refusal: 'the database URL has a broken percent-encoding' };
  }
  if (user === '') return { refusal: 'the database URL has no user' };
  if (database === '') return { refusal: 'the database URL has no database name' };
  const port = url.port === '' ? 5432 : Number(url.port);
  return { connection: { host: url.hostname.replace(/^\[|\]$/g, ''), port, user, password, database } };
}

/** Only the fixed commands, no further arguments (not even a bare `--`). */
export function sequelizeCommand(args: readonly string[]): { command: string } | { refusal: string } {
  const [command, ...extra] = args;
  if (command === undefined || !SEQUELIZE_COMMANDS.includes(command))
    return { refusal: `only ${SEQUELIZE_COMMANDS.join(', ')} are allowed` };
  if (extra.length > 0) return { refusal: 'extra arguments are not allowed' };
  return { command };
}

/** Environment of the child: no PG*, no DATABASE_*, the judged connection as DOZOR_SEQ_*. */
export function sequelizeChildEnv(
  env: Record<string, string | undefined>,
  connection: DbConnection,
  pgPath: string,
): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !/^(PG|DATABASE_)/i.test(key)) child[key] = value;
  }
  return {
    ...child,
    DOZOR_SEQ_HOST: connection.host,
    DOZOR_SEQ_PORT: String(connection.port),
    DOZOR_SEQ_USER: connection.user,
    DOZOR_SEQ_PASSWORD: connection.password,
    DOZOR_SEQ_DATABASE: connection.database,
    DOZOR_SEQ_PG: pgPath,
  };
}

const SEQUELIZE_CONFIG = `const e = process.env;
module.exports = {
  development: {
    dialect: 'postgres',
    host: e.DOZOR_SEQ_HOST,
    port: Number(e.DOZOR_SEQ_PORT),
    username: e.DOZOR_SEQ_USER,
    password: e.DOZOR_SEQ_PASSWORD,
    database: e.DOZOR_SEQ_DATABASE,
    dialectModulePath: e.DOZOR_SEQ_PG,
    logging: false,
  },
};
`;

function runSequelize(root: string): never {
  const command = sequelizeCommand(process.argv.slice(3));
  if ('refusal' in command) return refuse(command.refusal);
  const checked = sequelizeConnection(process.env);
  if ('refusal' in checked) return refuse(checked.refusal);
  const own = createRequire(join(root, 'package.json'));
  const bin = join(own.resolve('sequelize-cli/package.json'), '..', 'lib', 'sequelize');
  // DOZOR_SEQ_TMPDIR is a test hook (where the generated config folder is created); it must be an absolute path.
  const tempBase = process.env.DOZOR_SEQ_TMPDIR || tmpdir();
  if (!isAbsolute(tempBase)) return refuse('DOZOR_SEQ_TMPDIR must be an absolute path');
  const dir = mkdtempSync(join(tempBase, 'dozor-sequelize-'));
  const config = join(dir, 'config.cjs');
  // An empty options file replaces .sequelizerc (url, debug, storage, ... would otherwise become yargs defaults of the CLI).
  const options = join(dir, 'options.json');
  let status = 1;
  try {
    writeFileSync(config, SEQUELIZE_CONFIG, { mode: 0o600 });
    writeFileSync(options, '{}', { mode: 0o600 });
    const result = spawnSync(
      process.execPath,
      [
        bin,
        command.command,
        '--options-path',
        options,
        '--config',
        config,
        '--env',
        'development',
        '--migrations-path',
        'migrations',
        '--seeders-path',
        'seeders',
      ],
      { stdio: 'inherit', cwd: root, env: sequelizeChildEnv(process.env, checked.connection, own.resolve('pg')) },
    );
    status = result.status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return process.exit(status);
}

function refuse(reason: string): never {
  console.error(`Refusing to run sequelize-cli: ${reason}. Production migrations are run by the owner, not by this script.`);
  return process.exit(1);
}

function createConfig() {
  const root = packageRoot();
  const unsupported = unsupportedSource(root);
  if (unsupported.length > 0) throw new Error(unsupportedMessage(unsupported));
  const exclude = ['**/node_modules/**', 'dist/**', 'coverage/**', '.turbo/**', '.astro/**', ...(isWeb(root) ? ['e2e/**'] : [])];
  const include = '**/*.{test,spec}.{ts,mts,cts,js,mjs,cjs}';
  const domInclude = '**/*.{test,spec}.{tsx,jsx}';
  return defineConfig({
    test: {
      exclude,
      passWithNoTests: !hasSource(root),
      allowOnly: false,
      // Tests must not depend on an idle machine (a dozen agents share it): generous timeouts instead of vitest's 5 s.
      testTimeout: 60_000,
      hookTimeout: 60_000,
      pool: 'threads',
      maxWorkers: 1,
      reporters: ['default', noSkippedTests],
      projects: hasJsdom(root)
        ? [
            { extends: true, test: { name: 'node', include: [include], exclude, environment: 'node' } },
            { extends: true, test: { name: 'dom', include: [domInclude], exclude, environment: 'jsdom' } },
          ]
        : [{ extends: true, test: { name: 'node', include: [include, domInclude], exclude, environment: 'node' } }],
    },
  });
}

const [, entry, command] = process.argv;
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const root = packageRoot();
  if (command === 'guard') {
    const unsupported = unsupportedSource(root);
    if (unsupported.length > 0) console.error(unsupportedMessage(unsupported));
    process.exit(unsupported.length > 0 ? 1 : 0);
  } else if (command === 'sequelize') {
    runSequelize(root);
  } else if (command === 'has-source') {
    process.exit(hasSource(root) ? 1 : 0);
  } else {
    console.error('usage: vitest.workspace.ts guard | has-source | sequelize <cmd>');
    process.exit(2);
  }
}

export default createConfig();
