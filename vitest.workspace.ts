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
//   sequelize <cmd> [args]  sequelize-cli for packages/database (db:* scripts); refuses production, see productionReason()
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';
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
  return bad;
}

export function unsupportedMessage(files: string[]): string {
  return (
    `Unsupported source, not covered by typecheck, lint or tests: ${files.join(', ')}. ` +
    '.jsx and .mdx are not allowed (use .tsx), JavaScript under src/ is not allowed (use .ts), ' +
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

// The owner runs production migrations by hand: the db:* scripts only work against a local development database.
export function productionReason(env: Record<string, string | undefined>): string | null {
  const nodeEnv = (env.NODE_ENV ?? '').toLowerCase();
  if (nodeEnv !== '' && nodeEnv !== 'development' && nodeEnv !== 'test') return `NODE_ENV=${nodeEnv}`;
  const url = env.DATABASE_MIGRATION_URL ?? '';
  if (url === '') return 'DATABASE_MIGRATION_URL is not set';
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return 'DATABASE_MIGRATION_URL is not a valid URL';
  }
  if (/prod|live/.test(url.toLowerCase())) return 'the database URL looks like production';
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === 'host.docker.internal';
  if (!local && host.includes('.')) return `the database host "${host}" is not local`;
  return null;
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
    const reason = productionReason(process.env);
    if (reason !== null) {
      console.error(`Refusing to run sequelize-cli: ${reason}. Production migrations are run by the owner, not by this script.`);
      process.exit(1);
    }
    const manifest = createRequire(join(root, 'package.json')).resolve('sequelize-cli/package.json');
    const bin = join(manifest, '..', 'lib', 'sequelize');
    const result = spawnSync(
      process.execPath,
      [
        bin,
        ...process.argv.slice(3),
        '--url',
        process.env.DATABASE_MIGRATION_URL ?? '',
        '--migrations-path',
        'migrations',
        '--seeders-path',
        'seeders',
      ],
      { stdio: 'inherit', cwd: root },
    );
    process.exit(result.status ?? 1);
  } else if (command === 'has-source') {
    process.exit(hasSource(root) ? 1 : 0);
  } else {
    console.error('usage: vitest.workspace.ts guard | has-source | sequelize <cmd>');
    process.exit(2);
  }
}

export default createConfig();
