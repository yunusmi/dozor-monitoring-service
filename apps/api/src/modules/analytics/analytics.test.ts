// Analytics module: the answer of core mapped to the contract, and the HTTP way with an in-memory store.
import { Module, type INestApplication } from '@nestjs/common';
import { computeAnalytics } from '@dozor/core/slo';
import { Analytics } from '@dozor/contracts/analytics';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, errorCode, fakeDatabase, ORG, startApi, type TestMember } from '../slo/test-support.ts';
import { analyticsOf, DAY_MS, NOISY_MIN_ALERTS, periodDays } from './compute.ts';
import { ANALYTICS_STORE, AnalyticsController, MAX_ROWS } from './module.ts';
import type { AlertRow, AnalyticsStore, IncidentRow, PeriodQuery } from './store.ts';

const id = (n: number): string => `0190a5b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const NOW = Date.UTC(2026, 11, 4, 12);
const MIN = 60_000;
const USER_A = id(11);
const USER_B = id(12);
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

describe('analytics of a period, by core', () => {
  it('count, MTTA and MTTR in seconds, suppressed, noisy checks and load as core computes them', () => {
    const answer = analyticsOf(NOW, 30, INCIDENTS, ALERTS);
    expect(Analytics.safeParse(answer).success).toBe(true);
    // maintenance incidents are not counted (Q-37 open, as the web assumed)
    expect(answer).toEqual({
      count: 3,
      mtta: 180,
      mttr: 1800,
      suppressed: 2,
      noisy_checks: [{ check_id: CHECK_NOISY, count: 3 }],
      oncall_load: [
        { user_id: USER_A, incidents: 1 },
        { user_id: USER_B, incidents: 1 },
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
    expect(analyticsOf(NOW, 7, [], [])).toEqual({ count: 0, mtta: null, mttr: null, suppressed: 0, noisy_checks: [], oncall_load: [] });
  });

  it('periods of the contract', () => {
    expect(periodDays('30d')).toBe(30);
    expect(periodDays('400d')).toBe(400);
    expect(() => periodDays('d')).toThrow(RangeError);
  });
});

class MemoryStore implements AnalyticsStore {
  queries: PeriodQuery[] = [];
  incidentRows: IncidentRow[] = INCIDENTS;
  alertRows: AlertRow[] = ALERTS;
  incidents(_t: unknown, q: PeriodQuery): Promise<IncidentRow[]> {
    this.queries.push(q);
    return Promise.resolve(this.incidentRows.slice(0, q.limit));
  }
  alerts(_t: unknown, q: PeriodQuery): Promise<AlertRow[]> {
    return Promise.resolve(this.alertRows.slice(0, q.limit));
  }
}

describe('HTTP: GET /api/v1/analytics', () => {
  const VIEWER = id(21);
  const LIMITED = id(22);
  const ENV = id(301);
  const members: Record<string, TestMember> = { [VIEWER]: { role: 'viewer', envScope: null }, [LIMITED]: { role: 'admin', envScope: [ENV] } };
  const store = new MemoryStore();
  let app: INestApplication;
  let base = '';
  const token = (scopes: string[], envScope: string[] | null = null) => ({ kind: 'token', tokenId: id(50), orgId: ORG, scopes, envScope }) as never;

  beforeAll(async () => {
    @Module({ controllers: [AnalyticsController], providers: [{ provide: ANALYTICS_STORE, useValue: store }] })
    class TestAnalyticsModule {}
    ({ app, base } = await startApi(TestAnalyticsModule, 'analytics', fakeDatabase(members, []), () => new Date(NOW)));
  });
  afterAll(async () => {
    await app.close();
  });

  it('a viewer reads the analytics of the period (30 days by default)', async () => {
    const answer = await call(base, '/api/v1/analytics', { user: VIEWER });
    expect(answer).toEqual({ status: 200, body: analyticsOf(NOW, 30, INCIDENTS, ALERTS) });
    expect(store.queries.at(-1)).toEqual({ fromMs: NOW - 30 * DAY_MS, toMs: NOW, envIds: null, limit: MAX_ROWS + 1 });
    await call(base, '/api/v1/analytics?period=7d', { user: VIEWER });
    expect(store.queries.at(-1)?.fromMs).toBe(NOW - 7 * DAY_MS);
  });

  it('the period is checked by the contract', async () => {
    for (const bad of ['401d', '0d', '30', '1w']) {
      expect(await call(base, `/api/v1/analytics?period=${bad}`, { user: VIEWER })).toMatchObject({ status: 400, body: { error: { field: 'query.period' } } });
    }
  });

  it('a token with metrics:read gets in, without it or limited to environments it does not', async () => {
    expect((await call(base, '/api/v1/analytics', { token: token(['metrics:read']) })).status).toBe(200);
    expect(errorCode(await call(base, '/api/v1/analytics', { token: token(['incidents:read']) }))).toBe('insufficient_scope');
    expect(errorCode(await call(base, '/api/v1/analytics', { token: token(['metrics:read'], [ENV]) }))).toBe('env_scope_denied');
  });

  it('deny by default: a limited member, a stranger and an anonymous caller get nothing', async () => {
    expect(errorCode(await call(base, '/api/v1/analytics', { user: LIMITED }))).toBe('env_scope_denied');
    expect(errorCode(await call(base, '/api/v1/analytics', { user: id(99) }))).toBe('not_found');
    expect((await call(base, '/api/v1/analytics')).status).toBe(401);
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
