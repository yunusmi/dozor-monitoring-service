// Database tests: `pnpm --filter @dozor/database exec vitest run --config config/vitest.integration.mjs`. They need the dev stand and two
// slot databases of their own (src/client/integration/support.ts). The normal `test` script does not collect *.integration.ts. Without
// the stand the run fails in the global setup, it never skips. It does not start with less than 20 GB free, and it stops when that happens or
// when it made the server write more than 1 GB of temporary files (src/client/integration/global-setup.ts).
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
