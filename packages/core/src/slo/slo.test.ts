import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  availabilitySli, budgetMsFor, buildHeatmap, buildUptimeStrip, burnDownSeries, burnRate, classify, componentState,
  computeAnalytics, DEFAULT_BURN_RULES, errorBudget, errorBudgetFromCounts, evaluateBurnAlerts, fillDays,
  forecastExhaustion, HEATMAP_DAYS, latencySli, pageState, percentile, percentiles, sliFromCounts, uptimePercent,
  worstState,
} from './index.ts';
import type { AnalyticsInput, DayAggregate } from './index.ts';
import { addDays, dayNumber, localDayHour, weekdayOf } from './day.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

test('99.5% over 30 days is 216 minutes', () => {
  assert.equal(budgetMsFor(99_500, 30), 216 * MIN);
  assert.equal(budgetMsFor(99_900, 30), 43.2 * MIN);
  assert.equal(budgetMsFor(100_000, 30), 0);
});

test('budget verdict edges are exact', () => {
  const b = 216 * MIN;
  const at = (usedMs: number) => errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs });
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
  assert.equal(over.leftShare, 0);
  assert.equal(at(b / 2).leftShare, 0.5);
});

test('a 100% target has no budget and is exhausted', () => {
  assert.equal(errorBudget({ targetMilli: 100_000, windowDays: 30, usedMs: 0 }).verdict, 'exhausted');
});

test('budget rejects bad input', () => {
  assert.throws(() => budgetMsFor(99.5, 30), RangeError);
  assert.throws(() => budgetMsFor(100_001, 30), RangeError);
  assert.throws(() => budgetMsFor(-1, 30), RangeError);
  assert.throws(() => budgetMsFor(99_500, 0), RangeError);
  assert.throws(() => budgetMsFor(99_500, 1.5), RangeError);
  assert.throws(() => errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs: -1 }), RangeError);
  assert.throws(() => errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs: Number.NaN }), RangeError);
});

test('budget from counts: no data, edges', () => {
  assert.deepEqual(errorBudgetFromCounts({ targetMilli: 99_000, good: 0, total: 0 }), { status: 'no_data' });
  // 1000 events at 99% allow 10 failures
  const at = (bad: number) => errorBudgetFromCounts({ targetMilli: 99_000, good: 1000 - bad, total: 1000 });
  const r = at(2);
  assert.equal(r.status === 'ok' && r.budgetEvents, 10);
  assert.equal(r.status === 'ok' && r.verdict, 'normal'); // exactly 80% left
  assert.equal(at(3).status === 'ok' && (at(3) as { verdict: string }).verdict, 'normal');
  assert.equal((at(8) as { verdict: string }).verdict, 'normal'); // exactly 20% left
  assert.equal((at(9) as { verdict: string }).verdict, 'warning');
  assert.equal((at(10) as { verdict: string }).verdict, 'exhausted');
  assert.throws(() => errorBudgetFromCounts({ targetMilli: 99_000, good: 5, total: 4 }), RangeError);
});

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
  assert.throws(() => latencySli([1], 0), RangeError);
  assert.throws(() => latencySli([-1], 300), RangeError);
  assert.throws(() => sliFromCounts(3, 2), RangeError);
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
  assert.throws(() => uptimePercent(2, 1), RangeError);
});

test('burn rate', () => {
  assert.deepEqual(burnRate(99_000, 0, 0), { status: 'no_data' });
  assert.deepEqual(burnRate(99_000, 1, 100), { status: 'ok', rate: 1 });
  assert.deepEqual(burnRate(99_000, 14, 100), { status: 'ok', rate: 14 });
  assert.deepEqual(burnRate(99_000, 0, 100), { status: 'ok', rate: 0 });
  assert.deepEqual(burnRate(100_000, 1, 100), { status: 'ok', rate: Number.POSITIVE_INFINITY });
  assert.deepEqual(burnRate(100_000, 0, 100), { status: 'ok', rate: 0 });
  assert.throws(() => burnRate(99_000, 5, 4), RangeError);
});

test('multi-window burn alerts fire at the factor, not below it', () => {
  const t = 99_000; // 1% allowed
  const w = (windowMs: number, bad: number, total: number) => ({ windowMs, bad, total });
  const firing = (windows: ReturnType<typeof w>[]) =>
    evaluateBurnAlerts(t, DEFAULT_BURN_RULES, windows).filter((a) => a.firing).map((a) => a.ruleId);

  assert.deepEqual(firing([w(HOUR, 14, 100), w(6 * HOUR, 0, 600), w(72 * HOUR, 0, 7200)]), ['x14-1h']);
  assert.deepEqual(firing([w(HOUR, 13, 100)]), []);
  assert.deepEqual(firing([w(6 * HOUR, 36, 600)]), ['x6-6h']);
  assert.deepEqual(firing([w(6 * HOUR, 35, 600)]), []);
  const d = evaluateBurnAlerts(t, DEFAULT_BURN_RULES, [w(72 * HOUR, 72, 7200)]);
  assert.deepEqual(d.filter((a) => a.firing).map((a) => [a.ruleId, a.severity]), [['x1-3d', 'warning']]);
  assert.equal(d[0]?.rate, null); // no data in the 1 h window
  assert.equal(d[0]?.firing, false);
  // empty windows never fire, also with a 100% target
  assert.deepEqual(firing([w(HOUR, 0, 0)]), []);
  assert.deepEqual(evaluateBurnAlerts(100_000, DEFAULT_BURN_RULES, [w(HOUR, 0, 10)]).filter((a) => a.firing), []);
  assert.equal(evaluateBurnAlerts(100_000, DEFAULT_BURN_RULES, [w(HOUR, 1, 10)])[0]?.firing, true);
});

test('burn rules are parameters', () => {
  const rules = [{ id: 'x2-2h', windowMs: 2 * HOUR, factor: 2, severity: 'warning' as const }];
  const res = evaluateBurnAlerts(99_000, rules, [{ windowMs: 2 * HOUR, bad: 2, total: 100 }]);
  assert.equal(res[0]?.firing, true);
  assert.throws(() => evaluateBurnAlerts(99_000, [{ id: 'bad', windowMs: 0, factor: 1, severity: 'warning' }], []), RangeError);
});

test('forecast of budget exhaustion', () => {
  const budgetMs = 216 * MIN;
  const windowMs = 30 * DAY;
  // rate 1: the rest of the budget lasts the rest of the window
  assert.deepEqual(forecastExhaustion({ budgetMs, usedMs: budgetMs / 2, windowMs, rate: 1, nowMs: 1000 }), {
    status: 'at', atMs: 1000 + 15 * DAY,
  });
  assert.deepEqual(forecastExhaustion({ budgetMs, usedMs: budgetMs / 2, windowMs, rate: 2, nowMs: 0 }), { status: 'at', atMs: 7.5 * DAY });
  assert.deepEqual(forecastExhaustion({ budgetMs, usedMs: 0, windowMs, rate: 0, nowMs: 0 }), { status: 'will_not_exhaust' });
  assert.deepEqual(forecastExhaustion({ budgetMs, usedMs: budgetMs, windowMs, rate: 0, nowMs: 5 }), { status: 'exhausted', atMs: 5 });
  assert.deepEqual(forecastExhaustion({ budgetMs, usedMs: 1, windowMs, rate: Infinity, nowMs: 5 }), { status: 'at', atMs: 5 });
  assert.deepEqual(forecastExhaustion({ budgetMs: 0, usedMs: 0, windowMs, rate: 1, nowMs: 5 }), { status: 'exhausted', atMs: 5 });
  assert.throws(() => forecastExhaustion({ budgetMs, usedMs: 0, windowMs: 0, rate: 1, nowMs: 0 }), RangeError);
});

test('burn-down series is cumulative and clamps at zero', () => {
  const budgetMs = 100;
  const buckets = [
    { startMs: 0, endMs: 10, downMs: 20 },
    { startMs: 10, endMs: 20, downMs: 0 },
    { startMs: 20, endMs: 30, downMs: 100 },
  ];
  const s = burnDownSeries({ budgetMs, windowStartMs: 0, windowMs: 40, buckets });
  assert.deepEqual(s.map((p) => p.usedMs), [0, 20, 20, 120]);
  assert.deepEqual(s.map((p) => p.leftMs), [100, 80, 80, 0]);
  assert.deepEqual(s.map((p) => p.leftShare), [1, 0.8, 0.8, 0]);
  assert.deepEqual(s.map((p) => p.idealLeftMs), [100, 75, 50, 25]);
  assert.deepEqual(burnDownSeries({ budgetMs, windowStartMs: 0, windowMs: 40, buckets: [] }).length, 1);
  assert.throws(() => burnDownSeries({ budgetMs, windowStartMs: 0, windowMs: 40, buckets: [{ startMs: 5, endMs: 10, downMs: 0 }] }), RangeError);
  assert.throws(() => burnDownSeries({ budgetMs, windowStartMs: 0, windowMs: 40, buckets: [{ startMs: 0, endMs: 50, downMs: 0 }] }), RangeError);
});

test('day arithmetic', () => {
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addDays('2023-02-28', 1), '2023-03-01');
  assert.equal(addDays('2026-01-01', -1), '2025-12-31');
  assert.equal(weekdayOf('1970-01-01'), 4);
  assert.equal(weekdayOf('2026-12-01'), 2); // Tuesday
  assert.equal(dayNumber('1970-01-02'), 1);
  assert.throws(() => dayNumber('2023-02-29'), RangeError);
  assert.throws(() => dayNumber('2023-2-1'), RangeError);
  assert.deepEqual(localDayHour(Date.UTC(2026, 0, 1, 22, 30), 'Europe/Moscow'), { day: '2026-01-02', hour: 1 });
  assert.deepEqual(localDayHour(Date.UTC(2026, 0, 1, 0, 0), 'UTC'), { day: '2026-01-01', hour: 0 });
  assert.throws(() => localDayHour(0, 'Not/AZone'), RangeError);
});

const day = (d: string, good: number, total: number): DayAggregate => ({ day: d, good, total });

test('strip states: none, up, degraded, down', () => {
  const down = 50_000; // below 50% good is down
  assert.equal(classify(0, 0, down), 'none');
  assert.equal(classify(10, 10, down), 'up');
  assert.equal(classify(9, 10, down), 'degraded');
  assert.equal(classify(5, 10, down), 'degraded'); // exactly 50% is not below
  assert.equal(classify(4, 10, down), 'down');
  assert.equal(classify(0, 10, down), 'down');
  assert.throws(() => classify(1, 1, 1.5), RangeError);
});

test('fillDays pads missing days with no data and rejects duplicates', () => {
  const cells = fillDays([day('2026-03-02', 1, 1)], '2026-03-03', 3);
  assert.deepEqual(cells.map((c) => [c.day, c.total]), [['2026-03-01', 0], ['2026-03-02', 1], ['2026-03-03', 0]]);
  assert.throws(() => fillDays([day('2026-03-02', 1, 1), day('2026-03-02', 1, 1)], '2026-03-03', 3), RangeError);
  assert.throws(() => fillDays([], '2026-03-03', 0), RangeError);
});

test('90 day strip with 1 day per bar', () => {
  const end = '2026-12-01';
  const days = [day(end, 10, 10), day(addDays(end, -1), 9, 10), day(addDays(end, -2), 0, 10), day(addDays(end, -3), 0, 0)];
  const strip = buildUptimeStrip({ days, endDay: end, barCount: 90, daysPerBar: 1, downBelowMilli: 50_000 });
  assert.equal(strip.bars.length, 90);
  assert.deepEqual(strip.bars.slice(-4).map((b) => b.state), ['none', 'down', 'degraded', 'up']);
  assert.equal(strip.bars[0]?.state, 'none');
  assert.equal(strip.bars[89]?.toDay, end);
  assert.equal(strip.bars[0]?.fromDay, addDays(end, -89));
  assert.equal(strip.good, 19);
  assert.equal(strip.total, 30);
  assert.equal(strip.uptimePercent, 63.33);
});

test('days per bar is a parameter (Q-09)', () => {
  const end = '2026-12-01';
  const days = [day(end, 10, 10), day(addDays(end, -1), 0, 10), day(addDays(end, -2), 10, 10), day(addDays(end, -3), 10, 10)];
  const two = buildUptimeStrip({ days, endDay: end, barCount: 45, daysPerBar: 2, downBelowMilli: 50_000 });
  assert.equal(two.bars.length, 45);
  const last = two.bars[44];
  assert.equal(last?.fromDay, addDays(end, -1));
  assert.equal(last?.toDay, end);
  assert.equal(last?.state, 'down'); // worst day wins
  assert.equal(last?.uptimePercent, 50);
  assert.equal(two.bars[43]?.state, 'up');
  const three = buildUptimeStrip({ days, endDay: end, barCount: 30, daysPerBar: 3, downBelowMilli: 50_000 });
  assert.equal(three.bars.length, 30);
  assert.equal(three.bars[29]?.fromDay, addDays(end, -2));
  assert.throws(() => buildUptimeStrip({ days, endDay: end, barCount: 90, daysPerBar: 0, downBelowMilli: 1 }), RangeError);
  assert.throws(() => buildUptimeStrip({ days, endDay: end, barCount: 0, daysPerBar: 1, downBelowMilli: 1 }), RangeError);
});

test('a bar with one failed check of a million is below 100 and degraded', () => {
  const end = '2026-12-01';
  const strip = buildUptimeStrip({ days: [day(end, 999_999, 1_000_000)], endDay: end, barCount: 1, daysPerBar: 1, downBelowMilli: 50_000 });
  assert.equal(strip.bars[0]?.uptimePercent, 99.99);
  assert.equal(strip.bars[0]?.state, 'degraded');
});

test('a bar of no-data days stays none, mixed with up it is up', () => {
  const end = '2026-12-01';
  const s = buildUptimeStrip({ days: [day(end, 5, 5)], endDay: end, barCount: 1, daysPerBar: 2, downBelowMilli: 1 });
  assert.equal(s.bars[0]?.state, 'up');
  const empty = buildUptimeStrip({ days: [], endDay: end, barCount: 1, daysPerBar: 2, downBelowMilli: 1 });
  assert.equal(empty.bars[0]?.state, 'none');
  assert.equal(empty.bars[0]?.uptimePercent, null);
  assert.equal(empty.uptimePercent, null);
});

test('91 day heat map', () => {
  assert.equal(HEATMAP_DAYS, 91);
  const end = '2026-12-01';
  const cells = buildHeatmap({ days: [day(end, 9, 10)], endDay: end, count: HEATMAP_DAYS, downBelowMilli: 50_000 });
  assert.equal(cells.length, 91);
  assert.equal(cells[0]?.day, addDays(end, -90));
  const last = cells[90];
  assert.equal(last?.state, 'degraded');
  assert.equal(last?.weekday, 2);
  assert.equal(last?.uptimePercent, 90);
  assert.equal(cells[89]?.state, 'none');
  assert.equal(cells[89]?.uptimePercent, null);
});

test('status page: worst open incident of the services', () => {
  const c = { id: 'api', serviceIds: ['s1', 's2'] };
  assert.equal(componentState(c, []), 'operational');
  assert.equal(componentState(c, [{ serviceIds: ['other'], severity: 'critical' }]), 'operational');
  assert.equal(componentState(c, [{ serviceIds: ['s1'], severity: 'warning' }]), 'degraded');
  assert.equal(componentState(c, [{ serviceIds: ['s1'], severity: 'critical' }]), 'partial_outage');
  assert.equal(componentState(c, [{ serviceIds: ['s1', 's2'], severity: 'critical' }]), 'major_outage');
  assert.equal(componentState(c, [{ serviceIds: ['s1'], severity: 'critical' }, { serviceIds: ['s2'], severity: 'warning' }]), 'partial_outage');
  assert.equal(componentState(c, [{ serviceIds: ['s1'], severity: 'warning', stateOverride: 'major_outage' }]), 'major_outage');
  assert.equal(componentState(c, [{ serviceIds: ['s1'], severity: 'critical', maintenance: true }]), 'maintenance');
});

test('status page: maintenance is below real incidents and above operational', () => {
  const c = { id: 'api', serviceIds: ['s1'] };
  assert.equal(componentState(c, [], [{ serviceIds: ['s1'] }]), 'maintenance');
  assert.equal(componentState(c, [], [{ serviceIds: ['zzz'] }]), 'operational');
  assert.equal(componentState(c, [{ serviceIds: ['s1'], severity: 'warning' }], [{ serviceIds: ['s1'] }]), 'degraded');
});

test('status page: whole page is the worst component; empty page is operational', () => {
  const comps = [{ id: 'a', serviceIds: ['s1'] }, { id: 'b', serviceIds: ['s2'] }];
  const p = pageState(comps, [{ serviceIds: ['s2'], severity: 'critical' }], [{ serviceIds: ['s1'] }]);
  assert.equal(p.state, 'major_outage');
  assert.deepEqual(p.components, [{ id: 'a', state: 'maintenance' }, { id: 'b', state: 'major_outage' }]);
  assert.equal(pageState([], []).state, 'operational');
  assert.equal(worstState([]), 'operational');
  assert.equal(worstState(['degraded', 'maintenance']), 'degraded');
});

test('percentiles use nearest rank', () => {
  const s = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.deepEqual(percentiles(s), { p50: 50, p95: 95, p99: 99 });
  assert.equal(percentile([5, 1, 3], 50), 3);
  assert.equal(percentile([5, 1, 3], 100), 5);
  assert.equal(percentile([5, 1, 3], 1), 1);
  assert.equal(percentile([7], 99), 7);
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([], 50), null);
  assert.equal(percentiles([]), null);
  const input = [3, 1, 2];
  percentiles(input);
  assert.deepEqual(input, [3, 1, 2]); // not sorted in place
  assert.throws(() => percentile([1], 0), RangeError);
  assert.throws(() => percentile([1], 101), RangeError);
  assert.throws(() => percentile([1, Number.NaN], 50), RangeError);
});

// Period: 2026-03-10 00:00 .. 2026-03-12 00:00 Moscow (UTC+3), previous period the two days before.
const MSK = 3 * HOUR;
const from = Date.UTC(2026, 2, 10) - MSK;
const to = Date.UTC(2026, 2, 12) - MSK;
const base: AnalyticsInput = {
  incidents: [], alerts: [], pages: [], period: { fromMs: from, toMs: to }, timeZone: 'Europe/Moscow',
  night: { fromHour: 22, toHour: 8 }, noisy: { minAlerts: 3, limit: 5 },
};
const inc = (id: string, severity: 'warning' | 'critical', at: number, ack: number | null, res: number | null) => ({
  id, checkId: 'c', severity, startedAtMs: at, ackedAtMs: ack === null ? null : at + ack, resolvedAtMs: res === null ? null : at + res,
});

test('analytics of an empty period divides by nothing', () => {
  const a = computeAnalytics(base);
  assert.deepEqual(a.count, { current: 0, previous: 0, delta: 0, deltaShare: null });
  assert.deepEqual(a.mtta, { current: null, previous: null, delta: null, deltaShare: null });
  assert.deepEqual(a.mttr, { current: null, previous: null, delta: null, deltaShare: null });
  assert.equal(a.suppressedAlerts, 0);
  assert.deepEqual(a.noisyChecks, []);
  assert.deepEqual(a.onCallLoad, []);
  assert.deepEqual(a.perDay, [
    { day: '2026-03-10', warning: 0, critical: 0 },
    { day: '2026-03-11', warning: 0, critical: 0 },
  ]);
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

test('an end before the start is left out of the means', () => {
  const a = computeAnalytics({ ...base, incidents: [{ ...inc('x', 'critical', from + HOUR, 1, 1), ackedAtMs: from, resolvedAtMs: from + HOUR + 10 * MIN }] });
  assert.equal(a.mtta.current, null);
  assert.equal(a.mttr.current, 10 * MIN);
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
  assert.deepEqual(a.noisyChecks, [
    { checkId: 'z', alerts: 4, suppressed: 0 },
    { checkId: 'a', alerts: 3, suppressed: 0 },
    { checkId: 'b', alerts: 3, suppressed: 2 },
  ]);
  const limited = computeAnalytics({ ...base, noisy: { minAlerts: 3, limit: 1 }, alerts: a.noisyChecks.flatMap((n) => Array.from({ length: n.alerts }, () => al(n.checkId, from + 1))) });
  assert.deepEqual(limited.noisyChecks.map((n) => n.checkId), ['z']);
  assert.deepEqual(computeAnalytics({ ...base, noisy: { minAlerts: 3, limit: 0 }, alerts: [al('z', from), al('z', from), al('z', from)] }).noisyChecks, []);
});

test('on-call load with night hours as a parameter', () => {
  const at = (hourMsk: number, d = 0) => from + d * DAY + hourMsk * HOUR + 15 * MIN;
  const pg = (userId: string, atMs: number) => ({ userId, atMs });
  const pages = [
    pg('anna', at(23)), pg('anna', at(2)), pg('anna', at(7)), pg('anna', at(8)), pg('anna', at(12)), // 22..8: 23, 2, 7 are night
    pg('boris', at(21, 1)), pg('boris', at(22, 1)),
    pg('anna', from - 1), pg('anna', to), // outside
  ];
  const a = computeAnalytics({ ...base, pages });
  assert.deepEqual(a.onCallLoad, [
    { userId: 'anna', pages: 5, nightPages: 3, nightShare: 0.6 },
    { userId: 'boris', pages: 2, nightPages: 1, nightShare: 0.5 },
  ]);
  // the same pages with a daytime "night" 9..18
  const day = computeAnalytics({ ...base, pages, night: { fromHour: 9, toHour: 18 } });
  assert.equal(day.onCallLoad.find((u) => u.userId === 'anna')?.nightPages, 1);
});

test('analytics rejects bad parameters', () => {
  assert.throws(() => computeAnalytics({ ...base, period: { fromMs: to, toMs: from } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, night: { fromHour: 5, toHour: 5 } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, night: { fromHour: 22, toHour: 24 } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, noisy: { minAlerts: 0, limit: 1 } }), RangeError);
  assert.throws(() => computeAnalytics({ ...base, timeZone: 'Nope/Nope' }), RangeError);
});
