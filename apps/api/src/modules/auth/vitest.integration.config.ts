// Database tests of the sign-in and account modules (T-030), on the stand and slots of test/vitest.integration.config.ts:
//   DOZOR_IT_DATABASES=dozor_t030,dozor_t030b pnpm --filter @dozor/api exec vitest run --config src/modules/auth/vitest.integration.config.ts
// The first slot is undone and migrated again. Kept beside the module because test/** is not in the owns of T-030; when the shared
// config collects `src/modules/**/*.integration.ts` (T-151), this file can go.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../../..', import.meta.url)),
  test: {
    include: ['src/modules/{auth,me}/**/*.integration.ts'],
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
