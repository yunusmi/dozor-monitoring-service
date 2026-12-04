// The orgs module against the real database of its slot:
//   pnpm --filter @dozor/api exec vitest run --config src/modules/orgs/vitest.integration.config.ts
// Slot dozor_t031 (infra/dev/db.sh create t031). test/slots.ts wants two names; only the first one is undone, migrated and used here,
// the second is never opened. Without the stand the run fails, it never skips.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

process.env['DOZOR_IT_DATABASES'] ??= 'dozor_t031,dozor_t031b';

export default defineConfig({
  root: fileURLToPath(new URL('../../..', import.meta.url)),
  test: {
    include: ['src/modules/orgs/**/*.integration.ts'],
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
