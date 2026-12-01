import { describe, expect, it } from 'vitest';
import type { ChildReport } from '../node/shared/testing/child.ts';
import { runChild } from '../node/shared/testing/child.ts';

describe('a hostile broker', () => {
  it('never throws outside the run, blocks the loop, fills the memory or leaves anything open', async () => {
    // The variables kafkajs and Node look at: none of them may change anything.
    const env = { SEED: '73', KAFKAJS_LOG_LEVEL: 'debug', KAFKAJS_DEBUG_PROTOCOL_BUFFERS: '1' };
    const result = await runChild(new URL('./testing/hostile-child.ts', import.meta.url), 250_000, env);
    expect(result).toMatchObject({ code: 0, killed: false, stderr: '' });
    const r = JSON.parse(result.stdout) as ChildReport;
    expect(r).toMatchObject({ notes: [], openSockets: 0, timers: 0, cases: 812 });
    expect(r.blockedMs).toBeLessThan(3000);
    expect(r.grownMiB).toBeLessThan(400);
    // The changed answers reach every end: read, judged, refused.
    expect(r.outcomes['fail:bad_response'] ?? 0).toBeGreaterThan(30);
    expect(r.outcomes.ok ?? 0).toBeGreaterThan(50);
    expect(r.outcomes.fail ?? 0).toBeGreaterThan(10);
    expect(r.outcomes.no_data ?? 0).toBeGreaterThan(50);
  }, 270_000);
});
