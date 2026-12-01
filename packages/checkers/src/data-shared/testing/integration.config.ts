// Opt-in: the checkers against real servers (the dev stand, one slot of your own). From packages/checkers:
//   vitest run --config src/data-shared/testing/integration.config.ts
// with DOZOR_TEST_PG_URL, DOZOR_TEST_REDIS_URL, DOZOR_TEST_RABBIT_URL and DOZOR_TEST_AMQP_URL set. A missing variable fails
// the run; it never skips. The normal test run does not see these files and needs no server.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['src/**/*.integration.ts'], environment: 'node', passWithNoTests: false, allowOnly: false, testTimeout: 60_000 },
});

export function requiredUrl(name: string): URL {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set: the integration tests need a real server`);
  return new URL(value);
}
