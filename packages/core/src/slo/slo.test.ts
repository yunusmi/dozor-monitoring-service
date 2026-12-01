import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  availabilitySli, budgetMinutes, budgetMsFor, buildHeatmap, buildUptimeStrip, burnDownSeries, burnRate, classify,
  componentState, computeAnalytics, DEFAULT_BURN_RULES, errorBudget, errorBudgetFromCounts, evaluateBurnAlerts,
  fillDays, forecastExhaustion, formatTargetMilli, HEATMAP_DAYS, latencySli, pageState, parseTargetMilli, percentile,
  percentiles, previousPeriod, sliFromCounts, SloError, uptimePercent, worstState,
} from './index.ts';
import type {
  AnalyticsInput, BurnDownPoint, DayAggregate, ErrorBudget, IncidentRecord, OpenIncident, SloErrorCode, StatusPolicy, StripParams,
} from './index.ts';
import { addDays, dayNumber, localDayExists, localTime, startOfLocalDay, weekdayOf } from './day.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function throwsCode(fn: () => unknown, code: SloErrorCode): void {
  assert.throws(fn, (e: unknown) => e instanceof SloError && e instanceof RangeError && e.code === code);
}

function ok(b: ErrorBudget): Extract<ErrorBudget, { status: 'ok' }> {
  if (b.status !== 'ok') assert.fail('expected a budget, got no_data');
  return b;
}

function close(a: number | null | undefined, b: number): void {
  assert.ok(typeof a === 'number' && Math.abs(a - b) < 1e-9, `${String(a)} is not close to ${b}`);
}

// ---------------------------------------------------------------- budget

test('99.5% over 30 days is 216 minutes', () => {
  assert.equal(budgetMsFor(99_500, 30), 216 * MIN);
  assert.equal(budgetMsFor(99_900, 30), 43.2 * MIN);
  assert.equal(budgetMsFor(99_999, 30), 0.432 * MIN);
  assert.equal(budgetMsFor(0, 1), DAY);
});

test('budget verdict edges are exact', () => {
  const b = 216 * MIN;
  const at = (usedMs: number) => ok(errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs, observedMs: 30 * DAY }));
  assert.equal(at(0).verdict, 'normal');
  assert.equal(at(0).leftShare, 1);
  // exactly 20% left is still normal, one ms more spent is a warning
  assert.equal(at(b * 0.8).verdict, 'normal');
  assert.equal(at(b * 0.8 + 1).verdict, 'warning');
  assert.equal(at(b - 1).verdict, 'warning');
  assert.equal(at(b).verdict, 'exhausted');
  assert.equal(at(b).leftMs, 0);
  const over = at(b + 5 * MIN);
  assert.equal(over.verdict, 'exhausted');
  assert.equal(over.overMs, 5 * MIN);
  assert.equal(over.leftMs, 0);
  assert.equal(over.leftShare, 0);
  assert.equal(at(b / 2).leftShare, 0.5);
  assert.equal(at(b / 2).budgetMs, b);
  assert.equal(at(b / 2).usedMs, b / 2);
  assert.equal(at(b / 2).leftMs, b / 2);
});

test('no data is never a full budget; partial coverage is reported', () => {
  assert.deepEqual(errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs: 0, observedMs: 0 }), { status: 'no_data' });
  const half = ok(errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs: 0, observedMs: 15 * DAY }));
  assert.equal(half.coverageShare, 0.5);
  assert.equal(half.verdict, 'normal');
  assert.equal(ok(errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs: 0, observedMs: 30 * DAY })).coverageShare, 1);
  assert.throws(() => errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs: 1, observedMs: 0 }), RangeError);
  assert.throws(() => errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs: 2 * HOUR, observedMs: HOUR }), RangeError);
  assert.throws(() => errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs: 0, observedMs: 31 * DAY }), RangeError);
});

test('budget converts to the minutes of GET /slos/{id}/budget', () => {
  const b = errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs: 54 * MIN, observedMs: 30 * DAY });
  const m = budgetMinutes(b);
  assert.equal(m.status, 'ok');
  if (m.status === 'ok') {
    assert.equal(m.budgetMin, 216);
    assert.equal(m.usedMin, 54);
    close(m.leftPct, 75);
    assert.equal(m.verdict, 'normal');
    assert.equal(m.coverageShare, 1);
  }
  assert.deepEqual(budgetMinutes({ status: 'no_data' }), { status: 'no_data' });
});

test('budget from counts: minutes, no data, edges', () => {
  assert.deepEqual(errorBudgetFromCounts({ targetMilli: 99_000, windowDays: 30, good: 0, total: 0 }), { status: 'no_data' });
  const at = (bad: number) => ok(errorBudgetFromCounts({ targetMilli: 99_000, windowDays: 30, good: 1000 - bad, total: 1000 }));
  const m = budgetMinutes(at(2));
  assert.equal(m.status === 'ok' && m.budgetMin, 432);
  close(m.status === 'ok' ? m.usedMin : null, 86.4);
  close(m.status === 'ok' ? m.leftPct : null, 80);
  assert.equal(m.status === 'ok' && m.coverageShare, null);
  assert.equal(at(8).verdict, 'normal'); // exactly 20% left
  assert.equal(at(9).verdict, 'warning');
  assert.equal(at(10).verdict, 'exhausted');
  assert.equal(at(1000).overMs > 0, true);
  assert.throws(() => errorBudgetFromCounts({ targetMilli: 99_000, windowDays: 30, good: 5, total: 4 }), RangeError);
});

test('budget verdict is exact for counters up to 2^53', () => {
  const total = 9_000_000_000_000_000; // < 2^53, 1% budget = 9e13 failures
  const at = (bad: number) => ok(errorBudgetFromCounts({ targetMilli: 99_000, windowDays: 30, good: total - bad, total })).verdict;
  assert.equal(at(72_000_000_000_000), 'normal'); // exactly 20% left
  assert.equal(at(72_000_000_000_001), 'warning');
  assert.equal(at(89_999_999_999_999), 'warning');
  assert.equal(at(90_000_000_000_000), 'exhausted');
  // total 2^53 - 1: the 20% edge is at 72_057_594_037_927.93 failures, which floats cannot place
  const max = Number.MAX_SAFE_INTEGER;
  const atMax = (bad: number) => ok(errorBudgetFromCounts({ targetMilli: 99_000, windowDays: 30, good: max - bad, total: max })).verdict;
  assert.equal(atMax(72_057_594_037_927), 'normal');
  assert.equal(atMax(72_057_594_037_928), 'warning');
  throwsCode(() => errorBudgetFromCounts({ targetMilli: 99_000, windowDays: 30, good: 2 ** 53, total: 2 ** 53 }), 'invalid_input');
  throwsCode(() => burnRate(99_000, 1, 2 ** 53), 'invalid_input');
});

test('targets: numeric(5,3) text to milli without floats', () => {
  assert.equal(parseTargetMilli('99.500'), 99_500);
  assert.equal(parseTargetMilli('99.5'), 99_500);
  assert.equal(parseTargetMilli('99'), 99_000);
  assert.equal(parseTargetMilli('99.999'), 99_999);
  assert.equal(parseTargetMilli('0.001'), 1);
  assert.equal(parseTargetMilli('99.95'), 99_950);
  assert.equal(parseTargetMilli('99.9'), 99_900);
  for (const bad of ['', ' 99', '99 ', '-1', '99.9999', '9.5.', '.5', '99.', 'abc', '1e2', '100']) {
    assert.throws(() => parseTargetMilli(bad), RangeError, bad);
  }
  assert.equal(formatTargetMilli(99_500), '99.500');
  assert.equal(formatTargetMilli(1), '0.001');
  assert.equal(formatTargetMilli(99_999), '99.999');
  assert.equal(formatTargetMilli(parseTargetMilli('99.95')), '99.950');
});

test('a 100% target is rejected everywhere, consistently', () => {
  const code = 'target_without_budget';
  throwsCode(() => budgetMsFor(100_000, 30), code);
  throwsCode(() => errorBudget({ targetMilli: 100_000, windowDays: 30, usedMs: 0, observedMs: DAY }), code);
  throwsCode(() => errorBudgetFromCounts({ targetMilli: 100_000, windowDays: 30, good: 1, total: 1 }), code);
  throwsCode(() => burnRate(100_000, 0, 10), code);
  throwsCode(() => evaluateBurnAlerts(100_000, DEFAULT_BURN_RULES, [], 1), code);
  throwsCode(() => parseTargetMilli('100.000'), 'invalid_input');
});

test('budget rejects bad input', () => {
  assert.throws(() => budgetMsFor(99.5, 30), RangeError);
  assert.throws(() => budgetMsFor(100_001, 30), RangeError);
  assert.throws(() => budgetMsFor(-1, 30), RangeError);
  assert.throws(() => budgetMsFor(99_500, 0), RangeError);
  assert.throws(() => budgetMsFor(99_500, 1.5), RangeError);
  assert.throws(() => budgetMsFor(99_500, 3661), RangeError);
  const b = { targetMilli: 99_500, windowDays: 30, observedMs: DAY };
  assert.throws(() => errorBudget({ ...b, usedMs: -1 }), RangeError);
  assert.throws(() => errorBudget({ ...b, usedMs: Number.NaN }), RangeError);
  assert.throws(() => errorBudget({ ...b, usedMs: Number.POSITIVE_INFINITY }), RangeError);
  assert.throws(() => errorBudget({ ...b, usedMs: 0, observedMs: Number.NaN }), RangeError);
  assert.throws(() => errorBudget({ ...b, usedMs: 0, observedMs: -1 }), RangeError);
});

// ---------------------------------------------------------------- SLI

test('SLI: no data is explicit, never 100%', () => {
  assert.deepEqual(sliFromCounts(0, 0), { status: 'no_data' });
  assert.deepEqual(availabilitySli([]), { status: 'no_data' });
  assert.deepEqual(latencySli([], 300), { status: 'no_data' });
  assert.deepEqual(availabilitySli([{ ok: true }, { ok: false }, { ok: true }, { ok: true }]), {
    status: 'ok', good: 3, total: 4, ratio: 0.75,
  });
});

test('latency SLI counts strictly faster than the threshold', () => {
  assert.deepEqual(latencySli([100, 299, 300, 301], 300), { status: 'ok', good: 2, total: 4, ratio: 0.5 });
  assert.deepEqual(latencySli([0], 1), { status: 'ok', good: 1, total: 1, ratio: 1 });
  assert.throws(() => latencySli([1], 0), RangeError);
  assert.throws(() => latencySli([1], Number.NaN), RangeError);
  assert.throws(() => latencySli([-1], 300), RangeError);
  assert.throws(() => latencySli([Number.NaN], 300), RangeError);
  assert.throws(() => latencySli([Number.POSITIVE_INFINITY], 300), RangeError);
  assert.throws(() => sliFromCounts(3, 2), RangeError);
  assert.throws(() => sliFromCounts(-1, 2), RangeError);
  assert.throws(() => sliFromCounts(0.5, 2), RangeError);
});

test('uptime percentage never rounds an outage up to 100', () => {
  assert.equal(uptimePercent(1, 1), 100);
  assert.equal(uptimePercent(0, 0), null);
  assert.equal(uptimePercent(0, 5), 0);
  assert.equal(uptimePercent(99_999, 100_000), 99.99);
  assert.equal(uptimePercent(999_999_999, 1_000_000_000), 99.99);
  assert.equal(uptimePercent(999_999_999, 1_000_000_000, 6), 99.999999);
  assert.equal(uptimePercent(2, 3), 66.66);
  assert.equal(uptimePercent(2, 3, 0), 66);
  assert.throws(() => uptimePercent(2, 3, 7), RangeError);
  assert.throws(() => uptimePercent(2, 3, -1), RangeError);
  assert.throws(() => uptimePercent(2, 1), RangeError);
});

test('uptime percentage is exact (BigInt) at 2^53 - 1 events', () => {
  const total = Number.MAX_SAFE_INTEGER;
  assert.equal(uptimePercent(total - 1, total, 6), 99.999999);
  assert.equal(uptimePercent(total - 1, total, 2), 99.99);
  assert.equal(uptimePercent(total, total, 6), 100);
  assert.equal(uptimePercent(1, total, 6), 0);
  assert.throws(() => uptimePercent(2 ** 53, 2 ** 53), RangeError);
});

// ---------------------------------------------------------------- burn

test('burn rate', () => {
  assert.deepEqual(burnRate(99_000, 0, 0), { status: 'no_data' });
  assert.deepEqual(burnRate(99_000, 1, 100), { status: 'ok', rate: 1 });
  assert.deepEqual(burnRate(99_000, 14, 100), { status: 'ok', rate: 14 });
  assert.deepEqual(burnRate(99_000, 0, 100), { status: 'ok', rate: 0 });
  assert.deepEqual(burnRate(99_500, 1, 100), { status: 'ok', rate: 2 });
  assert.deepEqual(burnRate(0, 100, 100), { status: 'ok', rate: 1 });
  assert.throws(() => burnRate(99_000, 5, 4), RangeError);
});

test('default burn rules are pinned completely', () => {
  assert.deepEqual(DEFAULT_BURN_RULES, [
    { id: 'x14-1h', windowMs: HOUR, factor: 14, severity: 'critical' },
    { id: 'x6-6h', windowMs: 6 * HOUR, factor: 6, severity: 'critical' },
    { id: 'x1-3d', windowMs: 72 * HOUR, factor: 1, severity: 'warning' },
  ]);
});

test('multi-window burn alerts fire at the factor, not below it', () => {
  const t = 99_000; // 1% allowed
  const w = (windowMs: number, bad: number, total: number) => ({ windowMs, bad, total });
  const firing = (windows: ReturnType<typeof w>[]) =>
    evaluateBurnAlerts(t, DEFAULT_BURN_RULES, windows, 1).filter((a) => a.firing).map((a) => a.ruleId);

  assert.deepEqual(firing([w(HOUR, 14, 100), w(6 * HOUR, 0, 600), w(72 * HOUR, 0, 7200)]), ['x14-1h']);
  assert.deepEqual(firing([w(HOUR, 13, 100)]), []);
  assert.deepEqual(firing([w(6 * HOUR, 36, 600)]), ['x6-6h']);
  assert.deepEqual(firing([w(6 * HOUR, 35, 600)]), []);
  assert.deepEqual(firing([w(72 * HOUR, 72, 7200)]), ['x1-3d']);
  assert.deepEqual(firing([w(72 * HOUR, 71, 7200)]), []);
  const d = evaluateBurnAlerts(t, DEFAULT_BURN_RULES, [w(72 * HOUR, 72, 7200)], 1);
  assert.deepEqual(d.filter((a) => a.firing).map((a) => [a.ruleId, a.severity]), [['x1-3d', 'warning']]);
  assert.equal(d[0]?.rate, null); // no data in the 1 h window
  assert.equal(d[0]?.sample, 'no_data');
  assert.equal(d[0]?.firing, false);
  assert.equal(d[2]?.rate, 1);
  assert.equal(d[2]?.sample, 'enough');
  // both critical rules together
  assert.deepEqual(firing([w(HOUR, 20, 100), w(6 * HOUR, 60, 600)]), ['x14-1h', 'x6-6h']);
  assert.deepEqual(firing([w(HOUR, 0, 0)]), []);
});

test('burn alert needs a minimum sample (parameter) and zero failures never fire', () => {
  const rules = DEFAULT_BURN_RULES;
  const w = [{ windowMs: HOUR, bad: 10, total: 10 }];
  const small = evaluateBurnAlerts(99_000, rules, w, 20)[0];
  assert.equal(small?.firing, false);
  assert.equal(small?.sample, 'insufficient');
  assert.equal(small?.rate, 100);
  const exact = evaluateBurnAlerts(99_000, rules, w, 10)[0];
  assert.equal(exact?.firing, true);
  assert.equal(exact?.sample, 'enough');
  assert.equal(evaluateBurnAlerts(99_000, rules, [{ windowMs: HOUR, bad: 0, total: 100 }], 1)[0]?.firing, false);
  assert.throws(() => evaluateBurnAlerts(99_000, rules, w, 0), RangeError);
  assert.throws(() => evaluateBurnAlerts(99_000, rules, w, 1.5), RangeError);
});

test('burn alert comparison is exact at 2^53', () => {
  const total = 9_000_000_000_000_000;
  const at = (bad: number) => evaluateBurnAlerts(99_000, DEFAULT_BURN_RULES, [{ windowMs: HOUR, bad, total }], 1)[0]?.firing;
  assert.equal(at(1_260_000_000_000_000), true); // exactly x14
  assert.equal(at(1_259_999_999_999_999), false);
});

test('burn rules are parameters; bad rules and windows are rejected', () => {
  const rules = [{ id: 'x2-2h', windowMs: 2 * HOUR, factor: 2, severity: 'warning' as const }];
  const res = evaluateBurnAlerts(99_000, rules, [{ windowMs: 2 * HOUR, bad: 2, total: 100 }], 1);
  assert.equal(res[0]?.firing, true);
  const half = [{ id: 'x1.5', windowMs: HOUR, factor: 1.5, severity: 'warning' as const }];
  assert.equal(evaluateBurnAlerts(99_000, half, [{ windowMs: HOUR, bad: 3, total: 200 }], 1)[0]?.firing, true);
  assert.equal(evaluateBurnAlerts(99_000, half, [{ windowMs: HOUR, bad: 2, total: 200 }], 1)[0]?.firing, false);
  const r = (over: object) => [{ id: 'r', windowMs: HOUR, factor: 1, severity: 'warning' as const, ...over }];
  assert.throws(() => evaluateBurnAlerts(99_000, r({ windowMs: 0 }), [], 1), RangeError);
  assert.throws(() => evaluateBurnAlerts(99_000, r({ factor: 0 }), [], 1), RangeError);
  assert.throws(() => evaluateBurnAlerts(99_000, r({ factor: Number.NaN }), [], 1), RangeError);
  assert.throws(() => evaluateBurnAlerts(99_000, r({ factor: 1.0005 }), [], 1), RangeError);
  assert.throws(() => evaluateBurnAlerts(99_000, [...r({}), ...r({})], [], 1), RangeError); // duplicate id
  const dup = [{ windowMs: HOUR, bad: 1, total: 10 }, { windowMs: HOUR, bad: 2, total: 10 }];
  assert.throws(() => evaluateBurnAlerts(99_000, DEFAULT_BURN_RULES, dup, 1), RangeError);
  assert.throws(() => evaluateBurnAlerts(99_000, DEFAULT_BURN_RULES, [{ windowMs: 0, bad: 0, total: 1 }], 1), RangeError);
  assert.throws(() => evaluateBurnAlerts(99_000, DEFAULT_BURN_RULES, [{ windowMs: HOUR, bad: 2, total: 1 }], 1), RangeError);
});

test('forecast of budget exhaustion for a rolling window', () => {
  const budgetMs = 216 * MIN;
  const windowMs = 30 * DAY;
  const f = (over: Partial<Parameters<typeof forecastExhaustion>[0]>) =>
    forecastExhaustion({ budgetMs, usedMs: budgetMs / 2, windowMs, rate: 2, nowMs: 0, horizonMs: 30 * DAY, ...over });
  assert.deepEqual(f({}), { status: 'at', atMs: 7.5 * DAY });
  assert.deepEqual(f({ nowMs: 1000, rate: 3 }), { status: 'at', atMs: 1000 + 5 * DAY });
  // at rate 1 or below a rolling window forgets old failures: it never runs out
  assert.deepEqual(f({ rate: 1 }), { status: 'will_not_exhaust' });
  assert.deepEqual(f({ rate: 0.5 }), { status: 'will_not_exhaust' });
  assert.deepEqual(f({ rate: 0 }), { status: 'will_not_exhaust' });
  assert.deepEqual(f({ rate: 1.0001, horizonMs: 10 * DAY }), { status: 'will_not_exhaust' }); // ends in ~15 days
  // the horizon is a parameter and inclusive
  assert.deepEqual(f({ horizonMs: 7.5 * DAY }), { status: 'at', atMs: 7.5 * DAY });
  assert.deepEqual(f({ horizonMs: 7.5 * DAY - 1 }), { status: 'will_not_exhaust' });
  assert.deepEqual(f({ usedMs: budgetMs, rate: 0, nowMs: 5 }), { status: 'exhausted', atMs: 5 });
  assert.deepEqual(f({ usedMs: budgetMs + 1, nowMs: 5 }), { status: 'exhausted', atMs: 5 });
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => f({ rate: bad }), RangeError);
    assert.throws(() => f({ nowMs: bad }), RangeError);
    assert.throws(() => f({ usedMs: bad }), RangeError);
    assert.throws(() => f({ horizonMs: bad }), RangeError);
    assert.throws(() => f({ budgetMs: bad }), RangeError);
    assert.throws(() => f({ windowMs: bad }), RangeError);
  }
  assert.throws(() => f({ windowMs: 0 }), RangeError);
  assert.throws(() => f({ budgetMs: 0 }), RangeError);
  assert.throws(() => f({ horizonMs: 0 }), RangeError);
  assert.throws(() => f({ rate: -1 }), RangeError);
  assert.throws(() => f({ usedMs: -1 }), RangeError);
});

test('burn-down series is cumulative, clamps at zero and shows gaps as no data', () => {
  const budgetMs = 100;
  const bk = (startMs: number, endMs: number, downMs: number, observedMs = endMs - startMs) => ({ startMs, endMs, downMs, observedMs });
  const buckets = [bk(0, 10, 10), bk(10, 20, 0), bk(20, 30, 0, 0), bk(30, 40, 4)];
  const s = burnDownSeries({ budgetMs, windowStartMs: 0, windowMs: 40, buckets });
  assert.deepEqual(s.map((p) => p.status), ['ok', 'ok', 'ok', 'no_data', 'ok']);
  const okp = (p: BurnDownPoint | undefined) => {
    if (p?.status !== 'ok') assert.fail('expected an ok point');
    return p;
  };
  assert.deepEqual(s.map((p) => p.atMs), [0, 10, 20, 30, 40]);
  assert.equal(okp(s[1]).usedMs, 10);
  assert.equal(okp(s[4]).usedMs, 14);
  assert.equal(okp(s[4]).leftMs, 86);
  assert.equal(okp(s[4]).leftShare, 0.86);
  assert.equal(okp(s[0]).leftShare, 1);
  assert.equal(okp(s[0]).coverageShare, null);
  assert.equal(okp(s[2]).coverageShare, 1);
  assert.equal(okp(s[4]).coverageShare, 30 / 40); // the gap bucket was not observed
  assert.deepEqual(s.map((p) => (p.status === 'ok' ? p.idealLeftMs : null)), [100, 75, 50, null, 0]);
  const over = burnDownSeries({ budgetMs, windowStartMs: 0, windowMs: 40, buckets: [bk(0, 40, 40, 40)].map((b) => ({ ...b })) });
  assert.equal(okp(over[1]).leftShare, 0.6);
  const big = burnDownSeries({ budgetMs: 10, windowStartMs: 0, windowMs: 40, buckets: [bk(0, 40, 40)] });
  assert.equal(okp(big[1]).leftMs, 0);
  assert.equal(okp(big[1]).leftShare, 0);
  assert.equal(burnDownSeries({ budgetMs, windowStartMs: 0, windowMs: 40, buckets: [] }).length, 1);
});

test('burn-down rejects bad buckets', () => {
  const run = (buckets: { startMs: number; endMs: number; downMs: number; observedMs: number }[], over: object = {}) =>
    burnDownSeries({ budgetMs: 100, windowStartMs: 0, windowMs: 40, buckets, ...over });
  const b = { startMs: 0, endMs: 10, downMs: 0, observedMs: 10 };
  assert.doesNotThrow(() => run([b]));
  assert.throws(() => run([{ ...b, startMs: 5 }]), RangeError); // not from the window start
  assert.throws(() => run([{ ...b, endMs: 50 }]), RangeError); // beyond the window
  assert.throws(() => run([{ ...b, endMs: 0 }]), RangeError); // empty
  assert.throws(() => run([b, { ...b, startMs: 5, endMs: 15 }]), RangeError); // overlap
  assert.throws(() => run([b, { ...b, startMs: 15, endMs: 20 }]), RangeError); // gap
  assert.throws(() => run([{ ...b, observedMs: 11 }]), RangeError);
  assert.throws(() => run([{ ...b, observedMs: -1 }]), RangeError);
  assert.throws(() => run([{ ...b, downMs: 11 }]), RangeError);
  assert.throws(() => run([{ ...b, downMs: -1 }]), RangeError);
  assert.throws(() => run([{ ...b, downMs: Number.NaN }]), RangeError);
  assert.throws(() => run([{ ...b, observedMs: Number.POSITIVE_INFINITY }]), RangeError);
  assert.throws(() => run([b], { windowMs: 0 }), RangeError);
  assert.throws(() => run([b], { budgetMs: 0 }), RangeError);
  assert.throws(() => run([b], { windowStartMs: Number.NaN }), RangeError);
});

// ---------------------------------------------------------------- days

test('day arithmetic', () => {
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addDays('2023-02-28', 1), '2023-03-01');
  assert.equal(addDays('2026-01-01', -1), '2025-12-31');
  assert.equal(weekdayOf('1970-01-01'), 4);
  assert.equal(weekdayOf('2026-12-01'), 2); // Tuesday
  assert.equal(dayNumber('1970-01-02'), 1);
  assert.throws(() => dayNumber('2023-02-29'), RangeError);
  assert.throws(() => dayNumber('2023-2-1'), RangeError);
  assert.throws(() => localTime(Number.NaN, 'UTC'), RangeError);
  assert.throws(() => localTime(Number.POSITIVE_INFINITY, 'UTC'), RangeError);
  assert.throws(() => localTime(0, 'Not/AZone'), RangeError);
});

test('local time: DST, half-hour and 45-minute offsets', () => {
  assert.deepEqual(localTime(Date.UTC(2026, 0, 1, 22, 30), 'Europe/Moscow'), { day: '2026-01-02', hour: 1, minute: 30, minuteOfDay: 90 });
  assert.deepEqual(localTime(Date.UTC(2026, 0, 1, 0, 0), 'UTC'), { day: '2026-01-01', hour: 0, minute: 0, minuteOfDay: 0 });
  assert.deepEqual(localTime(Date.UTC(2026, 0, 1, 0, 0), 'Asia/Kolkata'), { day: '2026-01-01', hour: 5, minute: 30, minuteOfDay: 330 });
  assert.deepEqual(localTime(Date.UTC(2026, 0, 1, 18, 30), 'Asia/Kolkata'), { day: '2026-01-02', hour: 0, minute: 0, minuteOfDay: 0 });
  assert.deepEqual(localTime(Date.UTC(2026, 0, 1, 0, 0), 'Asia/Kathmandu'), { day: '2026-01-01', hour: 5, minute: 45, minuteOfDay: 345 });
  // Berlin: CET before 2026-03-29 01:00 UTC, CEST after
  assert.equal(localTime(Date.UTC(2026, 2, 29, 0, 59), 'Europe/Berlin').hour, 1);
  assert.equal(localTime(Date.UTC(2026, 2, 29, 1, 0), 'Europe/Berlin').hour, 3);
});

test('start of a local day: DST, midnight gap and a day that does not exist', () => {
  assert.equal(startOfLocalDay('2026-03-28', 'Europe/Berlin'), Date.UTC(2026, 2, 27, 23));
  assert.equal(startOfLocalDay('2026-03-29', 'Europe/Berlin'), Date.UTC(2026, 2, 28, 23));
  assert.equal(startOfLocalDay('2026-03-30', 'Europe/Berlin'), Date.UTC(2026, 2, 29, 22));
  assert.equal(startOfLocalDay('2026-01-01', 'Asia/Kolkata'), Date.UTC(2025, 11, 31, 18, 30));
  // Havana springs forward at local midnight: 00:00 does not exist, the day starts at 01:00
  assert.equal(startOfLocalDay('2026-03-08', 'America/Havana'), Date.UTC(2026, 2, 8, 5));
  assert.equal(localDayExists('2011-12-29', 'Pacific/Apia'), true);
  assert.equal(localDayExists('2011-12-30', 'Pacific/Apia'), false);
  assert.equal(localDayExists('2011-12-31', 'Pacific/Apia'), true);
  throwsCode(() => startOfLocalDay('2011-12-30', 'Pacific/Apia'), 'nonexistent_local_day');
});

// ---------------------------------------------------------------- strips

const day = (d: string, good: number, total: number): DayAggregate => ({ day: d, good, total });

test('strip states: none, up, degraded, down', () => {
  const down = 50_000; // below 50% good is down
  assert.equal(classify(0, 0, down), 'none');
  assert.equal(classify(10, 10, down), 'up');
  assert.equal(classify(9, 10, down), 'degraded');
  assert.equal(classify(5, 10, down), 'degraded'); // exactly 50% is not below
  assert.equal(classify(4, 10, down), 'down');
  assert.equal(classify(0, 10, down), 'down');
  assert.equal(classify(0, 10, 1), 'down'); // 0% is below 0.001%
  assert.equal(classify(1, 100_000, 1), 'degraded'); // exactly 0.001% is not below
  assert.equal(classify(9, 10, 100_000), 'down'); // 100%: any failure is down
  assert.equal(classify(10, 10, 100_000), 'up');
  const total = 9_000_000_000_000_000;
  assert.equal(classify(total / 2, total, down), 'degraded');
  assert.equal(classify(total / 2 - 1, total, down), 'down');
  for (const bad of [0, -1, 1.5, 100_001, Number.NaN]) assert.throws(() => classify(1, 1, bad), RangeError, String(bad));
});

test('fillDays pads missing days with no data and rejects duplicates and future days', () => {
  const cells = fillDays([day('2026-03-02', 1, 1)], '2026-03-03', 3);
  assert.deepEqual(cells.map((c) => [c.day, c.total]), [['2026-03-01', 0], ['2026-03-02', 1], ['2026-03-03', 0]]);
  assert.throws(() => fillDays([day('2026-03-02', 1, 1), day('2026-03-02', 1, 1)], '2026-03-03', 3), RangeError);
  assert.throws(() => fillDays([], '2026-03-03', 0), RangeError);
  assert.throws(() => fillDays([day('2026-03-04', 1, 1)], '2026-03-03', 3), RangeError);
  assert.throws(() => fillDays([day('2026-03-02', 2, 1)], '2026-03-03', 3), RangeError);
  // older than the range is ignored
  assert.deepEqual(fillDays([day('2026-02-01', 1, 1)], '2026-03-03', 2).map((c) => c.total), [0, 0]);
});

const endDay = '2026-12-01';
const strip = (over: Partial<StripParams> = {}): StripParams => ({
  days: [], endDay, windowDays: 90, daysPerBar: 1, anchor: 'end', barState: 'worst_day', endDayComplete: true, downBelowMilli: 50_000, ...over,
});

test('90 day strip with 1 day per bar', () => {
  const days = [day(endDay, 10, 10), day(addDays(endDay, -1), 9, 10), day(addDays(endDay, -2), 0, 10), day(addDays(endDay, -3), 0, 0)];
  const s = buildUptimeStrip(strip({ days }));
  assert.equal(s.bars.length, 90);
  assert.deepEqual(s.bars.slice(-4).map((b) => b.state), ['none', 'down', 'degraded', 'up']);
  assert.equal(s.bars[0]?.state, 'none');
  assert.equal(s.bars[89]?.toDay, endDay);
  assert.equal(s.bars[0]?.fromDay, addDays(endDay, -89));
  assert.equal(s.good, 19);
  assert.equal(s.total, 30);
  assert.equal(s.uptimePercent, 63.33);
  assert.equal(s.bars[88]?.uptimePercent, 90);
  assert.equal(s.bars[88]?.days, 1);
});

test('days per bar and anchoring are parameters (Q-09)', () => {
  const days = [day(endDay, 10, 10), day(addDays(endDay, -1), 0, 10), day(addDays(endDay, -2), 10, 10), day(addDays(endDay, -3), 10, 10)];
  const two = buildUptimeStrip(strip({ days, daysPerBar: 2 }));
  assert.equal(two.bars.length, 45);
  const last = two.bars[44];
  assert.equal(last?.fromDay, addDays(endDay, -1));
  assert.equal(last?.toDay, endDay);
  assert.equal(last?.state, 'down'); // worst day wins
  assert.equal(last?.uptimePercent, 50);
  assert.equal(two.bars[43]?.state, 'up');
  assert.equal(buildUptimeStrip(strip({ days, daysPerBar: 3 })).bars.length, 30);
  assert.throws(() => buildUptimeStrip(strip({ daysPerBar: 0 })), RangeError);
  assert.throws(() => buildUptimeStrip(strip({ windowDays: 0 })), RangeError);
  assert.throws(() => buildUptimeStrip(strip({ daysPerBar: 1.5 })), RangeError);
  assert.throws(() => buildUptimeStrip(strip({ downBelowMilli: 0 })), RangeError);
});

test('when days per bar does not divide the window, the anchor decides which bar is short', () => {
  const end = buildUptimeStrip(strip({ windowDays: 7, daysPerBar: 3, anchor: 'end' }));
  assert.deepEqual(end.bars.map((b) => b.days), [1, 3, 3]);
  assert.equal(end.bars[0]?.fromDay, addDays(endDay, -6));
  assert.equal(end.bars[2]?.toDay, endDay);
  const start = buildUptimeStrip(strip({ windowDays: 7, daysPerBar: 3, anchor: 'start' }));
  assert.deepEqual(start.bars.map((b) => b.days), [3, 3, 1]);
  assert.equal(start.bars[0]?.fromDay, addDays(endDay, -6));
  assert.equal(start.bars[2]?.toDay, endDay);
  assert.deepEqual(buildUptimeStrip(strip({ windowDays: 6, daysPerBar: 3, anchor: 'start' })).bars.map((b) => b.days), [3, 3]);
  assert.deepEqual(buildUptimeStrip(strip({ windowDays: 2, daysPerBar: 5, anchor: 'end' })).bars.map((b) => b.days), [2]);
  assert.throws(() => buildUptimeStrip(strip({ anchor: 'middle' as never })), RangeError);
});

test('bar state: worst day or pooled counts', () => {
  const days = [day(endDay, 10_000, 10_000), day(addDays(endDay, -1), 0, 10)];
  const worst = buildUptimeStrip(strip({ days, windowDays: 2, daysPerBar: 2, barState: 'worst_day' })).bars[0];
  const pooled = buildUptimeStrip(strip({ days, windowDays: 2, daysPerBar: 2, barState: 'pooled' })).bars[0];
  assert.equal(worst?.state, 'down');
  assert.equal(pooled?.state, 'degraded');
  assert.equal(worst?.uptimePercent, 99.9);
  assert.equal(pooled?.uptimePercent, 99.9);
  assert.throws(() => buildUptimeStrip(strip({ barState: 'median' as never })), RangeError);
});

test('the bar with a running last day is marked partial', () => {
  const run = (endDayComplete: boolean) => buildUptimeStrip(strip({ windowDays: 4, daysPerBar: 2, endDayComplete })).bars.map((b) => b.partial);
  assert.deepEqual(run(true), [false, false]);
  assert.deepEqual(run(false), [false, true]);
});

test('a bar with one failed check of a million is below 100 and degraded', () => {
  const s = buildUptimeStrip(strip({ days: [day(endDay, 999_999, 1_000_000)], windowDays: 1 }));
  assert.equal(s.bars[0]?.uptimePercent, 99.99);
  assert.equal(s.bars[0]?.state, 'degraded');
});

test('a bar of no-data days stays none, mixed with up it is up', () => {
  const s = buildUptimeStrip(strip({ days: [day(endDay, 5, 5)], windowDays: 2, daysPerBar: 2, downBelowMilli: 1 }));
  assert.equal(s.bars[0]?.state, 'up');
  const empty = buildUptimeStrip(strip({ windowDays: 2, daysPerBar: 2 }));
  assert.equal(empty.bars[0]?.state, 'none');
  assert.equal(empty.bars[0]?.uptimePercent, null);
  assert.equal(empty.uptimePercent, null);
});

test('a strip rejects days after the end day', () => {
  assert.throws(() => buildUptimeStrip(strip({ days: [day(addDays(endDay, 1), 1, 1)] })), RangeError);
});

test('91 day heat map', () => {
  assert.equal(HEATMAP_DAYS, 91);
  const run = (endDayComplete: boolean) =>
    buildHeatmap({ days: [day(endDay, 9, 10)], endDay, count: HEATMAP_DAYS, endDayComplete, downBelowMilli: 50_000 });
  const cells = run(true);
  assert.equal(cells.length, 91);
  assert.equal(cells[0]?.day, addDays(endDay, -90));
  const last = cells[90];
  assert.equal(last?.state, 'degraded');
  assert.equal(last?.weekday, 2);
  assert.equal(last?.uptimePercent, 90);
  assert.equal(last?.partial, false);
  assert.equal(cells[89]?.state, 'none');
  assert.equal(cells[89]?.uptimePercent, null);
  assert.equal(run(false)[90]?.partial, true);
  assert.equal(run(false)[89]?.partial, false);
  assert.throws(() => buildHeatmap({ days: [], endDay, count: 91, endDayComplete: true, downBelowMilli: 0 }), RangeError);
});

// ---------------------------------------------------------------- status page

const policy: StatusPolicy = {
  ranks: { operational: 0, maintenance: 1, degraded: 2, partial_outage: 3, major_outage: 4 },
  warning: 'degraded',
  criticalPartial: 'partial_outage',
  criticalFull: 'major_outage',
  noServices: 'maintenance',
  noData: 'degraded',
};

test('status page: worst open incident of the services, by the policy', () => {
  const c = { id: 'api', serviceIds: ['s1', 's2'] };
  const st = (inc: OpenIncident[], p: StatusPolicy = policy) => componentState(c, inc, [], p);
  assert.equal(st([]), 'operational');
  assert.equal(st([{ serviceIds: ['other'], severity: 'critical' }]), 'operational');
  assert.equal(st([{ serviceIds: ['s1'], severity: 'warning' }]), 'degraded');
  assert.equal(st([{ serviceIds: ['s1'], severity: 'critical' }]), 'partial_outage');
  assert.equal(st([{ serviceIds: ['s1', 's2'], severity: 'critical' }]), 'major_outage');
  assert.equal(st([{ serviceIds: ['s1'], severity: 'critical' }, { serviceIds: ['s2'], severity: 'warning' }]), 'partial_outage');
  assert.equal(st([{ serviceIds: ['s1'], severity: 'warning', stateOverride: 'major_outage' }]), 'major_outage');
  assert.equal(st([{ serviceIds: ['s1'], severity: 'critical', maintenance: true }]), 'maintenance');
  // the mapping comes from the policy, not from the code
  const other: StatusPolicy = { ...policy, warning: 'partial_outage', criticalPartial: 'degraded', criticalFull: 'degraded' };
  assert.equal(st([{ serviceIds: ['s1'], severity: 'warning' }], other), 'partial_outage');
  assert.equal(st([{ serviceIds: ['s1'], severity: 'critical' }], other), 'degraded');
  assert.equal(st([{ serviceIds: ['s1', 's2'], severity: 'critical' }], other), 'degraded');
});

test('status page: coverage is judged over the union of open critical incidents', () => {
  const c = { id: 'api', serviceIds: ['s1', 's2'] };
  const crit = (...serviceIds: string[]): OpenIncident => ({ serviceIds, severity: 'critical' });
  assert.equal(componentState(c, [crit('s1'), crit('s2')], [], policy), 'major_outage');
  assert.equal(componentState(c, [crit('s1'), crit('s1')], [], policy), 'partial_outage');
  assert.equal(componentState(c, [crit('s1', 'elsewhere')], [], policy), 'partial_outage');
  assert.equal(componentState(c, [crit('s1', 's2', 'elsewhere')], [], policy), 'major_outage');
  // a warning incident on the other service does not complete the coverage
  assert.equal(componentState(c, [crit('s1'), { serviceIds: ['s2'], severity: 'warning' }], [], policy), 'partial_outage');
  // maintenance incidents and overrides do not count as critical coverage
  const m: OpenIncident = { serviceIds: ['s2'], severity: 'critical', maintenance: true };
  assert.equal(componentState(c, [crit('s1'), m], [], policy), 'partial_outage');
  const o: OpenIncident = { serviceIds: ['s2'], severity: 'critical', stateOverride: 'degraded' };
  assert.equal(componentState(c, [crit('s1'), o], [], policy), 'partial_outage');
  assert.equal(componentState({ id: 'one', serviceIds: ['s1'] }, [crit('s1')], [], policy), 'major_outage');
});

test('status page: ranks of all states, ties and maintenance rank come from the policy', () => {
  const order = ['operational', 'maintenance', 'degraded', 'partial_outage', 'major_outage'] as const;
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) {
      const a = order[i];
      const b = order[j];
      if (a === undefined || b === undefined) continue;
      assert.equal(worstState([a, b], policy), i >= j ? a : b, `${a} vs ${b}`);
    }
  }
  assert.equal(worstState([], policy), 'operational');
  // maintenance above a major outage when the policy says so
  const loud: StatusPolicy = { ...policy, ranks: { ...policy.ranks, maintenance: 9 } };
  assert.equal(worstState(['major_outage', 'maintenance'], loud), 'maintenance');
  assert.equal(componentState({ id: 'a', serviceIds: ['s1'] }, [{ serviceIds: ['s1'], severity: 'critical' }], [{ serviceIds: ['s1'] }], loud), 'maintenance');
  assert.equal(componentState({ id: 'a', serviceIds: ['s1'] }, [{ serviceIds: ['s1'], severity: 'warning' }], [{ serviceIds: ['s1'] }], policy), 'degraded');
  // equal ranks: the canonical order decides, not the input order
  const tie: StatusPolicy = { ...policy, ranks: { ...policy.ranks, maintenance: 2 } };
  assert.equal(worstState(['degraded', 'maintenance'], tie), 'degraded');
  assert.equal(worstState(['maintenance', 'degraded'], tie), 'degraded');
});

test('status page: maintenance windows, no services, no data', () => {
  const c = { id: 'api', serviceIds: ['s1'] };
  assert.equal(componentState(c, [], [{ serviceIds: ['s1'] }], policy), 'maintenance');
  assert.equal(componentState(c, [], [{ serviceIds: ['zzz'] }], policy), 'operational');
  assert.equal(componentState({ id: 'empty', serviceIds: [] }, [{ serviceIds: ['s1'], severity: 'critical' }], [], policy), 'maintenance');
  assert.equal(componentState({ id: 'empty', serviceIds: [] }, null, [], policy), 'maintenance');
  assert.equal(componentState(c, null, [], policy), 'degraded');
  assert.equal(componentState(c, null, [{ serviceIds: ['s1'] }], policy), 'degraded');
});

test('status page: whole page is the worst component', () => {
  const comps = [{ id: 'a', serviceIds: ['s1'] }, { id: 'b', serviceIds: ['s2'] }];
  const p = pageState(comps, [{ serviceIds: ['s2'], severity: 'critical' }], [{ serviceIds: ['s1'] }], policy);
  assert.equal(p.state, 'major_outage');
  assert.deepEqual(p.components, [{ id: 'a', state: 'maintenance' }, { id: 'b', state: 'major_outage' }]);
  assert.equal(pageState(comps, [], [], policy).state, 'operational');
  assert.equal(pageState(comps, null, [], policy).state, 'degraded');
  assert.deepEqual(pageState([], [], [], policy), { state: 'degraded', components: [] });
});

test('status page: unknown severity, override and bad policy are typed errors', () => {
  const c = { id: 'a', serviceIds: ['s1'] };
  const bad: OpenIncident = JSON.parse('{"serviceIds":["s1"],"severity":"urgent"}');
  throwsCode(() => componentState(c, [bad], [], policy), 'unknown_severity');
  const badElsewhere: OpenIncident = JSON.parse('{"serviceIds":["zzz"],"severity":"urgent"}');
  throwsCode(() => componentState(c, [badElsewhere], [], policy), 'unknown_severity');
  const badOverride: OpenIncident = JSON.parse('{"serviceIds":["s1"],"severity":"warning","stateOverride":"on_fire"}');
  throwsCode(() => componentState(c, [badOverride], [], policy), 'unknown_state');
  const badOverrideElsewhere: OpenIncident = JSON.parse('{"serviceIds":["zzz"],"severity":"warning","stateOverride":"on_fire"}');
  throwsCode(() => componentState(c, [badOverrideElsewhere], [], policy), 'unknown_state');
  throwsCode(() => worstState(JSON.parse('["on_fire"]'), policy), 'unknown_state');
  const noRank: StatusPolicy = JSON.parse('{"ranks":{"operational":0},"warning":"degraded","criticalPartial":"degraded","criticalFull":"degraded","noServices":"degraded","noData":"degraded"}');
  throwsCode(() => worstState([], noRank), 'invalid_policy');
  const badState: StatusPolicy = JSON.parse(JSON.stringify({ ...policy, warning: 'meh' }));
  throwsCode(() => componentState(c, [], [], badState), 'unknown_state');
  const fracRank: StatusPolicy = JSON.parse(JSON.stringify({ ...policy, ranks: { ...policy.ranks, degraded: 1.5 } }));
  throwsCode(() => worstState([], fracRank), 'invalid_policy');
});

// ---------------------------------------------------------------- percentiles

test('percentiles use nearest rank', () => {
  const s = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.deepEqual(percentiles(s), { p50: 50, p95: 95, p99: 99 });
  assert.equal(percentile([5, 1, 3], 50), 3);
  assert.equal(percentile([5, 1, 3], 100), 5);
  assert.equal(percentile([5, 1, 3], 1), 1);
  assert.equal(percentile([7], 99), 7);
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([1, 2, 3, 4], 51), 3);
  assert.equal(percentile([], 50), null);
  assert.equal(percentiles([]), null);
  assert.deepEqual(percentiles([4, 4, 4]), { p50: 4, p95: 4, p99: 4 });
  const input = [3, 1, 2];
  percentiles(input);
  assert.deepEqual(input, [3, 1, 2]); // not sorted in place
  assert.throws(() => percentile([1], 0), RangeError);
  assert.throws(() => percentile([1], 101), RangeError);
  assert.throws(() => percentile([1], Number.NaN), RangeError);
  assert.throws(() => percentile([1], 99.9999), RangeError);
  assert.throws(() => percentile([1, Number.NaN], 50), RangeError);
  assert.throws(() => percentile([1, Number.POSITIVE_INFINITY], 50), RangeError);
  assert.throws(() => percentile([], Number.NaN), RangeError);
});

test('percentile rank has no float error', () => {
  const s = Array.from({ length: 5000 }, (_, i) => i + 1);
  // 0.14 * 5000 / 100 is 7.000000000000001 in floats: the rank is 7, not 8
  assert.equal(percentile(s, 0.14), 7);
  const k = Array.from({ length: 1000 }, (_, i) => i + 1);
  assert.equal(percentile(k, 99.9), 999);
  assert.equal(percentile(k, 99.1), 991);
  assert.equal(percentile(k, 100), 1000);
  // pMilli * n = 100001: just above a whole rank, so it rounds up to rank 2
  const big = Array.from({ length: 100_001 }, (_, i) => i + 1);
  assert.equal(percentile(big, 0.001), 2);
  assert.equal(percentile(big.slice(0, 100_000), 0.001), 1);
});

// ---------------------------------------------------------------- analytics

const MSK = 3 * HOUR;
const from = Date.UTC(2026, 2, 10) - MSK;
const to = Date.UTC(2026, 2, 12) - MSK;
const base: AnalyticsInput = {
  incidents: [], alerts: [], pages: [], period: { fromMs: from, toMs: to }, previous: { kind: 'same_length' }, timeZone: 'Europe/Moscow',
  night: { fromMinuteOfDay: 22 * 60, toMinuteOfDay: 8 * 60 }, noisy: { minAlerts: 3, limit: 5 }, maintenanceIncidents: 'include',
};
const inc = (
  id: string, severity: 'warning' | 'critical', at: number, ack: number | null, res: number | null, extra: Partial<IncidentRecord> = {},
): IncidentRecord => ({
  id, checkId: 'c', severity, startedAtMs: at, ackedAtMs: ack === null ? null : at + ack, ackedBy: ack === null ? null : 'anna',
  resolvedAtMs: res === null ? null : at + res, maintenance: false, ...extra,
});

test('analytics of an empty period divides by nothing', () => {
  const a = computeAnalytics(base);
  assert.deepEqual(a.count, { current: 0, previous: 0, delta: 0, deltaShare: null });
  assert.deepEqual(a.mtta, { current: null, previous: null, delta: null, deltaShare: null });
  assert.deepEqual(a.mttr, { current: null, previous: null, delta: null, deltaShare: null });
  assert.deepEqual(a.mttaByUser, []);
  assert.equal(a.suppressedAlerts, 0);
  assert.deepEqual(a.noisyChecks, []);
  assert.deepEqual(a.onCallLoad, []);
  assert.deepEqual(a.perDay, [
    { day: '2026-03-10', warning: 0, critical: 0 },
    { day: '2026-03-11', warning: 0, critical: 0 },
  ]);
  assert.deepEqual(a.previousPeriod, { fromMs: from - (to - from), toMs: from });
});

test('MTTA, MTTR and comparison with the previous period', () => {
  const a = computeAnalytics({
    ...base,
    incidents: [
      inc('1', 'critical', from + HOUR, 2 * MIN, 30 * MIN),
      inc('2', 'warning', from + 5 * HOUR, 4 * MIN, null), // acked, still open
      inc('3', 'critical', from + 6 * HOUR, null, null), // not acked: out of MTTA
      inc('p1', 'critical', from - DAY, 6 * MIN, 60 * MIN),
      inc('out', 'critical', to, 1 * MIN, 1 * MIN), // starts at the end: not in the period
    ],
  });
  assert.deepEqual(a.count, { current: 3, previous: 1, delta: 2, deltaShare: 2 });
  assert.equal(a.mtta.current, 3 * MIN);
  assert.equal(a.mtta.previous, 6 * MIN);
  assert.equal(a.mtta.delta, -3 * MIN);
  assert.equal(a.mtta.deltaShare, -0.5);
  assert.equal(a.mttr.current, 30 * MIN);
  assert.equal(a.mttr.previous, 60 * MIN);
});

test('period bounds: start included, end excluded, previous ends where the period starts', () => {
  const a = computeAnalytics({
    ...base,
    incidents: [
      inc('at-from', 'critical', from, null, null),
      inc('last-ms', 'critical', to - 1, null, null),
      inc('at-to', 'critical', to, null, null),
      inc('prev-from', 'critical', from - (to - from), null, null),
      inc('prev-last', 'critical', from - 1, null, null),
      inc('before', 'critical', from - (to - from) - 1, null, null),
    ],
  });
  assert.equal(a.count.current, 2);
  assert.equal(a.count.previous, 2);
  const al = (atMs: number) => ({ checkId: 'x', atMs, suppressed: true });
  const s = computeAnalytics({ ...base, alerts: [al(from - 1), al(from), al(to - 1), al(to)] });
  assert.equal(s.suppressedAlerts, 2);
  const p = (atMs: number) => ({ userId: 'u', atMs });
  assert.equal(computeAnalytics({ ...base, pages: [p(from - 1), p(from), p(to - 1), p(to)] }).onCallLoad[0]?.pages, 2);
});

test('an end before the start is left out of the means', () => {
  const bad = { ...inc('x', 'critical', from + HOUR, 1, 1), ackedAtMs: from, resolvedAtMs: from + HOUR + 10 * MIN };
  const a = computeAnalytics({ ...base, incidents: [bad] });
  assert.equal(a.mtta.current, null);
  assert.equal(a.mttr.current, 10 * MIN);
  assert.deepEqual(a.mttaByUser, []);
});

test('MTTA per on-call person', () => {
  const a = computeAnalytics({
    ...base,
    incidents: [
      inc('1', 'critical', from + HOUR, 2 * MIN, null, { ackedBy: 'boris' }),
      inc('2', 'critical', from + 2 * HOUR, 4 * MIN, null, { ackedBy: 'boris' }),
      inc('3', 'critical', from + 3 * HOUR, 10 * MIN, null, { ackedBy: 'anna' }),
      inc('4', 'critical', from + 4 * HOUR, 1 * MIN, null, { ackedBy: 'carl' }),
      inc('5', 'critical', from + 5 * HOUR, 5 * MIN, null, { ackedBy: null }), // acked by the system
      inc('6', 'critical', from - HOUR, 1 * MIN, null, { ackedBy: 'dina' }), // previous period
    ],
  });
  assert.deepEqual(a.mttaByUser, [
    { userId: 'boris', acked: 2, mtta: 3 * MIN },
    { userId: 'anna', acked: 1, mtta: 10 * MIN },
    { userId: 'carl', acked: 1, mtta: 1 * MIN },
  ]);
});

test('maintenance incidents are included or excluded by a parameter (Q-37)', () => {
  const incidents = [
    inc('1', 'critical', from + HOUR, 2 * MIN, 10 * MIN),
    inc('2', 'warning', from + 2 * HOUR, 10 * MIN, 50 * MIN, { maintenance: true }),
    inc('p', 'critical', from - HOUR, 8 * MIN, 20 * MIN, { maintenance: true }),
  ];
  const inclusive = computeAnalytics({ ...base, incidents, maintenanceIncidents: 'include' });
  assert.equal(inclusive.count.current, 2);
  assert.equal(inclusive.count.previous, 1);
  assert.equal(inclusive.mtta.current, 6 * MIN);
  assert.equal(inclusive.mttr.current, 30 * MIN);
  assert.deepEqual(inclusive.perDay.map((d) => d.warning + d.critical), [2, 0]);
  const exclusive = computeAnalytics({ ...base, incidents, maintenanceIncidents: 'exclude' });
  assert.equal(exclusive.count.current, 1);
  assert.equal(exclusive.count.previous, 0);
  assert.equal(exclusive.mtta.current, 2 * MIN);
  assert.equal(exclusive.mttr.current, 10 * MIN);
  assert.equal(exclusive.mtta.previous, null);
  assert.deepEqual(exclusive.perDay.map((d) => d.warning + d.critical), [1, 0]);
  assert.deepEqual(exclusive.mttaByUser, [{ userId: 'anna', acked: 1, mtta: 2 * MIN }]);
  assert.throws(() => computeAnalytics({ ...base, maintenanceIncidents: 'maybe' as never }), RangeError);
});

test('incidents per day by severity use the time zone', () => {
  const a = computeAnalytics({
    ...base,
    incidents: [
      inc('1', 'critical', from + 30 * MIN, null, null), // 00:30 Moscow = 21:30 UTC of the day before
      inc('2', 'warning', from + 23 * HOUR + 59 * MIN, null, null), // 23:59 on the 10th
      inc('3', 'warning', from + 24 * HOUR, null, null), // 00:00 on the 11th
      inc('4', 'critical', from + 24 * HOUR, null, null),
    ],
  });
  assert.deepEqual(a.perDay, [
    { day: '2026-03-10', warning: 1, critical: 1 },
    { day: '2026-03-11', warning: 1, critical: 1 },
  ]);
  const utc = computeAnalytics({ ...base, timeZone: 'UTC', incidents: [inc('1', 'critical', from + 30 * MIN, null, null)] });
  assert.deepEqual(utc.perDay.map((d) => d.day), ['2026-03-09', '2026-03-10', '2026-03-11']);
  assert.equal(utc.perDay[0]?.critical, 1);
});

test('a local day that does not exist is not listed (Samoa 2011-12-30)', () => {
  const tz = 'Pacific/Apia';
  const period = { fromMs: startOfLocalDay('2011-12-29', tz), toMs: startOfLocalDay('2012-01-01', tz) };
  const a = computeAnalytics({ ...base, timeZone: tz, period, incidents: [inc('1', 'critical', period.fromMs + HOUR, null, null)] });
  assert.deepEqual(a.perDay.map((d) => d.day), ['2011-12-29', '2011-12-31']);
  assert.equal(a.perDay[0]?.critical, 1);
  assert.equal(a.count.current, 1);
});

test('previous period: explicit, same length, local days (DST week), local months', () => {
  const tz = 'Europe/Berlin';
  const week = { fromMs: startOfLocalDay('2026-03-23', tz), toMs: startOfLocalDay('2026-03-30', tz) };
  assert.equal(week.toMs - week.fromMs, 7 * DAY - HOUR); // the week with the clock change is 167 hours
  const sameLength = previousPeriod(week, tz, { kind: 'same_length' });
  assert.equal(sameLength.fromMs, week.fromMs - (7 * DAY - HOUR));
  const days = previousPeriod(week, tz, { kind: 'local_days' });
  assert.deepEqual(days, { fromMs: startOfLocalDay('2026-03-16', tz), toMs: week.fromMs });
  assert.equal(days.toMs - days.fromMs, 7 * DAY);
  // calendar March has 743 hours in Berlin; the previous month is February, 672 hours
  const march = { fromMs: startOfLocalDay('2026-03-01', tz), toMs: startOfLocalDay('2026-04-01', tz) };
  const feb = previousPeriod(march, tz, { kind: 'local_months' });
  assert.deepEqual(feb, { fromMs: startOfLocalDay('2026-02-01', tz), toMs: march.fromMs });
  assert.equal(feb.toMs - feb.fromMs, 28 * DAY);
  // two months back across a year boundary
  const q = { fromMs: startOfLocalDay('2026-02-01', tz), toMs: startOfLocalDay('2026-04-01', tz) };
  assert.equal(previousPeriod(q, tz, { kind: 'local_months' }).fromMs, startOfLocalDay('2025-12-01', tz));
  // explicit
  assert.deepEqual(previousPeriod(week, tz, { kind: 'explicit', fromMs: 10, toMs: 20 }), { fromMs: 10, toMs: 20 });
  assert.throws(() => previousPeriod(week, tz, { kind: 'explicit', fromMs: 10, toMs: week.fromMs + 1 }), RangeError);
  assert.throws(() => previousPeriod(week, tz, { kind: 'explicit', fromMs: 20, toMs: 10 }), RangeError);
  assert.throws(() => previousPeriod(week, tz, { kind: 'explicit', fromMs: Number.NaN, toMs: 10 }), RangeError);
  // alignment is required for local periods
  throwsCode(() => previousPeriod({ fromMs: week.fromMs + HOUR, toMs: week.toMs }, tz, { kind: 'local_days' }), 'unaligned_period');
  throwsCode(() => previousPeriod({ fromMs: week.fromMs, toMs: week.toMs + HOUR }, tz, { kind: 'local_days' }), 'unaligned_period');
  throwsCode(() => previousPeriod(week, tz, { kind: 'local_months' }), 'unaligned_period');
  throwsCode(() => previousPeriod({ fromMs: march.fromMs, toMs: startOfLocalDay('2026-04-15', tz) }, tz, { kind: 'local_months' }), 'unaligned_period');
});

test('analytics compares the DST week with the whole previous week', () => {
  const tz = 'Europe/Berlin';
  const period = { fromMs: startOfLocalDay('2026-03-23', tz), toMs: startOfLocalDay('2026-03-30', tz) };
  const prevStart = startOfLocalDay('2026-03-16', tz);
  // 00:30 local on 16 March is inside a whole previous week, but outside a "167 hours" previous week
  const a = computeAnalytics({
    ...base, timeZone: tz, period, previous: { kind: 'local_days' },
    incidents: [inc('first', 'critical', prevStart + 30 * MIN, null, null), inc('now', 'critical', period.fromMs + HOUR, null, null)],
  });
  assert.equal(a.count.previous, 1);
  assert.deepEqual(a.previousPeriod, { fromMs: prevStart, toMs: period.fromMs });
  assert.equal(computeAnalytics({ ...base, timeZone: tz, period, previous: { kind: 'same_length' }, incidents: [inc('first', 'critical', prevStart + 30 * MIN, null, null)] }).count.previous, 0);
  assert.equal(a.perDay.length, 7);
});

test('analytics by calendar month', () => {
  const tz = 'Europe/Berlin';
  const period = { fromMs: startOfLocalDay('2026-03-01', tz), toMs: startOfLocalDay('2026-04-01', tz) };
  const a = computeAnalytics({
    ...base, timeZone: tz, period, previous: { kind: 'local_months' },
    incidents: [
      inc('feb1', 'critical', startOfLocalDay('2026-02-01', tz), null, null),
      inc('jan', 'critical', startOfLocalDay('2026-02-01', tz) - 1, null, null),
      inc('mar', 'warning', startOfLocalDay('2026-03-31', tz) + 23 * HOUR, null, null),
    ],
  });
  assert.equal(a.count.previous, 1);
  assert.equal(a.count.current, 1);
  assert.equal(a.perDay.length, 31);
  assert.equal(a.perDay[30]?.warning, 1);
});

test('suppressed alerts and noisy checks', () => {
  const al = (checkId: string, atMs: number, suppressed = false) => ({ checkId, atMs, suppressed });
  const a = computeAnalytics({
    ...base,
    alerts: [
      al('b', from + 1), al('b', from + 2, true), al('b', from + 3, true),
      al('a', from + 1), al('a', from + 2), al('a', from + 3),
      al('quiet', from + 1), al('quiet', from + 2),
      al('b', from - 1), al('b', to, true), // outside the period
      al('z', from + 1), al('z', from + 2), al('z', from + 3), al('z', from + 4),
    ],
  });
  assert.equal(a.suppressedAlerts, 2);
  // by count, then by check id
  assert.deepEqual(a.noisyChecks, [
    { checkId: 'z', alerts: 4, suppressed: 0 },
    { checkId: 'a', alerts: 3, suppressed: 0 },
    { checkId: 'b', alerts: 3, suppressed: 2 },
  ]);
  const limited = computeAnalytics({ ...base, noisy: { minAlerts: 3, limit: 1 }, alerts: a.noisyChecks.flatMap((n) => Array.from({ length: n.alerts }, () => al(n.checkId, from + 1))) });
  assert.deepEqual(limited.noisyChecks.map((n) => n.checkId), ['z']);
  assert.deepEqual(computeAnalytics({ ...base, noisy: { minAlerts: 3, limit: 0 }, alerts: [al('z', from), al('z', from), al('z', from)] }).noisyChecks, []);
  assert.equal(computeAnalytics({ ...base, noisy: { minAlerts: 4, limit: 9 }, alerts: [al('z', from), al('z', from), al('z', from)] }).noisyChecks.length, 0);
  assert.equal(computeAnalytics({ ...base, noisy: { minAlerts: 3, limit: 9 }, alerts: [al('z', from), al('z', from), al('z', from)] }).noisyChecks.length, 1);
});

test('on-call load: night with minutes, sorting, end of the night excluded', () => {
  const at = (hourMsk: number, minute: number, d = 0) => from + d * DAY + hourMsk * HOUR + minute * MIN;
  const pg = (userId: string, atMs: number) => ({ userId, atMs });
  const pages = [
    pg('zoe', at(23, 0)), pg('zoe', at(2, 0)), pg('zoe', at(7, 59)), pg('zoe', at(8, 0)), pg('zoe', at(12, 0)), // 22:00..08:00
    pg('boris', at(21, 59, 1)), pg('boris', at(22, 0, 1)), // 22:00 is night
    pg('carl', at(1, 0)), pg('dina', at(1, 0)), // ties by user id
  ];
  const a = computeAnalytics({ ...base, pages });
  assert.deepEqual(a.onCallLoad, [
    { userId: 'zoe', pages: 5, nightPages: 3, nightShare: 0.6 },
    { userId: 'boris', pages: 2, nightPages: 1, nightShare: 0.5 },
    { userId: 'carl', pages: 1, nightPages: 1, nightShare: 1 },
    { userId: 'dina', pages: 1, nightPages: 1, nightShare: 1 },
  ]);
  // a daytime "night" 09:00..18:00 that does not wrap
  const day = computeAnalytics({ ...base, pages, night: { fromMinuteOfDay: 9 * 60, toMinuteOfDay: 18 * 60 } });
  assert.equal(day.onCallLoad.find((u) => u.userId === 'zoe')?.nightPages, 1);
  // a night that does not wrap: the end minute is outside
  const noWrap = computeAnalytics({
    ...base, night: { fromMinuteOfDay: 9 * 60, toMinuteOfDay: 18 * 60 },
    pages: [pg('u', at(9, 0)), pg('u', at(17, 59)), pg('u', at(18, 0)), pg('u', at(8, 59))],
  });
  assert.equal(noWrap.onCallLoad[0]?.nightPages, 2);
  // night with half hours: 22:30 .. 06:30
  const half = { fromMinuteOfDay: 22 * 60 + 30, toMinuteOfDay: 6 * 60 + 30 };
  const edge = computeAnalytics({
    ...base, night: half,
    pages: [pg('u', at(22, 29)), pg('u', at(22, 30)), pg('u', at(6, 29)), pg('u', at(6, 30)), pg('u', at(0, 0))],
  });
  assert.equal(edge.onCallLoad[0]?.nightPages, 3);
});

test('night is judged in the local time of a half-hour zone', () => {
  const tz = 'Asia/Kolkata'; // UTC+5:30
  const periodStart = startOfLocalDay('2026-03-10', tz);
  const period = { fromMs: periodStart, toMs: periodStart + 2 * DAY };
  const page = (h: number, m: number) => ({ userId: 'u', atMs: periodStart + h * HOUR + m * MIN });
  const a = computeAnalytics({
    ...base, timeZone: tz, period, night: { fromMinuteOfDay: 22 * 60 + 30, toMinuteOfDay: 6 * 60 },
    pages: [page(22, 29), page(22, 30), page(5, 59), page(6, 0)],
  });
  assert.equal(a.onCallLoad[0]?.nightPages, 2);
  assert.deepEqual(a.perDay.map((d) => d.day), ['2026-03-10', '2026-03-11']);
});

test('analytics rejects bad parameters and bad records', () => {
  assert.throws(() => computeAnalytics({ ...base, period: { fromMs: to, toMs: from } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, period: { fromMs: from, toMs: from } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, period: { fromMs: Number.NaN, toMs: to } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, period: { fromMs: from, toMs: Number.POSITIVE_INFINITY } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, night: { fromMinuteOfDay: 300, toMinuteOfDay: 300 } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, night: { fromMinuteOfDay: 22, toMinuteOfDay: 1440 } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, night: { fromMinuteOfDay: -1, toMinuteOfDay: 5 } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, night: { fromMinuteOfDay: 1.5, toMinuteOfDay: 5 } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, noisy: { minAlerts: 0, limit: 1 } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, noisy: { minAlerts: 1, limit: -1 } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, timeZone: 'Nope/Nope' }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, pages: [{ userId: 'u', atMs: Number.NaN }] }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, pages: [{ userId: 'u', atMs: Number.POSITIVE_INFINITY }] }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, alerts: [{ checkId: 'c', atMs: Number.NaN, suppressed: false }] }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, incidents: [inc('x', 'critical', Number.NaN, null, null)] }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, incidents: [inc('x', 'critical', from, Number.POSITIVE_INFINITY, null)] }), RangeError);
  throwsCode(() => computeAnalytics({ ...base, incidents: [JSON.parse('{"id":"x","checkId":"c","severity":"urgent","startedAtMs":1,"ackedAtMs":null,"ackedBy":null,"resolvedAtMs":null,"maintenance":false}')] }), 'unknown_severity');
});
