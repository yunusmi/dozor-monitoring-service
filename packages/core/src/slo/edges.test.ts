// Edges found by the independent review: malformed input, exact verdicts, zones far from UTC, stable bars.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  availabilitySli, budgetMsFor, buildHeatmap, buildUptimeStrip, burnDownSeries, classify, componentState, computeAnalytics,
  DEFAULT_BURN_RULES, errorBudget, errorBudgetFromCounts, evaluateBurnAlerts, fillDays, formatTargetMilli, MAX_BUCKETS, MAX_STRIP_DAYS,
  pageState, parseTargetMilli, percentile, previousPeriod, SloError, uptimePercent, validateBurnRules, worstState,
} from './index.ts';
import type {
  AnalyticsInput, BurnRule, ErrorBudget, IncidentRecord, OpenIncident, SloErrorCode, StatusPolicy, StripParams,
} from './index.ts';
import { addDays, dayKey, dayNumber, firstDayOfMonthIndex, localDayExists, localTime, startOfLocalDay } from './day.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function throwsCode(fn: () => unknown, code: SloErrorCode): void {
  assert.throws(fn, (e: unknown) => e instanceof SloError && e.code === code);
}

const bad = (fn: () => unknown): void => throwsCode(fn, 'invalid_input');

function ok(b: ErrorBudget): Extract<ErrorBudget, { status: 'ok' }> {
  if (b.status !== 'ok') assert.fail('expected a budget, got no_data');
  return b;
}

// ---------------------------------------------------------------- budget

test('budget from counts: the amounts agree with the exact verdict', () => {
  const of = (targetMilli: number, bad: number, total: number, windowDays = 30) =>
    ok(errorBudgetFromCounts({ targetMilli, windowDays, good: total - bad, total }));
  const total = Number.MAX_SAFE_INTEGER;
  // 1% of 2^53 - 1 is 90_071_992_547_409.91 failures: the last one before it leaves 0.026 us of the budget
  const last = of(99_000, 90_071_992_547_409, total);
  assert.equal(last.verdict, 'warning');
  assert.ok(last.leftMs > 0);
  assert.equal(last.overMs, 0);
  const first = of(99_000, 90_071_992_547_410, total);
  assert.equal(first.verdict, 'exhausted');
  assert.equal(first.leftMs, 0);
  assert.ok(first.overMs > 0);
  // floats put this one at 0 ms left (and the share used by display at 6.6e-17) while the budget is not spent
  const tight = of(1, 9_007_109_182_748_443, total, 90);
  assert.deepEqual([tight.verdict, tight.leftMs, tight.overMs], ['warning', 1, 0]);
  // and this one at exactly 20% left, which would be normal
  const twenty = of(1, 7_205_687_346_198_755, total, 90);
  assert.equal(twenty.verdict, 'warning');
  assert.ok(twenty.leftMs * 5 < twenty.budgetMs);
  // exactly spent: neither left nor over
  const exact = of(99_000, 10, 1000);
  assert.deepEqual([exact.verdict, exact.leftMs, exact.overMs, exact.usedMs], ['exhausted', 0, 0, exact.budgetMs]);
  // 20% edge: 72_057_594_037_927.93 failures
  const normal = of(99_000, 72_057_594_037_927, total);
  assert.equal(normal.verdict, 'normal');
  assert.ok(normal.leftMs * 5 >= normal.budgetMs);
  const warning = of(99_000, 72_057_594_037_928, total);
  assert.equal(warning.verdict, 'warning');
  assert.ok(warning.leftMs * 5 < warning.budgetMs);
});

test('budget from counts: whole ms and the same invariants for every small sample', () => {
  for (const targetMilli of [0, 33_333, 66_667, 92_857, 99_000, 99_500, 99_999]) {
    for (const windowDays of [1, 7, 30]) {
      for (let total = 1; total <= 40; total++) {
        for (let failed = 0; failed <= total; failed++) {
          const b = ok(errorBudgetFromCounts({ targetMilli, windowDays, good: total - failed, total }));
          for (const v of [b.usedMs, b.leftMs, b.overMs]) assert.ok(Number.isSafeInteger(v) && v >= 0, `${v}`);
          assert.equal(b.usedMs + b.leftMs - b.overMs, b.budgetMs);
          assert.ok(Math.abs(b.usedMs - (failed / total) * windowDays * DAY) <= 1);
          assert.equal(b.verdict === 'exhausted', b.leftMs === 0);
          assert.equal(b.verdict === 'warning', b.leftMs > 0 && b.leftMs * 5 < b.budgetMs);
          if (b.overMs > 0) assert.equal(b.verdict, 'exhausted');
        }
      }
    }
  }
});

test('budget from counts uses its own window', () => {
  const at = (windowDays: number) => ok(errorBudgetFromCounts({ targetMilli: 99_000, windowDays, good: 995, total: 1000 }));
  assert.deepEqual([at(7).budgetMs, at(7).usedMs, at(7).leftMs], [7 * DAY * 0.01, 7 * DAY * 0.005, 7 * DAY * 0.005]);
  assert.deepEqual([at(90).budgetMs, at(90).usedMs, at(90).leftMs], [90 * DAY * 0.01, 90 * DAY * 0.005, 90 * DAY * 0.005]);
});

test('overMs is 0 while something is left and leftMs is 0 when overspent', () => {
  const b = 216 * MIN;
  const at = (usedMs: number) => ok(errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs, observedMs: 30 * DAY }));
  assert.equal(at(0).overMs, 0);
  assert.equal(at(b - 1).overMs, 0);
  assert.equal(at(b).overMs, 0);
  assert.equal(at(b + 1).overMs, 1);
  assert.equal(at(b + 1).leftMs, 0);
  const counts = (failed: number) => ok(errorBudgetFromCounts({ targetMilli: 99_000, windowDays: 30, good: 1000 - failed, total: 1000 }));
  assert.equal(counts(1).overMs, 0);
  assert.equal(counts(10).overMs, 0);
  assert.equal(counts(11).overMs, 30 * DAY * 0.001);
  assert.equal(counts(11).leftMs, 0);
});

test('downtime is judged to a microsecond, rounded to the nearest, and the amounts follow', () => {
  const b = 216 * MIN;
  const at = (usedMs: number) => ok(errorBudget({ targetMilli: 99_500, windowDays: 30, usedMs, observedMs: 30 * DAY }));
  assert.equal(at(b - 0.001).verdict, 'warning');
  assert.equal(at(b - 0.0006).verdict, 'warning');
  assert.equal(at(b - 0.0006).leftMs, 0.001);
  assert.equal(at(b - 0.0004).verdict, 'exhausted');
  assert.equal(at(b - 0.0004).leftMs, 0);
  assert.equal(at(b - 0.0004).usedMs, b);
  assert.equal(at(b + 0.0004).overMs, 0);
  assert.equal(at(b + 0.0006).overMs, 0.001);
  assert.equal(at(b * 0.8 + 0.0004).verdict, 'normal');
  assert.equal(at(b * 0.8 + 0.0006).verdict, 'warning');
});

test('uptime percentage is exact where floats are not: 57 of 100', () => {
  assert.equal(uptimePercent(57, 100), 57);
  assert.equal(uptimePercent(29, 100), 29);
  for (let g = 0; g <= 100; g++) assert.equal(uptimePercent(g, 100), g);
  for (let g = 0; g <= 10_000; g++) assert.equal(uptimePercent(g, 10_000), Number(`${Math.floor(g / 100)}.${String(g % 100).padStart(2, '0')}`));
});

test('a check result without a verdict is an error, not a success', () => {
  bad(() => availabilitySli([JSON.parse('{"ok":"false"}')]));
  bad(() => availabilitySli([JSON.parse('{}')]));
  bad(() => availabilitySli([JSON.parse('null')]));
  bad(() => availabilitySli(JSON.parse('{}') as never));
});

// ---------------------------------------------------------------- burn

const rule = (over: object = {}): BurnRule => ({ id: 'r', windowMs: HOUR, factor: 1, severity: 'warning', ...over });

test('a factor below 0.001 is rejected: it would fire without failures', () => {
  const w = [{ windowMs: HOUR, bad: 0, total: 1000 }];
  for (const factor of [1e-9, 1e-10, 0.0004, 0.0000001, Number.MIN_VALUE, 0, -1, -1e-9]) {
    bad(() => evaluateBurnAlerts(99_000, [rule({ factor })], w, 1));
    bad(() => validateBurnRules(99_000, [rule({ factor })]));
  }
  assert.equal(evaluateBurnAlerts(99_000, [rule({ factor: 0.001 })], w, 1)[0]?.firing, false);
  assert.equal(evaluateBurnAlerts(99_000, [rule({ factor: 0.001 })], [{ windowMs: HOUR, bad: 1, total: 100_000 }], 1)[0]?.firing, true);
});

test('the minimum sample is compared with the total, not with the failures', () => {
  const at = (failed: number, total: number, minEvents: number) =>
    evaluateBurnAlerts(99_000, [rule()], [{ windowMs: HOUR, bad: failed, total }], minEvents)[0];
  assert.equal(at(3, 100, 100)?.sample, 'enough');
  assert.equal(at(3, 100, 100)?.firing, true);
  assert.equal(at(3, 100, 101)?.sample, 'insufficient');
  assert.equal(at(3, 100, 101)?.firing, false);
  assert.equal(at(99, 100, 100)?.firing, true);
});

test('a rule that can never fire for the target is reported (x14 below about 92.86%)', () => {
  const x14 = DEFAULT_BURN_RULES[0];
  assert.ok(x14);
  assert.deepEqual(validateBurnRules(99_500, DEFAULT_BURN_RULES), []);
  assert.deepEqual(validateBurnRules(92_858, DEFAULT_BURN_RULES), []);
  assert.deepEqual(validateBurnRules(92_857, DEFAULT_BURN_RULES), [
    { ruleId: 'x14-1h', code: 'unreachable', factor: 14, maxRate: 100_000 / 7143 },
  ]);
  assert.deepEqual(validateBurnRules(50_000, DEFAULT_BURN_RULES).map((i) => [i.ruleId, i.maxRate]), [['x14-1h', 2], ['x6-6h', 2]]);
  assert.deepEqual(validateBurnRules(90_000, [rule({ factor: 10 })]), []); // exactly the rate of a total outage
  assert.equal(validateBurnRules(90_000, [rule({ factor: 10.001 })]).length, 1);
  assert.deepEqual(validateBurnRules(0, [rule()]), []);
  // the report is true: at a total outage exactly the reported rules are silent
  for (let t = 0; t < 100_000; t += 501) {
    const silent = validateBurnRules(t, DEFAULT_BURN_RULES).map((i) => i.ruleId);
    const alerts = evaluateBurnAlerts(t, DEFAULT_BURN_RULES, DEFAULT_BURN_RULES.map((r) => ({ windowMs: r.windowMs, bad: 500, total: 500 })), 1);
    assert.deepEqual(alerts.filter((a) => !a.firing).map((a) => a.ruleId), silent);
    assert.deepEqual(alerts.filter((a) => !a.reachable).map((a) => a.ruleId), silent);
  }
});

test('malformed rules, windows and buckets are typed errors', () => {
  bad(() => validateBurnRules(99_000, JSON.parse('null') as never));
  bad(() => validateBurnRules(99_000, [JSON.parse('null')]));
  bad(() => validateBurnRules(99_000, [rule({ id: undefined })]));
  bad(() => validateBurnRules(99_000, [rule({ id: '' })]));
  bad(() => validateBurnRules(99_000, [rule(), rule()]));
  bad(() => validateBurnRules(99_000, [rule({ severity: 'info' })]));
  bad(() => validateBurnRules(99_000, [rule({ severity: undefined })]));
  bad(() => validateBurnRules(99_000, [rule({ windowMs: 0 })]));
  bad(() => validateBurnRules(99_000, [rule({ windowMs: undefined })]));
  bad(() => validateBurnRules(99_000, [rule({ factor: undefined })]));
  throwsCode(() => validateBurnRules(100_000, [rule()]), 'target_without_budget');
  const many = (n: number) => Array.from({ length: n }, (_, i) => rule({ id: `r${i}` }));
  assert.deepEqual(validateBurnRules(99_000, many(100)), []);
  bad(() => validateBurnRules(99_000, many(101)));
  bad(() => evaluateBurnAlerts(99_000, [rule()], JSON.parse('null') as never, 1));
  bad(() => evaluateBurnAlerts(99_000, [rule()], [JSON.parse('null')], 1));
  const series = (buckets: unknown) => burnDownSeries({ budgetMs: 1, windowStartMs: 0, windowMs: MAX_BUCKETS + 1, buckets: buckets as never });
  bad(() => series(undefined));
  bad(() => series([null]));
  bad(() => series([{ startMs: 0, endMs: 10, observedMs: 10 }])); // no downMs: used to become NaN
  bad(() => series([{ startMs: 0, endMs: 10, downMs: 0 }]));
  const one = (n: number) => Array.from({ length: n }, (_, i) => ({ startMs: i, endMs: i + 1, downMs: 0, observedMs: 1 }));
  assert.equal(series(one(MAX_BUCKETS)).length, MAX_BUCKETS + 1);
  bad(() => series(one(MAX_BUCKETS + 1)));
});

// ---------------------------------------------------------------- strips

const endDay = '2026-12-01';
const strip = (over: object = {}): StripParams => ({
  days: [], endDay, windowDays: 90, daysPerBar: 2, anchor: 'end', barState: 'worst_day', endDayComplete: true, downBelowMilli: 50_000, ...over,
});

test('an epoch anchor keeps the same days in the same bar from day to day (Q-09)', () => {
  for (const [daysPerBar, epochDay] of [[2, '2026-01-01'], [3, '2026-01-01'], [7, '2026-11-30'], [2, '2030-01-02'], [5, '1970-01-01']] as const) {
    const barOf = new Map<string, number>(); // day -> day number of the beginning of its bar
    for (let shift = 0; shift < 15; shift++) {
      const s = buildUptimeStrip(strip({ daysPerBar, windowDays: 31, endDay: addDays(endDay, shift), anchor: { epochDay } }));
      assert.equal(s.bars.reduce((a, b) => a + b.days, 0), 31);
      assert.equal(s.bars[0]?.fromDay, addDays(endDay, shift - 30));
      assert.equal(s.bars[s.bars.length - 1]?.toDay, addDays(endDay, shift));
      s.bars.forEach((b, i) => {
        // only the outer bars may be short
        if (i > 0 && i < s.bars.length - 1) assert.equal(b.days, daysPerBar);
        assert.ok(b.days >= 1 && b.days <= daysPerBar);
        if (i === 0) return;
        for (let k = 0; k < b.days; k++) {
          const d = addDays(b.fromDay, k);
          const begin = Date.parse(b.fromDay) / DAY;
          assert.equal(barOf.get(d) ?? begin, begin, `${d} moved to another bar`);
          barOf.set(d, begin);
          assert.equal((((begin - Date.parse(epochDay) / DAY) % daysPerBar) + daysPerBar) % daysPerBar, 0);
        }
      });
    }
  }
});

test('an epoch anchor: exact bars, also when the window is shorter than a bar', () => {
  const bars = (over: object) => buildUptimeStrip(strip(over)).bars.map((b) => [b.fromDay, b.toDay]);
  assert.deepEqual(bars({ windowDays: 5, daysPerBar: 3, anchor: { epochDay: '2026-11-28' } }), [
    ['2026-11-27', '2026-11-27'], ['2026-11-28', '2026-11-30'], ['2026-12-01', '2026-12-01'],
  ]);
  assert.deepEqual(bars({ windowDays: 4, daysPerBar: 2, anchor: { epochDay: '2026-11-28' } }), [['2026-11-28', '2026-11-29'], ['2026-11-30', '2026-12-01']]);
  assert.deepEqual(bars({ windowDays: 2, daysPerBar: 10, anchor: { epochDay: '2026-11-25' } }), [['2026-11-30', '2026-12-01']]);
  assert.deepEqual(bars({ windowDays: 2, daysPerBar: 10, anchor: { epochDay: '2026-12-01' } }), [['2026-11-30', '2026-11-30'], ['2026-12-01', '2026-12-01']]);
  for (const anchor of [undefined, null, 'epoch', {}, { epochDay: undefined }, { epochDay: 5 }, { epochDay: '2026-02-30' }, 1]) bad(() => buildUptimeStrip(strip({ anchor })));
});

test('whether the last day is complete must be said', () => {
  for (const endDayComplete of [undefined, null, 0, 'false']) {
    bad(() => buildUptimeStrip(strip({ endDayComplete })));
    bad(() => buildHeatmap({ days: [], endDay, count: 91, downBelowMilli: 1, endDayComplete: endDayComplete as never }));
  }
});

test('strips and heat maps are bounded and reject malformed days', () => {
  assert.equal(fillDays([], endDay, MAX_STRIP_DAYS).length, MAX_STRIP_DAYS);
  bad(() => fillDays([], endDay, MAX_STRIP_DAYS + 1));
  bad(() => fillDays(undefined as never, endDay, 1));
  bad(() => fillDays([null as never], endDay, 1));
});

// ---------------------------------------------------------------- status page

const policy: StatusPolicy = {
  ranks: { operational: 0, maintenance: 1, degraded: 2, partial_outage: 3, major_outage: 4 },
  warning: 'degraded', criticalPartial: 'partial_outage', criticalFull: 'major_outage', noServices: 'operational', noData: 'degraded',
  noDataDuringMaintenance: 'maintenance',
};
const comp = { id: 'a', serviceIds: ['s1'] };
const incident = (over: object): OpenIncident => ({ serviceIds: ['s1'], severity: 'critical', ...over });

test('a state override null means none', () => {
  assert.equal(componentState(comp, [incident({ stateOverride: null })], [], policy), 'major_outage');
  assert.equal(componentState(comp, [incident({ stateOverride: null, maintenance: true })], [], policy), 'maintenance');
  assert.equal(componentState(comp, [incident({ stateOverride: undefined })], [], policy), 'major_outage');
  throwsCode(() => componentState(comp, [incident({ stateOverride: '' })], [], policy), 'unknown_state');
});

test('a state override wins over maintenance of the incident', () => {
  assert.equal(componentState(comp, [incident({ maintenance: true, stateOverride: 'degraded' })], [], policy), 'degraded');
  assert.equal(componentState(comp, [incident({ maintenance: true, stateOverride: 'operational' })], [], policy), 'operational');
  assert.equal(componentState(comp, [incident({ maintenance: true })], [], policy), 'maintenance');
  assert.equal(componentState(comp, [incident({ maintenance: false })], [], policy), 'major_outage');
});

test('undefined policy, incidents or maintenance are typed errors, never an operational page', () => {
  for (const p of [undefined, null, {}, { ranks: null }, 'x']) {
    throwsCode(() => componentState(comp, [], [], p as never), 'invalid_policy');
    throwsCode(() => pageState([{ ...comp, openIncidents: [] }], [], p as never), 'invalid_policy');
    throwsCode(() => pageState([], [], p as never), 'invalid_policy');
    throwsCode(() => worstState([], p as never), 'invalid_policy');
  }
  throwsCode(() => componentState(comp, [], [], { ...policy, noDataDuringMaintenance: undefined } as never), 'unknown_state');
  for (const v of [undefined, {}, 'x', 0]) {
    bad(() => componentState(comp, v as never, [], policy));
    bad(() => componentState({ id: 'none', serviceIds: [] }, v as never, [], policy));
    bad(() => pageState([{ ...comp, openIncidents: v as never }], [], policy));
    bad(() => componentState(comp, [], v as never, policy));
    bad(() => pageState(v as never, [], policy));
    bad(() => componentState({ id: 'a', serviceIds: v as never }, [], [], policy));
    bad(() => componentState(comp, [incident({ serviceIds: v })], [], policy));
    bad(() => componentState(comp, [], [{ serviceIds: v as never }], policy));
    bad(() => worstState(v as never, policy));
  }
  bad(() => componentState(null as never, [], [], policy));
  bad(() => componentState(comp, [null as never], [], policy));
  bad(() => componentState(comp, [], [null as never], policy));
  for (const maintenance of [null, 'true', 1]) bad(() => componentState(comp, [incident({ maintenance })], [], policy));
});

// ---------------------------------------------------------------- analytics

const from = Date.UTC(2026, 2, 10);
const to = Date.UTC(2026, 2, 12);
const base: AnalyticsInput = {
  incidents: [], alerts: [], pages: [], period: { fromMs: from, toMs: to }, previous: { kind: 'same_length' }, timeZone: 'UTC',
  night: { fromMinuteOfDay: 22 * 60, toMinuteOfDay: 6 * 60 }, noisy: { minAlerts: 3, limit: 5 }, maintenanceIncidents: 'exclude',
};
const inc = (over: object = {}): IncidentRecord => ({
  id: 'i', checkId: 'c', severity: 'critical', startedAtMs: from + HOUR, ackedAtMs: null, ackedBy: null, resolvedAtMs: null, maintenance: false, ...over,
});

test('night in Kolkata is not the night of UTC', () => {
  const pages = (...utc: [number, number][]) => utc.map(([h, m]) => ({ userId: 'u', atMs: Date.UTC(2026, 2, 10, h, m) }));
  const nights = (timeZone: string, p: ReturnType<typeof pages>) => computeAnalytics({ ...base, timeZone, pages: p }).onCallLoad[0]?.nightPages;
  // 22:00 .. 06:00 in Kolkata is 16:30 .. 00:30 UTC
  const evening = pages([16, 30], [17, 0], [20, 0]);
  assert.equal(nights('Asia/Kolkata', evening), 3);
  assert.equal(nights('UTC', evening), 0);
  const morning = pages([0, 30], [1, 0], [5, 59], [16, 29]);
  assert.equal(nights('Asia/Kolkata', morning), 0);
  assert.equal(nights('UTC', morning), 3);
  assert.equal(nights('Asia/Kolkata', pages([0, 29])), 1);
});

test('a zone west of UTC-11 and one east of UTC+13', () => {
  assert.equal(startOfLocalDay('2026-03-10', 'Etc/GMT+12'), Date.UTC(2026, 2, 10, 12));
  assert.equal(startOfLocalDay('2026-03-10', 'Pacific/Kiritimati'), Date.UTC(2026, 2, 9, 10));
  for (const timeZone of ['Etc/GMT+12', 'Pacific/Kiritimati']) {
    const period = { fromMs: startOfLocalDay('2026-03-10', timeZone), toMs: startOfLocalDay('2026-03-12', timeZone) };
    const a = computeAnalytics({ ...base, timeZone, period, previous: { kind: 'local_days' }, incidents: [inc({ startedAtMs: period.toMs - 1 })] });
    assert.deepEqual(a.perDay, [{ day: '2026-03-10', warning: 0, critical: 0 }, { day: '2026-03-11', warning: 0, critical: 1 }]);
    assert.deepEqual(a.previousPeriod, { fromMs: period.fromMs - 2 * DAY, toMs: period.fromMs });
  }
});

test('an acknowledge and a resolve in the instant of the start count as 0 ms', () => {
  const a = computeAnalytics({
    ...base,
    incidents: [
      inc({ ackedAtMs: from + HOUR, ackedBy: 'anna', resolvedAtMs: from + HOUR }),
      inc({ ackedAtMs: from + HOUR + 10 * MIN, ackedBy: 'anna', resolvedAtMs: from + HOUR + 20 * MIN }),
    ],
  });
  assert.equal(a.mtta.current, 5 * MIN);
  assert.equal(a.mttr.current, 10 * MIN);
  assert.deepEqual(a.mttaByUser, [{ userId: 'anna', acked: 2, mtta: 5 * MIN }]);
  const only = computeAnalytics({ ...base, incidents: [inc({ ackedAtMs: from + HOUR, ackedBy: 'anna' })] });
  assert.equal(only.mtta.current, 0);
  assert.deepEqual(only.mttaByUser, [{ userId: 'anna', acked: 1, mtta: 0 }]);
});

test('MTTA per person: ties are ordered by user id, not by arrival', () => {
  const ack = (ackedBy: string) => inc({ ackedAtMs: from + HOUR + MIN, ackedBy });
  for (const order of [['zoe', 'mia', 'anna'], ['anna', 'mia', 'zoe'], ['mia', 'zoe', 'anna']]) {
    assert.deepEqual(computeAnalytics({ ...base, incidents: order.map(ack) }).mttaByUser.map((u) => u.userId), ['anna', 'mia', 'zoe']);
  }
  const more = computeAnalytics({ ...base, incidents: [ack('anna'), ack('zoe'), ack('zoe')] });
  assert.deepEqual(more.mttaByUser.map((u) => u.userId), ['zoe', 'anna']);
});

test('an explicit previous period may end exactly at the start', () => {
  const period = { fromMs: from, toMs: to };
  assert.deepEqual(previousPeriod(period, 'UTC', { kind: 'explicit', fromMs: from - 5, toMs: from }), { fromMs: from - 5, toMs: from });
  bad(() => previousPeriod(period, 'UTC', { kind: 'explicit', fromMs: from - 5, toMs: from + 1 }));
});

test('an unknown kind of the previous period is an error, also when the period is a whole month', () => {
  const month = { fromMs: Date.UTC(2026, 2, 1), toMs: Date.UTC(2026, 3, 1) };
  for (const spec of [{ kind: 'local_weeks' }, { kind: undefined }, {}, undefined, null, 'local_days']) {
    bad(() => previousPeriod(month, 'UTC', spec as never));
    bad(() => computeAnalytics({ ...base, period: month, previous: spec as never }));
  }
  assert.equal(previousPeriod(month, 'UTC', { kind: 'local_months' }).fromMs, Date.UTC(2026, 1, 1));
});

test('incidents, alerts and pages with missing fields are errors', () => {
  for (const maintenance of [undefined, null, 'true', 0]) {
    bad(() => computeAnalytics({ ...base, incidents: [inc({ maintenance })] }));
    bad(() => computeAnalytics({ ...base, maintenanceIncidents: 'include', incidents: [inc({ maintenance })] }));
    bad(() => computeAnalytics({ ...base, alerts: [{ checkId: 'c', atMs: from, suppressed: maintenance as never }] }));
  }
  bad(() => computeAnalytics({ ...base, incidents: [inc({ ackedBy: undefined })] }));
  bad(() => computeAnalytics({ ...base, incidents: [inc({ ackedAtMs: undefined })] }));
  bad(() => computeAnalytics({ ...base, incidents: [inc({ resolvedAtMs: undefined })] }));
  for (const k of ['incidents', 'alerts', 'pages'] as const) {
    bad(() => computeAnalytics({ ...base, [k]: undefined }));
    bad(() => computeAnalytics({ ...base, [k]: [null] }));
  }
  for (const k of ['period', 'night', 'noisy'] as const) bad(() => computeAnalytics({ ...base, [k]: undefined }));
});

test('a period is at most 3660 days', () => {
  const period = { fromMs: from, toMs: from + 3660 * DAY };
  assert.equal(previousPeriod(period, 'UTC', { kind: 'same_length' }).fromMs, from - 3660 * DAY);
  bad(() => previousPeriod({ fromMs: from, toMs: period.toMs + 1 }, 'UTC', { kind: 'same_length' }));
  bad(() => computeAnalytics({ ...base, period: { fromMs: from, toMs: 8.64e15 } }));
});

test('analytics parameters: the ends of the allowed ranges work', () => {
  const night = (fromMinuteOfDay: number, toMinuteOfDay: number, atMinute: number) =>
    computeAnalytics({ ...base, night: { fromMinuteOfDay, toMinuteOfDay }, pages: [{ userId: 'u', atMs: from + atMinute * MIN }] }).onCallLoad[0]?.nightPages;
  assert.equal(night(0, 1439, 0), 1);
  assert.equal(night(0, 1439, 1438), 1);
  assert.equal(night(0, 1439, 1439), 0);
  assert.equal(night(1439, 0, 1439), 1);
  assert.equal(night(1439, 0, 0), 0);
  const noisyOne = computeAnalytics({ ...base, noisy: { minAlerts: 1, limit: 1 }, alerts: [{ checkId: 'c', atMs: from, suppressed: false }] });
  assert.deepEqual(noisyOne.noisyChecks, [{ checkId: 'c', alerts: 1, suppressed: 0 }]);
  bad(() => computeAnalytics({ ...base, noisy: { minAlerts: 1.5, limit: 1 } }));
  bad(() => computeAnalytics({ ...base, noisy: { minAlerts: 1, limit: 1.5 } }));
  for (const v of [Number.NaN, undefined]) {
    bad(() => computeAnalytics({ ...base, period: { fromMs: from, toMs: v as never } }));
    bad(() => previousPeriod({ fromMs: from, toMs: to }, 'UTC', { kind: 'explicit', fromMs: 1, toMs: v as never }));
  }
  // a period that ends 1 ms after midnight contains that day
  assert.equal(computeAnalytics({ ...base, period: { fromMs: from, toMs: from + DAY + 1 } }).perDay.length, 2);
});

test('a mean that exists only in the previous period gives no difference', () => {
  const a = computeAnalytics({ ...base, incidents: [inc({ startedAtMs: from - HOUR, ackedAtMs: from - HOUR + MIN, ackedBy: 'anna' })] });
  assert.deepEqual(a.mtta, { current: null, previous: MIN, delta: null, deltaShare: null });
});

test('lists are ordered by load first, then by id, whatever the order of arrival', () => {
  for (const order of [['z', 'a', 'z', 'm', 'a', 'z', 'b'], ['b', 'm', 'a', 'a', 'z', 'z', 'z'], ['z', 'z', 'z', 'm', 'b', 'a', 'a']]) {
    const a = computeAnalytics({
      ...base,
      noisy: { minAlerts: 1, limit: 9 },
      pages: order.map((userId) => ({ userId, atMs: from })),
      alerts: order.map((checkId) => ({ checkId, atMs: from, suppressed: false })),
    });
    assert.deepEqual(a.onCallLoad.map((u) => [u.userId, u.pages]), [['z', 3], ['a', 2], ['b', 1], ['m', 1]]);
    assert.deepEqual(a.noisyChecks.map((u) => [u.checkId, u.alerts]), [['z', 3], ['a', 2], ['b', 1], ['m', 1]]);
  }
});

test('targets, windows and factors at the ends of the allowed ranges', () => {
  assert.equal(budgetMsFor(99_999, 3660), 3660 * 864);
  bad(() => parseTargetMilli('0.9999'));
  for (const t of [-1, 1.5, 100_001, Number.NaN]) bad(() => formatTargetMilli(t));
  throwsCode(() => formatTargetMilli(100_000), 'target_without_budget');
  // every factor with 3 decimals is accepted, also those whose product with 1000 is not an integer in floats
  for (let k = 1; k <= 20_000; k++) assert.doesNotThrow(() => validateBurnRules(99_000, [rule({ factor: k / 1000 })]));
  for (const factor of [1.0004, 1.0005, 14.00001]) bad(() => validateBurnRules(99_000, [rule({ factor })]));
  assert.deepEqual(validateBurnRules(99_000, [rule({ windowMs: 1 })]), []);
});

// ---------------------------------------------------------------- days and percentiles

test('calendar days agree with the proleptic Gregorian calendar over 1200 years', () => {
  const first = Date.UTC(1500, 0, 1) / DAY;
  for (let n = first; n < first + 1200 * 365.25; n++) {
    const key = new Date(n * DAY).toISOString().slice(0, 10);
    if (dayKey(n) !== key || dayNumber(key) !== n) assert.fail(`${n}: ${dayKey(n)} ${dayNumber(key)} instead of ${key}`);
  }
  assert.equal(dayKey(dayNumber('0033-04-03')), '0033-04-03');
  assert.equal(firstDayOfMonthIndex(33 * 12 + 3), '0033-04-01');
  for (const d of ['2023-00-10', '2023-13-01', '2023-04-31', '2023-01-00', '1900-02-29', '2023-12-32']) bad(() => dayNumber(d));
  assert.equal(dayNumber('2000-02-29') + 1, dayNumber('2000-03-01'));
});

test('local time: typed errors, and only a missing day reads as "does not exist"', () => {
  for (const v of [Number.NaN, Infinity, -Infinity]) bad(() => localTime(v, 'UTC'));
  bad(() => localDayExists('2023-02-30', 'UTC'));
  assert.throws(() => localDayExists('2023-02-28', 'Not/AZone'), RangeError);
});

test('percentiles with 3 decimals: every rank is exact', () => {
  const s = Array.from({ length: 1000 }, (_, i) => i + 1);
  for (let k = 7; k <= 100_000; k += 13) assert.equal(percentile(s, k / 1000), Math.floor((k + 99) / 100));
  for (const p of [100.001, 0.0004, 50.0005]) bad(() => percentile(s, p));
});

// ---------------------------------------------------------------- more burn and status edges

test('burn windows and the burn-down series: every parameter is checked', () => {
  for (const windowMs of [Number.NaN, undefined, null, 0, -1, Infinity]) {
    bad(() => evaluateBurnAlerts(99_000, [rule()], [{ windowMs: windowMs as never, bad: 0, total: 1 }], 1));
  }
  assert.equal(evaluateBurnAlerts(99_000, [rule({ windowMs: 1 })], [{ windowMs: 1, bad: 1, total: 1 }], 1)[0]?.firing, true);
  const series = { budgetMs: 10, windowStartMs: 1000, windowMs: 100, buckets: [] };
  for (const k of ['budgetMs', 'windowStartMs', 'windowMs']) {
    for (const v of [Number.NaN, undefined, Infinity, '1']) bad(() => burnDownSeries({ ...series, [k]: v }));
  }
  bad(() => burnDownSeries({ ...series, windowMs: 0 }));
  bad(() => burnDownSeries({ ...series, budgetMs: 0 }));
  assert.equal(burnDownSeries({ ...series, windowMs: 1 }).length, 1);
  bad(() => burnDownSeries({ ...series, buckets: [{ startMs: 1000, endMs: 1000, downMs: 0, observedMs: 0 }] }));
  // a window that does not begin at 0
  const buckets = [{ startMs: 1000, endMs: 1020, downMs: 4, observedMs: 10 }, { startMs: 1020, endMs: 1050, downMs: 6, observedMs: 30 }];
  assert.deepEqual(burnDownSeries({ ...series, buckets }), [
    { status: 'ok', atMs: 1000, usedMs: 0, leftMs: 10, leftShare: 1, idealLeftMs: 10, coverageShare: null },
    { status: 'ok', atMs: 1020, usedMs: 4, leftMs: 6, leftShare: 0.6, idealLeftMs: 8, coverageShare: 0.5 },
    { status: 'ok', atMs: 1050, usedMs: 10, leftMs: 0, leftShare: 0, idealLeftMs: 5, coverageShare: 0.8 },
  ]);
  assert.equal(MAX_BUCKETS, 150_000);
  assert.equal(MAX_STRIP_DAYS, 3660);
});

test('a bad policy is an error also for a component without services or without data', () => {
  const broken = { ...policy, ranks: { ...policy.ranks, degraded: undefined } } as never;
  throwsCode(() => componentState({ id: 'none', serviceIds: [] }, [], [], broken), 'invalid_policy');
  throwsCode(() => componentState(comp, null, [], broken), 'invalid_policy');
});

test('the worst day of a bar wins in any order of days', () => {
  const counts = { none: [0, 0], up: [10, 10], degraded: [9, 10], down: [1, 10] } as const;
  const states = ['none', 'up', 'degraded', 'down'] as const;
  for (const [i, a] of states.entries()) {
    for (const [j, b] of states.entries()) {
      const days = [a, b].map((s, k) => ({ day: addDays(endDay, k - 1), good: counts[s][0], total: counts[s][1] }));
      assert.equal(buildUptimeStrip(strip({ windowDays: 2, days })).bars[0]?.state, states[Math.max(i, j)], `${a}, ${b}`);
    }
  }
  bad(() => classify(2, 1, 50_000));
  bad(() => classify(Number.NaN, 1, 50_000));
});
