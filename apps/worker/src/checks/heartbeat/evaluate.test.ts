import { describe, expect, it } from 'vitest';
import { decideHeartbeat, type HeartbeatDecision, type HeartbeatSnapshot, type HeartbeatWrite } from './evaluate.ts';
import { MAX_ROUNDS_PER_EVALUATION, SETTLE_MS } from './rules.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (h: number, m = 0, s = 0): number => Date.UTC(2026, 11, 1, h, m, s);
const HOURLY = { cron: '0 * * * *', tz: 'UTC', grace_min: 15 };
const NEVER = { cron: '0 0 30 2 *', tz: 'UTC', grace_min: 15 };
const NONE = { ping: null, start: null, finish: null, fail: null, firstStart: null };
const RECHECK = 30_000;

const snapshot = (nowMs: number, events: Partial<HeartbeatSnapshot['events']> = {}, config: unknown = HOURLY, sinceMs = at(11, 30)): HeartbeatSnapshot => ({
  config,
  sinceMs,
  nowMs,
  events: { ...NONE, ...events },
});

function one(decision: HeartbeatDecision): HeartbeatWrite {
  expect(decision.writes).toHaveLength(1);
  return decision.writes[0] as HeartbeatWrite;
}
const rounds = (decision: HeartbeatDecision): number[] => decision.writes.map((write) => write.roundAt);
const outcomes = (decision: HeartbeatDecision): string[] => decision.writes.map((write) => write.result.outcome);

describe('decideHeartbeat', () => {
  it('a fire satisfied by a ping is ok for that fire', () => {
    const decision = decideHeartbeat(snapshot(at(12, 30), { ping: at(12, 1) }), RECHECK);
    expect(decision.evaluation?.state).toBe('ok');
    const write = one(decision);
    expect(write.roundAt).toBe(at(12));
    expect(write.result).toMatchObject({ outcome: 'ok', error: null, payload: { kind: 'heartbeat', state: 'ok', due_fire: new Date(at(13)).toISOString() } });
    expect(decision.nextAtMs).toBe(at(12, 30) + RECHECK);
  });

  it('a fire inside its grace writes nothing yet and comes back right after the deadline', () => {
    const decision = decideHeartbeat(snapshot(at(13, 14, 50) + SETTLE_MS, { ping: at(12, 1) }), 10 * MIN);
    expect(decision.evaluation?.state).toBe('late');
    expect(decision.writes).toEqual([]);
    // the deadline is 13:15, judged SETTLE_MS later
    expect(decision.nextAtMs).toBe(at(13, 15) + 1 + SETTLE_MS);
  });

  it('a fire without a signal by fire + grace is a failure of that fire', () => {
    const decision = decideHeartbeat(snapshot(at(13, 16), { ping: at(12, 1) }), RECHECK);
    expect(decision.evaluation?.state).toBe('missed');
    const write = one(decision);
    expect(write.roundAt).toBe(at(13));
    expect(write.result).toMatchObject({ outcome: 'fail', payload: { code: 'heartbeat_missed', judges_target: true } });
  });

  it('three missed hourly fires give three fail rounds, and the fire still in its grace none', () => {
    // last ping 12:01; fires 13:00, 14:00, 15:00 are past their deadline at 16:10, 16:00 is within its grace
    const decision = decideHeartbeat(snapshot(at(16, 10), { ping: at(12, 1) }), RECHECK);
    expect(rounds(decision)).toEqual([at(13), at(14), at(15)]);
    expect(outcomes(decision)).toEqual(['fail', 'fail', 'fail']);
  });

  it('every later evaluation of a dead job judges the newly passed fire too', () => {
    const before = decideHeartbeat(snapshot(at(14, 16), { ping: at(12, 1) }), RECHECK);
    const after = decideHeartbeat(snapshot(at(15, 16), { ping: at(12, 1) }), RECHECK);
    expect(rounds(before)).toEqual([at(13), at(14)]);
    expect(rounds(after)).toEqual([at(13), at(14), at(15)]);
  });

  it('after a long outage at most MAX_ROUNDS_PER_EVALUATION rounds, the newest', () => {
    const decision = decideHeartbeat(snapshot(at(23, 30) + 2 * 24 * HOUR, { ping: at(12, 1) }), RECHECK);
    expect(decision.writes).toHaveLength(MAX_ROUNDS_PER_EVALUATION);
    const newest = at(23) + 2 * 24 * HOUR;
    expect(rounds(decision)).toEqual(Array.from({ length: MAX_ROUNDS_PER_EVALUATION }, (_, i) => newest - (MAX_ROUNDS_PER_EVALUATION - 1 - i) * HOUR));
  });

  it('a ping in flight at the deadline still counts: the deadline is judged SETTLE_MS late', () => {
    expect(decideHeartbeat(snapshot(at(13, 15, 3), { ping: at(12, 1) }), RECHECK).evaluation?.state).toBe('late');
  });

  it('/fail fails the fire it belongs to at once', () => {
    const decision = decideHeartbeat(snapshot(at(12, 10), { ping: at(11, 45), fail: at(12, 5) }), RECHECK);
    expect(decision.evaluation?.state).toBe('failed');
    expect(one(decision)).toMatchObject({ roundAt: at(12), result: { outcome: 'fail', payload: { code: 'heartbeat_failed' } } });
  });

  it('an hourly /fail gives a fail per fire', () => {
    // the job fails at every fire and never succeeds; the latest /fail at 15:01
    const decision = decideHeartbeat(snapshot(at(15, 5), { ping: at(11, 45), fail: at(15, 1) }), RECHECK);
    expect(rounds(decision)).toEqual([at(12), at(13), at(14), at(15)]);
    expect(outcomes(decision)).toEqual(['fail', 'fail', 'fail', 'fail']);
  });

  it('a /fail shortly after a ping that followed fire L gets a round strictly after L (L holds the ok round)', () => {
    const decision = decideHeartbeat(snapshot(at(12, 0, 40), { ping: at(12, 0, 5), fail: at(12, 0, 15) }), RECHECK);
    expect(decision.evaluation?.state).toBe('failed');
    const write = one(decision);
    expect(write.result).toMatchObject({ outcome: 'fail', payload: { code: 'heartbeat_failed' } });
    expect(write.roundAt).toBe(at(12) + 1);
  });

  it('two /fail calls within one period of that case give the same single round, L + 1 ms', () => {
    const first = one(decideHeartbeat(snapshot(at(12, 0, 40), { ping: at(12, 0, 5), fail: at(12, 0, 10) }), RECHECK));
    const second = one(decideHeartbeat(snapshot(at(12, 0, 50), { ping: at(12, 0, 5), fail: at(12, 0, 20) }), RECHECK));
    expect(first.roundAt).toBe(at(12) + 1);
    expect(second.roundAt).toBe(at(12) + 1);
  });

  it('a /fail at or past the next grid line of the period uses that grid round, not L + 1 ms', () => {
    const write = one(decideHeartbeat(snapshot(at(12, 1), { ping: at(12, 0, 5), fail: at(12, 0, 35) }), RECHECK));
    expect(write.roundAt).toBe(at(12, 0, 30));
  });

  it('a stale /fail from before the last fire does not fail that fire: it keeps its own grid round', () => {
    // fire 13:00 is inside its grace; the /fail of 12:00:15 still holds the failed state (no ping since)
    const decision = decideHeartbeat(snapshot(at(13, 5), { ping: at(12, 0, 5), fail: at(12, 0, 15) }), RECHECK);
    expect(decision.evaluation?.state).toBe('failed');
    expect(one(decision).roundAt).toBe(at(12));
  });

  it('a fire after the /fail is not failed before its own deadline (the job may still succeed)', () => {
    const decision = decideHeartbeat(snapshot(at(13, 5), { ping: at(11, 45), fail: at(12, 5) }), RECHECK);
    expect(rounds(decision)).toEqual([at(12)]);
  });

  it('before the first fire after the creation there is nothing to judge', () => {
    const decision = decideHeartbeat(snapshot(at(12, 45), {}, HOURLY, at(12, 30)), RECHECK);
    expect(decision.evaluation?.state).toBe('ok');
    expect(decision.writes).toEqual([]);
  });

  it('a schedule that never fires again without an open run is a configuration error, no_data', () => {
    const write = one(decideHeartbeat(snapshot(at(12), {}, NEVER), RECHECK));
    expect(write.result).toMatchObject({ outcome: 'no_data', error: 'heartbeat_never_fires', payload: { subject: 'configuration' } });
    expect(write.roundAt).toBe(Math.floor(at(12) / RECHECK) * RECHECK);
  });

  it('a /fail of a job whose schedule never fires again is a failure, not never_fires', () => {
    const write = one(decideHeartbeat(snapshot(at(12), { fail: at(11, 50) }, NEVER), RECHECK));
    expect(write.result).toMatchObject({ outcome: 'fail', payload: { code: 'heartbeat_failed' } });
    expect(write.roundAt).toBe(Math.floor(at(11, 50) / RECHECK) * RECHECK);
  });

  it('no due fire WITH an open run is not a configuration error', () => {
    const decision = decideHeartbeat(snapshot(at(12), { start: at(11, 50), firstStart: at(11, 45) }, NEVER), RECHECK);
    expect(decision.evaluation?.state).toBe('running');
    expect(decision.writes).toEqual([]);
  });

  it('an inconsistent log is caught and written as no_data, never thrown', () => {
    // firstStart after the last /start: evaluateHeartbeat refuses it
    const decision = decideHeartbeat(snapshot(at(12, 30), { start: at(12, 1), firstStart: at(12, 2) }), RECHECK);
    expect(one(decision).result).toMatchObject({ outcome: 'no_data', error: 'heartbeat_evaluation_failed' });
    expect(decision.nextAtMs).toBe(at(12, 30) + RECHECK);
  });

  it('a clock that is not a time is caught too', () => {
    expect(one(decideHeartbeat({ ...snapshot(at(12)), sinceMs: Number.NaN }, RECHECK)).result.error).toBe('heartbeat_evaluation_failed');
  });

  it('an invalid config is a configuration error', () => {
    expect(one(decideHeartbeat(snapshot(at(12), {}, { tz: 'UTC' }), RECHECK)).result.error).toBe('config_invalid');
    expect(one(decideHeartbeat(snapshot(at(12), {}, { cron: '61 * * * *', tz: 'UTC' }), RECHECK)).result.error).toBe('config_invalid');
    expect(one(decideHeartbeat(snapshot(at(12), {}, { cron: '0 * * * *', tz: 'Mars/Olympus' }), RECHECK)).result.error).toBe('config_invalid');
  });

  it('a /start does not satisfy a fire (Q-35 provisional: startCovers nothing)', () => {
    const decision = decideHeartbeat(snapshot(at(12, 20), { ping: at(11, 45), start: at(12, 1), firstStart: at(12, 1) }), RECHECK);
    expect(decision.evaluation?.state).toBe('missed');
    expect(rounds(decision)).toEqual([at(12)]);
  });
});
