import assert from 'node:assert/strict';
import { test } from 'node:test';
import { incident, repeatInput, repeatParams, scope, window } from './fixtures.ts';
import { decideRepeatNotification } from './notify.ts';
import type { RepeatInput, RepeatParams } from './notify.ts';
import { DAY_MS, MINUTE_MS } from './types.ts';

const none: unknown = undefined;
const last = 1_000_000;
const LATER = last + DAY_MS;
const dec = (over: Parameters<typeof incident>[0] = {}, at = LATER, extra: Partial<RepeatInput> = {}) =>
  decideRepeatNotification(incident(over), repeatInput({ at, ...extra }));
const P = (over: Partial<RepeatParams>) => ({ params: repeatParams(over) });
const what = (d: ReturnType<typeof dec>) => (d.status === 'skip' ? d.reason : d.status);
const skip = (reason: string, nextAt: number | null = null) => ({ status: 'skip', reason, nextAt, warnings: [] });

test('repeat: critical 5 min, warning 15 min from last_notified_at, with the next time', () => {
  assert.deepEqual(dec({}, last + 5 * MINUTE_MS - 1), skip('cooldown', last + 5 * MINUTE_MS));
  assert.equal(what(dec({}, last + 5 * MINUTE_MS)), 'notify');
  assert.deepEqual(dec({ severity: 'warning' }, last + 10 * MINUTE_MS), skip('cooldown', last + 15 * MINUTE_MS));
  assert.equal(what(dec({ severity: 'warning' }, last + 15 * MINUTE_MS)), 'notify');
});

test('repeat: the whole decision moves last_notified_at and never started_at; it carries every column it read', () => {
  const at = last + 10 * MINUTE_MS;
  const i = incident();
  assert.deepEqual(dec({}, at), {
    status: 'notify',
    sends: 'repeat',
    change: {
      incidentId: 'inc-1',
      incident: { ...i, lastNotifiedAt: at },
      patch: { lastNotifiedAt: at },
      expect: {
        status: 'triggered',
        severity: 'critical',
        maintenance: false,
        groupedInto: null,
        lastNotifiedAt: last,
        escalateAt: null,
        lastStepAt: last,
      },
      events: [{ type: 'notified', at, actorId: null, data: { reason: 'repeat' } }],
      timers: [],
    },
    warnings: [],
  });
});

test('repeat: never notified yet; resolved; maintenance label; absorbed into a dependency incident (N12)', () => {
  assert.equal(what(dec({ lastNotifiedAt: null }, 1)), 'notify');
  assert.deepEqual(dec({ status: 'resolved' }), skip('resolved'));
  assert.deepEqual(dec({ maintenance: true }), skip('maintenance'));
  const carrying = incident({ id: 'inc-9', rootCheckId: 'chk-9', escalateAt: LATER + 1 });
  assert.deepEqual(dec({ groupedInto: 'inc-9' }, LATER, { root: carrying }), skip('grouped'));
});

test('F3: an absorbed incident repeats again, with its own cooldown, as soon as its root does not carry the alarm', () => {
  const root = (over: Parameters<typeof incident>[0]) =>
    incident({ id: 'inc-9', rootCheckId: 'chk-9', escalateAt: LATER + 1, ...over });
  for (const r of [
    null,
    root({ status: 'resolved' }),
    root({ status: 'acknowledged', escalateAt: null }),
    root({ escalateAt: null }),
    root({ id: 'inc-other' }),
  ]) {
    const d = dec({ groupedInto: 'inc-9' }, LATER, { root: r });
    assert.deepEqual(d.status === 'notify' && [d.change.patch, d.change.events, d.change.expect.groupedInto], [
      // T-095/1: the release clears the recorded wait.
      { lastNotifiedAt: LATER, groupedInto: null, escalationWaits: null },
      [
        { type: 'note', at: LATER, actorId: null, data: { kind: 'released', rootIncidentId: 'inc-9' } },
        { type: 'notified', at: LATER, actorId: null, data: { reason: 'repeat' } },
      ],
      'inc-9',
    ]);
  }
  // The cooldown counts from its own last notification, released or not.
  assert.deepEqual(dec({ groupedInto: 'inc-9' }, last + 1000, { root: null }), skip('cooldown', last + 5 * MINUTE_MS));
});

test('B3: an absorbed incident repeats again as soon as its root only waits - for every mute', () => {
  for (const escalationWaits of ['window', 'deleted_check', 'no_data', 'label', 'grouped'] as const) {
    const root = incident({ id: 'inc-9', rootCheckId: 'chk-9', escalateAt: LATER + 1, escalationWaits });
    assert.equal(what(dec({ groupedInto: 'inc-9' }, LATER, { root })), 'notify', escalationWaits);
  }
});

test('T-095/5: released by a repeat, an incident lifted while absorbed sends its step 0 now - no round, no first gap needed', () => {
  // A deleted check whose repeats are kept: no round ever releases it, its timer is a whole first gap away.
  const never = { groupedInto: 'inc-9', lastNotifiedAt: null, lastStepAt: null, escalateAt: LATER + 30 * MINUTE_MS };
  const d = dec(never, LATER, { root: null, checkDeleted: true });
  assert.deepEqual(d.status === 'notify' && [d.change.patch, d.change.events.map((e) => e.data)], [
    { lastNotifiedAt: LATER, groupedInto: null, escalationWaits: null, lastStepAt: LATER },
    [{ kind: 'released', rootIncidentId: 'inc-9' }, { reason: 'first_notice' }],
  ]);
  // B-1: it is step 0, sent to the audience of an opening notification - not along the repeat routes.
  assert.equal(d.status === 'notify' && d.sends, 'first_notice');
  // The timer is left as it is; step 1 then waits its gap from this send (escalation.ts, item 4).
  assert.equal(d.status === 'notify' && 'escalateAt' in d.change.patch, false);
  // Without a timer (no policy) the same; a row with a notification or a sent step owes no step 0.
  const noPolicy = dec({ ...never, escalateAt: null }, LATER, { root: null });
  assert.equal(noPolicy.status === 'notify' && noPolicy.sends, 'first_notice');
  for (const over of [{ lastNotifiedAt: 5 }, { lastStepAt: 5 }]) {
    const r = dec({ ...never, ...over }, LATER, { root: null });
    assert.deepEqual(r.status === 'notify' && [r.sends, r.change.patch.lastStepAt, r.change.events.at(-1)?.data], [
      'repeat',
      undefined,
      { reason: 'repeat' },
    ]);
  }
});

test("T-095/4: a root row that cannot be read carries nobody's alarm and is reported, instead of making the repeat invalid", () => {
  const root = incident({
    id: 'inc-9',
    rootCheckId: 'chk-9',
    escalateAt: LATER + 1,
    escalationWaits: 'newer_reason' as 'window',
  });
  const d = dec({ groupedInto: 'inc-9' }, LATER, { root });
  assert.deepEqual([d.status, d.status !== 'invalid' && d.warnings], ['notify', ['root incident.escalationWaits']]);
  const s = dec({ groupedInto: 'inc-9', lastNotifiedAt: LATER - 1 }, LATER, {
    root: incident({ id: 'inc-9', severity: none as 'critical' }),
  });
  assert.deepEqual(s, { ...skip('cooldown', LATER - 1 + 5 * MINUTE_MS), warnings: ['root incident.severity'] });
});

test('F5: a last notification from the future does not mute the repeats for good', () => {
  assert.equal(what(dec({ lastNotifiedAt: LATER + 10 * MINUTE_MS + 1 })), 'notify');
  assert.deepEqual(dec({ lastNotifiedAt: LATER + 10 * MINUTE_MS }), skip('cooldown', LATER + 15 * MINUTE_MS));
});

test('repeat: a window mutes an incident opened before it only by parameter (Q-29), until its end', () => {
  const mute = scope([window(LATER - 10, LATER + 500)]);
  assert.deepEqual(dec({}, LATER, { mute }), skip('window', LATER + 500));
  assert.equal(what(dec({}, LATER + 500, { mute })), 'notify');
  assert.equal(what(dec({}, LATER, { mute, ...P({ muteExistingDuringWindow: false }) })), 'notify');
});

test('repeat: acknowledged, deleted check, no_data - each is a parameter', () => {
  const acked = { status: 'acknowledged' } as const;
  assert.equal(what(dec(acked, LATER, P({ repeatWhenAcknowledged: true }))), 'notify');
  assert.deepEqual(dec(acked), skip('acknowledged'));
  const deleted = { checkDeleted: true };
  assert.equal(what(dec({}, LATER, deleted)), 'notify');
  assert.deepEqual(dec({}, LATER, { ...deleted, ...P({ repeatsForDeletedCheck: 'mute' }) }), skip('deleted_check'));
  const noData = { checkNoData: true };
  assert.equal(what(dec({}, LATER, noData)), 'notify');
  assert.deepEqual(dec({}, LATER, { ...noData, ...P({ repeatsWhileNoData: 'mute' }) }), skip('no_data'));
  assert.equal(what(dec({}, LATER, P({ repeatsForDeletedCheck: 'mute', repeatsWhileNoData: 'mute' }))), 'notify');
});

test('N11: invalid input sends nothing and names the field', () => {
  const p = (over: Partial<Record<keyof RepeatParams, unknown>>) => ({ params: { ...repeatParams(), ...over } as RepeatParams });
  const bad: [Partial<RepeatInput>, string][] = [
    [{ at: NaN }, 'at'],
    [{ mute: { ...scope(), suppressWhen: none as 'any_service' } }, 'mute.suppressWhen'],
    [{ checkDeleted: none as boolean }, 'checkDeleted'],
    [{ checkNoData: none as boolean }, 'checkNoData'],
    [p({ cooldownMs: { warning: 0, critical: 1 } }), 'params.cooldownMs.warning'],
    [p({ cooldownMs: { warning: 1, critical: NaN } }), 'params.cooldownMs.critical'],
    [p({ cooldownMs: { warning: 1 } }), 'params.cooldownMs.critical'],
    [p({ repeatWhenAcknowledged: none }), 'params.repeatWhenAcknowledged'],
    [p({ muteExistingDuringWindow: none }), 'params.muteExistingDuringWindow'],
    [p({ repeatsForDeletedCheck: none }), 'params.repeatsForDeletedCheck'],
    [p({ repeatsWhileNoData: 'x' }), 'params.repeatsWhileNoData'],
  ];
  for (const [over, field] of bad) assert.deepEqual(dec({}, LATER, over), { status: 'invalid', field }, field);
  assert.deepEqual(dec({ lastNotifiedAt: NaN }), { status: 'invalid', field: 'incident.lastNotifiedAt' });
});
