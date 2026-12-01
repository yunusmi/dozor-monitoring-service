import { describe, expect, it } from 'vitest';
import type { ChildReport } from '../node/shared/testing/child.ts';
import { runChild } from '../node/shared/testing/child.ts';

describe('a hostile API server', () => {
  it('never throws outside the run, blocks the loop, fills the memory or leaves anything open', async () => {
    const result = await runChild(new URL('./testing/hostile-child.ts', import.meta.url), 150_000, { SEED: '73' });
    expect(result).toMatchObject({ code: 0, killed: false, stderr: '' });
    const r = JSON.parse(result.stdout) as ChildReport;
    expect(r).toMatchObject({ notes: [], openSockets: 0, timers: 0, cases: 1010 });
    expect(r.blockedMs).toBeLessThan(3000);
    expect(r.grownMiB).toBeLessThan(400);
    // The fuzz reaches the fields, not only the JSON parser.
    expect(r.outcomes['fail:bad_response'] ?? 0).toBeGreaterThan(50);
    expect((r.outcomes.fail ?? 0) + (r.outcomes.no_data ?? 0)).toBeGreaterThan(100);
  }, 170_000);
});
