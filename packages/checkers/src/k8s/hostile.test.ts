import { describe, expect, it } from 'vitest';
import { LIMITS, childReport, runChild } from '../node/shared/testing/child.ts';

describe('a hostile API server', () => {
  it('never throws outside the run, blocks the loop, fills the memory or leaves anything open', async () => {
    const r = childReport(await runChild(new URL('./testing/hostile-child.ts', import.meta.url), 60_000, { SEED: '73' }));
    expect(r).toMatchObject({ notes: [], openSockets: 0, timers: 0 });
    expect(r.blockedMs).toBeLessThan(LIMITS.blockedMs);
    expect(r.grownMiB).toBeLessThan(LIMITS.grownMiB);
    // The fuzz reaches the fields, not only the JSON parser.
    expect(r.outcomes['fail:bad_response'] ?? 0).toBeGreaterThan(30);
    expect((r.outcomes.fail ?? 0) + (r.outcomes.no_data ?? 0)).toBeGreaterThan(15);
  }, 70_000);
});
