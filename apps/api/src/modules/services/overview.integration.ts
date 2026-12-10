// T-323: the figures of the overview (serviceFigures) against the real database of a slot (test/vitest.integration.config.ts): the p95
// of 24 hours leaves out the results without a latency (timeouts, no_data) as the results of a check do, from the hourly aggregate.
import { randomUUID } from 'node:crypto';
import { insertResults, type NewResult } from '@dozor/database/models/ops';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson } from '../../../test/support.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { addLatencies, percentileOf, serviceFigures } from './overview.ts';

const HOUR = 3_600_000;

let db: ApiDatabase;
let a: Company;
let devEnv: string;
/** The start of the hour two hours ago: every row of a test lies in one hourly bucket of the last 24 hours. */
let start: number;

beforeAll(async () => {
  db = appDatabase();
  a = await createCompany(db, await createPerson(db));
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction })).id);
  const hour = new Date();
  hour.setUTCMinutes(0, 0, 0);
  start = hour.getTime() - 2 * HOUR;
});

afterAll(async () => {
  await db.close();
});

/** A service with `checks` TCP checks in both environments; their ids. */
async function service(checks: number): Promise<{ id: string; checks: string[] }> {
  return db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
    const svc = await models.Service.create({ orgId, name: `svc-${randomUUID().slice(0, 6)}`, type: 'server' }, { transaction });
    for (const envId of [a.envId, devEnv]) await models.ServiceEnv.create({ orgId, serviceId: svc.id, envId, baseUrl: null, addressVia: 'cloud' }, { transaction });
    const ids: string[] = [];
    for (let i = 0; i < checks; i++) {
      const check = await models.Check.create({ orgId, serviceId: svc.id, kind: 'tcp', config: { host: 'svc.example.com', port: 1 }, runFrom: ['fra'], intervalS: 30, timeoutMs: 5000 }, { transaction });
      ids.push(check.id);
    }
    return { id: svc.id, checks: ids };
  });
}

const result = (checkId: string, envId: string, second: number, outcome: NewResult['outcome'], latencyMs: number | null): NewResult => ({
  time: new Date(start + second * 1000), checkId, envId, location: 'fra', roundAt: null, outcome, latencyMs, status: outcome === 'ok' ? 200 : null, error: outcome === 'fail' ? 'timeout' : null, payload: null,
});
const timeouts = (checkId: string, envId: string, count: number, from: number): NewResult[] => Array.from({ length: count }, (_, i) => result(checkId, envId, from + i, 'fail', null));
const write = (rows: NewResult[]) => db.tenant(a.orgId, ({ query, orgId }) => insertResults(query, orgId, rows));
const figures = (ids: readonly string[], envIds: readonly string[] = [a.envId, devEnv]) => db.tenant(a.orgId, (tenant) => serviceFigures(tenant, ids, envIds, new Date()));

/** The histograms of the hourly aggregate as stored (null latencies included), added up: what the overview read before T-323. */
async function storedHistogram(checkIds: readonly string[]): Promise<number[]> {
  const rows = await db.tenant(a.orgId, ({ query }) => query('SELECT latency_histogram FROM check_results_1h_of_org WHERE check_id = ANY ($1::uuid[])', [[...checkIds]]));
  const sum: number[] = [];
  for (const row of rows) {
    const histogram: unknown = row['latency_histogram'];
    if (Array.isArray(histogram)) histogram.forEach((c: unknown, i) => (sum[i] = (sum[i] ?? 0) + Number(c)));
  }
  return sum;
}

describe('serviceFigures: p95 without the results that had no latency (T-323)', () => {
  it('a mixed bucket: 19 timeouts + 1 answer at 5000 ms in one hour has a p95 of about 5000, not ~100', async () => {
    const svc = await service(1);
    const check = svc.checks[0] ?? '';
    await write([...timeouts(check, a.envId, 10, 0), ...timeouts(check, devEnv, 9, 100), result(check, a.envId, 200, 'ok', 5000)]);
    // The precondition that makes this test bite: as stored, the 19 timeouts are 0 ms in [0, 100) ms and the p95 would be ~100.
    const stored = await storedHistogram(svc.checks);
    expect(stored[1]).toBe(19);
    expect(percentileOf(stored, 0.95, 5000)).toBeLessThanOrEqual(100);
    const figure = (await figures([svc.id])).get(svc.id);
    expect(figure).toMatchObject({ p95: 5000, recent: 20 });
    // the timeouts of dev alone: data (they count as recent results), but no latency at all, so no p95
    expect((await figures([svc.id], [devEnv])).get(svc.id)).toMatchObject({ p95: null, recent: 9 });
  });

  it('mostly-timeout traffic over two checks: the p95 is of the few answers (~800 ms), never ~95 ms; no_data adds nothing', async () => {
    const svc = await service(2);
    const [dark = '', slow = ''] = svc.checks;
    await write([
      ...timeouts(dark, a.envId, 30, 0),
      ...timeouts(slow, a.envId, 30, 100),
      result(slow, a.envId, 300, 'ok', 780),
      result(slow, devEnv, 301, 'ok', 790),
      result(slow, devEnv, 302, 'no_data', null),
      result(dark, devEnv, 303, 'no_data', null),
    ]);
    expect(percentileOf(await storedHistogram(svc.checks), 0.95)).toBeLessThanOrEqual(100);
    const figure = (await figures([svc.id])).get(svc.id);
    expect(figure?.recent).toBe(62);
    expect(figure?.p95).toBeGreaterThanOrEqual(780);
    expect(figure?.p95).toBeLessThanOrEqual(790);
  });

  it('only timeouts and no_data: recent counts the timeouts, p95 is null; only no_data: nothing recent', async () => {
    const down = await service(1);
    const dark = await service(1);
    await write([...timeouts(down.checks[0] ?? '', a.envId, 5, 0), result(dark.checks[0] ?? '', a.envId, 10, 'no_data', null), result(dark.checks[0] ?? '', devEnv, 11, 'no_data', null)]);
    const all = await figures([down.id, dark.id]);
    expect(all.get(down.id)).toMatchObject({ p95: null, recent: 5 });
    expect(all.get(dark.id)).toMatchObject({ p95: null, recent: 0 });
  });

  it('answers only: the histogram is kept whole (nothing taken out of [0, 100) ms)', async () => {
    const svc = await service(1);
    const check = svc.checks[0] ?? '';
    await write(Array.from({ length: 20 }, (_, i) => result(check, a.envId, i, 'ok', 10 + i)));
    // 20 answers of 10..29 ms: all in [0, 100) ms, p95 interpolated inside it and capped by the slowest (29)
    expect((await figures([svc.id])).get(svc.id)).toMatchObject({ p95: 29, recent: 20 });
  });
});

describe('addLatencies', () => {
  const histogram = (cells: Record<number, number>): number[] => Array.from({ length: 102 }, (_, i) => cells[i] ?? 0);

  it('takes the excess over latency_count out of [0, 100) ms, then below 0; adds the rest', () => {
    const into: number[] = [];
    addLatencies(into, histogram({ 1: 19, 51: 1 }), 1);
    expect(into[1]).toBe(0);
    expect(into[51]).toBe(1);
    expect(percentileOf(into, 0.95, 5000)).toBe(5000);
    // real answers in [0, 100) ms stay: 3 answers + 2 timeouts there
    const fast: number[] = [];
    addLatencies(fast, histogram({ 1: 5, 3: 1 }), '4');
    expect([fast[1], fast[3]]).toEqual([3, 1]);
    const low: number[] = [];
    addLatencies(low, histogram({ 0: 2, 1: 1, 4: 1 }), 2);
    expect([low[0], low[1], low[4]]).toEqual([1, 0, 1]);
  });

  it('adds into what is there, row by row', () => {
    const into: number[] = [];
    addLatencies(into, histogram({ 1: 10 }), 0);
    addLatencies(into, histogram({ 1: 9, 8: 2 }), 2);
    expect(into[1]).toBe(0);
    expect(into[8]).toBe(2);
  });

  it('fails closed: a row without answers, a malformed row or one whose excess does not fit the lowest buckets adds nothing', () => {
    for (const [hist, count] of [
      [histogram({ 1: 3 }), 0],
      [histogram({ 1: 3 }), null],
      [histogram({ 1: 3 }), undefined],
      [histogram({ 1: 3 }), Number.NaN],
      [histogram({ 1: 3 }), 'x'],
      [histogram({ 1: 3 }), -1],
      [null, 3],
      ['{1,2}', 3],
      [[1, Number.NaN, 2], 3],
      [[1, -1, 2], 3],
      [[0, 0, 'x'], 1],
      [histogram({ 1: 1, 50: 5 }), 2],
    ] as const) {
      const into = [7];
      addLatencies(into, hist, count);
      expect(into, JSON.stringify([hist, count])).toEqual([7]);
    }
  });
});
