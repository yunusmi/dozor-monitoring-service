// What a started run covers: every combination of the Q-35 parameters, with literal expectations (the table in heartbeat.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateHeartbeat, parseCron } from './index.ts';
import type { HeartbeatEvaluation, HeartbeatEvents, StartedRunRules } from './index.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (h: number, mi = 0, s = 0): number => Date.UTC(2026, 11, 1, h, mi, s);
const hhmmss = (t: number): string => new Date(t).toISOString().slice(11, 19);
const hourly = (() => {
  const p = parseCron('0 * * * *');
  assert.ok(p.ok);
  return p.schedule;
})();

type Kind = 'ping' | 'start' | 'finish' | 'fail';
type Log = readonly (readonly [Kind, number])[];
const SINCE = at(11, 30);
const DAY_END = at(23, 59, 59);

// The contract of HeartbeatEvents, computed from a log of events the way a caller would.
function eventsOf(log: Log, nowMs: number): HeartbeatEvents {
  const past = log.filter(([, t]) => t <= nowMs && t >= SINCE);
  const last = (kind: Kind): number | null => past.filter(([k]) => k === kind).reduce<number | null>((m, [, t]) => Math.max(m ?? t, t), null);
  const lastEnd = Math.max(-1, ...past.filter(([k]) => k !== 'start').map(([, t]) => t));
  const open = past.filter(([k, t]) => k === 'start' && t > lastEnd).map(([, t]) => t);
  return {
    ping: last('ping'),
    start: last('start'),
    finish: last('finish'),
    fail: last('fail'),
    firstStart: open.length === 0 ? null : Math.min(...open),
  };
}

const evaluate = (log: Log, nowMs: number, startedRun: StartedRunRules): HeartbeatEvaluation =>
  evaluateHeartbeat({
    schedule: hourly,
    timeZone: 'UTC',
    graceMin: 15,
    nowMs,
    events: eventsOf(log, nowMs),
    sinceMs: SINCE,
    startedRun,
    dst: { overlap: 'first', gap: 'shift' },
  });

// The moment the state becomes `missed` for the first time (the last second that is not), or 'never' until the end of the day.
function missedAfter(log: Log, rules: StartedRunRules, from = SINCE): string {
  for (let t = from; t <= DAY_END; t += 1000) {
    const r = evaluate(log, t, rules);
    if (r.state !== 'missed') {
      // jump to the announced deadline or the next event, whichever comes first
      const ahead = [r.deadlineMs ?? DAY_END, DAY_END, ...log.map(([, e]) => e)].filter((e) => e >= t);
      if (ahead.length > 0) t = Math.max(t, Math.min(...ahead) - 1000);
      continue;
    }
    assert.equal(r.deadlineMs, t - 1000, 'the deadline is the last moment that is not missed');
    return hhmmss(t - 1000);
  }
  return 'never';
}

const M = (minutes: number | null): number | null => (minutes === null ? null : minutes * MIN);
const starts = (fromH: number, toH: number): Log => Array.from({ length: toH - fromH + 1 }, (_, i) => ['start', at(fromH + i, 0, 1)] as const);
const oneStart = starts(12, 12);
const everyCycle = starts(12, 23);
const diedLater = starts(12, 14); // three cycles, then silence

// maxRunMs in minutes: shorter than the grace, between grace and period, the period, longer than period + grace
const table: [StartedRunRules['startCovers'], number | null, string, string, string][] = [
  // startCovers, maxRun, one /start, /start in every cycle, three /start
  ['nothing', null, '12:15:00', '12:15:00', '12:15:00'],
  ['nothing', 10, '12:10:01', '12:10:01', '12:10:01'],
  ['nothing', 40, '12:15:00', '12:15:00', '12:15:00'],
  ['nothing', 60, '12:15:00', '12:15:00', '12:15:00'],
  ['nothing', 180, '12:15:00', '12:15:00', '12:15:00'],
  ['own_fires', null, '13:15:00', 'never', '15:15:00'],
  ['own_fires', 10, '12:10:01', '12:10:01', '12:10:01'],
  ['own_fires', 40, '12:40:01', '12:40:01', '12:40:01'],
  ['own_fires', 60, '13:00:01', '13:00:01', '13:00:01'],
  ['own_fires', 180, '13:15:00', '15:00:01', '15:00:01'],
  ['own_fires', 300, '13:15:00', '17:00:01', '15:15:00'],
  ['whole_run', null, 'never', 'never', 'never'],
  ['whole_run', 10, '12:10:01', '12:10:01', '12:10:01'],
  ['whole_run', 40, '12:40:01', '12:40:01', '12:40:01'],
  ['whole_run', 60, '13:00:01', '13:00:01', '13:00:01'],
  ['whole_run', 180, '15:00:01', '15:00:01', '15:00:01'],
  ['whole_run', 300, '17:00:01', '17:00:01', '17:00:01'],
];

for (const [startCovers, maxRun, one, every, three] of table) {
  for (const startClearsFail of [false, true]) {
    test(`a run without /finish: startCovers ${startCovers}, maxRun ${maxRun ?? 'unlimited'} min, startClearsFail ${startClearsFail}`, () => {
      const rules: StartedRunRules = { startCovers, maxRunMs: M(maxRun), startClearsFail };
      assert.equal(missedAfter(oneStart, rules), one, 'one /start');
      assert.equal(missedAfter(everyCycle, rules), every, '/start in every cycle');
      assert.equal(missedAfter(diedLater, rules), three, 'three /start, then silence');
      // a success earlier in the day and an earlier finished run change nothing
      const history: Log = [['ping', at(11, 40)], ['start', at(11, 41)], ['finish', at(11, 55)]];
      assert.equal(missedAfter([...history, ...oneStart], rules, at(11, 55)), one, 'after a finished run');
      assert.equal(missedAfter([...history, ...everyCycle], rules, at(11, 55)), every, 'every cycle after a finished run');
      // after a /fail: false keeps `failed` for good, true opens a new run at the /start
      const afterFail: Log = [['fail', at(11, 50)], ...everyCycle];
      for (const t of [at(11, 50), at(12, 0)]) assert.equal(evaluate(afterFail, t, rules).state, 'failed');
      if (startClearsFail) {
        assert.equal(evaluate(afterFail, at(12, 0, 1), rules).state, 'running');
        assert.equal(missedAfter(afterFail, rules), every, 'after a /fail');
      } else {
        for (let h = 12; h <= 23; h++) assert.equal(evaluate(afterFail, at(h, 30), rules).state, 'failed');
        assert.equal(missedAfter(afterFail, rules), 'never');
      }
    });

    test(`a healthy run: startCovers ${startCovers}, maxRun ${maxRun ?? 'unlimited'} min, startClearsFail ${startClearsFail}`, () => {
      const rules: StartedRunRules = { startCovers, maxRunMs: M(maxRun), startClearsFail };
      const cycles: Log = Array.from({ length: 12 }, (_, i) => [['start', at(12 + i, 0, 1)], ['finish', at(12 + i, 9)]] as const).flat();
      assert.equal(missedAfter(cycles, rules), 'never');
      assert.equal(evaluate(cycles, at(14), rules).state, 'late');
      assert.equal(evaluate(cycles, at(14, 5), rules).state, 'running');
      assert.equal(evaluate(cycles, at(14, 9), rules).state, 'ok');
      // a job that has never started is missed whatever the rules are
      assert.equal(missedAfter([], rules), '12:15:00');
      // the end of a run ends what it covers: the next fire is due again
      assert.equal(missedAfter([['start', at(12, 0, 1)], ['finish', at(12, 5)]], rules), '13:15:00');
      assert.equal(missedAfter([['start', at(12, 0, 1)], ['ping', at(12, 5)]], rules), '13:15:00');
    });
  }
}

const N1_RULES = [60, 61, 180, 300].flatMap((m) =>
  (['own_fires', 'whole_run'] as const).map((startCovers) => ({ startCovers, maxRunMs: m * MIN, startClearsFail: false })),
);

test('N-1: /start in every cycle and never /finish alerts at the first /start + maxRunMs, also with maxRunMs >= period', () => {
  for (const rules of N1_RULES) {
    assert.equal(missedAfter(everyCycle, rules), hhmmss(at(12, 0, 1) + rules.maxRunMs), JSON.stringify(rules));
    // and it stays missed through every following /start, until a success
    const alert = at(12, 0, 1) + rules.maxRunMs + 1;
    for (let t = alert; t < DAY_END; t += 17 * MIN) assert.equal(evaluate(everyCycle, t, rules).state, 'missed', hhmmss(t));
    const recovered: Log = [...everyCycle, ['finish', at(20, 5)]];
    assert.equal(evaluate(recovered, at(20, 5) - 1, rules).state, 'missed');
    assert.equal(evaluate(recovered, at(20, 5), rules).state, 'ok');
  }
});

test('N-1: the clock of a run restarts after a success and after a /fail, not before', () => {
  const rules: StartedRunRules = { startCovers: 'own_fires', maxRunMs: 2 * HOUR, startClearsFail: true };
  for (const end of ['finish', 'ping', 'fail'] as const) {
    const log: Log = [...everyCycle, [end, at(13, 30)]];
    assert.equal(missedAfter(log, rules), '16:00:01', end); // first /start after 13:30 is 14:00:01
  }
});

test('N-2: an hourly job with maxRunMs 3 h started at 12:00:01: explicit for every startCovers', () => {
  const run = (startCovers: StartedRunRules['startCovers']): StartedRunRules => ({ startCovers, maxRunMs: 3 * HOUR, startClearsFail: false });
  const stateAt = (c: StartedRunRules['startCovers'], t: number): string => evaluate(oneStart, t, run(c)).state;
  assert.equal(stateAt('whole_run', at(13, 16)), 'running');
  assert.equal(stateAt('whole_run', at(15, 0, 1)), 'running');
  assert.equal(stateAt('whole_run', at(15, 0, 1) + 1), 'missed');
  assert.equal(stateAt('whole_run', at(23, 0)), 'missed');
  assert.equal(stateAt('own_fires', at(13, 15)), 'running');
  assert.equal(stateAt('own_fires', at(13, 15) + 1), 'missed');
  assert.equal(stateAt('nothing', at(12, 15)), 'running');
  assert.equal(stateAt('nothing', at(12, 15) + 1), 'missed');
  // a run that finishes inside the limit covers the fires it ran over
  const long: Log = [['start', at(12, 0, 1)], ['finish', at(14, 50)]];
  assert.equal(missedAfter(long, run('whole_run')), '15:15:00');
  assert.equal(evaluate(long, at(14, 55), run('whole_run')).state, 'ok');
});

test('the due fire and the deadline of an open run', () => {
  const due = (startCovers: StartedRunRules['startCovers'], maxRunMs: number | null): [string | null, string | null] => {
    const r = evaluate(oneStart, at(12, 1), { startCovers, maxRunMs, startClearsFail: false });
    assert.equal(r.lastFireMs, at(12));
    assert.equal(r.nextFireMs, at(13));
    return [r.dueFireMs === null ? null : hhmmss(r.dueFireMs), r.deadlineMs === null ? null : hhmmss(r.deadlineMs)];
  };
  assert.deepEqual(due('nothing', null), ['12:00:00', '12:15:00']);
  assert.deepEqual(due('nothing', 5 * MIN), ['12:00:00', '12:05:01']);
  assert.deepEqual(due('own_fires', null), ['13:00:00', '13:15:00']);
  assert.deepEqual(due('own_fires', 3 * HOUR), ['13:00:00', '13:15:00']);
  assert.deepEqual(due('own_fires', HOUR), ['13:00:00', '13:00:01']);
  assert.deepEqual(due('whole_run', null), [null, null]);
  assert.deepEqual(due('whole_run', 3 * HOUR), ['16:00:00', '15:00:01']);
  // a later /start of the same run moves the due fire of own_fires, not the one of whole_run
  const second = (startCovers: StartedRunRules['startCovers']): HeartbeatEvaluation =>
    evaluate(diedLater, at(14, 30), { startCovers, maxRunMs: 3 * HOUR, startClearsFail: false });
  assert.equal(second('nothing').dueFireMs, at(12));
  assert.equal(second('own_fires').dueFireMs, at(15));
  assert.equal(second('whole_run').dueFireMs, at(16));
  assert.equal(second('whole_run').deadlineMs, at(15, 0, 1));
});

test('a manual /start between two fires starts the clock of maxRunMs as well', () => {
  const log: Log = [['ping', at(12, 1)], ['start', at(12, 20)]];
  for (const startCovers of ['nothing', 'own_fires', 'whole_run'] as const) {
    assert.equal(missedAfter(log, { startCovers, maxRunMs: 10 * MIN, startClearsFail: false }), '12:30:00');
  }
});

test('a /start that comes after the deadline: running again only when a /start satisfies a fire', () => {
  const log: Log = [['start', at(12, 30)]];
  const stateAt = (startCovers: StartedRunRules['startCovers'], t: number): string =>
    evaluate(log, t, { startCovers, maxRunMs: null, startClearsFail: false }).state;
  for (const c of ['nothing', 'own_fires', 'whole_run'] as const) assert.equal(stateAt(c, at(12, 29)), 'missed');
  assert.equal(stateAt('nothing', at(12, 30)), 'missed');
  assert.equal(stateAt('own_fires', at(12, 30)), 'running');
  assert.equal(stateAt('whole_run', at(12, 30)), 'running');
});

test('a failure that a /start does not clear: the run covers nothing, the due fire is the first one without a success', () => {
  const log: Log = [['fail', at(12, 5)], ['start', at(12, 10)]];
  for (const startCovers of ['nothing', 'own_fires', 'whole_run'] as const) {
    const r = evaluate(log, at(12, 11), { startCovers, maxRunMs: MIN, startClearsFail: false });
    assert.equal(r.state, 'failed');
    assert.equal(r.dueFireMs, at(12));
    assert.equal(r.deadlineMs, at(12, 15));
  }
});
