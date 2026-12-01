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
const skip = (reason: string, nextAt: number | null = null) => ({ status: 'skip', reason, nextAt });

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
    change: {
      incidentId: 'inc-1',
      incident: { ...i, lastNotifiedAt: at },
      patch: { lastNotifiedAt: at },
      expect: { status: 'triggered', severity: 'critical', maintenance: false, groupedInto: null, lastNotifiedAt: last },
      events: [{ type: 'notified', at, actorId: null, data: { reason: 'repeat' } }],
      timers: [],
    },
  });
});

test('repeat: never notified yet; resolved; maintenance label; absorbed into a dependency incident (N12)', () => {
  assert.equal(what(dec({ lastNotifiedAt: null }, 1)), 'notify');
  assert.deepEqual(dec({ status: 'resolved' }), skip('resolved'));
  assert.deepEqual(dec({ maintenance: true }), skip('maintenance'));
  assert.deepEqual(dec({ groupedInto: 'inc-9' }), skip('grouped'));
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
  assert.deepEqual(dec({ lastNotifiedAt: NaN }), { status: 'invalid', field: 'incident' });
});
