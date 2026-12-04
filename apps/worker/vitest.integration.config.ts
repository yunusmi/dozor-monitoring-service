// Integration tests: `pnpm --filter @dozor/worker test:integration`. They need the dev stand and the slot of the run (DOZOR_IT_SLOT,
// default t035: database dozor_t035, RabbitMQ vhost slot_t035), see src/integration/support.ts. The normal `test` script does not
// collect *.integration.ts. Files run one after another; skipped tests are red.
import { defineConfig } from 'vitest/config';
import type { TestModule } from 'vitest/node';

const noSkippedTests = {
  onTestRunEnd(modules: readonly TestModule[]) {
    const skipped: string[] = [];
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
    globalSetup: ['src/integration/global-setup.ts'],
    passWithNoTests: false,
    allowOnly: false,
    pool: 'threads',
    maxWorkers: 1,
    fileParallelism: false,
    sequence: { concurrent: false, shuffle: false },
    testTimeout: 60_000,
    hookTimeout: 300_000,
    teardownTimeout: 30_000,
    reporters: ['default', noSkippedTests],
  },
});
