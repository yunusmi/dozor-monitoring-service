import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOUR, acceptSwap, cancelSwap, createSwapRequest, declineSwap, expireSwapRequests, finalTimeline, onCallAt } from './index.ts';
import type { Override, Schedule, SwapRequest } from './index.ts';

const utc = (y: number, m: number, d: number, h = 0): number => Date.UTC(y, m - 1, d, h);

const schedule: Schedule = {
  id: 's1',
  timezone: 'Europe/Berlin',
  handoffDow: 1,
  handoffTime: '09:00',
  anchorDate: '2026-03-02',
  rules: { dowNumbering: 'sunday0', overridesApplyTo: 'primary', overlapWinner: 'newer', samePersonBothLayers: 'allow' },
  layers: [{ kind: 'primary', rotationDays: 7, members: ['a', 'b', 'c'], offsetDays: 0 }],
  overrides: [],
  vacations: [],
};

const now = utc(2026, 3, 1);
const shiftStart = utc(2026, 3, 9, 8); // b's shift
const shiftEnd = utc(2026, 3, 16, 8);
const input = { id: 'r1', fromUserId: 'b', toUserId: 'c', startsAt: shiftStart, endsAt: shiftEnd };

function created(): SwapRequest {
  const r = createSwapRequest(schedule, input, [], now);
  assert.ok(r.ok);
  return r.request;
}

test('create makes a pending request and notifies the addressee', () => {
  const r = createSwapRequest(schedule, input, [], now);
  assert.ok(r.ok);
  assert.equal(r.request.status, 'pending');
  assert.equal(r.request.scheduleId, 's1');
  assert.equal(r.request.createdAt, now);
  assert.deepEqual(r.notify.map((n) => [n.userId, n.key]), [['c', 'oncall.swap.requested']]);
});

test('create rejects invalid, past, self, unknown, foreign and overlapping requests', () => {
  const err = (over: Partial<typeof input>, existing: SwapRequest[] = [], at = now): string | null => {
    const r = createSwapRequest(schedule, { ...input, ...over }, existing, at);
    return r.ok ? null : r.error;
  };
  assert.equal(err({ endsAt: shiftStart }), 'oncall.swap.invalid_range');
  assert.equal(err({}, [], shiftStart + 1), 'oncall.swap.in_past');
  assert.equal(err({ toUserId: 'b' }), 'oncall.swap.same_user');
  assert.equal(err({ toUserId: 'stranger' }), 'oncall.swap.unknown_user');
  assert.equal(err({ fromUserId: 'stranger' }), 'oncall.swap.not_your_shift'); // holds nothing in this interval
  assert.equal(err({ fromUserId: 'a', toUserId: 'c' }), 'oncall.swap.not_your_shift'); // b's shift, not a's
  assert.equal(err({ endsAt: shiftEnd + HOUR }), 'oncall.swap.not_your_shift'); // runs into c's shift
  const pending = created();
  assert.equal(err({ id: 'r2', startsAt: shiftStart + HOUR, endsAt: shiftStart + 2 * HOUR, toUserId: 'a' }, [pending]), 'oncall.swap.overlaps_pending');
  assert.equal(err({ id: 'r2', toUserId: 'a' }, [{ ...pending, status: 'declined' }]), null);
  assert.equal(err({ id: 'r2', toUserId: 'a' }, [{ ...pending, scheduleId: 'other' }]), null);
});

test('accept yields an override that changes the final timeline and notifies both people', () => {
  const r = acceptSwap(schedule, created(), 'c', now + HOUR);
  assert.ok(r.ok);
  assert.equal(r.request.status, 'accepted');
  assert.equal(r.request.decidedAt, now + HOUR);
  assert.deepEqual(r.override, { id: 'swap:r1', kind: 'swap', createdAt: now + HOUR, userId: 'c', startsAt: shiftStart, endsAt: shiftEnd, createdBy: 'c' });
  assert.deepEqual(r.notify.map((n) => n.userId).sort(), ['b', 'c']);
  assert.ok(r.notify.every((n) => n.key === 'oncall.swap.accepted'));
  const after = { ...schedule, overrides: [r.override] };
  assert.equal(onCallAt(after, shiftStart + HOUR).userId, 'c');
  assert.equal(finalTimeline(after, shiftStart, shiftEnd).length, 1);
});

test('accept is refused for a foreign actor, a handled, past or stale request', () => {
  const r = created();
  const code = (res: ReturnType<typeof acceptSwap>): string | null => (res.ok ? null : res.error);
  assert.equal(code(acceptSwap(schedule, r, 'b', now)), 'oncall.swap.not_recipient');
  assert.equal(code(acceptSwap(schedule, r, 'a', now)), 'oncall.swap.not_recipient');
  assert.equal(code(acceptSwap(schedule, { ...r, status: 'accepted' }, 'c', now)), 'oncall.swap.already_handled');
  assert.equal(code(acceptSwap(schedule, { ...r, status: 'cancelled' }, 'c', now)), 'oncall.swap.already_handled');
  assert.equal(code(acceptSwap(schedule, r, 'c', shiftStart + 1)), 'oncall.swap.expired');
  assert.equal(code(acceptSwap({ ...schedule, id: 'other' }, r, 'c', now)), 'oncall.swap.wrong_schedule');
  // the schedule changed after the request: b no longer owns the shift
  const changed: Schedule = { ...schedule, overrides: [{ id: 'o', kind: 'manual', createdAt: 0, userId: 'a', startsAt: shiftStart, endsAt: shiftEnd }] };
  assert.equal(code(acceptSwap(changed, r, 'c', now)), 'oncall.swap.not_your_shift');
});

test('decline is for the addressee only and tells the requester', () => {
  const r = created();
  const ok = declineSwap(r, 'c', now + 5);
  assert.ok(ok.ok);
  assert.equal(ok.request.status, 'declined');
  assert.deepEqual(ok.notify.map((n) => [n.userId, n.key]), [['b', 'oncall.swap.declined']]);
  assert.deepEqual(declineSwap(r, 'b', now), { ok: false, error: 'oncall.swap.not_recipient' });
  assert.deepEqual(declineSwap(r, 'c', shiftStart + 1), { ok: false, error: 'oncall.swap.expired' }); // the shift has begun
  assert.deepEqual(declineSwap({ ...r, status: 'declined' }, 'c', now), { ok: false, error: 'oncall.swap.already_handled' });
});

test('cancel is for the requester only and tells the addressee', () => {
  const r = created();
  const ok = cancelSwap(r, 'b', now + 5);
  assert.ok(ok.ok);
  assert.equal(ok.request.status, 'cancelled');
  assert.deepEqual(ok.notify.map((n) => [n.userId, n.key]), [['c', 'oncall.swap.cancelled']]);
  assert.deepEqual(cancelSwap(r, 'c', now), { ok: false, error: 'oncall.swap.not_requester' });
  assert.deepEqual(cancelSwap(r, 'b', shiftStart + 1), { ok: false, error: 'oncall.swap.expired' });
  assert.deepEqual(cancelSwap({ ...r, status: 'accepted' }, 'b', now), { ok: false, error: 'oncall.swap.already_handled' });
  assert.deepEqual(acceptSwap(schedule, ok.request, 'c', now), { ok: false, error: 'oncall.swap.already_handled' });
});

test('pending requests expire once the shift has started; others are left alone', () => {
  const r = created();
  const accepted: SwapRequest = { ...r, id: 'r2', status: 'accepted' };
  assert.deepEqual(expireSwapRequests([r, accepted], shiftStart), { expired: [], notify: [] }); // starts exactly now: still open
  const res = expireSwapRequests([r, accepted], shiftStart + 1);
  assert.deepEqual(res.expired.map((x) => [x.id, x.status, x.decidedAt]), [['r1', 'expired', shiftStart + 1]]);
  assert.deepEqual(res.notify.map((n) => [n.userId, n.key]), [['b', 'oncall.swap.expired']]);
});

function accepted(sched: Schedule, swapInput: typeof input, at: number): Override {
  const created = createSwapRequest(sched, swapInput, [], at - 1);
  assert.ok(created.ok);
  const r = acceptSwap(sched, created.request, swapInput.toUserId, at);
  assert.ok(r.ok, JSON.stringify(r));
  return r.override;
}

test('a chained swap on the same interval takes effect, whatever the ids and the overlap rule', () => {
  for (const overlapWinner of ['newer', 'narrower'] as const) {
    const base: Schedule = { ...schedule, rules: { ...schedule.rules, overlapWinner } };
    // ids are chosen so that the second swap sorts BEFORE the first one
    const first = accepted(base, { ...input, id: 'z' }, now + HOUR);
    const afterFirst: Schedule = { ...base, overrides: [first] };
    assert.equal(onCallAt(afterFirst, shiftStart + HOUR).userId, 'c');
    const second = accepted(afterFirst, { id: 'a', fromUserId: 'c', toUserId: 'a', startsAt: shiftStart, endsAt: shiftEnd }, now + 2 * HOUR);
    const after: Schedule = { ...base, overrides: [first, second] };
    const timeline = finalTimeline(after, shiftStart, shiftEnd);
    assert.deepEqual(timeline.map((g) => [g.userId, g.start, g.end]), [['a', shiftStart, shiftEnd]], overlapWinner);
  }
});

test('a wider swap over an older narrower override of the same person still gives the whole interval to the recipient', () => {
  const narrow: Override = { id: 'n', kind: 'manual', createdAt: 1, userId: 'b', startsAt: shiftStart + 5 * HOUR, endsAt: shiftStart + 6 * HOUR };
  const base: Schedule = { ...schedule, rules: { ...schedule.rules, overlapWinner: 'narrower' }, overrides: [narrow] };
  const swap = accepted(base, input, now + HOUR);
  const after: Schedule = { ...base, overrides: [narrow, swap] };
  assert.deepEqual(finalTimeline(after, shiftStart, shiftEnd).map((g) => g.userId), ['c']);
});

test('accept is refused when the new override would not give the interval to the recipient', () => {
  const r = created();
  // a swap created later than "now" by somebody else wins over the new one: the accept must not pretend it worked
  const rival: Override = { id: 'x', kind: 'swap', createdAt: now + 10 * HOUR, userId: 'b', startsAt: shiftStart, endsAt: shiftEnd };
  const res = acceptSwap({ ...schedule, overrides: [rival] }, r, 'c', now + HOUR);
  assert.deepEqual(res, { ok: false, error: 'oncall.swap.no_effect' });
});

test('the recipient is rechecked: membership and vacation, on create and on accept', () => {
  const vac: Schedule = { ...schedule, vacations: [{ userId: 'c', startsAt: shiftStart + HOUR, endsAt: shiftStart + 2 * HOUR }] };
  assert.deepEqual(createSwapRequest(vac, input, [], now), { ok: false, error: 'oncall.swap.recipient_unavailable' });
  const r = created();
  assert.deepEqual(acceptSwap(vac, r, 'c', now), { ok: false, error: 'oncall.swap.recipient_unavailable' });
  const left: Schedule = { ...schedule, layers: [{ kind: 'primary', rotationDays: 7, members: ['a', 'b'], offsetDays: 0 }] };
  assert.deepEqual(acceptSwap(left, r, 'c', now), { ok: false, error: 'oncall.swap.unknown_user' });
  const other: Schedule = { ...schedule, vacations: [{ userId: 'c', startsAt: shiftEnd, endsAt: shiftEnd + HOUR }] };
  assert.equal(acceptSwap(other, r, 'c', now).ok, true); // a vacation after the interval does not matter
});

test('an override holder who is not a member of the rotation may hand the shift on', () => {
  const holder: Override = { id: 'h', kind: 'manual', createdAt: 0, userId: 'guest', startsAt: shiftStart, endsAt: shiftEnd };
  const s: Schedule = { ...schedule, overrides: [holder] };
  const r = createSwapRequest(s, { ...input, fromUserId: 'guest' }, [], now);
  assert.ok(r.ok);
  const done = acceptSwap(s, r.request, 'c', now + HOUR);
  assert.ok(done.ok);
  assert.deepEqual(finalTimeline({ ...s, overrides: [holder, done.override] }, shiftStart, shiftEnd).map((g) => g.userId), ['c']);
  // but the guest cannot be asked to take a shift
  assert.deepEqual(createSwapRequest(schedule, { ...input, toUserId: 'guest' }, [], now), { ok: false, error: 'oncall.swap.unknown_user' });
});

test('a stale pending request (its shift has begun) does not block a new one', () => {
  const old: SwapRequest = { ...created(), id: 'old', startsAt: now - 2 * HOUR, endsAt: shiftEnd };
  const r = createSwapRequest(schedule, { ...input, id: 'r9' }, [old], now);
  assert.equal(r.ok, true);
});
