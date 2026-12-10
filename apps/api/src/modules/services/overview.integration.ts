// T-323: the figures of the overview (serviceFigures) against the real database of a slot (test/vitest.integration.config.ts): the p95
// of 24 hours counts the results with a latency only (migration 0003-98: the hourly histogram leaves out timeouts and no_data rows).
import { randomUUID } from 'node:crypto';
import { insertResults, type NewResult } from '@dozor/database/models/ops';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson } from '../../../test/support.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { serviceFigures } from './overview.ts';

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

/**
 * The hourly rows of the checks as stored: [results with a latency, cells of the histogram]. Before 0003-98 the histogram held every
 * result (timeouts at the latency histogram() happened to see before them): the cells were the results, not the answers.
 */
async function stored(checkIds: readonly string[]): Promise<[number, number][]> {
  const rows = await db.tenant(a.orgId, ({ query }) => query('SELECT latency_count, latency_histogram FROM check_results_1h_of_org WHERE check_id = ANY ($1::uuid[])', [[...checkIds]]));
  return rows.map((row): [number, number] => {
    const histogram: unknown = row['latency_histogram'];
    return [Number(row['latency_count']), Array.isArray(histogram) ? histogram.reduce((n: number, c: unknown) => n + Number(c), 0) : 0];
  });
}
const answersOnly = (rows: [number, number][]): void => {
  expect(rows.length).toBeGreaterThan(0);
  for (const [answers, cells] of rows) expect(cells).toBe(answers);
};

describe('serviceFigures: p95 without the results that had no latency (T-323)', () => {
  it('a mixed bucket: 19 timeouts + 1 answer at 5000 ms in one hour has a p95 of about 5000', async () => {
    const svc = await service(1);
    const check = svc.checks[0] ?? '';
    // the timeouts first, so histogram() of before 0003-98 met them before any answer
    await write([...timeouts(check, a.envId, 10, 0), ...timeouts(check, devEnv, 9, 100), result(check, a.envId, 200, 'ok', 5000)]);
    answersOnly(await stored(svc.checks));
    expect((await figures([svc.id])).get(svc.id)).toMatchObject({ p95: 5000, recent: 20 });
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
    answersOnly(await stored(svc.checks));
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

  it('answers only: every answer counts, also those under 100 ms', async () => {
    const svc = await service(1);
    const check = svc.checks[0] ?? '';
    await write(Array.from({ length: 20 }, (_, i) => result(check, a.envId, i, 'ok', 10 + i)));
    answersOnly(await stored(svc.checks));
    // 20 answers of 10..29 ms: all in [0, 100) ms, p95 interpolated inside it and capped by the slowest (29)
    expect((await figures([svc.id])).get(svc.id)).toMatchObject({ p95: 29, recent: 20 });
  });
});
