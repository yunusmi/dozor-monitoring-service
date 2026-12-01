// A hostile server must not end, block or fill the process: the cases run in a child with an external deadline.
import { describe, expect, it } from 'vitest';
import type { ChildReport, ChildResult } from './shared/testing/child.ts';
import { runChild } from './shared/testing/child.ts';

function report(result: ChildResult): ChildReport {
  expect(result).toMatchObject({ code: 0, killed: false, stderr: '' });
  return JSON.parse(result.stdout) as ChildReport;
}

describe('hostile HTTP servers', () => {
  it('never throw outside the run, block the loop, fill the memory or leave anything open', async () => {
    const r = report(await runChild(new URL('./testing/hostile-child.ts', import.meta.url), 150_000, { SEED: '73' }));
    expect(r.notes).toEqual([]);
    expect(r.openSockets).toBe(0);
    expect(r.timers).toBe(0);
    expect(r.blockedMs).toBeLessThan(3000);
    expect(r.grownMiB).toBeLessThan(300);
    expect(r.cases).toBeGreaterThan(1250);
    // The fuzz reaches both sides: answers that are still good and answers that are refused.
    expect(r.outcomes['no_data'] ?? 0).toBeGreaterThan(50);
    expect(r.outcomes['fail:bad_response'] ?? 0).toBeGreaterThan(50);
    expect(r.outcomes['fail:tls_verify_failed'] ?? 0).toBeGreaterThan(0);
  }, 170_000);
});
