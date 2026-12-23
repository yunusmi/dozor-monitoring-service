// Database tests: `pnpm --filter @dozor/database exec vitest run --config config/vitest.integration.mjs`. They need the dev stand and two
// slot databases of their own (src/client/integration/support.ts). The normal `test` script does not collect *.integration.ts. Without
// the stand the run fails in the global setup, it never skips. It does not start with less than 20 GB free, and it stops when that happens or
// when it made the server write more than 1 GB of temporary files (src/client/integration/global-setup.ts).
// DOZOR_IT_NESTED_TIMEOUT_MS (ms) replaces the limits of the nested runs of extension.integration.ts: by default 3600000 for one nested
// vitest run (the longest, the round trip of the migrations, takes about 25 minutes on a quiet machine), 600000 for other child runs; the
// time limit of each test there follows from those of its children. A run next to another full run may need more. A child over its limit,
// or still running when its test timed out, is killed with its process tree before the next test or the teardown, which repairs the slots.
import { defineConfig } from 'vitest/config';

const noSkippedTests = {
  onTestRunEnd(modules) {
    const skipped = [];
    for (const module of modules) {
      for (const test of module.children.allTests()) if (test.result().state === 'skipped') skipped.push(test.fullName);
    }
    if (skipped.length > 0) {
      console.error(`Skipped or todo tests are red:\n  ${skipped.join('\n  ')}`);
      process.exitCode = 1;
    }
  },
};

export default defineConfig({
  test: {
    include: ['src/**/*.integration.ts'],
    environment: 'node',
    globalSetup: ['src/client/integration/global-setup.ts'],
    passWithNoTests: false,
    allowOnly: false,
    pool: 'threads',
    maxWorkers: 1,
    fileParallelism: false,
    sequence: { concurrent: false, shuffle: false },
    testTimeout: 60_000,
    hookTimeout: 180_000,
    reporters: ['default', noSkippedTests],
  },
});
