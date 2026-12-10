// T-306: push_off cancellations are counted and said as a rate-limited warning, not only as one info line per delivery.
import { describe, expect, it } from 'vitest';
import { memoryLogger } from '../core/fakes.test-support.ts';
import { PUSH_OFF_REASON, PUSH_OFF_WARN_EVERY_MS, PushOffHandler } from './off.ts';

const EVERY = 60_000;

function make(start = 1_000_000): { handler: PushOffHandler; log: ReturnType<typeof memoryLogger>; clock: { now: number } } {
  const clock = { now: start };
  const log = memoryLogger();
  const handler = new PushOffHandler({ logger: log, now: () => clock.now, warnEveryMs: EVERY });
  return { handler, log, clock };
}

const warnings = (log: ReturnType<typeof memoryLogger>): unknown[] =>
  log.lines.filter((line) => line.event === 'notifier.push_off_cancelled').map((line) => ({ level: line.level, ...line.fields }));

describe('PushOffHandler (T-306)', () => {
  it('cancels every delivery at once with reason push_off', async () => {
    const { handler } = make();
    await expect(handler.handle()).resolves.toEqual({ kind: 'cancelled', reason: PUSH_OFF_REASON });
    expect(PUSH_OFF_REASON).toBe('push_off');
  });

  it('warns at the first cancellation, then at most once per interval with the counts since the last warning and in total', async () => {
    const { handler, log, clock } = make();
    await handler.handle();
    expect(warnings(log)).toEqual([expect.objectContaining({ level: 'warn', cancelled: 1, total: 1 })]);
    for (let i = 0; i < 4; i += 1) {
      clock.now += 1_000;
      await handler.handle();
    }
    expect(warnings(log)).toHaveLength(1);
    expect(handler.counts()).toEqual({ total: 5, unreported: 4 });
    // one millisecond before the interval: still quiet; exactly at it: the warning with the five since the first one
    clock.now = 1_000_000 + EVERY - 1;
    await handler.handle();
    expect(warnings(log)).toHaveLength(1);
    clock.now = 1_000_000 + EVERY;
    await handler.handle();
    expect(warnings(log)).toEqual([
      expect.objectContaining({ cancelled: 1, total: 1 }),
      expect.objectContaining({ level: 'warn', cancelled: 6, total: 7 }),
    ]);
    expect(handler.counts()).toEqual({ total: 7, unreported: 0 });
  });

  it('the warning carries counts and a fixed text only', async () => {
    const { handler, log } = make();
    await handler.handle();
    expect(Object.keys(log.lines[0]?.fields ?? {}).sort()).toEqual(['cancelled', 'reason', 'total']);
  });

  it('a clock that is not a number or went back warns rather than stays silent', async () => {
    const { handler, log, clock } = make();
    await handler.handle();
    clock.now = Number.NaN;
    await handler.handle();
    await handler.handle();
    clock.now = 5;
    await handler.handle();
    expect(warnings(log)).toHaveLength(4);
  });

  it('the default interval is a quarter of an hour; a bad interval is refused', () => {
    expect(PUSH_OFF_WARN_EVERY_MS).toBe(900_000);
    for (const warnEveryMs of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new PushOffHandler({ logger: memoryLogger(), warnEveryMs })).toThrow(RangeError);
    }
  });
});
