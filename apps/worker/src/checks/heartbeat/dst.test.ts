// Heartbeat interval maths across the DST changes of Europe/Berlin (DST_POLICY: a repeated local time fires once, on its first
// pass; a skipped one fires an hour later). 2026: spring forward on 29 March 02:00 CET -> 03:00 CEST (01:00 UTC), fall back on
// 25 October 03:00 CEST -> 02:00 CET (01:00 UTC).
import { describe, expect, it } from 'vitest';
import { decideHeartbeat, type HeartbeatDecision, type HeartbeatSnapshot } from './evaluate.ts';
import { SETTLE_MS } from './rules.ts';

const MIN = 60_000;
const utc = (month: number, day: number, h: number, m = 0): number => Date.UTC(2026, month - 1, day, h, m);
const NONE = { ping: null, start: null, finish: null, fail: null, firstStart: null };
const RECHECK = 30_000;
const DAILY_0230 = { cron: '30 2 * * *', tz: 'Europe/Berlin', grace_min: 15 };
const HOURLY = { cron: '0 * * * *', tz: 'Europe/Berlin', grace_min: 15 };

const snapshot = (nowMs: number, ping: number, config: unknown, sinceMs: number): HeartbeatSnapshot => ({
  config,
  sinceMs,
  nowMs,
  events: { ...NONE, ping },
});
const rounds = (decision: HeartbeatDecision): string[] => decision.writes.map((write) => new Date(write.roundAt).toISOString());
const dueFire = (decision: HeartbeatDecision): unknown => (decision.writes[0]?.result.payload as { due_fire?: unknown } | undefined)?.due_fire;

describe('heartbeat across DST in Europe/Berlin', () => {
  describe('spring forward (29 March 2026)', () => {
    // 02:30 local does not exist on 29 March: the fire shifts to 03:30 CEST = 01:30 UTC
    const since = utc(3, 27, 0);
    const pingFor28 = utc(3, 28, 1, 31); // fire of 28 March: 02:30 CET = 01:30 UTC

    it('the skipped 02:30 fires an hour later: still in its grace at 01:40 UTC, its deadline is 01:45 UTC', () => {
      const decision = decideHeartbeat(snapshot(utc(3, 29, 1, 40), pingFor28, DAILY_0230, since), 10 * MIN);
      expect(decision.evaluation?.state).toBe('late');
      expect(decision.writes).toEqual([]);
      expect(decision.nextAtMs).toBe(utc(3, 29, 1, 45) + 1 + SETTLE_MS);
    });

    it('missing the shifted fire fails the round of 03:30 CEST (01:30 UTC), not a nonexistent 02:30', () => {
      const decision = decideHeartbeat(snapshot(utc(3, 29, 1, 46), pingFor28, DAILY_0230, since), RECHECK);
      expect(decision.evaluation?.state).toBe('missed');
      expect(rounds(decision)).toEqual(['2026-03-29T01:30:00.000Z']);
    });

    it('the next fire after the change is 23 hours later (02:30 CEST = 00:30 UTC on 30 March)', () => {
      const decision = decideHeartbeat(snapshot(utc(3, 29, 12), utc(3, 29, 1, 31), DAILY_0230, since), RECHECK);
      expect(decision.evaluation?.state).toBe('ok');
      expect(rounds(decision)).toEqual(['2026-03-29T01:30:00.000Z']);
      expect(dueFire(decision)).toBe('2026-03-30T00:30:00.000Z');
    });

    it('an hourly job dead over the change: one round per real fire, none for the skipped hour', () => {
      // last ping for 00:00 UTC (01:00 CET); local fires 03:00 CEST (01:00 UTC), 04:00 (02:00 UTC), 05:00 (03:00 UTC)
      const decision = decideHeartbeat(snapshot(utc(3, 29, 3, 16) + SETTLE_MS, utc(3, 29, 0, 1), HOURLY, since), RECHECK);
      expect(rounds(decision)).toEqual(['2026-03-29T01:00:00.000Z', '2026-03-29T02:00:00.000Z', '2026-03-29T03:00:00.000Z']);
      expect(new Set(decision.writes.map((write) => write.roundAt)).size).toBe(decision.writes.length);
    });
  });

  describe('fall back (25 October 2026)', () => {
    const since = utc(10, 23, 0);

    it('the repeated 02:30 fires once, on its first pass (CEST, 00:30 UTC)', () => {
      const pingFor24 = utc(10, 24, 0, 31); // fire of 24 October: 02:30 CEST = 00:30 UTC
      const decision = decideHeartbeat(snapshot(utc(10, 25, 0, 46), pingFor24, DAILY_0230, since), RECHECK);
      expect(decision.evaluation?.state).toBe('missed');
      expect(rounds(decision)).toEqual(['2026-10-25T00:30:00.000Z']);
    });

    it('a ping for the first pass is not judged again at the second pass (01:30 UTC)', () => {
      const decision = decideHeartbeat(snapshot(utc(10, 25, 1, 50), utc(10, 25, 0, 31), DAILY_0230, since), RECHECK);
      expect(decision.evaluation?.state).toBe('ok');
      expect(rounds(decision)).toEqual(['2026-10-25T00:30:00.000Z']);
    });

    it('the next fire after the change is 25 hours later (02:30 CET = 01:30 UTC on 26 October)', () => {
      const decision = decideHeartbeat(snapshot(utc(10, 25, 12), utc(10, 25, 0, 31), DAILY_0230, since), RECHECK);
      expect(dueFire(decision)).toBe('2026-10-26T01:30:00.000Z');
      // inside the 25 hours nothing is late: the second pass of 02:30 is no fire
      const later = decideHeartbeat(snapshot(utc(10, 26, 1, 0), utc(10, 25, 0, 31), DAILY_0230, since), RECHECK);
      expect(later.evaluation?.state).toBe('ok');
    });

    it('an hourly job dead over the change: the repeated 02:00 gives one round, the hour between is no fire', () => {
      // last ping for 23:00 UTC (01:00 CEST); local fires 02:00 CEST (00:00 UTC), [02:00 CET skipped], 03:00 CET (02:00 UTC)
      const decision = decideHeartbeat(snapshot(utc(10, 25, 2, 16) + SETTLE_MS, utc(10, 24, 23, 1), HOURLY, since), RECHECK);
      expect(rounds(decision)).toEqual(['2026-10-25T00:00:00.000Z', '2026-10-25T02:00:00.000Z']);
    });
  });
});
