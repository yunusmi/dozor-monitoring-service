import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agent, cloud, quorumParams, round } from './fixtures.ts';
import {
  HEARTBEAT_SETTLE_MS,
  HEARTBEAT_SWEEP_MARGIN_MS,
  heartbeatRoundDeadline,
  judgeRound,
  MAX_HEARTBEAT_GRACE_MIN,
  MAX_LOCATIONS,
  MAX_ROUND_SPAN_MS,
} from './quorum.ts';
import type { QuorumParams, Round } from './quorum.ts';

const LATE = 10_000_000;
const judge = (spec: string, over: Partial<QuorumParams> = {}, now = LATE) =>
  judgeRound(round(1000, spec), now, quorumParams(over));
const verdict = (spec: string, over: Partial<QuorumParams> = {}): string => {
  const j = judge(spec, over);
  return j.status === 'judged' ? j.verdict : j.status;
};
const invalid = (r: Round, over: Partial<QuorumParams> = {}, ...now: number[]): string | null => {
  const j = judgeRound(r, now.length === 0 ? LATE : (now[0] as number), quorumParams(over));
  return j.status === 'invalid' ? j.field : null;
};

test('clouds: min_locations distinct locations confirm; the whole judgement', () => {
  assert.deepEqual(judge('FF.'), {
    status: 'judged',
    verdict: 'fail',
    required: 2,
    failing: 2,
    reporting: 3,
    missing: 0,
    misconfigured: false,
  });
  assert.deepEqual(judge('F..'), {
    status: 'judged',
    verdict: 'unconfirmed',
    required: 2,
    failing: 1,
    reporting: 3,
    missing: 0,
    misconfigured: false,
  });
  assert.equal(verdict('...'), 'ok');
  assert.equal(verdict('FF.', { minLocations: 3 }), 'unconfirmed');
  assert.equal(verdict('FFF', { minLocations: 3 }), 'fail');
  assert.equal(verdict('F..', { minLocations: 1 }), 'fail');
});

test('N7: a location that reports twice counts once; contradicting reports do not depend on their order', () => {
  const r: Round = {
    ...round(1000, '???'),
    results: [
      { location: 'l0', outcome: 'fail' },
      { location: 'l0', outcome: 'fail' },
      { location: 'l1', outcome: 'ok' },
      { location: 'l2', outcome: 'ok' },
    ],
  };
  const j = judgeRound(r, LATE, quorumParams());
  assert.deepEqual(j.status === 'judged' && [j.verdict, j.failing, j.reporting], ['unconfirmed', 1, 3]);
  const both = (a: 'ok' | 'fail' | 'no_data', b: 'ok' | 'fail' | 'no_data') => {
    const results = [
      { location: 'l0', outcome: a },
      { location: 'l0', outcome: b },
    ];
    const k = judgeRound({ ...round(1000, '?'), results }, LATE, quorumParams({ minLocations: 1 }));
    return k.status === 'judged' ? k.verdict : k.status;
  };
  assert.deepEqual(
    [both('ok', 'fail'), both('fail', 'ok'), both('ok', 'no_data'), both('no_data', 'ok')],
    ['fail', 'fail', 'ok', 'ok'],
  );
});

test('N7: a result of a location that is not expected is ignored', () => {
  const r: Round = {
    ...round(1000, 'F..'),
    results: [...round(1000, 'F..').results, { location: 'l9', outcome: 'fail' }],
  };
  const j = judgeRound(r, LATE, quorumParams());
  assert.deepEqual(j.status === 'judged' && [j.verdict, j.failing, j.reporting], ['unconfirmed', 1, 3]);
});

test('N5: a round is complete when everybody reported or at the deadline, exactly', () => {
  const r = round(1000, 'F.?', 2000);
  assert.deepEqual(judgeRound(r, 1999, quorumParams()), { status: 'pending', decideAt: 2000 });
  assert.equal(judgeRound(r, 2000, quorumParams()).status, 'judged');
  assert.equal(judgeRound(round(1000, 'F..', 2000), 1001, quorumParams()).status, 'judged');
  // Even two confirming failures wait: the round is judged once, by everybody who is expected.
  assert.equal(judgeRound(round(1000, 'FF?', 2000), 1999, quorumParams()).status, 'pending');
  // An explicit no_data is a report, and nobody waits for an offline agent.
  assert.equal(judgeRound(round(1000, 'F.x', 2000), 1001, quorumParams()).status, 'judged');
  assert.equal(judgeRound(round(1000, 'F..|o', 2000), 1001, quorumParams()).status, 'judged');
  assert.equal(judgeRound(round(1000, 'F..|?', 2000), 1001, quorumParams()).status, 'pending');
});

test('N5: blindness - nobody reported, fewer than the quorum reported, or the missing ones could have confirmed', () => {
  assert.equal(verdict('???'), 'blind');
  assert.equal(verdict('xxx'), 'blind');
  assert.equal(verdict('.xx'), 'blind'); // two missing could confirm
  assert.equal(verdict('Fx.'), 'blind'); // one failing and one missing could confirm
  assert.equal(verdict('..x'), 'ok'); // one missing cannot
  assert.equal(verdict('.x'), 'blind'); // one of two reported: fewer than the quorum, although one missing cannot confirm
  assert.equal(verdict('F.x', { minLocations: 3 }), 'blind');
  assert.equal(verdict('FFx'), 'fail'); // a confirmed failure needs nobody else
  assert.equal(verdict('F...x', { minLocations: 3 }), 'unconfirmed');
  const j = judge('Fx?');
  assert.deepEqual(j.status === 'judged' && [j.failing, j.reporting, j.missing], [1, 1, 2]);
});

test('an agent-only check is not subject to the quorum', () => {
  const j = judge('|F');
  assert.deepEqual(j.status === 'judged' && [j.verdict, j.required, j.misconfigured], ['fail', 1, false]);
  assert.equal(verdict('|.'), 'ok');
  assert.equal(verdict('|.F'), 'fail');
  assert.equal(verdict('|..', { agentWithClouds: 'never_confirms' }), 'ok');
  assert.equal(verdict('|F', { agentWithClouds: 'never_confirms' }), 'fail');
  assert.equal(verdict('|F', { agentWithClouds: 'counts_as_location' }), 'fail');
});

test('an offline agent never fails and never proves health', () => {
  assert.equal(verdict('|o'), 'blind');
  assert.equal(verdict('|x'), 'blind');
  assert.equal(verdict('|.o'), 'blind');
  assert.equal(verdict('FF.|o'), 'fail'); // confirmed cloud failures are kept
  for (const mode of ['confirms_alone', 'counts_as_location'] as const) {
    assert.equal(verdict('F..|o', { agentWithClouds: mode }), 'blind', mode);
  }
  assert.equal(verdict('F..|o', { agentWithClouds: 'never_confirms' }), 'unconfirmed');
  assert.equal(verdict('...|o', { agentWithClouds: 'counts_as_location' }), 'ok');
});

test('N7/Q-41: one failing agent while the clouds are OK is a parameter', () => {
  assert.equal(verdict('...|F', { agentWithClouds: 'confirms_alone' }), 'fail');
  assert.equal(verdict('...|F', { agentWithClouds: 'counts_as_location' }), 'unconfirmed');
  assert.equal(verdict('...|F', { agentWithClouds: 'never_confirms' }), 'unconfirmed');
  assert.equal(verdict('F..|F', { agentWithClouds: 'counts_as_location' }), 'fail');
  assert.equal(verdict('F..|F', { agentWithClouds: 'never_confirms' }), 'unconfirmed');
  assert.equal(verdict('FF.|.', { agentWithClouds: 'never_confirms' }), 'fail');
  assert.equal(verdict('...|.', { agentWithClouds: 'confirms_alone' }), 'ok');
  // Without any report of the agent the clouds cannot prove that it is healthy.
  assert.equal(verdict('...|x', { agentWithClouds: 'confirms_alone' }), 'blind');
  // The clouds are the quorum: two agents do not replace them when they may not confirm.
  assert.equal(verdict('xx.|..', { agentWithClouds: 'never_confirms' }), 'blind');
});

test('fewer locations than min_locations: reported, blocked or lowered by the parameter', () => {
  const lowered = { underProvisioned: 'use_available' } as const;
  assert.deepEqual(judge('F', lowered), {
    status: 'judged',
    verdict: 'fail',
    required: 1,
    failing: 1,
    reporting: 1,
    missing: 0,
    misconfigured: true,
  });
  const blocked = judge('F');
  assert.deepEqual(blocked.status === 'judged' && [blocked.verdict, blocked.required, blocked.misconfigured], ['blind', 2, true]);
  assert.equal(verdict('.'), 'ok');
  assert.equal(verdict('.', lowered), 'ok');
  assert.equal(verdict('x', lowered), 'blind');
  assert.equal(verdict('x'), 'blind');
  // A blocked quorum does not block an agent that may confirm alone.
  assert.equal(verdict('.|F'), 'fail');
  assert.equal(verdict('F|.'), 'blind');
  const enough = judge('FF');
  assert.equal(enough.status === 'judged' && enough.misconfigured, false);
  // Agents fill up the quorum only when they count as locations.
  assert.equal(verdict('F|F', { agentWithClouds: 'counts_as_location' }), 'fail');
  const short = judge('F|F', { agentWithClouds: 'never_confirms' });
  assert.equal(short.status === 'judged' && short.misconfigured, true);
});

test('N11: every number and every enum is validated, a missing one is a typed error', () => {
  const bad: unknown = undefined;
  const ok = round(1000, 'FFF');
  for (const minLocations of [0, -1, 1.5, NaN, Infinity, bad as number]) {
    assert.equal(invalid(ok, { minLocations }), 'quorum.minLocations', String(minLocations));
  }
  for (const v of [bad, 'other', null]) {
    assert.equal(invalid(ok, { underProvisioned: v as QuorumParams['underProvisioned'] }), 'quorum.underProvisioned');
    assert.equal(invalid(ok, { agentWithClouds: v as QuorumParams['agentWithClouds'] }), 'quorum.agentWithClouds');
    assert.equal(invalid(ok, { whenSilent: v as QuorumParams['whenSilent'] }), 'quorum.whenSilent');
  }
  for (const n of [NaN, Infinity, bad as number]) {
    assert.equal(invalid({ ...ok, at: n }), 'round.at');
    assert.equal(invalid({ ...ok, deadlineAt: n }), 'round.deadlineAt');
    assert.equal(invalid(ok, {}, n), 'at');
  }
  assert.equal(invalid({ ...ok, deadlineAt: 999 }), 'round.deadlineAt');
  assert.equal(invalid({ ...ok, deadlineAt: 1000 }), null);
  // F5: a deadline is bounded, so an undecided round cannot hold the newer ones for a year.
  assert.equal(invalid({ ...ok, deadlineAt: 1000 + MAX_ROUND_SPAN_MS }), null);
  assert.equal(invalid({ ...ok, deadlineAt: 1001 + MAX_ROUND_SPAN_MS }), 'round.deadlineAt');
  assert.equal(invalid({ ...ok, verdict: 'x' as 'ok' }), 'round.verdict');
  for (const v of ['fail', 'unconfirmed', 'ok', 'blind'] as const) assert.equal(invalid({ ...ok, verdict: v }), null, v);
  assert.equal(invalid({ ...ok, verdict: bad as null }), 'round.verdict');
  // A decided round is only read for its verdict; its locations are not checked again.
  assert.equal(invalid({ ...ok, expected: [], verdict: 'blind' }), null);
  const expected = (list: Round['expected']) => invalid({ ...ok, expected: list });
  assert.equal(expected([]), 'round.expected');
  assert.equal(expected([cloud('a'), agent('a')]), 'round.expected');
  assert.equal(expected([cloud('')]), 'round.expected');
  assert.equal(expected([{ ...cloud('a'), source: bad as 'cloud' }]), 'round.expected');
  assert.equal(expected([{ ...cloud('a'), offline: bad as boolean }]), 'round.expected');
  const many = (n: number) => Array.from({ length: n }, (_, i) => cloud(`l${i}`));
  assert.equal(expected(many(MAX_LOCATIONS)), null);
  assert.equal(expected(many(MAX_LOCATIONS + 1)), 'round.expected');
  const results = (list: Round['results']) => invalid({ ...ok, results: list });
  assert.equal(results([{ location: 'l0', outcome: bad as 'ok' }]), 'round.results');
  assert.equal(results([{ location: '', outcome: 'ok' }]), 'round.results');
  const flood = (n: number) => Array.from({ length: n }, () => ({ location: 'l0', outcome: 'ok' as const }));
  // F5: any number of results is read in one pass; a flood of duplicates changes nothing.
  assert.equal(results(flood(100_000)), null);
});

test('the counts include clouds and agents; the limits are what they say', () => {
  const j = judge('F.x|Fx', { agentWithClouds: 'counts_as_location' });
  assert.deepEqual(j.status === 'judged' && [j.failing, j.reporting, j.missing], [2, 3, 2]);
  assert.equal(verdict('...|F', { agentWithClouds: 'never_confirms' }), 'unconfirmed');
  assert.deepEqual([MAX_LOCATIONS, MAX_ROUND_SPAN_MS], [64, 1440 * 60_000 + 10 * 60_000]);
});

test('B2: a heartbeat round with the longest grace (1440 min) is a sound round that waits for its deadline', () => {
  const fire = 1_000_000;
  const grace = 1440 * 60_000;
  const hb = round(fire, '|?', fire + grace);
  assert.equal(invalid(hb), null);
  assert.deepEqual(judgeRound(hb, fire + grace - 1, quorumParams()), { status: 'pending', decideAt: fire + grace });
  const late = judgeRound(hb, fire + grace, quorumParams());
  assert.equal(late.status === 'judged' && late.verdict, 'blind');
  // A ping before the deadline settles it at once.
  const pinged = judgeRound(round(fire, '|.', fire + grace), fire + 60_000, quorumParams());
  assert.equal(pinged.status === 'judged' && pinged.verdict, 'ok');
  // The skew on top is accepted, anything more is broken.
  assert.equal(invalid(round(fire, '|?', fire + grace + 10 * 60_000)), null);
  assert.equal(invalid(round(fire, '|?', fire + grace + 10 * 60_000 + 1)), 'round.deadlineAt');
});

test('T-191: a heartbeat round waits for grace + settle + sweep margin, so the missed result of the sweep is judged, not silence', () => {
  const fire = 1_000_000;
  assert.deepEqual([HEARTBEAT_SETTLE_MS, HEARTBEAT_SWEEP_MARGIN_MS, MAX_HEARTBEAT_GRACE_MIN], [5_000, 60_000, 1440]);
  // F + grace + 65 s, exactly, for every grace of the contract (0..1440 min).
  for (const graceMin of [0, 1, 15, 1439, 1440]) {
    const deadline = heartbeatRoundDeadline(fire, graceMin);
    assert.equal(deadline, fire + graceMin * 60_000 + 65_000, `grace ${graceMin}`);
    assert.ok(deadline !== null && deadline - fire <= MAX_ROUND_SPAN_MS, `grace ${graceMin} fits the round span`);
    assert.equal(invalid(round(fire, '|?', deadline ?? Number.NaN)), null, `grace ${graceMin} makes a valid round`);
  }
  // The longest grace still leaves room within the span (the clock skew is the rest).
  assert.ok((heartbeatRoundDeadline(fire, 1440) ?? Infinity) < fire + MAX_ROUND_SPAN_MS);

  const graceMin = 15;
  const graceMs = graceMin * 60_000;
  const deadline = heartbeatRoundDeadline(fire, graceMin) ?? Number.NaN;
  // The sweep writes the missed result of F at about F + grace + SETTLE_MS + a few seconds: the round still waits then...
  const sweptAt = fire + graceMs + HEARTBEAT_SETTLE_MS + 5_000;
  assert.deepEqual(judgeRound(round(fire, '|?', deadline), fire + graceMs, quorumParams()), { status: 'pending', decideAt: deadline });
  assert.deepEqual(judgeRound(round(fire, '|?', deadline), sweptAt, quorumParams()), { status: 'pending', decideAt: deadline });
  assert.deepEqual(judgeRound(round(fire, '|?', deadline), deadline - 1, quorumParams()), { status: 'pending', decideAt: deadline });
  // ...and judges the missed fire as a failure once it is there, not as blind.
  const missed = judgeRound(round(fire, '|F', deadline), sweptAt, quorumParams());
  assert.equal(missed.status === 'judged' && missed.verdict, 'fail');
  // Silence until the deadline, exactly, is blind (the sweep never wrote).
  const silent = judgeRound(round(fire, '|?', deadline), deadline, quorumParams());
  assert.equal(silent.status === 'judged' && silent.verdict, 'blind');
});

test('T-191: a heartbeat deadline is refused (null) for a broken fire instant or a grace outside the contract', () => {
  for (const [fireAt, graceMin] of [
    [Number.NaN, 15],
    [Infinity, 15],
    [-Infinity, 15],
    [1_000, Number.NaN],
    [1_000, Infinity],
    [1_000, -1],
    [1_000, -0.001],
    [1_000, 1440.001],
    [1_000, 1441],
  ] as const) {
    assert.equal(heartbeatRoundDeadline(fireAt, graceMin), null, `${fireAt} / ${graceMin}`);
  }
  // Untyped input from a stored config does not slip through either.
  assert.equal(heartbeatRoundDeadline(1_000, '15' as unknown as number), null);
  assert.equal(heartbeatRoundDeadline(null as unknown as number, 15), null);
});

test('Q-55: what a silent location says is a parameter; nobody reporting is blind under every reading', () => {
  const v = (spec: string, whenSilent: QuorumParams['whenSilent'], over: Partial<QuorumParams> = {}) =>
    verdict(spec, { whenSilent, ...over });
  const strict = 'too_few_or_could_confirm';
  // Fewer reported than the quorum, the silent ones could not confirm (2 of 2).
  assert.deepEqual([v('.x', strict), v('.x', 'could_confirm'), v('.x', 'not_counted')], ['blind', 'ok', 'ok']);
  // The silent one could confirm.
  assert.deepEqual([v('F.x', strict), v('F.x', 'could_confirm'), v('F.x', 'not_counted')], ['blind', 'blind', 'unconfirmed']);
  assert.deepEqual([v('.xx', strict), v('.xx', 'could_confirm'), v('.xx', 'not_counted')], ['blind', 'blind', 'ok']);
  // Nobody reported.
  for (const w of [strict, 'could_confirm', 'not_counted'] as const) {
    assert.equal(v('xxx', w), 'blind', w);
    assert.equal(v('|o', w), 'blind', w);
    assert.equal(v('FFx', w), 'fail', w);
    assert.equal(v('..x', w), 'ok', w);
    // A blocked quorum with a failing location says nothing.
    assert.equal(v('F', w), 'blind', w);
  }
  // An agent-only check with one of two agents offline.
  assert.deepEqual([v('|.o', strict), v('|.o', 'could_confirm'), v('|.o', 'not_counted')], ['blind', 'blind', 'ok']);
});
