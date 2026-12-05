import { describe, expect, it } from 'vitest';
import { DEFAULT_TIMINGS } from './connection.ts';

describe('DEFAULT_TIMINGS', () => {
  // apps/api/src/modules/agents/budget.ts duplicates this value as AGENT_PONG_TIMEOUT_MS (the API cannot depend on the agent) and sizes
  // MAX_PAUSE_MS (10 s, a third of it) and the worker offline grace on it. If this changes, change those too.
  it('pongTimeoutMs is 30 s, the value the API gateway budget relies on', () => {
    expect(DEFAULT_TIMINGS.pongTimeoutMs).toBe(30_000);
  });
});
