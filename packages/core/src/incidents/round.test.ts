import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check, flapParams, incident, quorumParams, round, roundParams, seq } from './fixtures.ts';
import type { Round } from './quorum.ts';
import { decideRound, MAX_ROUNDS } from './round.ts';
import { MAX_CLOCK_SKEW_MS } from './types.ts';
import type { RoundDecision, RoundInput, RoundParams } from './round.ts';
import type { Incident } from './types.ts';

const AT = 9_000_000;
const none: unknown = undefined;

const decide = (over: Partial<RoundInput> = {}): RoundDecision =>
  decideRound({
    at: AT,
    check: check(),
    rounds: [round(8_000_000, '...')],
    quorum: quorumParams(),
    flap: flapParams(),
    cursor: { lastRoundAt: null, closedRoundAt: null },
    openIncidents: [incident()],
    alerts: [],
    dependency: { kind: 'graph', dependsOn: new Map() },
    maintenanceWindows: [],
    newIncidentId: 'inc-new',
    escalation: { kind: 'gap', ms: 300_000 },
    params: roundParams(),
    ...over,
  });
const P = (p: Partial<RoundParams>) => ({ params: roundParams(p) });
const cursor = (lastRoundAt: number | null, closedRoundAt: number | null = null) => ({ cursor: { lastRoundAt, closedRoundAt } });
const none_ = (reason: string) => ({ action: 'none', reason });
const outcome = (d: RoundDecision) => (d.status === 'decided' ? d.outcome : d);
const brief = (d: RoundDecision): string => {
  if (d.status !== 'decided') return d.status;
  return d.outcome.action === 'none' ? d.outcome.reason : d.outcome.action;
};
const closedIds = (d: RoundDecision) =>
  d.status === 'decided' && d.outcome.action === 'close' ? d.outcome.closed.map((c) => c.incidentId) : brief(d);

// Opening: the flapping guard over the same rounds

const opens = (rounds: readonly Round[], over: Partial<RoundInput> = {}) => brief(decide({ rounds, openIncidents: [], ...over }));

test('the current run decides: a success or a blind run never opens, even if the window still holds failures', () => {
  assert.equal(opens(seq('FF')), 'open');
  assert.equal(opens(seq('FF.')), 'nothing_open');
  assert.equal(opens(seq('FFx')), 'blind');
  assert.equal(opens(seq('F.F.')), 'nothing_open');
});

test('flapping over rounds: 2 of 3 versus consecutive (Q-04), not tripped', () => {
  assert.equal(opens(seq('F.F')), 'open');
  assert.equal(opens(seq('F.F'), { flap: flapParams({ window: 'consecutive' }) }), 'flapping_not_tripped');
  assert.equal(opens(seq('F')), 'flapping_not_tripped');
  assert.equal(opens(seq('FxF')), 'open');
});

test('quorum and flapping use the same rounds', () => {
  assert.equal(opens([round(1000, 'F..'), round(2000, 'F..')]), 'nothing_open');
  assert.equal(opens([round(1000, '...'), round(2000, '...'), round(3000, 'FF.')]), 'flapping_not_tripped');
  assert.equal(opens([round(1000, 'FF.'), round(2000, '.FF')]), 'open');
});

test('Q-41: an unconfirmed failure in the window counts as ok, is skipped or counts as a failure', () => {
  const rounds = [round(1000, 'FF.'), round(2000, 'F..'), round(3000, 'F..'), round(4000, 'FF.')];
  const run = (unconfirmedCountsAs: RoundParams['unconfirmedCountsAs'], list = rounds) => opens(list, P({ unconfirmedCountsAs }));
  assert.deepEqual([run('ok'), run('skip'), run('fail')], ['flapping_not_tripped', 'open', 'open']);
  const one = [round(1000, 'F..'), round(2000, 'FF.')];
  assert.deepEqual(
    [run('ok', one), run('skip', one), run('fail', one)],
    ['flapping_not_tripped', 'flapping_not_tripped', 'open'],
  );
  // Even then the current round itself has to be confirmed.
  assert.equal(run('fail', [round(1000, 'FF.'), round(2000, 'F..')]), 'nothing_open');
});

test('Q-27/N6: after a close the window restarts or keeps old failures, on the round clock, exactly', () => {
  const run = (rounds: readonly Round[], closedRoundAt: number, windowAfterClose: RoundParams['windowAfterClose']) =>
    opens(rounds, { ...cursor(null, closedRoundAt), ...P({ windowAfterClose }) });
  assert.equal(run(seq('FF'), 1000, 'keep'), 'open');
  assert.equal(run(seq('FF'), 1000, 'restart'), 'flapping_not_tripped'); // the closing round itself does not count
  assert.equal(run(seq('FF'), 999, 'restart'), 'open');
  assert.equal(run(seq('FFF'), 1000, 'restart'), 'open');
  // A processing time (hours later than the rounds) would never let anything open again.
  const c = decide({ rounds: [round(8_000_000, '...')] });
  const closed = c.status === 'decided' && c.outcome.action === 'close' ? c.outcome.closed[0] : undefined;
  assert.deepEqual([closed?.patch.closedRoundAt, closed?.patch.resolvedAt], [8_000_000, AT]);
});

test('a fixed configuration is signalled on every decision: misconfigured and blind', () => {
  const d = decide({ rounds: [round(1000, 'F'), round(2000, 'F')], openIncidents: [] });
  assert.deepEqual(d.status === 'decided' && [d.judged.misconfigured, d.judged.verdict, d.outcome], [
    true,
    'blind',
    none_('blind'),
  ]);
  const lowered = decide({
    rounds: [round(1000, 'F'), round(2000, 'F')],
    quorum: quorumParams({ underProvisioned: 'use_available' }),
    openIncidents: [],
  });
  assert.deepEqual(lowered.status === 'decided' && [lowered.judged.misconfigured, lowered.outcome.action], [true, 'open']);
});

test('agent no_data never alerts, also when it keeps coming', () => {
  for (const spec of ['|x', '|o', '|?']) {
    assert.equal(opens([1, 2, 3].map((i) => round(i * 1000, spec))), 'blind');
  }
});

// Order, completeness, redelivery

test('every decided round moves the cursor by compare-and-set, whatever it decided', () => {
  const at = (spec: string, over: Partial<RoundInput> = {}) => {
    const d = decide({ rounds: [round(8_000_000, spec)], ...cursor(7_000_000), ...over });
    return d.status === 'decided' && d.cursor;
  };
  const want = { checkId: 'chk-1', envId: 'prod', expect: 7_000_000, set: 8_000_000 };
  const verdicts = { '...': 'ok', 'F..': 'unconfirmed', FFF: 'fail', xxx: 'blind' } as const;
  for (const [spec, verdict] of Object.entries(verdicts)) assert.deepEqual(at(spec), { ...want, verdict }, spec);
  assert.deepEqual(at('...', cursor(null)), { ...want, expect: null, verdict: 'ok' });
});

test('a round not newer than the last decided one changes nothing', () => {
  assert.deepEqual(decide(cursor(8_000_000)), { status: 'stale', lastRoundAt: 8_000_000 });
  assert.deepEqual(decide(cursor(8_000_001)), { status: 'stale', lastRoundAt: 8_000_001 });
  assert.equal(brief(decide(cursor(7_999_999))), 'close');
  assert.deepEqual(decide({ rounds: seq('FF'), openIncidents: [], ...cursor(2000) }), { status: 'stale', lastRoundAt: 2000 });
});

test('N5: an incomplete round decides nothing and does not consume its instant', () => {
  const partial = (spec: string, at: number) => decide({ rounds: [round(8_000_000, spec, 8_010_000)], at });
  for (const spec of ['..?', 'FF?', '???']) {
    assert.deepEqual(partial(spec, 8_005_000), { status: 'pending', roundAt: 8_000_000, decideAt: 8_010_000 });
  }
  assert.equal(brief(partial('..?', 8_010_000)), 'close');
  assert.equal(brief(partial('...', 8_000_001)), 'close');
});

test('N5: an older undecided round that is still open is decided first; one that is already decided is not waited for', () => {
  const rounds = [round(1000, '.?.', 9000), round(2000, 'FF.', 3000)];
  const d = decide({ rounds, at: 4000, openIncidents: [], ...cursor(500) });
  assert.deepEqual(d, { status: 'pending', roundAt: 1000, decideAt: 9000 });
  assert.equal(brief(decide({ rounds, at: 9000, openIncidents: [], ...cursor(500) })), 'flapping_not_tripped');
  // At or below the cursor it can only be history, and an unfinished one counts for nothing.
  const history = decide({ rounds, at: 4000, openIncidents: [], ...cursor(1000), flap: flapParams({ n: 1, m: 1 }) });
  assert.equal(brief(history), 'open');
  assert.equal(brief(decide({ rounds, at: 4000, openIncidents: [], ...cursor(1000) })), 'flapping_not_tripped');
});

test('the order of the rounds is checked, duplicates included', () => {
  const at = (...instants: number[]) => decide({ rounds: instants.map((i) => round(i, 'FFF')), openIncidents: [] });
  assert.deepEqual(at(2000, 1000), { status: 'invalid', field: 'rounds.order' });
  assert.deepEqual(at(1000, 1000), { status: 'invalid', field: 'rounds.order' });
  assert.deepEqual(at(1000, 3000, 2000), { status: 'invalid', field: 'rounds.order' });
  assert.equal(brief(at(1000, 2000)), 'open');
});

// Closing

test('a round without a confirmed failure closes the open record: the whole closure, recovery is sent', () => {
  const i = incident({ escalateAt: AT + 5 });
  const patch = { status: 'resolved', resolvedAt: AT, escalateAt: null, closedRoundAt: 8_000_000 } as const;
  assert.deepEqual(outcome(decide({ openIncidents: [i] })), {
    action: 'close',
    notifyRecovery: true,
    corruptIncidentIds: [],
    closed: [
      {
        incidentId: 'inc-1',
        incident: { ...i, ...patch },
        patch,
        expect: { status: 'triggered' },
        events: [{ type: 'resolved', at: AT, actorId: null, data: { reason: 'auto', mttrMs: AT - 1_000_000 } }],
        timers: [{ kind: 'cancel_all', incidentId: 'inc-1' }],
        notifyRecovery: true,
      },
    ],
  });
});

test('Q-43: closes when the failure is not confirmed by the required number of locations, and only then', () => {
  const run = (spec: string, over: Partial<RoundInput> = {}) => brief(decide({ rounds: [round(8_000_000, spec)], ...over }));
  assert.equal(run('...'), 'close');
  assert.equal(run('F..'), 'close'); // one failing location does not confirm
  assert.equal(run('..x'), 'close');
  assert.equal(run('FF.'), 'flapping_not_tripped'); // confirmed: a single healthy location closes nothing
  assert.equal(run('FFF'), 'flapping_not_tripped');
  assert.equal(run('F.x'), 'blind'); // the missing location could confirm it
  assert.equal(run('xxx'), 'blind');
  assert.equal(run('.xx'), 'blind');
  const three = { quorum: quorumParams({ minLocations: 3 }) };
  assert.equal(run('FF.', three), 'close');
  assert.equal(run('...|F', { quorum: quorumParams({ agentWithClouds: 'counts_as_location' }) }), 'close');
  assert.equal(run('...|F'), 'flapping_not_tripped');
});

test('recovery is idempotent: nothing to close means no recovery message', () => {
  const done = incident({ status: 'resolved', resolvedAt: 5 });
  assert.deepEqual(outcome(decide({ openIncidents: [done] })), none_('nothing_open'));
  assert.deepEqual(outcome(decide({ openIncidents: [] })), none_('nothing_open'));
});

test('N6: a round is compared with the round that opened the record, not with the processing time', () => {
  // Opened by the round of 8_000_000, but processed much later: the next round closes it although it is older than started_at.
  const late = incident({ startedAt: 8_500_000, openedRoundAt: 7_999_999 });
  assert.deepEqual(closedIds(decide({ openIncidents: [late] })), ['inc-1']);
  assert.equal(closedIds(decide({ openIncidents: [incident({ openedRoundAt: 8_000_000 })] })), 'nothing_open');
  assert.equal(closedIds(decide({ openIncidents: [incident({ openedRoundAt: 8_000_001, startedAt: 1 })] })), 'nothing_open');
  assert.deepEqual(closedIds(decide({ openIncidents: [incident({ openedRoundAt: null })] })), ['inc-1']);
});

test('only records of this check and environment are closed, acknowledged and absorbed ones too', () => {
  const list: Incident[] = [
    incident({ id: 'a', status: 'acknowledged' }),
    incident({ id: 'b', envId: 'stage' }),
    incident({ id: 'c', rootCheckId: 'chk-2' }),
    incident({ id: 'd', kind: 'agent_offline' }),
    incident({ id: 'e', groupedInto: 'c' }),
  ];
  assert.deepEqual(closedIds(decide({ openIncidents: list })), ['a', 'e']);
});

test('closing a triggered record can set acked_at (parameter)', () => {
  const d = outcome(decide(P({ ackOnResolve: 'set_resolved_at' })));
  assert.equal('closed' in d && d.closed[0]?.patch.ackedAt, AT);
});

test('Q-31: recovery per record - maintenance records follow the parameter, the others still notify', () => {
  const muted = incident({ id: 'm', maintenance: true });
  const loud = incident({ id: 'l' });
  const run = (openIncidents: Incident[], recoveryForMaintenance: boolean) => {
    const o = outcome(decide({ openIncidents, ...P({ recoveryForMaintenance }) }));
    return 'closed' in o && [o.closed.map((c) => [c.incidentId, c.notifyRecovery]), o.notifyRecovery];
  };
  assert.deepEqual(run([muted, loud], false), [[['m', false], ['l', true]], true]); // prettier-ignore
  assert.deepEqual(run([muted], false), [[['m', false]], false]);
  assert.deepEqual(run([muted], true), [[['m', true]], true]);
});

test('a corrupt record stays open and is reported; the others close', () => {
  const broken = incident({ id: 'x', status: none as 'triggered' });
  const only = outcome(decide({ openIncidents: [broken] }));
  assert.deepEqual(only, { action: 'close', closed: [], notifyRecovery: false, corruptIncidentIds: ['x'] });
  const both = outcome(decide({ openIncidents: [broken, incident()] }));
  assert.deepEqual('closed' in both && [both.closed.length, both.notifyRecovery, both.corruptIncidentIds], [1, true, ['x']]);
});

// F5, F6, F8

const decidedRound = (at: number, spec: string, verdict: Round['verdict']) => ({ ...round(at, spec), verdict });
const warningsOf = (d: RoundDecision) => (d.status === 'decided' ? d.warnings : d.status);

test('F5: an old undecided round with a deadline far away does not hold the newer ones; it is reported', () => {
  const late = round(7_000_000, 'F??', 7_000_000 + 365 * 86_400_000);
  const d = decide({ rounds: [late, round(8_000_000, '...')], ...cursor(6_000_000) });
  assert.equal(brief(d), 'close');
  assert.deepEqual(warningsOf(d), ['rounds[0]: round.deadlineAt']);
  // Within the bound it is waited for, at most an hour.
  const near = round(7_000_000, 'F??', 7_000_000 + 3_600_000);
  assert.deepEqual(decide({ at: 7_100_000, rounds: [near, round(7_050_000, '...')], ...cursor(6_000_000) }), {
    status: 'pending',
    roundAt: 7_000_000,
    decideAt: 10_600_000,
  });
});

test('F5: a malformed round that is already decided does not block the check; it counts as blind and is reported', () => {
  const broken = [
    { ...round(7_000_000, 'FFF'), deadlineAt: NaN },
    { ...round(7_500_000, ''), verdict: null },
  ];
  for (const [i, r] of broken.entries()) {
    const d = decide({ rounds: [r, round(8_000_000, '...')], ...cursor(7_900_000) });
    assert.deepEqual([brief(d), warningsOf(d)], ['close', [`rounds[0]: ${i === 0 ? 'round.deadlineAt' : 'round.expected'}`]]);
  }
  // A broken round being decided now is invalid.
  assert.deepEqual(decide({ rounds: [round(8_000_000, '')] }), { status: 'invalid', field: 'round.expected' });
});

test('F5: a cursor or a closing round from the future is not trusted; a worker a little behind is fine', () => {
  const future = AT + MAX_CLOCK_SKEW_MS + 1;
  const d = decide({ ...cursor(future) });
  assert.deepEqual([brief(d), warningsOf(d)], ['close', ['cursor.lastRoundAt is in the future']]);
  // The compare-and-set still expects what is stored.
  assert.equal(d.status === 'decided' && d.cursor.expect, future);
  assert.deepEqual(decide({ ...cursor(AT + MAX_CLOCK_SKEW_MS) }), { status: 'stale', lastRoundAt: AT + MAX_CLOCK_SKEW_MS });
  const restart = decide({
    rounds: seq('FF'),
    openIncidents: [],
    ...cursor(null, future),
    ...P({ windowAfterClose: 'restart' }),
  });
  assert.deepEqual([brief(restart), warningsOf(restart)], ['open', ['cursor.closedRoundAt is in the future']]);
  // A worker 61 s behind the round clock.
  assert.equal(brief(decide({ at: 8_000_000 - 61_000 })), 'close');
});

test('F6: the flapping window counts rounds that are not blind; a history too short is visible', () => {
  const fxxf = [round(1000, 'FFF'), round(2000, 'xxx'), round(3000, 'xxx'), round(4000, 'FFF')];
  const full = decide({ rounds: fxxf, openIncidents: [] });
  assert.deepEqual(full.status === 'decided' && [brief(full), full.window], ['open', { counted: 2, needed: 3 }]);
  const cut = decide({ rounds: fxxf.slice(1), openIncidents: [] });
  assert.deepEqual(cut.status === 'decided' && [brief(cut), cut.window], ['flapping_not_tripped', { counted: 1, needed: 3 }]);
  const consecutive = decide({ rounds: fxxf, openIncidents: [], flap: flapParams({ window: 'consecutive' }) });
  assert.deepEqual(consecutive.status === 'decided' && consecutive.window, { counted: 2, needed: 2 });
});

test('F8: the verdict of a decided round is frozen - a result that arrives later rewrites nothing', () => {
  // Decided blind; a failure of the silent locations arrives after the decision and is stored with the round.
  const late = { ...round(1000, 'FFF'), verdict: 'blind' as const };
  assert.equal(brief(decide({ rounds: [late, round(2000, 'FFF')], openIncidents: [], ...cursor(1000) })), 'flapping_not_tripped');
  // Not frozen (null), the same results would count.
  assert.equal(brief(decide({ rounds: [round(1000, 'FFF'), round(2000, 'FFF')], openIncidents: [], ...cursor(1000) })), 'open');
  assert.equal(brief(decide({ rounds: [decidedRound(1000, '...', 'fail'), round(2000, 'FFF')], openIncidents: [] })), 'open');
  // A round that carries a verdict is decided: deciding it again is stale.
  assert.deepEqual(decide({ rounds: [decidedRound(8_000_000, '...', 'ok')] }), { status: 'stale', lastRoundAt: null });
});

// N11

test('N11: every number and enum is validated, a missing one is a typed error; NaN min_locations closes nothing', () => {
  const p = (over: Partial<Record<keyof RoundParams, unknown>>) => ({ params: { ...roundParams(), ...over } as RoundParams });
  const bad: [Partial<RoundInput>, string][] = [
    [{ at: NaN }, 'at'],
    [{ at: none as number }, 'at'],
    [cursor(none as null), 'cursor.lastRoundAt'],
    [cursor(NaN), 'cursor.lastRoundAt'],
    [{ cursor: { lastRoundAt: null, closedRoundAt: none as null } }, 'cursor.closedRoundAt'],
    [cursor(null, NaN), 'cursor.closedRoundAt'],
    [{ rounds: [] }, 'rounds'],
    [{ rounds: [round(NaN, '...')] }, 'rounds.at'],
    [{ rounds: [round(AT + MAX_CLOCK_SKEW_MS + 1, '...')] }, 'round.at'],
    [{ rounds: [round(8_000_000, '')] }, 'round.expected'],
    [{ check: check({ id: '' }) }, 'check.id'],
    [{ check: check({ envId: none as string }) }, 'check.envId'],
    [p({ unconfirmedCountsAs: none }), 'params.unconfirmedCountsAs'],
    [p({ windowAfterClose: none }), 'params.windowAfterClose'],
    [p({ recoveryForMaintenance: none }), 'params.recoveryForMaintenance'],
    [p({ ackOnResolve: none }), 'params.ackOnResolve'],
    [{ quorum: quorumParams({ minLocations: NaN }) }, 'quorum.minLocations'],
    [{ quorum: quorumParams({ minLocations: none as number }) }, 'quorum.minLocations'],
    [{ quorum: quorumParams({ agentWithClouds: none as 'confirms_alone' }) }, 'quorum.agentWithClouds'],
    [{ flap: flapParams({ n: NaN }) }, 'flap.n'],
    [{ flap: flapParams({ m: 1 }) }, 'flap.m'],
    [{ flap: flapParams({ window: none as 'lastM' }) }, 'flap.window'],
  ];
  for (const [over, field] of bad) assert.deepEqual(decide(over), { status: 'invalid', field }, field);
  assert.equal(brief(decide({ rounds: [round(AT + MAX_CLOCK_SKEW_MS, '...')] })), 'close');
  const many = (n: number) => Array.from({ length: n }, (_, i) => round(i, '...'));
  assert.equal(brief(decide({ rounds: many(MAX_ROUNDS) })), 'nothing_open');
  assert.deepEqual(decide({ rounds: many(MAX_ROUNDS + 1) }), { status: 'invalid', field: 'rounds' });
});

test('the instant 0 and negative instants are instants, null is "none"', () => {
  const rounds = [round(-1000, 'FFF'), round(0, 'FFF')];
  assert.equal(opens(rounds), 'open');
  assert.equal(opens(rounds, P({ windowAfterClose: 'restart' })), 'open');
  assert.equal(opens(rounds, cursor(-1)), 'open');
  assert.deepEqual(closedIds(decide({ rounds: [round(0, '...')], openIncidents: [incident({ openedRoundAt: null })] })), [
    'inc-1',
  ]);
  assert.deepEqual(decide({ rounds: [round(-Infinity, '...')] }), { status: 'invalid', field: 'rounds.at' });
});

test('an unfinished round below the cursor takes no place in the window', () => {
  const rounds = [round(1000, 'FFF'), round(2000, 'F??', 9e12), round(3000, 'FFF')];
  assert.equal(opens(rounds, { ...cursor(2000), flap: flapParams({ window: 'consecutive' }) }), 'open');
  assert.equal(MAX_ROUNDS, 1000);
});
