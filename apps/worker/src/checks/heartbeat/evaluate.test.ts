import { describe, expect, it } from 'vitest';
import { decideHeartbeat, type HeartbeatSnapshot } from './evaluate.ts';
import { SETTLE_MS } from './rules.ts';

const MIN = 60_000;
const at = (h: number, m = 0, s = 0): number => Date.UTC(2026, 11, 1, h, m, s);
const HOURLY = { cron: '0 * * * *', tz: 'UTC', grace_min: 15 };
const NONE = { ping: null, start: null, finish: null, fail: null, firstStart: null };
const RECHECK = 30_000;

const snapshot = (nowMs: number, events: Partial<HeartbeatSnapshot['events']> = {}, config: unknown = HOURLY, sinceMs = at(11, 30)): HeartbeatSnapshot => ({
  config,
  sinceMs,
  nowMs,
  events: { ...NONE, ...events },
});

describe('decideHeartbeat', () => {
  it('a fire satisfied by a ping is ok for that fire', () => {
    const decision = decideHeartbeat(snapshot(at(12, 30), { ping: at(12, 1) }), RECHECK);
    expect(decision.evaluation?.state).toBe('ok');
    expect(decision.write?.roundAt).toBe(at(12));
    expect(decision.write?.result).toMatchObject({ outcome: 'ok', error: null, payload: { kind: 'heartbeat', state: 'ok', due_fire: new Date(at(13)).toISOString() } });
    expect(decision.nextAtMs).toBe(at(12, 30) + RECHECK);
  });

  it('a fire inside its grace writes nothing yet and comes back right after the deadline', () => {
    const decision = decideHeartbeat(snapshot(at(13, 14, 50) + SETTLE_MS, { ping: at(12, 1) }), 10 * MIN);
    expect(decision.evaluation?.state).toBe('late');
    expect(decision.write).toBeNull();
    // the deadline is 13:15, judged SETTLE_MS later
    expect(decision.nextAtMs).toBe(at(13, 15) + 1 + SETTLE_MS);
  });

  it('a fire without a signal by fire + grace is a failure of that fire', () => {
    const decision = decideHeartbeat(snapshot(at(13, 16), { ping: at(12, 1) }), RECHECK);
    expect(decision.evaluation?.state).toBe('missed');
    expect(decision.write?.roundAt).toBe(at(13));
    expect(decision.write?.result).toMatchObject({ outcome: 'fail', payload: { code: 'heartbeat_missed', judges_target: true } });
    expect(decision.write?.result.error).toContain('no signal by 2026-12-01T13:15:00.000Z');
  });

  it('a ping in flight at the deadline still counts: the deadline is judged SETTLE_MS late', () => {
    // 13:15:03 by the database, the ping was stamped 13:14:59 and is in the snapshot
    expect(decideHeartbeat(snapshot(at(13, 15, 3), { ping: at(12, 1) }), RECHECK).evaluation?.state).toBe('late');
  });

  it('/fail fails the fire it belongs to', () => {
    const decision = decideHeartbeat(snapshot(at(12, 10), { ping: at(11, 45), fail: at(12, 5) }), RECHECK);
    expect(decision.evaluation?.state).toBe('failed');
    expect(decision.write?.roundAt).toBe(at(12));
    expect(decision.write?.result).toMatchObject({ outcome: 'fail', payload: { code: 'heartbeat_failed' } });
  });

  it('before the first fire after the creation there is nothing to judge', () => {
    const decision = decideHeartbeat(snapshot(at(12, 45), {}, HOURLY, at(12, 30)), RECHECK);
    expect(decision.evaluation?.state).toBe('ok');
    expect(decision.write).toBeNull();
  });

  it('a schedule that never fires again without an open run is a configuration error, no_data', () => {
    const decision = decideHeartbeat(snapshot(at(12), {}, { cron: '0 0 30 2 *', tz: 'UTC', grace_min: 15 }), RECHECK);
    expect(decision.write?.result).toMatchObject({ outcome: 'no_data', error: 'heartbeat_never_fires', payload: { subject: 'configuration' } });
    expect(decision.write?.roundAt).toBe(Math.floor(at(12) / RECHECK) * RECHECK);
  });

  it('no due fire WITH an open run is not a configuration error', () => {
    const decision = decideHeartbeat(
      snapshot(at(12), { start: at(11, 50), firstStart: at(11, 45) }, { cron: '0 0 30 2 *', tz: 'UTC', grace_min: 15 }),
      RECHECK,
    );
    expect(decision.evaluation?.state).toBe('running');
    expect(decision.write).toBeNull();
  });

  it('an inconsistent log is caught and written as no_data, never thrown', () => {
    // firstStart after the last /start: evaluateHeartbeat refuses it
    const decision = decideHeartbeat(snapshot(at(12, 30), { start: at(12, 1), firstStart: at(12, 2) }), RECHECK);
    expect(decision.write?.result).toMatchObject({ outcome: 'no_data', error: 'heartbeat_evaluation_failed' });
    expect(decision.nextAtMs).toBe(at(12, 30) + RECHECK);
  });

  it('a clock that is not a time is caught too', () => {
    const decision = decideHeartbeat({ ...snapshot(at(12)), sinceMs: Number.NaN }, RECHECK);
    expect(decision.write?.result.error).toBe('heartbeat_evaluation_failed');
  });

  it('an invalid config is a configuration error', () => {
    expect(decideHeartbeat(snapshot(at(12), {}, { tz: 'UTC' }), RECHECK).write?.result.error).toBe('config_invalid');
    expect(decideHeartbeat(snapshot(at(12), {}, { cron: '61 * * * *', tz: 'UTC' }), RECHECK).write?.result.error).toBe('config_invalid');
    expect(decideHeartbeat(snapshot(at(12), {}, { cron: '0 * * * *', tz: 'Mars/Olympus' }), RECHECK).write?.result.error).toBe('config_invalid');
  });

  it('a /start does not satisfy a fire (Q-35 provisional: startCovers nothing)', () => {
    const decision = decideHeartbeat(snapshot(at(12, 20), { ping: at(11, 45), start: at(12, 1), firstStart: at(12, 1) }), RECHECK);
    expect(decision.evaluation?.state).toBe('missed');
    expect(decision.write?.roundAt).toBe(at(12));
  });
});
