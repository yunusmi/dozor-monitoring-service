// Database tests of the API: `pnpm --filter @dozor/api exec vitest run --config test/vitest.integration.config.ts`.
// They need the dev stand and two slot databases of their own in DOZOR_IT_DATABASES (default dozor_t251,dozor_t252; only names of the
// form dozor_t<digits>[letter], never dozor). The first one is undone and migrated again by the global setup. Without the stand the run
// fails, it never skips. The normal `test` script does not collect *.integration.ts.
// Collected: the foundation (test/, src/app/) and the database tests of the modules (src/modules/<name>/**/*.integration.ts), one file
// at a time.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  test: {
    include: ['test/**/*.integration.ts', 'src/app/**/*.integration.ts', 'src/modules/**/*.integration.ts'],
    environment: 'node',
    globalSetup: ['test/global-setup.ts'],
    passWithNoTests: false,
    allowOnly: false,
    pool: 'threads',
    maxWorkers: 1,
    fileParallelism: false,
    sequence: { concurrent: false, shuffle: false },
    testTimeout: 60_000,
    hookTimeout: 400_000,
  },
});
