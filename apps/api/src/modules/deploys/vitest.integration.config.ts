// Database tests of the deploys and maintenance modules on a slot of the dev stand:
//   DOZOR_IT_DATABASES=dozor_t080,dozor_t080b pnpm --filter @dozor/api exec vitest run --config src/modules/deploys/vitest.integration.config.ts
// The config of the foundation (test/vitest.integration.config.ts) collects test/**/*.integration.ts only, outside the owns of a module.
// They need the tables of T-023 (deploys, incidents, incident_events, maintenance_windows): without them the run is red, never skipped.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../../..', import.meta.url)),
  test: {
    include: ['src/modules/{deploys,maintenance}/*.integration.ts'],
    environment: 'node',
    globalSetup: ['test/global-setup.ts'],
    passWithNoTests: false,
    allowOnly: false,
    pool: 'threads',
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 400_000,
  },
});
