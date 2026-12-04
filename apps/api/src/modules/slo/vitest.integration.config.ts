// Database tests of the SLO and analytics modules:
//   DOZOR_IT_DATABASES=dozor_t149,dozor_t149b pnpm --filter @dozor/api exec vitest run --config src/modules/slo/vitest.integration.config.ts
// They need the dev stand and the tables of T-023 (see integration-setup.ts). The normal `test` script does not collect *.integration.ts.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../../..', import.meta.url)),
  test: {
    include: ['src/modules/{slo,analytics}/**/*.integration.ts'],
    environment: 'node',
    globalSetup: ['src/modules/slo/integration-setup.ts'],
    passWithNoTests: false,
    allowOnly: false,
    pool: 'threads',
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 400_000,
  },
});
