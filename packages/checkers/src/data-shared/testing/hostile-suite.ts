// Test code. A hostile, broken or slow server must neither end nor freeze the process. The seeded cases run in a child process that
// is killed from outside, so a synchronous loop, an uncaught exception and an unhandled rejection are all seen. One test file per
// checker (the shared config runs them one after another: maxWorkers 1).
import { describe, expect, it } from 'vitest';
import { runHostile } from './harness.ts';
import { postgresCases, rabbitCases, redisCases } from './hostile-cases.ts';

const DEADLINE_MS = 240_000;
export const SEED = 72_001;
const CASES = { postgres: postgresCases, redis: redisCases, rabbitmq: rabbitCases } as const;

export function describeHostile(checker: keyof typeof CASES): void {
  describe(`hostile ${checker}`, () => {
    it(
      'survives every malformed, truncated, oversized and unexpected answer and accepts none of them',
      async () => {
        const report = await runHostile(checker, SEED, DEADLINE_MS);
        const cases = CASES[checker](SEED);
        expect(report.cases).toBe(cases.length);
        expect(Object.values(report.codes).reduce((sum, count) => sum + count, 0)).toBe(report.cases);
        // the only silent cases wait for the deadline, everything else is decided by the answer itself
        expect(report.codes['timeout'] ?? 0).toBeLessThanOrEqual(cases.filter((item) => item.ending === 'hold' && !item.mustPass).length);
        expect(report.leaked).toBe(0);
        expect(report.resources).not.toContain('Timeout');
        expect(report.resources).not.toContain('TCPSocketWrap');
        // no single answer may hold the event loop (measured: 50 ms); the margin is for a loaded machine
        expect(report.maxLagMs).toBeLessThan(600);
        // measured: 52 MiB
        expect(report.rssGrowthMiB).toBeLessThan(150);
        // no exceptions by name: the oracle allows a pass or it is a wrong acceptance
        const allowed = new Set(cases.filter((item) => item.mayPass).map((item) => item.name));
        expect(report.passed.filter((name) => !allowed.has(name))).toEqual([]);
        // and the conversations are correct apart from what was put into them, otherwise nothing could ever pass wrongly
        const passed = new Set(report.passed);
        expect(cases.filter((item) => item.mustPass && !passed.has(item.name)).map((item) => item.name)).toEqual([]);
      },
      DEADLINE_MS + 30_000,
    );
  });
}
