import { describe, expect, it } from 'vitest';
import { LIMITS, childReport, runChild } from '../node/shared/testing/child.ts';

describe('a hostile broker', () => {
  it('never throws outside the run, blocks the loop, fills the memory or leaves anything open', async () => {
    // The variables kafkajs and Node look at: none of them may change anything.
    const env = { SEED: '73', KAFKAJS_LOG_LEVEL: 'debug', KAFKAJS_DEBUG_PROTOCOL_BUFFERS: '1' };
    const r = childReport(await runChild(new URL('./testing/hostile-child.ts', import.meta.url), 100_000, env));
    expect(r).toMatchObject({ notes: [], openSockets: 0, timers: 0 });
    expect(r.blockedMs, r.blockedBy).toBeLessThan(LIMITS.blockedMs);
    expect(r.grownMiB, r.grownBy).toBeLessThan(LIMITS.grownMiB);
    // The changed answers reach every end: read, judged, refused.
    expect(r.outcomes['fail:bad_response'] ?? 0).toBeGreaterThan(2);
    expect(r.outcomes.ok ?? 0).toBeGreaterThan(3);
    expect(r.outcomes.no_data ?? 0).toBeGreaterThan(5);
    expect(r.outcomes['no_data:too_large'] ?? 0).toBeGreaterThan(5);
  }, 110_000);
});
