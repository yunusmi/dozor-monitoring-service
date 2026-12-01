import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateHeartbeat, parseCron } from './index.ts';
import type { HeartbeatEvents, HeartbeatInput, HeartbeatState } from './index.ts';

const MIN = 60_000;
const utc = (d: number, h: number, mi = 0): number => Date.UTC(2026, 11, d, h, mi);
const none: HeartbeatEvents = { ping: null, start: null, finish: null, fail: null };
const schedule = (expr: string) => {
  const p = parseCron(expr);
  assert.ok(p.ok, expr);
  return p.schedule;
};
const daily = schedule('0 2 * * *');

// Q-35 parameters are explicit in every call; the base case is the strictest reading.
const input = (nowMs: number, events: Partial<HeartbeatEvents> = {}, extra: Partial<HeartbeatInput> = {}): HeartbeatInput => ({
  schedule: daily,
  timeZone: 'UTC',
  graceMin: 15,
  nowMs,
  events: { ...none, ...events },
  sinceMs: utc(1, 0),
  maxRunMs: null,
  startSatisfiesDeadline: false,
  startClearsFail: false,
  dst: { overlap: 'first', gap: 'shift' },
  ...extra,
});
const state = (...args: Parameters<typeof input>): HeartbeatState => evaluateHeartbeat(input(...args)).state;

test('a ping for the latest cycle: ok, deadline is the next fire plus grace', () => {
  const r = evaluateHeartbeat(input(utc(1, 9), { ping: utc(1, 2, 1) }));
  assert.equal(r.state, 'ok');
  assert.equal(r.lastFireMs, utc(1, 2));
  assert.equal(r.nextFireMs, utc(2, 2));
  assert.equal(r.dueFireMs, utc(2, 2));
  assert.equal(r.deadlineMs, utc(2, 2, 15));
});

test('boundaries: before the fire, at the fire, at the deadline, one millisecond after', () => {
  assert.equal(state(utc(1, 2) - 1), 'ok');
  assert.equal(state(utc(1, 2)), 'late');
  assert.equal(state(utc(1, 2, 15)), 'late');
  const r = evaluateHeartbeat(input(utc(1, 2, 15) + 1));
  assert.equal(r.state, 'missed');
  assert.equal(r.deadlineMs, utc(1, 2, 15));
});

test('boundaries of the signal: a ping at the fire time satisfies it, one millisecond before does not', () => {
  assert.equal(state(utc(1, 3), { ping: utc(1, 2) }), 'ok');
  assert.equal(state(utc(1, 3), { ping: utc(1, 2) - 1 }), 'missed');
  assert.equal(state(utc(1, 3), { finish: utc(1, 2, 5) }), 'ok');
  assert.equal(state(utc(1, 3), { ping: utc(0, 2, 5) }), 'missed');
});

test('boundaries of since: a fire at since is not expected, one after it is', () => {
  const young = evaluateHeartbeat(input(utc(1, 3), {}, { sinceMs: utc(1, 2) }));
  assert.equal(young.state, 'ok');
  assert.equal(young.lastFireMs, null);
  assert.equal(young.deadlineMs, utc(2, 2, 15));
  assert.equal(state(utc(1, 3), {}, { sinceMs: utc(1, 2) - 1 }), 'missed');
  assert.equal(state(utc(1, 9), {}, { sinceMs: utc(1, 8) }), 'ok');
});

test('I-3: events before since are ignored, an event at since counts', () => {
  const since = utc(1, 2, 30);
  assert.equal(state(utc(2, 2, 5), { ping: since - 1 }, { sinceMs: since }), 'late');
  assert.equal(state(utc(2, 2, 5), { ping: since }, { sinceMs: since }), 'late'); // a ping at since is before the next fire
  assert.equal(state(utc(2, 3), { fail: since - 1 }, { sinceMs: since }), 'missed');
  assert.equal(state(utc(2, 2, 5), { start: since - 1 }, { sinceMs: since }), 'late');
  assert.equal(state(utc(2, 3), { fail: since }, { sinceMs: since }), 'failed');
  assert.equal(state(utc(2, 2, 10), { ping: utc(2, 2, 1) }, { sinceMs: since }), 'ok');
});

test('C-1: a job that never pings becomes missed at the first fire + grace, whatever grace and period', () => {
  const periods: [string, number][] = [
    ['*/10 * * * *', 10],
    ['0 * * * *', 60],
    ['0 */6 * * *', 360],
  ];
  for (const [expr, periodMin] of periods) {
    const sched = schedule(expr);
    for (const graceMin of [periodMin / 2, periodMin, periodMin * 2, periodMin * 3]) {
      const since = utc(1, 0, 0) + 1; // just after a fire
      const firstFire = utc(1, 0) + periodMin * MIN;
      const missedAt = firstFire + graceMin * MIN;
      for (let t = since; t <= since + 24 * 60 * MIN; t += MIN) {
        const expected: HeartbeatState = t < firstFire ? 'ok' : t <= missedAt ? 'late' : 'missed';
        const r = evaluateHeartbeat(input(t, {}, { schedule: sched, graceMin, sinceMs: since }));
        assert.equal(r.state, expected, `${expr} grace ${graceMin} minute ${(t - since) / MIN}`);
        assert.equal(r.deadlineMs, missedAt);
      }
    }
  }
});

test('C-1: a job that dies after its last ping is missed at the first unsatisfied fire + grace', () => {
  const sched = schedule('*/10 * * * *');
  for (const graceMin of [5, 10, 25]) {
    const lastPing = utc(1, 6, 0) + 2000;
    const dueFire = utc(1, 6, 10);
    for (let t = lastPing; t <= lastPing + 3 * 60 * MIN; t += MIN) {
      const expected: HeartbeatState = t < dueFire ? 'ok' : t <= dueFire + graceMin * MIN ? 'late' : 'missed';
      assert.equal(state(t, { ping: lastPing }, { schedule: sched, graceMin }), expected, `grace ${graceMin} minute ${(t - lastPing) / MIN}`);
    }
  }
});

test('C-1: a healthy job never goes past late, even when grace exceeds the period', () => {
  const sched = schedule('*/10 * * * *');
  for (const graceMin of [5, 10, 30]) {
    for (let t = utc(1, 3, 0); t < utc(1, 9, 0); t += MIN) {
      const lastFire = t - (t % (10 * MIN));
      const ping = lastFire + 2000;
      // the job pings 2 s after each fire, so at minute resolution it is late only at the fire minute itself
      const s = state(t, { ping: t >= ping ? ping : ping - 10 * MIN }, { schedule: sched, graceMin });
      assert.equal(s, t >= ping ? 'ok' : 'late');
    }
  }
});

test('I-1: an open failure does not turn into late at the next fire', () => {
  // missed at 02:16, still missed after the fire of the next day, with and without grace beyond the period
  assert.equal(state(utc(1, 2, 16)), 'missed');
  assert.equal(state(utc(2, 2, 5)), 'missed');
  assert.equal(state(utc(2, 2, 30)), 'missed');
  assert.equal(state(utc(5, 9)), 'missed');
  // failed stays failed through the next fire until a success
  assert.equal(state(utc(1, 2, 30), { fail: utc(1, 2, 1) }), 'failed');
  assert.equal(state(utc(2, 2, 5), { fail: utc(1, 2, 1) }), 'failed');
  assert.equal(state(utc(4, 2, 5), { fail: utc(1, 2, 1) }), 'failed');
  assert.equal(state(utc(2, 2, 5), { fail: utc(1, 2, 1), ping: utc(1, 2, 20) }), 'late');
  assert.equal(state(utc(1, 2, 30), { fail: utc(1, 2, 1), ping: utc(1, 2, 20) }), 'ok');
  // a run over maxRunMs stays missed across fires
  const events = { start: utc(1, 2, 0) };
  const extra = { maxRunMs: 60 * MIN };
  assert.equal(state(utc(1, 3, 1), events, extra), 'missed');
  assert.equal(state(utc(2, 2, 5), events, extra), 'missed');
  assert.equal(state(utc(7, 2, 5), events, extra), 'missed');
});

test('I-2: equal timestamps: /fail wins', () => {
  const t = utc(1, 2, 5);
  assert.equal(state(utc(1, 2, 10), { fail: t, ping: t }), 'failed');
  assert.equal(state(utc(1, 2, 10), { fail: t, finish: t }), 'failed');
  assert.equal(state(utc(1, 2, 10), { fail: t, start: t }), 'failed');
  assert.equal(state(utc(1, 2, 10), { fail: t, start: t }, { startClearsFail: true }), 'failed');
  assert.equal(state(utc(1, 2, 10), { fail: t, ping: t + 1 }), 'ok');
  assert.equal(state(utc(1, 2, 10), { fail: t + 1, ping: t }), 'failed');
});

test('I-4: does /start satisfy the deadline (parameter)', () => {
  const events = { start: utc(1, 2, 1) };
  assert.equal(state(utc(1, 2, 10), events, { startSatisfiesDeadline: false }), 'running');
  assert.equal(state(utc(1, 2, 16), events, { startSatisfiesDeadline: false }), 'missed'); // never finished, deadline passed
  assert.equal(state(utc(1, 2, 16), events, { startSatisfiesDeadline: true }), 'running');
  assert.equal(state(utc(1, 9), events, { startSatisfiesDeadline: true }), 'running');
  assert.equal(evaluateHeartbeat(input(utc(1, 9), events, { startSatisfiesDeadline: true })).deadlineMs, utc(2, 2, 15));
  assert.equal(evaluateHeartbeat(input(utc(1, 2, 10), events)).deadlineMs, utc(1, 2, 15));
  // a start alone does not make the next cycle ok
  assert.equal(state(utc(2, 2, 5), events, { startSatisfiesDeadline: true }), 'running');
  assert.equal(state(utc(2, 2, 5), { start: utc(1, 2, 1), finish: utc(1, 2, 2) }, { startSatisfiesDeadline: true }), 'late');
});

test('I-4: does /start after /fail clear the failure (parameter)', () => {
  const events = { fail: utc(1, 2, 1), start: utc(1, 2, 3) };
  assert.equal(state(utc(1, 2, 10), events, { startClearsFail: true }), 'running');
  assert.equal(state(utc(1, 2, 10), events, { startClearsFail: false }), 'failed');
  assert.equal(state(utc(1, 2, 10), { ...events, finish: utc(1, 2, 8) }, { startClearsFail: false }), 'ok');
  assert.equal(state(utc(1, 2, 10), { fail: utc(1, 2, 5), start: utc(1, 2, 3) }, { startClearsFail: true }), 'failed');
});

test('I-4: maxRunMs: too long is missed, boundary is not; null means unlimited', () => {
  const events = { start: utc(1, 2, 0) };
  assert.equal(state(utc(1, 5), events), 'missed'); // never finished, past the deadline
  assert.equal(state(utc(1, 5), events, { startSatisfiesDeadline: true }), 'running');
  assert.equal(state(utc(1, 3), events, { startSatisfiesDeadline: true, maxRunMs: 60 * MIN }), 'running');
  const r = evaluateHeartbeat(input(utc(1, 3) + 1, events, { startSatisfiesDeadline: true, maxRunMs: 60 * MIN }));
  assert.equal(r.state, 'missed');
  assert.equal(r.deadlineMs, utc(1, 3));
});

test('a start of an earlier day with no finish is not running forever when the deadline passed', () => {
  assert.equal(state(utc(3, 3), { start: utc(1, 2, 0) }), 'missed');
});

test('time zone and grace are applied', () => {
  const r = evaluateHeartbeat(input(Date.UTC(2026, 11, 1, 1, 20), {}, { timeZone: 'Europe/Berlin', graceMin: 30, sinceMs: utc(1, 0) }));
  assert.equal(r.dueFireMs, Date.UTC(2026, 11, 1, 1, 0));
  assert.equal(r.state, 'late');
  assert.equal(r.deadlineMs, Date.UTC(2026, 11, 1, 1, 30));
  assert.equal(state(Date.UTC(2026, 11, 1, 1, 31), {}, { timeZone: 'Europe/Berlin', graceMin: 30 }), 'missed');
  assert.equal(state(Date.UTC(2026, 11, 1, 1, 30), {}, { timeZone: 'Europe/Berlin', graceMin: 30 }), 'late');
});

test('a heartbeat on the DST day still has a deadline, by policy', () => {
  const s = schedule('30 2 * * *');
  const base = { schedule: s, timeZone: 'America/New_York', sinceMs: Date.UTC(2026, 2, 7, 12) };
  const shift = evaluateHeartbeat(input(Date.UTC(2026, 2, 8, 7, 40), { ping: Date.UTC(2026, 2, 7, 7, 31) }, base));
  assert.equal(shift.state, 'late');
  assert.equal(shift.dueFireMs, Date.UTC(2026, 2, 8, 7, 30));
  const end = evaluateHeartbeat(input(Date.UTC(2026, 2, 8, 7, 10), { ping: Date.UTC(2026, 2, 7, 7, 31) }, { ...base, dst: { overlap: 'first', gap: 'gap_end' } }));
  assert.equal(end.dueFireMs, Date.UTC(2026, 2, 8, 7, 0));
  assert.equal(end.state, 'late');
  const skip = evaluateHeartbeat(input(Date.UTC(2026, 2, 8, 7, 40), { ping: Date.UTC(2026, 2, 7, 7, 31) }, { ...base, dst: { overlap: 'first', gap: 'skip' } }));
  assert.equal(skip.state, 'ok');
  assert.equal(skip.dueFireMs, Date.UTC(2026, 2, 9, 6, 30));
});

test('a schedule that never fires has no deadline and stays ok', () => {
  const r = evaluateHeartbeat(input(utc(1, 3), {}, { schedule: schedule('0 0 31 2 *') }));
  assert.equal(r.state, 'ok');
  assert.equal(r.deadlineMs, null);
  assert.equal(r.dueFireMs, null);
});
