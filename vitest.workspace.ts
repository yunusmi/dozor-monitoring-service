// Shared Vitest config of the monorepo. Packages without their own vitest.config.ts run it with
// `vitest run --config ../../vitest.workspace.ts`; apps merge it into their vitest.config.ts.
// A package without source is green, a package with source but without a single test is red (no passWithNoTests loophole).
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

function hasSource(dir: string): boolean {
  if (!existsSync(dir)) return false;
  return readdirSync(dir, { withFileTypes: true }).some((entry) =>
    entry.isDirectory() ? hasSource(join(dir, entry.name)) : /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts'),
  );
}

export default defineConfig({
  test: {
    include: ['src/**/*.test.{ts,tsx}'],
    passWithNoTests: !hasSource(join(process.cwd(), 'src')),
  },
});
