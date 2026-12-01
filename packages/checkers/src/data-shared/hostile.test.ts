// A hostile, broken or slow server must neither end nor freeze the process. The seeded cases run in a child process that is killed
// from outside, so a synchronous loop, an uncaught exception and an unhandled rejection are all seen.
import { describe, expect, it } from 'vitest';
import { runChild, runHostile } from './testing/harness.ts';
import { PG_BACKEND_MESSAGES, postgresCases, rabbitCases, redisCases } from './testing/hostile-cases.ts';

const DEADLINE_MS = 120_000;
const SEED = 72_001;

describe('hostile servers', () => {
  it('the harness itself sees a dying and a looping child', async () => {
    const file = new URL('./testing/broken-child.ts', import.meta.url);
    const dying = await runChild(file, ['throw'], 20_000);
    expect(dying.code).not.toBe(0);
    const looping = await runChild(file, ['loop'], 3000);
    expect(looping.killed).toBe(true);
    expect(looping.code).not.toBe(0);
  }, 40_000);

  it('the cases cover every backend message of PostgreSQL and are the same for the same seed', () => {
    const names = postgresCases(SEED).map((item) => item.name);
    for (const [label] of PG_BACKEND_MESSAGES) expect(names.filter((name) => name.includes(`/ ${label} /`)).length).toBeGreaterThanOrEqual(4 * 18);
    for (const cases of [postgresCases, redisCases, rabbitCases]) {
      const flat = (seed: number): string[] => cases(seed).map((item) => `${item.name}:${Buffer.concat(item.replies).toString('base64').slice(0, 400)}`);
      expect(flat(SEED)).toEqual(flat(SEED));
      expect(flat(SEED)).not.toEqual(flat(SEED + 1));
    }
  });

  it.each(['postgres', 'redis', 'rabbitmq'] as const)(
    '%s survives every malformed, truncated, oversized and unexpected answer',
    async (checker) => {
      const report = await runHostile(checker, SEED, DEADLINE_MS);
      const expected = checker === 'postgres' ? postgresCases(SEED) : checker === 'redis' ? redisCases(SEED) : rabbitCases(SEED);
      expect(report.cases).toBe(expected.length);
      expect(Object.values(report.codes).reduce((sum, count) => sum + count, 0)).toBe(report.cases);
      // the only silent cases wait for the deadline, everything else is decided by the answer itself
      const silent = expected.filter((item) => item.ending === 'hold').length;
      expect(report.codes['timeout'] ?? 0).toBeLessThanOrEqual(silent);
      expect(report.leaked).toBe(0);
      expect(report.resources).not.toContain('Timeout');
      expect(report.resources).not.toContain('TCPSocketWrap');
      // no single answer may hold the event loop; the margin is for a loaded machine
      expect(report.maxLagMs).toBeLessThan(1500);
      expect(report.rssGrowthMiB).toBeLessThan(200);
      // a hostile answer is never a passed check, except where the bytes happen to be a valid conversation
      if (checker === 'postgres') expect(report.passed).toEqual([]);
      if (checker === 'redis') expect(report.passed.filter((name) => !name.startsWith('info ') && !name.startsWith('drip'))).toEqual([]);
      if (checker === 'rabbitmq') expect(report.passed.filter((name) => !name.startsWith('queues / ') && !name.startsWith('drip'))).toEqual([]);
    },
    DEADLINE_MS + 30_000,
  );
});
