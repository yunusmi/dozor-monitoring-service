import { Check, checksList } from '@dozor/contracts/checks';
import { list } from '@dozor/contracts/common';
import { CreateSloRequest, Slo, SloBudget, SloSeries, UpdateSloRequest } from '@dozor/contracts/slo';
import { describe, expect, it } from 'vitest';
import type { Api } from './shared';
import { createHttpSloSource, MAX_SERVICE_CHECKS, parseSeries, readServiceChecks, toBody, type SloInput } from './source';

const UUID = (n: number): string => `8f4b6e2e-2f0a-4b8e-9c1a-${String(n).padStart(12, '0')}`;

interface Call { method?: string | undefined; path: string; body?: unknown; query?: Record<string, unknown> | undefined }

/** An api whose answers come from `answer(path)`; each answer goes through the `parse` the source passed, as the real client does. */
function fakeApi(answer: (path: string, method: string) => unknown, track?: { inFlight: number; max: number }) {
  const calls: Call[] = [];
  const request = async (o: { method?: string; path: string; body?: unknown; query?: Record<string, unknown>; parse: (raw: unknown) => unknown }) => {
    calls.push({ method: o.method, path: o.path, body: o.body, query: o.query });
    if (track !== undefined) {
      track.inFlight++;
      track.max = Math.max(track.max, track.inFlight);
      await new Promise((r) => setTimeout(r, 1));
      track.inFlight--;
    }
    return o.parse(answer(o.path, o.method ?? 'GET'));
  };
  return { api: { request } as unknown as Api, calls };
}

const SLO = { id: UUID(1), name: 'x', service_ids: [UUID(2)], sli: { kind: 'availability', check_ids: [UUID(3)], route: '/pay' }, target: 99.5, window_days: 30 };
const BUDGET = { target: 99.5, status: 'ok', budget_min: 216, used_min: 164, left_pct: 24, observed_min: 43_000, burn_rate_1h: 6, burn_rate_6h: 1 };
const input = (over: Partial<SloInput> = {}): SloInput => ({ name: 'N', kind: 'availability', checkIds: [UUID(3)], serviceIds: [UUID(2)], thresholdMs: null, route: null, target: 99.5, windowDays: 30, ...over });

describe('the HTTP source of N1 against the contract', () => {
  it('the body of a create and of an update passes the contract schemas, for both kinds of SLI', () => {
    expect(CreateSloRequest.safeParse(toBody(input())).success).toBe(true);
    expect(CreateSloRequest.safeParse(toBody(input({ kind: 'latency', thresholdMs: 800 }))).success).toBe(true);
    expect(UpdateSloRequest.safeParse(toBody(input({ route: '/pay' }))).success).toBe(true);
    // a latency SLI without its threshold is refused by the contract: the screen never sends one
    expect(CreateSloRequest.safeParse(toBody(input({ kind: 'latency', thresholdMs: null }))).success).toBe(false);
  });

  it('an edit sends the route back when the SLO has one, and none when it has none', () => {
    expect(toBody(input({ route: '/pay' })).sli).toMatchObject({ route: '/pay' });
    expect('route' in toBody(input()).sli).toBe(false);
  });

  it('create and update go to the documented paths, are parsed and the answers are contract SLOs', async () => {
    const { api, calls } = fakeApi(() => SLO);
    const http = createHttpSloSource(api);
    const created = await http.create(input({ route: '/pay' }), 'key-123456789');
    await http.update(UUID(1), input({ route: '/pay' }));
    expect(Slo.safeParse(SLO).success).toBe(true);
    expect(created.sli.route).toBe('/pay');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/slos' });
    expect(calls[1]).toMatchObject({ method: 'PATCH', path: `/slos/${UUID(1)}` });
    expect(CreateSloRequest.safeParse(calls[0]?.body).success).toBe(true);
    expect(UpdateSloRequest.safeParse(calls[1]?.body).success).toBe(true);
  });

  it('an unreadable answer is an error, not a half row', async () => {
    const { api } = fakeApi(() => ({ nonsense: true }));
    await expect(createHttpSloSource(api).create(input(), 'key-123456789')).rejects.toThrow();
  });

  it('the list reads the page, then the budget of each SLO, at most six requests at a time', async () => {
    expect(SloBudget.safeParse(BUDGET).success).toBe(true);
    const slos = Array.from({ length: 20 }, (_, i) => ({ ...SLO, id: UUID(100 + i), name: `slo-${String(i)}` }));
    const track = { inFlight: 0, max: 0 };
    const { api, calls } = fakeApi((path) => (path === '/slos' ? { items: slos, next_cursor: null } : BUDGET), track);
    const rows = await createHttpSloSource(api).list(new AbortController().signal);
    expect(rows).toHaveLength(20);
    expect(rows[0]?.budget?.usedMin).toBe(164);
    expect(calls.filter((c) => c.path.endsWith('/budget'))).toHaveLength(20);
    expect(track.max).toBeLessThanOrEqual(6);
    expect(track.max).toBeGreaterThan(1);
  });

  it('the series of the contract is read and goes to the documented path', async () => {
    const series = {
      now: '2026-12-04T12:00:00.000Z',
      buckets: [{ start: '2026-12-03T12:00:00.000Z', end: '2026-12-04T12:00:00.000Z', down_ms: 60_000, observed_ms: 86_400_000 }],
      windows: [{ window_ms: 3_600_000, bad: 1, total: 10, burn_rate: 20 }, { window_ms: 21_600_000, bad: 0, total: 0, burn_rate: null }],
    };
    expect(SloSeries.safeParse(series).success).toBe(true);
    const { api, calls } = fakeApi(() => series);
    const got = await createHttpSloSource(api).series(UUID(1), new AbortController().signal);
    expect(calls[0]?.path).toBe(`/slos/${UUID(1)}/series`);
    expect(got.nowMs).toBe(Date.parse(series.now));
    expect(got.buckets[0]).toEqual({ startMs: Date.parse('2026-12-03T12:00:00Z'), endMs: Date.parse(series.now), downMs: 60_000, observedMs: 86_400_000 });
    expect(got.windows[1]).toEqual({ windowMs: 21_600_000, bad: 0, total: 0 });
    expect(() => parseSeries({ ...series, windows: [{ window_ms: 1 }] })).toThrow();
  });

  it('a budget that fails blanks that row only', async () => {
    const { api } = fakeApi((path) => { if (path.endsWith('/budget')) throw new Error('boom'); return { items: [SLO], next_cursor: null }; });
    const rows = await createHttpSloSource(api).list(new AbortController().signal);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.budget).toBeNull();
  });

  it('the checks of every service are read with the same limit', async () => {
    const services = Array.from({ length: 15 }, (_, i) => ({ id: UUID(200 + i), name: `svc-${String(i)}` }));
    const track = { inFlight: 0, max: 0 };
    const { api } = fakeApi((path) => (path === '/services' ? { items: services, next_cursor: null } : [CHECK]), track);
    const checks = await createHttpSloSource(api).checks(new AbortController().signal);
    expect(checks).toHaveLength(15);
    expect(track.max).toBeLessThanOrEqual(6);
  });
});

// T-375 D7: the dialog sent `limit` and `cursor` to GET /services/{id}/checks, whose strict query is only `{ env }` (a 400 on the stand).
const CHECK = {
  id: UUID(300), service_id: UUID(200), kind: 'ssl', interval_s: 30, timeout_ms: 5000, severity: 'critical', run_from: ['fra'], env_ids: null,
  flap_n: 2, flap_m: 3, min_locations: 2, created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
  config: { host: 'a.example', port: 443, warn_days: 14, crit_days: 3 },
};

describe('the checks of the SLO dialog against the contract of GET /services/{id}/checks', () => {
  const services = [{ id: UUID(200), name: 'payments' }, { id: UUID(201), name: 'auth' }];
  const answer = (path: string): unknown => (path === '/services' ? { items: services, next_cursor: null } : [CHECK, { ...CHECK, id: UUID(301), kind: 'http' }]);

  it('the fixture is a contract answer (the test reads what the server sends)', () => {
    expect(list(Check, MAX_SERVICE_CHECKS).safeParse([CHECK]).success).toBe(true);
    expect(checksList.method).toBe('GET');
    expect(checksList.path).toBe('/api/v1/services/{id}/checks');
  });

  it('each call carries exactly what the contract query allows: no limit, no cursor', async () => {
    const { api, calls } = fakeApi(answer);
    await createHttpSloSource(api).checks(new AbortController().signal);
    const checkCalls = calls.filter((c) => /^\/services\/[^/]+\/checks$/.test(c.path));
    expect(checkCalls.map((c) => c.path)).toEqual([`/services/${UUID(200)}/checks`, `/services/${UUID(201)}/checks`]);
    for (const c of checkCalls) {
      expect(c.method ?? 'GET').toBe('GET');
      expect(checksList.query.safeParse(c.query ?? {}).success, JSON.stringify(c.query)).toBe(true);
      expect(c.query === undefined ? [] : Object.keys(c.query).filter((k) => c.query?.[k] !== undefined)).toEqual([]);
    }
    // the guard of this test: the query the dialog used to send is refused by the same schema
    expect(checksList.query.safeParse({ limit: 100 }).success).toBe(false);
    expect(checksList.query.safeParse({ cursor: 'x' }).success).toBe(false);
  });

  it('a plain array is read, every row named by its service; one request per service, no second page', async () => {
    const { api, calls } = fakeApi(answer);
    const checks = await createHttpSloSource(api).checks(new AbortController().signal);
    expect(checks).toEqual([
      { id: UUID(300), serviceId: UUID(200), serviceName: 'payments', kind: 'ssl' },
      { id: UUID(301), serviceId: UUID(200), serviceName: 'payments', kind: 'http' },
      { id: UUID(300), serviceId: UUID(201), serviceName: 'auth', kind: 'ssl' },
      { id: UUID(301), serviceId: UUID(201), serviceName: 'auth', kind: 'http' },
    ]);
    expect(calls.filter((c) => c.path.endsWith('/checks'))).toHaveLength(2);
  });

  it('an answer that is not an array is an error, not an empty list; an unreadable row is dropped', async () => {
    const service = { id: UUID(200), name: 'payments' };
    expect(() => readServiceChecks({ items: [CHECK], next_cursor: null }, service)).toThrow();
    expect(() => readServiceChecks(null, service)).toThrow();
    expect(readServiceChecks([CHECK, { id: '' }, 'x', null, { kind: 'http' }], service)).toHaveLength(1);
    expect(readServiceChecks([], service)).toEqual([]);
    const { api } = fakeApi((path) => (path === '/services' ? { items: services, next_cursor: null } : { items: [CHECK] }));
    await expect(createHttpSloSource(api).checks(new AbortController().signal)).rejects.toThrow();
  });

  it('at most the contract maximum of rows is read', () => {
    const many = Array.from({ length: MAX_SERVICE_CHECKS + 5 }, (_, i) => ({ ...CHECK, id: UUID(1000 + i) }));
    expect(readServiceChecks(many, { id: UUID(200), name: 'payments' })).toHaveLength(MAX_SERVICE_CHECKS);
  });
});
