// Load tests (opt-in, not part of the integration run): `DOZOR_IT_SLOT=<slot> pnpm exec vitest run --config vitest.load.config.ts`.
// The same stand, global setup, slot handling and no-skip reporter as vitest.integration.config.ts; only the files and the timeouts
// differ. The test options are spread, not merged: merging would concatenate the `include` lists.
import { defineConfig } from 'vitest/config';
import integration from './vitest.integration.config.ts';

export default defineConfig({
  test: {
    ...integration.test,
    include: ['src/**/*.loadtest.ts'],
    testTimeout: 400_000,
    hookTimeout: 400_000,
  },
});
