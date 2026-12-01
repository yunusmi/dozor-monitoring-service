// Shared Vitest config and source guard of the monorepo (the file name is fixed by the T-020 owns).
//
// Config: packages without their own vitest.config.ts run `vitest run --config ../../vitest.workspace.ts`; apps merge it into
// their vitest.config.ts.
//  - A package without source is green; a package with source but without one test is red (no passWithNoTests loophole).
//  - Test files are found anywhere in the package (`*.test.*`, `*.spec.*`, every script extension, except e2e/ of Playwright).
//  - `.only` fails (allowOnly false); skipped and todo tests fail the run.
//  - Source this toolchain cannot check (.jsx, .astro) fails the run with a message instead of counting as covered.
//
// CLI (run by package scripts through `node --experimental-strip-types`):
//   guard      exit 1 when the package contains unsupported source (typecheck)
//   has-source exit 1 when src/ holds source, 0 when it does not (`build` skips an empty package with `|| ...`)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Reporter, TestModule } from 'vitest/node';
import { defineConfig } from 'vitest/config';

const SOURCE = /\.(?:[cm]?[jt]sx?|astro)$/;
const DECLARATION = /\.d\.[cm]?ts$/;
const UNSUPPORTED = /\.(?:jsx|astro)$/;
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.turbo', '.astro', 'coverage']);

function walk(dir: string, found: string[] = []): string[] {
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) walk(join(dir, entry.name), found);
    } else if (SOURCE.test(entry.name) && !DECLARATION.test(entry.name)) found.push(join(dir, entry.name));
  }
  return found;
}

export function hasSource(root: string): boolean {
  return walk(join(root, 'src')).length > 0;
}

export function unsupportedSource(root: string): string[] {
  return walk(root).filter((file) => UNSUPPORTED.test(file));
}

export function unsupportedMessage(files: string[]): string {
  return (
    `Unsupported source, not covered by typecheck, lint or tests: ${files.join(', ')}. ` +
    '.jsx is not allowed (use .tsx); .astro needs @astrojs/check, which is not approved yet (docs/DEPENDENCIES.md).'
  );
}

const noSkippedTests: Reporter = {
  onTestRunEnd(testModules: ReadonlyArray<TestModule>) {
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

function environment(root: string): 'jsdom' | 'node' {
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { devDependencies?: Record<string, string> };
    return manifest.devDependencies?.jsdom === undefined ? 'node' : 'jsdom';
  } catch {
    return 'node';
  }
}

function createConfig() {
  const root = process.cwd();
  const unsupported = unsupportedSource(root);
  if (unsupported.length > 0) throw new Error(unsupportedMessage(unsupported));
  return defineConfig({
    test: {
      include: ['**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
      exclude: ['**/node_modules/**', '**/dist/**', '**/.turbo/**', '**/.astro/**', '**/coverage/**', '**/e2e/**'],
      environment: environment(root),
      passWithNoTests: !hasSource(root),
      allowOnly: false,
      reporters: ['default', noSkippedTests],
    },
  });
}

const [, entry, command] = process.argv;
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const root = process.cwd();
  if (command === 'guard') {
    const unsupported = unsupportedSource(root);
    if (unsupported.length > 0) console.error(unsupportedMessage(unsupported));
    process.exit(unsupported.length > 0 ? 1 : 0);
  } else if (command === 'has-source') {
    process.exit(hasSource(root) ? 1 : 0);
  } else {
    console.error('usage: vitest.workspace.ts guard | has-source');
    process.exit(2);
  }
}

export default createConfig();
