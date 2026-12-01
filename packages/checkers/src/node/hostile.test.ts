// A hostile server must not end, block or fill the process: the cases run in a child with an external deadline.
import { describe, expect, it } from 'vitest';
import { LIMITS, childReport, runChild } from './shared/testing/child.ts';

describe('hostile HTTP servers', () => {
  it('never throw outside the run, block the loop, fill the memory or leave anything open', async () => {
    const r = childReport(await runChild(new URL('./testing/hostile-child.ts', import.meta.url), 60_000, { SEED: '73' }));
    expect(r).toMatchObject({ notes: [], openSockets: 0, timers: 0 });
    expect(r.blockedMs).toBeLessThan(LIMITS.blockedMs);
    expect(r.grownMiB).toBeLessThan(LIMITS.grownMiB);
    // The fuzz reaches both sides: answers that are still good and answers that are refused.
    expect(r.outcomes['no_data'] ?? 0).toBeGreaterThan(25);
    expect(r.outcomes['fail:bad_response'] ?? 0).toBeGreaterThan(50);
    expect(r.outcomes['fail:tls_verify_failed'] ?? 0).toBeGreaterThan(0);
  }, 70_000);
});
