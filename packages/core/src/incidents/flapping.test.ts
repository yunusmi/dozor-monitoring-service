import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateFlapping, outcomeInWindow } from './flapping.ts';
import type { RunOutcome } from './quorum.ts';

const p = (window: 'lastM' | 'consecutive') => ({ n: 2, m: 3, window }) as const;
const run = (s: string): RunOutcome[] => [...s].map((c) => (c === 'F' ? 'fail' : c === '.' ? 'ok' : 'no_data'));

test('2 of 3: non-consecutive failures trip in lastM but not in consecutive (Q-04)', () => {
  assert.deepEqual(evaluateFlapping(run('F.F'), p('lastM')), { status: 'tripped', failures: 2, considered: 3 });
  assert.deepEqual(evaluateFlapping(run('F.F'), p('consecutive')), { status: 'not_tripped', failures: 1, considered: 2 });
});

test('two failures in a row trip in both modes', () => {
  assert.equal(evaluateFlapping(run('.FF'), p('lastM')).status, 'tripped');
  assert.equal(evaluateFlapping(run('.FF'), p('consecutive')).status, 'tripped');
});

test('only the last M results count in lastM', () => {
  assert.deepEqual(evaluateFlapping(run('FF...'), p('lastM')), { status: 'not_tripped', failures: 0, considered: 3 });
  assert.deepEqual(evaluateFlapping(run('F..F'), p('lastM')), { status: 'not_tripped', failures: 1, considered: 3 });
});

test('fewer results than N never trip', () => {
  assert.equal(evaluateFlapping(run('F'), p('lastM')).status, 'not_tripped');
  assert.equal(evaluateFlapping(run('F'), p('consecutive')).status, 'not_tripped');
  assert.equal(evaluateFlapping([], p('lastM')).status, 'not_tripped');
});

test('no_data is neither failure nor success and does not take a window slot', () => {
  assert.equal(evaluateFlapping(run('FxxF'), p('consecutive')).status, 'tripped');
  assert.equal(evaluateFlapping(run('xxx'), p('lastM')).status, 'not_tripped');
  assert.equal(evaluateFlapping(run('Fx.'), p('lastM')).status, 'not_tripped');
  assert.deepEqual(evaluateFlapping(run('.xFxF'), p('lastM')), { status: 'tripped', failures: 2, considered: 3 });
});

test('a success breaks the consecutive run', () => {
  assert.equal(evaluateFlapping(run('FF.'), p('consecutive')).status, 'not_tripped');
});

test('Q-41: what an unconfirmed failure is in the window is a parameter; a blind round takes no place', () => {
  assert.deepEqual(
    (['ok', 'skip', 'fail'] as const).map((u) => outcomeInWindow('unconfirmed', u)),
    ['ok', 'no_data', 'fail'],
  );
  for (const u of ['ok', 'skip', 'fail'] as const) {
    assert.deepEqual(
      (['fail', 'ok', 'blind'] as const).map((v) => outcomeInWindow(v, u)),
      ['fail', 'ok', 'no_data'],
    );
  }
});

test('invalid parameters are reported, not guessed', () => {
  const none: unknown = undefined;
  for (const [n, m] of [
    [0, 3],
    [4, 3],
    [1.5, 3],
    [NaN, 3],
    [2, NaN],
    [2, Infinity],
    [2, none as number],
  ] as const) {
    assert.deepEqual(evaluateFlapping(run('FFF'), { n, m, window: 'lastM' }), { status: 'invalid_params' });
  }
  for (const window of ['bogus', none]) {
    assert.deepEqual(evaluateFlapping(run('FFF'), { n: 2, m: 3, window: window as 'lastM' }), { status: 'invalid_params' });
  }
});
