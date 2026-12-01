import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateHeartbeat, parseCron } from './index.ts';
import type { HeartbeatEvents, HeartbeatInput } from './index.ts';

const parsed = parseCron('0 2 * * *');
assert.ok(parsed.ok);
const utc = (d: number, h: number, mi = 0): number => Date.UTC(2026, 11, d, h, mi);
const none: HeartbeatEvents = { ping: null, start: null, finish: null, fail: null };

const input = (nowMs: number, events: Partial<HeartbeatEvents> = {}, extra: Partial<HeartbeatInput> = {}): HeartbeatInput => ({
  schedule: parsed.schedule,
  timeZone: 'UTC',
  graceMin: 15,
  nowMs,
  events: { ...none, ...events },
  sinceMs: null,
  maxRunMs: null,
  ...extra,
});

test('a ping for the latest cycle: ok, deadline is the next fire plus grace', () => {
  const r = evaluateHeartbeat(input(utc(1, 9), { ping: utc(1, 2, 1) }));
  assert.equal(r.state, 'ok');
  assert.equal(r.lastFireMs, utc(1, 2));
  assert.equal(r.nextFireMs, utc(2, 2));
  assert.equal(r.deadlineMs, utc(2, 2, 15));
});

test('after the fire time and inside the grace: late, deadline is cron + grace', () => {
  const r = evaluateHeartbeat(input(utc(1, 2, 10), { ping: utc(0, 2, 1) }));
  assert.equal(r.state, 'late');
  assert.equal(r.deadlineMs, utc(1, 2, 15));
});

test('the deadline moment is still late, one millisecond later is missed', () => {
  assert.equal(evaluateHeartbeat(input(utc(1, 2, 15))).state, 'late');
  const r = evaluateHeartbeat(input(utc(1, 2, 15) + 1));
  assert.equal(r.state, 'missed');
  assert.equal(r.deadlineMs, utc(1, 2, 15));
});

test('a ping of the previous cycle does not satisfy this one', () => {
  assert.equal(evaluateHeartbeat(input(utc(1, 3), { ping: utc(0, 2, 5) })).state, 'missed');
  assert.equal(evaluateHeartbeat(input(utc(1, 3), { ping: utc(1, 1, 59) })).state, 'missed');
});

test('finish counts as success like a plain ping', () => {
  assert.equal(evaluateHeartbeat(input(utc(1, 3), { start: utc(1, 2, 0), finish: utc(1, 2, 5) })).state, 'ok');
});

test('fail: failed until a later success', () => {
  assert.equal(evaluateHeartbeat(input(utc(1, 2, 30), { fail: utc(1, 2, 1) })).state, 'failed');
  assert.equal(evaluateHeartbeat(input(utc(1, 2, 30), { start: utc(1, 2, 0), fail: utc(1, 2, 1) })).state, 'failed');
  assert.equal(evaluateHeartbeat(input(utc(1, 2, 30), { fail: utc(1, 2, 1), ping: utc(1, 2, 20) })).state, 'ok');
  // the fail of a previous cycle does not hide a missed run of this one
  assert.equal(evaluateHeartbeat(input(utc(1, 3), { fail: utc(0, 2, 1) })).state, 'missed');
});

test('start without finish: running; a retry after fail is running again', () => {
  assert.equal(evaluateHeartbeat(input(utc(1, 2, 5), { start: utc(1, 2, 0) })).state, 'running');
  assert.equal(evaluateHeartbeat(input(utc(1, 2, 5), { fail: utc(1, 2, 1), start: utc(1, 2, 3) })).state, 'running');
  assert.equal(evaluateHeartbeat(input(utc(1, 2, 5), { start: utc(1, 2, 0), finish: utc(1, 2, 4) })).state, 'ok');
});

test('a start of a previous cycle is not running', () => {
  assert.equal(evaluateHeartbeat(input(utc(1, 3), { start: utc(0, 2, 0) })).state, 'missed');
});

test('maxRunMs: a job that runs too long is missed; null means unlimited', () => {
  const events = { start: utc(1, 2, 0) };
  assert.equal(evaluateHeartbeat(input(utc(1, 5), events)).state, 'running');
  const r = evaluateHeartbeat(input(utc(1, 5), events, { maxRunMs: 3_600_000 }));
  assert.equal(r.state, 'missed');
  assert.equal(r.deadlineMs, utc(1, 3));
  assert.equal(evaluateHeartbeat(input(utc(1, 2, 30), events, { maxRunMs: 3_600_000 })).state, 'running');
});

test('sinceMs: fires before the check existed are not expected', () => {
  const young = evaluateHeartbeat(input(utc(1, 9), {}, { sinceMs: utc(1, 8) }));
  assert.equal(young.state, 'ok');
  assert.equal(young.lastFireMs, null);
  assert.equal(young.deadlineMs, utc(2, 2, 15));
  assert.equal(evaluateHeartbeat(input(utc(1, 9), {}, { sinceMs: utc(1, 1) })).state, 'missed');
  // created exactly at the fire time: that fire is not expected
  assert.equal(evaluateHeartbeat(input(utc(1, 3), {}, { sinceMs: utc(1, 2) })).state, 'ok');
});

test('time zone and grace are applied', () => {
  const r = evaluateHeartbeat(input(Date.UTC(2026, 11, 1, 1, 20), {}, { timeZone: 'Europe/Berlin', graceMin: 30 }));
  assert.equal(r.lastFireMs, Date.UTC(2026, 11, 1, 1, 0));
  assert.equal(r.state, 'late');
  assert.equal(r.deadlineMs, Date.UTC(2026, 11, 1, 1, 30));
  assert.equal(evaluateHeartbeat(input(Date.UTC(2026, 11, 1, 1, 31), {}, { timeZone: 'Europe/Berlin', graceMin: 30 })).state, 'missed');
});

test('a heartbeat on the DST day still has a deadline', () => {
  const s = parseCron('30 2 * * *');
  assert.ok(s.ok);
  const r = evaluateHeartbeat({
    schedule: s.schedule,
    timeZone: 'America/New_York',
    graceMin: 15,
    nowMs: Date.UTC(2026, 2, 8, 7, 40),
    events: none,
    sinceMs: null,
    maxRunMs: null,
  });
  assert.equal(r.state, 'late');
  assert.equal(r.lastFireMs, Date.UTC(2026, 2, 8, 7, 30));
});

test('a schedule that never fires has no deadline and stays ok', () => {
  const never = parseCron('0 0 31 2 *');
  assert.ok(never.ok);
  const r = evaluateHeartbeat({ ...input(utc(1, 3)), schedule: never.schedule });
  assert.equal(r.state, 'ok');
  assert.equal(r.deadlineMs, null);
});
