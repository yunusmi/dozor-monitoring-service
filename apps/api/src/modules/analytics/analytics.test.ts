// Analytics module: the answer of core mapped to the contract, and the HTTP way with an in-memory store.
import { Module, type INestApplication } from '@nestjs/common';
import { computeAnalytics } from '@dozor/core/slo';
import { Analytics, AnalyticsRecords, MAX_RECORDS } from '@dozor/contracts/analytics';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, errorCode, fakeDatabase, ORG, startApi, type TestMember } from '../slo/test-support.ts';
import { analyticsOf, DAY_MS, firstPagePerIncident, mentioned, NOISY_MIN_ALERTS, periodDays, recordsOf } from './compute.ts';
import { ANALYTICS_STORE, AnalyticsController, MAX_ROWS } from './module.ts';
import type { AlertRow, AnalyticsStore, IncidentRow, PageRow, PeriodQuery } from './store.ts';

const id = (n: number): string => `0190a5b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const NOW = Date.UTC(2026, 11, 4, 12);
const MIN = 60_000;
const USER_A = id(11);
const USER_B = id(12);
const USER_C = id(13);
const CHECK_NOISY = id(201);
const CHECK_QUIET = id(202);

const incident = (n: number, startedAgoMin: number, ack: number | null, resolve: number | null, extra: Partial<IncidentRow> = {}): IncidentRow => {
  const started = NOW - startedAgoMin * MIN;
  return {
    id: id(1000 + n),
    rootCheckId: CHECK_NOISY,
    severity: 'critical',
    startedAt: new Date(started),
    ackedAt: ack === null ? null : new Date(started + ack * MIN),
    ackedBy: ack === null ? null : USER_A,
    resolvedAt: resolve === null ? null : new Date(started + resolve * MIN),
    maintenance: false,
    ...extra,
  };
};
const alert = (checkId: string, agoMin: number, suppressed = false): AlertRow => ({ checkId, firstAt: new Date(NOW - agoMin * MIN), suppressed });

const INCIDENTS: IncidentRow[] = [
  incident(1, 600, 2, 30),
  incident(2, 300, 4, null, { ackedBy: USER_B }),
  incident(3, 100, null, null),
  incident(4, 50, 1, 5, { maintenance: true }),
];
const ALERTS: AlertRow[] = [alert(CHECK_NOISY, 600), alert(CHECK_NOISY, 300), alert(CHECK_NOISY, 100, true), alert(CHECK_QUIET, 50, true)];
const page = (userId: string, n: number, agoMin: number): PageRow => ({ userId, incidentId: id(1000 + n), at: new Date(NOW - agoMin * MIN) });
/**
 * Who was paged (T-380): A about incident 1 three times (first notice, repeat, escalation) and about incident 3 once; B about incident 2
 * once in the period and about incident 4 a day before it; C about incident 4 (maintenance) once.
 */
const PAGES: PageRow[] = [
  page(USER_A, 1, 600),
  page(USER_A, 1, 585),
  page(USER_A, 1, 570),
  page(USER_B, 2, 300),
  page(USER_A, 3, 100),
  page(USER_C, 4, 50),
  page(USER_B, 4, 31 * 24 * 60),
];

describe('analytics of a period, by core', () => {
  it('count, MTTA and MTTR in seconds, suppressed, noisy checks and load as core computes them', () => {
    const answer = analyticsOf(NOW, 30, INCIDENTS, ALERTS, PAGES);
    expect(Analytics.safeParse(answer).success).toBe(true);
    // maintenance incidents are not counted (Q-37 open, as the web assumed)
    expect(answer).toEqual({
      count: 3,
      mtta: 180,
      mttr: 1800,
      suppressed: 2,
      noisy_checks: [{ check_id: CHECK_NOISY, count: 3 }],
      // distinct incidents each person was paged about in the period: the repeats of incident 1 count once, B's page before the
      // period not at all; most first, then by id
      oncall_load: [
        { user_id: USER_A, incidents: 2 },
        { user_id: USER_B, incidents: 1 },
        { user_id: USER_C, incidents: 1 },
      ],
      acks_by_user: [
        { user_id: USER_A, acked: 1, mtta: 120 },
        { user_id: USER_B, acked: 1, mtta: 240 },
      ],
    });
    const core = computeAnalytics({
      incidents: INCIDENTS.map((i) => ({
        id: i.id,
        checkId: i.rootCheckId ?? '',
        severity: i.severity,
        startedAtMs: i.startedAt.getTime(),
        ackedAtMs: i.ackedAt?.getTime() ?? null,
        ackedBy: i.ackedBy,
        resolvedAtMs: i.resolvedAt?.getTime() ?? null,
        maintenance: i.maintenance,
      })),
      alerts: ALERTS.map((a) => ({ checkId: a.checkId, atMs: a.firstAt.getTime(), suppressed: a.suppressed })),
      pages: [],
      period: { fromMs: NOW - 30 * DAY_MS, toMs: NOW },
      previous: { kind: 'same_length' },
      timeZone: 'UTC',
      night: { fromMinuteOfDay: 1320, toMinuteOfDay: 480 },
      noisy: { minAlerts: NOISY_MIN_ALERTS, limit: 100 },
      maintenanceIncidents: 'exclude',
    });
    expect(answer.mtta).toBe((core.mtta.current ?? Number.NaN) / 1000);
    expect(answer.mttr).toBe((core.mttr.current ?? Number.NaN) / 1000);
  });

  it('an empty period: zeros and null means, never NaN', () => {
    expect(analyticsOf(NOW, 7, [], [], [])).toEqual({ count: 0, mtta: null, mttr: null, suppressed: 0, noisy_checks: [], oncall_load: [], acks_by_user: [] });
  });

  it('records: rows as they are, every page, the names they mention, and whether the previous period is kept', () => {
    const agent = incident(9, 10, null, null, { rootCheckId: null });
    const answer = recordsOf(NOW, NOW - 60 * DAY_MS, [...INCIDENTS, agent], ALERTS, PAGES, new Map([[CHECK_NOISY, 'api · http']]), new Map([[USER_A, 'Anna']]));
    expect(AnalyticsRecords.safeParse(answer).success).toBe(true);
    expect(answer.incidents[0]).toEqual({
      id: id(1001),
      check_id: CHECK_NOISY,
      severity: 'critical',
      started_at: new Date(NOW - 600 * MIN).toISOString(),
      acked_at: new Date(NOW - 598 * MIN).toISOString(),
      acked_by: USER_A,
      resolved_at: new Date(NOW - 570 * MIN).toISOString(),
      maintenance: false,
    });
    expect(answer.incidents.at(-1)?.check_id).toBeNull();
    expect(answer.alerts[2]).toEqual({ check_id: CHECK_NOISY, at: new Date(NOW - 100 * MIN).toISOString(), suppressed: true });
    // every page as it is (the screen counts pages and night pages itself), the repeats included
    expect(answer.pages).toEqual(PAGES.map((p) => ({ user_id: p.userId, at: p.at.toISOString() })));
    expect(answer.names).toEqual({ checks: { [CHECK_NOISY]: 'api · http' }, users: { [USER_A]: 'Anna' } });
    expect(answer.previous_available).toBe(true);
    expect(recordsOf(NOW, NOW - 401 * DAY_MS, [], [], [], new Map(), new Map())).toMatchObject({ pages: [], previous_available: false });
    // the paged people are mentioned too (C only through a page)
    expect(mentioned([...INCIDENTS, agent], ALERTS, PAGES)).toEqual({ checkIds: [CHECK_NOISY, CHECK_QUIET], userIds: [USER_A, USER_B, USER_C] });
  });

  it('the pages core counts: the first page per person and incident within [from, to)', () => {
    const period = { fromMs: NOW - DAY_MS, toMs: NOW };
    const at = (userId: string, n: number, ms: number): PageRow => ({ userId, incidentId: id(1000 + n), at: new Date(ms) });
    expect(
      firstPagePerIncident(
        [
          at(USER_A, 1, NOW - 10 * MIN),
          at(USER_A, 1, NOW - 20 * MIN),
          at(USER_A, 2, NOW - 5 * MIN),
          at(USER_B, 1, NOW - 10 * MIN),
          // the edges: the start counts, the end does not
          at(USER_C, 1, period.fromMs),
          at(USER_C, 2, period.toMs),
          // before the period: not a page of it, even when a later page of that incident is
          at(USER_B, 2, period.fromMs - 1),
          // an unreadable time is never counted
          at(USER_C, 3, Number.NaN),
        ],
        period,
      ),
    ).toEqual([
      { userId: USER_A, atMs: NOW - 20 * MIN },
      { userId: USER_A, atMs: NOW - 5 * MIN },
      { userId: USER_B, atMs: NOW - 10 * MIN },
      { userId: USER_C, atMs: period.fromMs },
    ]);
  });

  it('periods of the contract', () => {
    expect(periodDays('30d')).toBe(30);
    expect(periodDays('400d')).toBe(400);
    expect(() => periodDays('d')).toThrow(RangeError);
  });
});

const ENV_PROD = id(301);
const ENV_DEV = id(302);
/** The environment of each incident of the store; an alert is in the environment of its incident (one per check here). */
const ENV_OF: Record<string, string> = { [id(1001)]: ENV_PROD, [id(1002)]: ENV_DEV, [id(1003)]: ENV_PROD, [id(1004)]: ENV_DEV };

/** An in-memory AnalyticsStore that filters by environment like the SQL one: the handler must pass the caller's environments. */
class MemoryStore implements AnalyticsStore {
  queries: PeriodQuery[] = [];
  incidentRows: IncidentRow[] = INCIDENTS;
  alertRows: AlertRow[] = ALERTS;
  /** The incident of each alert of ALERTS, in order. */
  alertIncidents = [id(1001), id(1002), id(1003), id(1004)];
  pageRows: PageRow[] = PAGES;
  readonly envs = [ENV_PROD, ENV_DEV];
  #inScope(incidentId: string | undefined, q: PeriodQuery): boolean {
    return q.envIds === null || (incidentId !== undefined && q.envIds.includes(ENV_OF[incidentId] ?? ENV_PROD));
  }
  incidents(_t: unknown, q: PeriodQuery): Promise<IncidentRow[]> {
    this.queries.push(q);
    return Promise.resolve(this.incidentRows.filter((i) => this.#inScope(i.id, q)).slice(0, q.limit));
  }
  alerts(_t: unknown, q: PeriodQuery): Promise<AlertRow[]> {
    return Promise.resolve(this.alertRows.filter((_, n) => this.#inScope(this.alertIncidents[n] ?? id(1001), q)).slice(0, q.limit));
  }
  pages(_t: unknown, q: PeriodQuery): Promise<PageRow[]> {
    return Promise.resolve(this.pageRows.filter((p) => this.#inScope(p.incidentId, q)).slice(0, q.limit));
  }
  companyEnvIds(): Promise<string[]> {
    return Promise.resolve([...this.envs]);
  }
  checkNames(_t: unknown, ids: readonly string[]): Promise<Map<string, string>> {
    return Promise.resolve(new Map(ids.map((c) => [c, `svc · ${c.slice(-3)}`])));
  }
  userNames(_t: unknown, ids: readonly string[]): Promise<Map<string, string>> {
    return Promise.resolve(new Map(ids.filter((u) => u === USER_A).map((u) => [u, 'Anna'])));
  }
}

describe('HTTP: GET /api/v1/analytics', () => {
  const VIEWER = id(21);
  const LIMITED = id(22);
  /** Limited to an environment that no longer exists. */
  const GONE = id(23);
  const members: Record<string, TestMember> = {
    [VIEWER]: { role: 'viewer', envScope: null },
    [LIMITED]: { role: 'viewer', envScope: [ENV_DEV] },
    [GONE]: { role: 'admin', envScope: [id(399)] },
  };
  const store = new MemoryStore();
  let app: INestApplication;
  let base = '';
  const token = (scopes: string[], envScope: string[] | null = null) => ({ kind: 'token', tokenId: id(50), orgId: ORG, scopes, envScope }) as never;

  beforeAll(async () => {
    @Module({ controllers: [AnalyticsController], providers: [{ provide: ANALYTICS_STORE, useValue: store }] })
    class TestAnalyticsModule {}
    ({ app, base } = await startApi(TestAnalyticsModule, 'analytics', fakeDatabase(members, [], [ENV_PROD, ENV_DEV]), () => new Date(NOW)));
  });
  afterAll(async () => {
    await app.close();
  });

  it('a viewer reads the analytics of the period (30 days by default)', async () => {
    const answer = await call(base, '/api/v1/analytics', { user: VIEWER });
    expect(answer).toEqual({ status: 200, body: analyticsOf(NOW, 30, INCIDENTS, ALERTS, PAGES) });
    expect(answer.body).toMatchObject({ oncall_load: [{ user_id: USER_A, incidents: 2 }, { user_id: USER_B, incidents: 1 }, { user_id: USER_C, incidents: 1 }] });
    expect(store.queries.at(-1)).toEqual({ fromMs: NOW - 30 * DAY_MS, toMs: NOW, envIds: null, limit: MAX_ROWS + 1 });
    await call(base, '/api/v1/analytics?period=7d', { user: VIEWER });
    expect(store.queries.at(-1)?.fromMs).toBe(NOW - 7 * DAY_MS);
  });

  it('the period is checked by the contract', async () => {
    for (const bad of ['401d', '0d', '30', '1w']) {
      expect(await call(base, `/api/v1/analytics?period=${bad}`, { user: VIEWER })).toMatchObject({ status: 400, body: { error: { field: 'query.period' } } });
    }
  });

  it('a member limited to some environments sees the analytics of those only, counts included', async () => {
    const answer = await call(base, '/api/v1/analytics', { user: LIMITED });
    expect(answer.status).toBe(200);
    expect(store.queries.at(-1)?.envIds).toEqual([ENV_DEV]);
    const dev = INCIDENTS.filter((i) => ENV_OF[i.id] === ENV_DEV);
    const devAlerts = ALERTS.filter((_, n) => ENV_OF[store.alertIncidents[n] ?? ''] === ENV_DEV);
    const devPages = PAGES.filter((p) => ENV_OF[p.incidentId] === ENV_DEV);
    expect(answer.body).toEqual(analyticsOf(NOW, 30, dev, devAlerts, devPages));
    // incident 2 (acked by B) and incident 4 (maintenance): one counted incident, one suppressed alert, no noisy check; the load of the
    // pages about those two only (A was paged about the incidents of production)
    expect(answer.body).toMatchObject({
      count: 1,
      suppressed: 1,
      noisy_checks: [],
      oncall_load: [{ user_id: USER_B, incidents: 1 }, { user_id: USER_C, incidents: 1 }],
      acks_by_user: [{ user_id: USER_B, acked: 1 }],
    });
    expect(errorCode(await call(base, '/api/v1/analytics', { user: GONE }))).toBe('env_scope_denied');
  });

  it('a token with metrics:read gets in, limited ones see their environments; without the scope nothing', async () => {
    expect((await call(base, '/api/v1/analytics', { token: token(['metrics:read']) })).status).toBe(200);
    expect(store.queries.at(-1)?.envIds).toBeNull();
    expect(errorCode(await call(base, '/api/v1/analytics', { token: token(['incidents:read']) }))).toBe('insufficient_scope');
    expect((await call(base, '/api/v1/analytics', { token: token(['metrics:read'], [ENV_PROD, id(398)]) })).body).toMatchObject({ count: 2 });
    expect(store.queries.at(-1)?.envIds).toEqual([ENV_PROD]);
    expect(errorCode(await call(base, '/api/v1/analytics', { token: token(['metrics:read'], [id(398)]) }))).toBe('env_scope_denied');
  });

  it('deny by default: a stranger and an anonymous caller get nothing', async () => {
    expect(errorCode(await call(base, '/api/v1/analytics', { user: id(99) }))).toBe('not_found');
    expect((await call(base, '/api/v1/analytics')).status).toBe(401);
    expect((await call(base, `/api/v1/analytics/records?from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z`)).status).toBe(401);
  });

  it('records of a range: by the contract, filtered for a limited member, names of what they mention only', async () => {
    const range = 'from=2026-10-05T12:00:00.000Z&to=2026-12-04T12:00:00.000Z';
    const all = await call(base, `/api/v1/analytics/records?${range}`, { user: VIEWER });
    expect(all.status).toBe(200);
    const parsed = AnalyticsRecords.parse(all.body);
    expect(parsed.incidents).toHaveLength(4);
    expect(parsed.pages).toEqual(PAGES.map((p) => ({ user_id: p.userId, at: p.at.toISOString() })));
    expect(store.queries.at(-1)).toEqual({ fromMs: Date.parse('2026-10-05T12:00:00Z'), toMs: NOW, envIds: null, limit: MAX_RECORDS + 1 });
    const limited = AnalyticsRecords.parse((await call(base, `/api/v1/analytics/records?${range}`, { user: LIMITED })).body);
    expect(limited.incidents.map((i) => i.id)).toEqual([id(1002), id(1004)]);
    expect(limited.alerts.map((a) => a.check_id)).toEqual([CHECK_NOISY, CHECK_QUIET]);
    expect(limited.pages?.map((p) => p.user_id)).toEqual([USER_B, USER_C, USER_B]);
    // incident 4 was acknowledged by A: the name of B (incident 2) is known to the store only for A here
    expect(limited.names.users).toEqual({ [USER_A]: 'Anna' });
    expect(Object.keys(limited.names.checks).sort()).toEqual([CHECK_NOISY, CHECK_QUIET].sort());
    expect(errorCode(await call(base, `/api/v1/analytics/records?${range}`, { user: GONE }))).toBe('env_scope_denied');
  });

  it('records for a limited API token: the incidents of its environments only', async () => {
    const range = 'from=2026-10-05T12:00:00.000Z&to=2026-12-04T12:00:00.000Z';
    const answer = AnalyticsRecords.parse((await call(base, `/api/v1/analytics/records?${range}`, { token: token(['metrics:read'], [ENV_PROD]) })).body);
    expect(answer.incidents.map((i) => i.id)).toEqual([id(1001), id(1003)]);
    expect(store.queries.at(-1)?.envIds).toEqual([ENV_PROD]);
    expect(errorCode(await call(base, `/api/v1/analytics/records?${range}`, { token: token(['metrics:read'], [id(398)]) }))).toBe('env_scope_denied');
  });

  it('records: more rows than one answer holds is limit_reached, never a cut list', async () => {
    store.incidentRows = Array.from({ length: MAX_RECORDS + 1 }, (_, n) => incident(n, 10, null, null));
    try {
      const answer = await call(base, '/api/v1/analytics/records?from=2026-11-01T00:00:00Z&to=2026-12-04T12:00:00Z', { user: VIEWER });
      expect(answer).toMatchObject({ status: 409, body: { error: { code: 'limit_reached', field: 'query.from' } } });
    } finally {
      store.incidentRows = INCIDENTS;
    }
  });

  it('records: the range is checked by the contract', async () => {
    const at = (from: string, to: string) => call(base, `/api/v1/analytics/records?from=${from}&to=${to}`, { user: VIEWER });
    expect((await at('2026-12-01T00:00:00Z', '2026-11-01T00:00:00Z')).status).toBe(400);
    expect((await at('2024-01-01T00:00:00Z', '2026-12-01T00:00:00Z')).status).toBe(400);
    expect((await at('yesterday', '2026-12-01T00:00:00Z')).status).toBe(400);
    expect((await call(base, '/api/v1/analytics/records', { user: VIEWER })).status).toBe(400);
  });

  it('too many pages for one answer is limit_reached as well, never a load counted from a part', async () => {
    store.pageRows = Array.from({ length: MAX_ROWS + 1 }, () => page(USER_A, 1, 10));
    try {
      expect(await call(base, '/api/v1/analytics', { user: VIEWER })).toMatchObject({ status: 409, body: { error: { code: 'limit_reached', field: 'query.period' } } });
      const records = await call(base, '/api/v1/analytics/records?from=2026-11-01T00:00:00Z&to=2026-12-04T12:00:00Z', { user: VIEWER });
      expect(records).toMatchObject({ status: 409, body: { error: { code: 'limit_reached', field: 'query.from' } } });
    } finally {
      store.pageRows = PAGES;
    }
  });

  it('too many rows for one answer is limit_reached, never a wrong count', async () => {
    store.incidentRows = Array.from({ length: MAX_ROWS + 1 }, (_, n) => incident(n, 10, null, null));
    try {
      expect(await call(base, '/api/v1/analytics', { user: VIEWER })).toMatchObject({ status: 409, body: { error: { code: 'limit_reached' } } });
    } finally {
      store.incidentRows = INCIDENTS;
    }
  });
});
