// Whole stories through the decisions with the in-memory store of fixtures.ts, counting what people receive. Rounds come
// every 30 s and are complete 1 s later; timers are looked at 2 s after the round.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acknowledge } from './fsm.ts';
import { check, round, txOfRound, window, World } from './fixtures.ts';
import type { WorldConfig } from './fixtures.ts';
import { decideRound } from './round.ts';
import { MINUTE_MS } from './types.ts';

const T0 = 10_000_000;
const min = (n: number): number => T0 + n * MINUTE_MS;
const TWO_STEPS = { gapsMs: [5 * MINUTE_MS, 10 * MINUTE_MS] };

// Runs one check from minute `from` (inclusive) to minute `to` (exclusive).
function run(world: World, from: number, to: number, marks: string | ((n: number) => string), id = 'chk-1'): void {
  let n = 0;
  for (let at = min(from); at < min(to); at += 30_000) {
    world.onRound(id, round(at, typeof marks === 'string' ? marks : marks(n)), at + 1000);
    world.fireTimers(at + 2000);
    n += 1;
  }
  assert.deepEqual(world.store.problems(), []);
}

const one = (over: Partial<WorldConfig> = {}): World => new World({ checks: [check()], ...TWO_STEPS, ...over });
// Reasons in order, with the minute (rounded down) they were sent in.
const timeline = (w: World, id?: string): string[] =>
  w.store.sent
    .filter((s) => id === undefined || s.incidentId === id)
    .map((s) => `${Math.floor((s.at - T0) / MINUTE_MS)} ${s.reason}`);

test('a plain outage: opened, escalated twice, repeated by cooldown, recovered', () => {
  const w = one();
  run(w, 0, 20, 'FFF');
  run(w, 20, 25, '...');
  assert.deepEqual(timeline(w), ['0 opened', '5 repeat', '5 escalation', '11 repeat', '15 escalation', '20 recovery']);
  assert.equal(w.store.incidents.size, 1);
});

test('flapping, every second run fails: the count depends only on the window after a close (Q-27)', () => {
  const marks = (n: number): string => (n % 2 === 0 ? 'FFF' : '...');
  const count = (windowAfterClose: 'keep' | 'restart'): number[] => {
    const w = one({ params: { windowAfterClose } });
    run(w, 0, 10, marks); // 20 runs
    return [w.count('opened'), w.count('recovery'), w.store.sent.length];
  };
  assert.deepEqual(count('keep'), [9, 9, 18]);
  assert.deepEqual(count('restart'), [5, 5, 10]);
  const calm = one({ flap: { window: 'consecutive' } });
  run(calm, 0, 10, marks);
  assert.deepEqual(timeline(calm), []);
});

test('a partial outage for an hour: one incident, no recovery, whichever location is silent now and then', () => {
  const marks = ['FF.', 'FF.', 'F?.', 'FF.', 'x?.', 'FF?', '?F.', 'FF.'];
  const w = one();
  run(w, 0, 60, (n) => marks[n % marks.length] ?? 'FF.');
  assert.deepEqual([w.count('opened'), w.count('recovery'), w.count('escalation')], [1, 0, 2]);
  // Below the quorum nobody is ever told anything.
  const below = one();
  run(below, 0, 60, (n) => (n % 2 === 0 ? 'F..' : '.F.'));
  assert.deepEqual(timeline(below), []);
});

test('maintenance in the middle of an incident: silence during it, the escalation comes right after it', () => {
  const w = one({ windows: [window(min(3), min(33))] });
  run(w, 0, 40, 'FFF');
  assert.deepEqual(timeline(w), ['0 opened', '33 repeat', '33 escalation', '38 repeat']);
  // The second step waits its full gap after the first one was really sent.
  assert.equal(w.store.get('inc-1').escalateAt, min(43) + 2000);
  const loud = one({
    windows: [window(min(3), min(33))],
    params: { muteExistingDuringWindow: false },
    repeat: { muteExistingDuringWindow: false },
    escalate: { muteExistingDuringWindow: false },
  });
  run(loud, 0, 16, 'FFF');
  assert.deepEqual(timeline(loud), ['0 opened', '5 repeat', '5 escalation', '11 repeat', '15 escalation']);
});

test('an incident opened inside a window: silent, then lifted and escalated; closed inside it: nobody hears of it', () => {
  const config = { windows: [window(T0 - MINUTE_MS, min(10))] };
  const w = one(config);
  run(w, 0, 16, 'FFF');
  assert.deepEqual(timeline(w), ['10 maintenance_ended', '15 repeat', '15 escalation']);
  const short = one(config);
  run(short, 0, 5, 'FFF');
  run(short, 5, 30, '...');
  assert.deepEqual([timeline(short), short.store.open()], [[], []]);
  const kept = one({ ...config, lift: { onWindowEnd: 'keep_muted' } });
  run(kept, 0, 30, 'FFF');
  assert.deepEqual(timeline(kept), []);
});

test('an acknowledgement stops escalation and repeats; a race with the timer ends in an ack whoever is first', () => {
  const w = one();
  run(w, 0, 3, 'FFF');
  w.ack('inc-1', min(3));
  run(w, 3, 60, 'FFF');
  run(w, 60, 61, '...');
  assert.deepEqual(timeline(w), ['0 opened', '60 recovery']);

  // The person pressed the button on the row of minute 3, the timer fired before it arrived.
  const race = one();
  run(race, 0, 3, 'FFF');
  const ack = acknowledge(race.store.get('inc-1'), { at: min(3), actorId: 'u1' });
  run(race, 3, 6, 'FFF');
  assert.equal(race.count('escalation'), 1);
  assert.equal(ack.kind === 'changed' && race.store.commit({ changes: [ack] }), true);
  run(race, 6, 60, 'FFF');
  assert.deepEqual(timeline(race), ['0 opened', '5 repeat', '5 escalation']);
});

test('a worker outage of an hour: no burst afterwards - one escalation, one repeat, the next step after its gap', () => {
  const w = one();
  run(w, 0, 2, 'FFF');
  w.fireTimers(min(62));
  run(w, 62, 75, 'FFF');
  assert.deepEqual(timeline(w), ['0 opened', '62 escalation', '67 repeat', '72 repeat', '72 escalation']);
  // Recovered while the worker was down: one recovery, no escalation of something that is over.
  const back = one();
  run(back, 0, 2, 'FFF');
  run(back, 62, 64, '...');
  assert.deepEqual(timeline(back), ['0 opened', '62 recovery']);
  // Nothing was stored during the outage and the first round after it is blind: neither opened nor closed.
  const blind = one();
  run(blind, 0, 2, 'FFF');
  const d = blind.onRound('chk-1', round(min(62), '???'), min(63));
  assert.deepEqual(d.status === 'decided' && [d.judged.verdict, d.outcome], ['blind', { action: 'none', reason: 'blind' }]);
  assert.equal(blind.store.get('inc-1').status, 'triggered');
});

test('a deploy restart: a round interrupted before the commit, redelivered rounds and timers are sent once', () => {
  const w = one();
  run(w, 0, 2, 'FFF');
  // The worker dies after deciding and before committing: nothing happened, the redelivery decides the same.
  const r = round(min(2), '...');
  const lost = decideRound(w.roundInput('chk-1', [r], min(2)));
  assert.equal(txOfRound(lost, min(2))?.changes?.length, 1);
  assert.equal(w.store.get('inc-1').status, 'triggered');
  w.onRound('chk-1', r, min(2) + 5000);
  // The whole queue of the last minutes is redelivered.
  for (let at = T0; at <= min(2); at += 30_000) {
    assert.equal(w.onRound('chk-1', round(at, 'FFF'), min(3)).status, 'stale');
  }
  w.fireTimers(min(30));
  assert.deepEqual(timeline(w), ['0 opened', '2 recovery']);

  // Two workers run during the deploy and fire the same timer.
  const two = one();
  run(two, 0, 2, 'FFF');
  two.escalate('inc-1', min(6));
  const again = two.escalate('inc-1', min(6));
  assert.equal(again.kind, 'rearm');
  assert.equal(two.count('escalation'), 1);
  // A round that was open when the worker stopped waits for its locations or its deadline, whoever asks.
  const open = round(min(2), 'F??', min(2) + 10_000);
  assert.equal(two.onRound('chk-1', open, min(2) + 9_999).status, 'pending');
  assert.equal(two.store.cursors.get('chk-1/prod'), min(2) - 30_000);
  assert.equal(two.onRound('chk-1', open, min(2) + 10_000).status, 'decided');
});

const db = check({ id: 'chk-db', serviceId: 'svc-db' });
const api = check({ id: 'chk-api', serviceId: 'svc-api' });
const web = check({ id: 'chk-web', serviceId: 'svc-web' });
const services = (over: Partial<WorldConfig> = {}): World =>
  new World({
    checks: [db, api, web],
    dependsOn: new Map([
      ['svc-api', ['svc-db']],
      ['svc-web', ['svc-api']],
    ]),
    ...TWO_STEPS,
    ...over,
  });
const runAll = (w: World, from: number, to: number, marks: Readonly<Record<string, string>>): void => {
  for (let at = min(from); at < min(to); at += 30_000) {
    for (const [id, m] of Object.entries(marks)) w.onRound(id, round(at, m), at + 1000);
    w.fireTimers(at + 2000);
  }
  assert.deepEqual(w.store.problems(), []);
};

test('Q-28: the database is acknowledged, then the API and the site fail - one notification each, whatever the number of runs', () => {
  const w = services();
  runAll(w, 0, 1, { 'chk-db': 'FFF' });
  w.ack('inc-1', min(1));
  runAll(w, 1, 5, { 'chk-db': 'FFF', 'chk-api': 'FFF', 'chk-web': '...' });
  runAll(w, 5, 30, { 'chk-db': 'FFF', 'chk-api': 'FFF', 'chk-web': 'FFF' });
  assert.deepEqual(timeline(w), ['0 opened', '1 critical_in_quiet_root', '5 critical_in_quiet_root']);
  assert.equal(w.store.incidents.size, 1);
  // The API comes back and fails again in the same incident: it is not newly failed.
  runAll(w, 30, 32, { 'chk-db': 'FFF', 'chk-api': '...', 'chk-web': 'FFF' });
  runAll(w, 32, 40, { 'chk-db': 'FFF', 'chk-api': 'FFF', 'chk-web': 'FFF' });
  assert.equal(w.store.sent.length, 3);
});

test('Q-28 in a window: the notification that fell into the maintenance of the API comes after it, once', () => {
  const w = services({ windows: [window(min(1), min(10), 'svc-api')] });
  runAll(w, 0, 1, { 'chk-db': 'FFF' });
  w.ack('inc-1', min(1));
  runAll(w, 1, 20, { 'chk-db': 'FFF', 'chk-api': 'FFF' });
  assert.deepEqual(timeline(w), ['0 opened', '10 critical_in_quiet_root']);
});

test('Q-31/N12: the API fails first, the database after it - one voice, and the API speaks again when the database is back', () => {
  // The database keeps escalating the whole time (a long plan): it carries the alarm of the API.
  const absorb = services({
    params: { ownVsGrouping: 'group_first_absorb_own' },
    gapsMs: [5, 10, 10, 10, 10].map((m) => m * MINUTE_MS),
  });
  runAll(absorb, 0, 2, { 'chk-api': 'FFF', 'chk-db': '...' });
  runAll(absorb, 2, 30, { 'chk-api': 'FFF', 'chk-db': 'FFF' });
  // The API's incident was told about once and stays silent, the database is escalated and repeated.
  assert.deepEqual(timeline(absorb, 'inc-1'), ['0 opened']);
  const [, dbIncident] = [...absorb.store.incidents.keys()];
  assert.deepEqual(timeline(absorb, dbIncident).slice(0, 3), ['2 opened', '7 repeat', '7 escalation']);
  assert.equal(absorb.store.get('inc-1').groupedInto, dbIncident);
  runAll(absorb, 30, 36, { 'chk-db': '...', 'chk-api': 'FFF' });
  // Released without a message of its own; its overdue step goes out at once, its repeat counts from its last message.
  assert.deepEqual(timeline(absorb, 'inc-1'), ['0 opened', '30 repeat', '30 escalation', '35 repeat']);
  runAll(absorb, 36, 37, { 'chk-db': '...', 'chk-api': '...' });
  assert.deepEqual([absorb.count('recovery'), absorb.store.open()], [2, []]);

  const keep = services({ params: { ownVsGrouping: 'group_first_keep_own' } });
  runAll(keep, 0, 2, { 'chk-api': 'FFF', 'chk-db': '...' });
  runAll(keep, 2, 8, { 'chk-api': 'FFF', 'chk-db': 'FFF' });
  assert.deepEqual(timeline(keep, 'inc-1'), ['0 opened', '5 repeat', '5 escalation']);
});

test('F3: the database flaps 3 min down / 3 min up for 2 hours, the API is down all the time - its chain goes on', () => {
  const gapsMs = [5, 10, 10].map((m) => m * MINUTE_MS);
  const w = services({ params: { ownVsGrouping: 'group_first_absorb_own' }, gapsMs });
  runAll(w, 0, 2, { 'chk-api': 'FFF', 'chk-db': '...' });
  for (let m = 2; m < 122; m += 6) {
    runAll(w, m, m + 3, { 'chk-api': 'FFF', 'chk-db': 'FFF' });
    runAll(w, m + 3, m + 6, { 'chk-api': 'FFF', 'chk-db': '...' });
  }
  const api = w.store.get('inc-1');
  // The whole plan of the API was sent, and nothing was sent by the releases.
  assert.equal(api.escalationLevel, 3);
  assert.equal(w.count('dependency_closed'), 0);
  assert.equal(w.count('escalation', 'inc-1'), 3);
  // Its repeats keep their cooldown (5 min): at most one per 5 minutes over 2 hours.
  assert.ok(w.count('repeat', 'inc-1') <= 24, String(w.count('repeat', 'inc-1')));
});

test('F3: a closed root and an absorbed check that turned blind - the absorbed incident is not left silent', () => {
  const w = services({
    params: { ownVsGrouping: 'group_first_absorb_own' },
    gapsMs: [5 * MINUTE_MS, 10 * MINUTE_MS, 10 * MINUTE_MS],
  });
  runAll(w, 0, 2, { 'chk-api': 'FFF', 'chk-db': '...' });
  runAll(w, 2, 4, { 'chk-api': 'FFF', 'chk-db': 'FFF' });
  assert.notEqual(w.store.get('inc-1').groupedInto, null);
  // The database recovers, the API's locations fall silent: no failing round of the API ever releases it.
  runAll(w, 4, 40, { 'chk-api': 'xxx', 'chk-db': '...' });
  const api = w.store.get('inc-1');
  assert.deepEqual([api.status, api.groupedInto, api.escalationLevel], ['triggered', null, 3]);
});

test('N2: "escalate" pressed right after the opening works, and the timer goes on from there', () => {
  const w = one();
  run(w, 0, 1, 'FFF');
  const r = w.escalate('inc-1', min(1), { kind: 'manual', actorId: 'u1' });
  assert.equal(r.kind, 'changed');
  run(w, 1, 12, 'FFF');
  // Step 1 at minute 1 by hand, step 2 ten minutes later by the timer. Step 1 is not sent a second time at minute 5.
  assert.deepEqual(
    timeline(w).filter((x) => x.endsWith('escalation')),
    ['1 escalation', '11 escalation'],
  );
});

test('resolved by hand while it still fails: it is opened again by the general rules (BUSINESS_LOGIC 4)', () => {
  const again = (windowAfterClose: 'keep' | 'restart'): string[] => {
    const w = one({ params: { windowAfterClose } });
    run(w, 0, 2, 'FFF');
    w.resolveManually('inc-1', min(2) - 1);
    run(w, 2, 3, 'FFF');
    return timeline(w);
  };
  assert.deepEqual(again('keep'), ['0 opened', '2 opened']);
  const restarted = one({ params: { windowAfterClose: 'restart' } });
  run(restarted, 0, 2, 'FFF');
  restarted.resolveManually('inc-1', min(2) - 1);
  restarted.onRound('chk-1', round(min(2), 'FFF'), min(2) + 1000);
  assert.equal(restarted.count('opened'), 1); // one failure after the close is not two of three
  restarted.onRound('chk-1', round(min(2) + 30_000, 'FFF'), min(2) + 31_000);
  assert.equal(restarted.count('opened'), 2);
});
