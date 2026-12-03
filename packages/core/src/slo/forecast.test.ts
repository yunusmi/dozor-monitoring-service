import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetMsFor, burnRate, forecastExhaustion, MAX_BUCKETS, SloError } from './index.ts';
import type { DowntimeBucket, Forecast } from './index.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 1, 12);
const BUDGET = 216 * MIN; // 99.5% over 30 days
const WINDOW = 30 * DAY;

type Input = Parameters<typeof forecastExhaustion>[0];

/** Consecutive buckets that end at `now`, from [length, down, observed = length]. */
function build(now: number, parts: readonly (readonly [number, number, number?])[]): DowntimeBucket[] {
  let t = now - parts.reduce((a, p) => a + p[0], 0);
  return parts.map(([len, downMs, observedMs]) => {
    const b = { startMs: t, endMs: t + len, downMs, observedMs: observedMs ?? len };
    t += len;
    return b;
  });
}

const run = (parts: readonly (readonly [number, number, number?])[], over: Partial<Input> = {}): Forecast =>
  forecastExhaustion({ budgetMs: BUDGET, windowMs: WINDOW, rate: 1, nowMs: NOW, horizonMs: WINDOW, buckets: build(NOW, parts), ...over });

/** Ms from now to the end of the budget; null when it never ends. */
function inMs(f: Forecast): number | null {
  if (f.status === 'at') return f.atMs - NOW;
  if (f.status === 'will_not_exhaust') return null;
  return assert.fail(`unexpected ${f.status}`);
}

// 99% of the budget spent by a 4 hour outage that ended 3 days ago
const outage = [[27 * DAY - 4 * HOUR, 0], [4 * HOUR, 0.99 * BUDGET], [3 * DAY, 0]] as const;
const clean = [[WINDOW, 0]] as const;

test('an outage 3 days ago with 99% used and rate 0.9 exhausts in 8 hours', () => {
  assert.deepEqual(run(outage, { rate: 0.9 }), { status: 'at', atMs: NOW + 8 * HOUR, coverageShare: 1 });
  assert.equal(inMs(run(outage, { rate: 1 })), 0.01 * WINDOW);
  // just above 1 the answer is close to the one just below it
  assert.equal(inMs(run(outage, { rate: 1.01 })), Math.ceil((0.01 * WINDOW) / 1.01));
});

test('the forecast is continuous and monotone around rate 1', () => {
  let before: number | null = null;
  for (let k = 900; k <= 1100; k++) {
    const t = inMs(run(outage, { rate: k / 1000 }));
    if (t === null) return assert.fail(`rate ${k / 1000} must exhaust`);
    if (before !== null) assert.ok(t < before && before - t < 10 * MIN, `step at ${k / 1000}: ${before} -> ${t}`);
    before = t;
  }
});

test('old downtime that leaves the window gives budget back', () => {
  // half of the budget in the first minute of the window (it leaves at once), the rest of the window is clean
  const leaving = [[MIN, MIN], [WINDOW - MIN, 0]] as const;
  // at rate 2 the new downtime reaches the budget after half a window, as if nothing had been spent
  assert.equal(inMs(run(leaving, { rate: 2 })), WINDOW / 2);
  assert.equal(inMs(run(leaving, { rate: 0.99 })), null);
  // the same amount in the last minute stays inside all the time and shortens the way
  const staying = [[WINDOW - MIN, 0], [MIN, MIN]] as const;
  assert.equal(inMs(run(staying, { rate: 2 })), ((BUDGET - MIN) * WINDOW) / (2 * BUDGET));
});

test('first crossing counts even if the budget recovers afterwards', () => {
  // a spike of 5 hours begins to leave 10 days minus an hour from now; at rate 0.5 the peak is right before that
  const at = (used: number): Forecast => run([[10 * DAY - HOUR, 0], [5 * HOUR, used], [20 * DAY - 4 * HOUR, 0]], { rate: 0.5 });
  // new downtime up to that moment: 0.5 * budget * (10 d - 1 h) / 30 d = 35.85 min
  const edge = BUDGET - 35.85 * MIN;
  assert.equal(inMs(at(edge)), 10 * DAY - HOUR); // touches the budget exactly at the peak
  assert.equal(inMs(at(edge - 1)), null);
  assert.ok((inMs(at(edge + MIN)) ?? Infinity) < 10 * DAY - HOUR);
});

test('rate 1 with a clean past: exactly one window, below 1 never, 0 never', () => {
  assert.equal(inMs(run(clean, { rate: 1 })), WINDOW);
  assert.equal(inMs(run(clean, { rate: 1, horizonMs: WINDOW - 1 })), null);
  assert.equal(inMs(run(clean, { rate: 1 - 1e-9, horizonMs: 100 * WINDOW })), null);
  assert.equal(inMs(run(clean, { rate: 0 })), null);
  assert.equal(inMs(run(clean, { rate: 2 })), WINDOW / 2);
  assert.equal(inMs(run(clean, { rate: 3 })), WINDOW / 3);
  assert.equal(inMs(run(outage, { rate: 0 })), null);
});

test('the rate is taken with 12 decimals, rounded to the nearest', () => {
  const never = (rate: number): number | null => inMs(run(clean, { rate }));
  assert.equal(never(1 - 4e-13), WINDOW); // is 1
  assert.equal(never(1 - 6e-13), null); // is below 1
  // every rate with 3 decimals gives the exact instant, rounded up to a whole ms
  for (let k = 1000; k <= 200_000; k += 17) assert.equal(never(k / 1000), Math.ceil((WINDOW * 1000) / k), `rate ${k / 1000}`);
});

test('the horizon is required, inclusive and does not change an earlier answer', () => {
  assert.equal(inMs(run(outage, { rate: 0.9, horizonMs: 8 * HOUR })), 8 * HOUR);
  assert.equal(inMs(run(outage, { rate: 0.9, horizonMs: 8 * HOUR - 1 })), null);
  assert.equal(inMs(run(outage, { rate: 0.9, horizonMs: 1000 * DAY })), 8 * HOUR);
  assert.throws(() => run(outage, JSON.parse('{"horizonMs":null}') as never), SloError);
  assert.throws(() => run(outage, { horizonMs: undefined as never }), SloError);
});

test('exhausted now: exactly the budget and above, also when the rate is 0', () => {
  const spent = (downMs: number): Forecast => run([[WINDOW - DAY, 0], [DAY, downMs]], { rate: 0 });
  assert.deepEqual(spent(BUDGET), { status: 'exhausted', atMs: NOW, coverageShare: 1 });
  assert.deepEqual(spent(BUDGET + 1), { status: 'exhausted', atMs: NOW, coverageShare: 1 });
  assert.equal(spent(BUDGET - 0.001).status, 'will_not_exhaust');
  assert.equal(spent(BUDGET - 0.0004).status, 'exhausted'); // downtime is exact to a microsecond
  assert.equal(spent(BUDGET - 0.0004997).status, 'exhausted');
  assert.equal(spent(BUDGET - 0.0006).status, 'will_not_exhaust');
});

test('no data in buckets is explicit', () => {
  assert.deepEqual(run([[WINDOW, 0, 0]], { rate: 5 }), { status: 'no_data' });
  assert.deepEqual(run([[10 * DAY, 0, 0], [20 * DAY, 0, 0]], { rate: 5 }), { status: 'no_data' });
  // a third of the window without data: an answer, with the coverage said
  const f = run([[10 * DAY, 0, 0], [20 * DAY, 0]], { rate: 2 });
  assert.equal(inMs(f), WINDOW / 2);
  close(f, 2 / 3);
  close(run([[10 * DAY, 0, 0], [20 * DAY, 0]], { rate: 0 }), 2 / 3);
  close(run([[10 * DAY, 0, 0], [20 * DAY, BUDGET]], { rate: 0 }), 2 / 3);
  close(run([[WINDOW, 0, 1]], { rate: 0 }), 1 / WINDOW);
  // a hole in the buckets is not "no data": it is an error
  assert.throws(() => run([[20 * DAY, 0]]), SloError);
});

function close(f: Forecast, coverage: number): void {
  if (f.status === 'no_data') return assert.fail('expected a coverage');
  assert.ok(Math.abs(f.coverageShare - coverage) < 1e-12, `${f.coverageShare} vs ${coverage}`);
}

test('a computed rate of a total outage is accepted for every target, a higher one is an error', () => {
  for (let t = 0; t < 100_000; t += 7) {
    const r = burnRate(t, 1, 1);
    if (r.status !== 'ok') return assert.fail('rate expected');
    const budgetMs = budgetMsFor(t, 30);
    const f = forecastExhaustion({ budgetMs, windowMs: WINDOW, rate: r.rate, nowMs: NOW, horizonMs: WINDOW, buckets: build(NOW, clean) });
    // a total outage spends the budget in the time of the budget
    assert.ok(Math.abs((inMs(f) ?? Infinity) - budgetMs) <= 1, `target ${t}: ${String(inMs(f))} vs ${budgetMs}`);
  }
  assert.throws(() => run(clean, { rate: 200.001 }), SloError);
  assert.equal(inMs(run(clean, { rate: 200 })), BUDGET);
});

// ---------------------------------------------------------------- brute force

function rng(seed: number): (n: number) => number {
  let s = seed;
  return (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return Math.floor((s / 2 ** 32) * n);
  };
}

/** Walks the window ms by ms. All amounts are integers of 1 / (20 * 8 * window) ms. rate = rate8 / 8. */
function bruteForce(budget: number, window: number, rate8: number, horizon: number, parts: readonly (readonly [number, number])[]): number | null | 'now' {
  const perMs: number[] = [];
  for (const [len, down] of parts) for (let i = 0; i < len; i++) perMs.push((down * 20) / len);
  const limit = budget * 20 * 8 * window;
  let inside = perMs.reduce((a, b) => a + b, 0) * 8 * window;
  if (inside >= limit) return 'now';
  for (let x = 1; x <= horizon; x++) {
    // one more ms of burning at the near end, one ms leaves at the far end (old first, later the burnt ones)
    inside += rate8 * budget * 20;
    inside -= x <= window ? (perMs[x - 1] ?? 0) * 8 * window : rate8 * budget * 20;
    if (inside >= limit) return x;
  }
  return null;
}

test('the forecast equals a ms by ms simulation', () => {
  const rnd = rng(20261201);
  const lengths = [1, 2, 4, 5, 10, 20];
  const seen = { now: 0, at: 0, below1: 0, at1: 0, never: 0, byHorizon: 0 };
  for (let n = 0; n < 6000; n++) {
    const parts: [number, number][] = [];
    let window = 0;
    const count = 1 + rnd(12);
    for (let i = 0; i < count; i++) {
      const len = lengths[rnd(lengths.length)] ?? 1;
      parts.push([len, rnd(3) === 0 ? rnd(len + 1) : 0]);
      window += len;
    }
    const down = parts.reduce((a, p) => a + p[1], 0);
    const budget = Math.min(window, Math.max(1, down + rnd(8) - 1));
    const maxRate8 = Math.floor((8 * window) / budget);
    const rate8 = rnd(3) === 0 ? Math.min(maxRate8, 6 + rnd(5)) : rnd(Math.min(maxRate8, 40) + 1);
    const horizon = rnd(4) === 0 ? 1 + rnd(window) : 2 * window + 3;
    const expected = bruteForce(budget, window, rate8, horizon, parts);
    const f = forecastExhaustion({
      budgetMs: budget, windowMs: window, rate: rate8 / 8, nowMs: NOW, horizonMs: horizon, buckets: build(NOW, parts),
    });
    const got = f.status === 'exhausted' ? 'now' : inMs(f);
    assert.equal(got, expected, JSON.stringify({ parts, budget, window, rate8, horizon }));
    if (expected === 'now') seen.now++;
    else if (expected === null) seen[horizon < window ? 'byHorizon' : 'never']++;
    else {
      seen.at++;
      if (rate8 < 8) seen.below1++;
      if (rate8 === 8) seen.at1++;
    }
  }
  // the sample really contains every kind of case
  for (const [k, v] of Object.entries(seen)) assert.ok(v >= 100, `${k}: ${v}`);
});

test('cost is bounded: the largest accepted input is quick and one more bucket is an error', () => {
  const parts = Array.from({ length: MAX_BUCKETS }, (_, i) => [MIN, i % 7 === 0 ? 1 : 0] as const);
  const windowMs = MAX_BUCKETS * MIN;
  const started = performance.now();
  const f = forecastExhaustion({ budgetMs: HOUR, windowMs, rate: 0.5, nowMs: NOW, horizonMs: windowMs, buckets: build(NOW, parts) });
  assert.ok(performance.now() - started < 5000);
  assert.equal(inMs(f), null);
  assert.throws(
    () => forecastExhaustion({ budgetMs: HOUR, windowMs: windowMs + MIN, rate: 0.5, nowMs: NOW, horizonMs: 1, buckets: build(NOW, [...parts, [MIN, 0]]) }),
    /at most/,
  );
});

test('bad input is a typed error', () => {
  const bad = (over: object): void => assert.throws(() => run(clean, over), SloError, JSON.stringify(over));
  for (const k of ['budgetMs', 'windowMs', 'rate', 'nowMs', 'horizonMs']) {
    for (const v of [Number.NaN, Infinity, -Infinity, undefined, null, '5']) bad({ [k]: v });
  }
  for (const k of ['budgetMs', 'windowMs', 'nowMs', 'horizonMs']) bad({ [k]: 1.5 });
  for (const k of ['budgetMs', 'windowMs', 'horizonMs']) {
    bad({ [k]: 0 });
    bad({ [k]: -1 });
  }
  bad({ rate: -0.001 });
  bad({ buckets: undefined });
  bad({ buckets: null });
  bad({ buckets: [] });
  bad({ buckets: [null] });
  assert.throws(() => forecastExhaustion(undefined as never), SloError);
  // windows longer than 3660 days and budgets larger than the window
  const long = 3660 * DAY + 1;
  bad({ windowMs: long, buckets: build(NOW, [[long, 0]]) });
  assert.equal(inMs(run([[3660 * DAY, 0]], { windowMs: 3660 * DAY, horizonMs: 3660 * DAY })), 3660 * DAY);
  assert.equal(inMs(run([[10, 0]], { windowMs: 10, budgetMs: 10, horizonMs: 10 })), 10);
  assert.throws(() => run([[10, 0]], { windowMs: 10, budgetMs: 11, rate: 0 }), SloError);
  // buckets: holes, overlaps, too early, too late, fractional, malformed
  const [b] = build(NOW, clean);
  assert.ok(b);
  const half = NOW - WINDOW / 2;
  bad({ buckets: [{ ...b, startMs: b.startMs + 1, observedMs: 0 }] });
  bad({ buckets: [{ ...b, startMs: b.startMs - 1 }] });
  bad({ buckets: [{ ...b, endMs: NOW + 1 }] });
  bad({ buckets: [{ ...b, endMs: NOW - 1, observedMs: 0 }] });
  bad({ buckets: [{ ...b, endMs: half, observedMs: 0 }, { ...b, startMs: half + 1, observedMs: 0 }] });
  bad({ buckets: [{ ...b, endMs: half, observedMs: 0 }, { ...b, startMs: half - 1, observedMs: 0 }] });
  bad({ buckets: [{ ...b, endMs: half + 0.5, observedMs: 0 }, { ...b, startMs: half + 0.5, observedMs: 0 }] });
  bad({ buckets: [{ ...b, observedMs: WINDOW + 1 }] });
  bad({ buckets: [{ ...b, observedMs: 5, downMs: 6 }] });
  bad({ buckets: [{ ...b, downMs: -1 }] });
  for (const k of ['startMs', 'endMs', 'downMs', 'observedMs']) {
    for (const v of [undefined, null, Number.NaN, '0']) bad({ buckets: [{ ...b, [k]: v }] });
    const { [k]: _, ...without } = { ...b } as Record<string, unknown>;
    void _;
    bad({ buckets: [without] });
  }
});
