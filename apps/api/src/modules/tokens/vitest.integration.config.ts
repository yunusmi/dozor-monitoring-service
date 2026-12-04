// Database tests of the tokens and audit modules (T-150), on the same stand and slots as test/vitest.integration.config.ts:
//   DOZOR_IT_DATABASES=dozor_t150,dozor_t150b pnpm --filter @dozor/api exec vitest run --config src/modules/tokens/vitest.integration.config.ts
// The first slot is undone and migrated again. Kept beside the module because test/** is not in the owns of T-150; when the shared
// config picks up `src/modules/**/*.integration.ts`, this file can go.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../../..', import.meta.url)),
  test: {
    include: ['src/modules/{tokens,audit}/**/*.integration.ts'],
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
