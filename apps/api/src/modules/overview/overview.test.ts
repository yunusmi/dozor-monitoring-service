// The overview (A1, T-342) without a database: the route, the checks summary, expiring certificates, the strip and the answer as a
// whole, checked against the contract. The SQL runs in overview.integration.ts.
import 'reflect-metadata';
import { MAX_OVERVIEW_INCIDENTS, OVERVIEW_DAYS, Overview, USUAL_WINDOW_DAYS } from '@dozor/contracts/services';
import { describe, expect, it } from 'vitest';
import { checkRoutes, routesOfModule } from '../../app/route.ts';
import type { Figures } from '../services/overview.ts';
import { DAY_PARAMS } from '../services/read-params.ts';
import type { StoredService } from '../services/store.ts';
import { apiModule } from './module.ts';
import { OVERVIEW_PARAMS } from './params.ts';
import { type BannerIncident, type CertificateLook, chainValidTo, daysLeftByService, expiringCount, fit, MAX_CHAIN_READ, seesIncident, summaryOf } from './read.ts';
import { buildOverview, type OverviewInput, stripOf, stripStart, usualStart } from './shape.ts';

const DAY = 24 * 3600 * 1000;
const NOW = new Date('2026-12-09T15:30:00.000Z');
const PROD = '0190a5b0-0000-7000-8000-00000000000a';
const DEV = '0190a5b0-0000-7000-8000-00000000000b';
const S1 = '0190a5b0-0000-7000-8000-0000000000a1';
const S2 = '0190a5b0-0000-7000-8000-0000000000a2';
const DB = '0190a5b0-0000-7000-8000-0000000000a3';
const A1 = '0190a5b0-0000-7000-8000-0000000000b1';
const A2 = '0190a5b0-0000-7000-8000-0000000000b2';
const I1 = '0190a5b0-0000-7000-8000-0000000000c1';
const ROOT = '0190a5b0-0000-7000-8000-0000000000c2';
const U1 = '0190a5b0-0000-7000-8000-0000000000d1';

function service(id: string, name: string, envIds: string[]): StoredService {
  return { id, name, type: 'http', ownerTeam: null, managedBy: null, createdAt: NOW, envs: envIds.map((envId) => ({ envId, baseUrl: null, addressVia: 'cloud', enabled: true })), deps: [] };
}

function incident(over: Partial<BannerIncident> = {}): BannerIncident {
  return { id: I1, number: 142, serviceId: S1, envId: PROD, severity: 'critical', status: 'acknowledged', startedAt: new Date(NOW.getTime() - 14 * 60_000), title: '/health 503', ackedAt: NOW, ackedBy: U1, groupedInto: ROOT, ...over };
}

const figures = (counted: number, failed: number, recent: number): Figures => ({ counted, failed, p95: 120, recent });
/** A certificate of a service that expires `days` (fractional) after NOW. */
const cert = (serviceId: string, days: number): CertificateLook => ({ serviceId, validToMs: NOW.getTime() + days * DAY });

function input(over: Partial<OverviewInput> = {}): OverviewInput {
  return {
    now: NOW,
    env: null,
    envIds: [PROD, DEV],
    companyEnvIds: [PROD, DEV],
    subject: { role: 'viewer', envScope: null },
    services: [service(S1, 'api', [PROD]), service(S2, 'web', [PROD, DEV])],
    maxServices: 1000,
    figures: new Map([[S1, figures(100, 1, 5)], [S2, figures(300, 0, 5)]]),
    incidents: [incident()],
    roots: new Map([[ROOT, { serviceId: DB, envId: PROD }]]),
    causeServices: new Map([[DB, service(DB, 'postgres-main', [PROD])]]),
    memberNames: new Map([[U1, 'Аня Ковалёва']]),
    summaries: new Map([[S1, summaryOf(3, ['ssl', 'http'], ['fra', `agent:${A1}`, `agent:${A2}`])]]),
    agentNames: new Map([[A1, 'acme-dc-1']]),
    days: new Map(),
    mtta: 100,
    certificates: [cert(S1, 9.5)],
    latency: new Map([[S1, { usual: 92, slow: 180 }]]),
    sloTarget: 99.9,
    params: OVERVIEW_PARAMS,
    dayParams: DAY_PARAMS,
    ...over,
  };
}

describe('route', () => {
  it('the module serves GET /overview only and passes the start-up checks', () => {
    const routes = routesOfModule(apiModule.module);
    expect(() => checkRoutes(routes)).not.toThrow();
    expect(routes.map((r) => `${r.endpoint.id} ${r.endpoint.method} ${r.endpoint.path}`)).toEqual(['overview.get GET /api/v1/overview']);
  });
});

describe('checks of a service', () => {
  it('kinds in the order of the contract, cloud regions and agents apart, junk left out', () => {
    const s = summaryOf(4, ['ssl', 'redis', 'http', 'smtp'], ['msk', 'fra', `agent:${A2.toUpperCase()}`, `agent:${A1}`, 'agent:nope', '', 'Fra West']);
    expect(s).toEqual({ checks: 4, kinds: ['http', 'ssl', 'redis'], regions: ['fra', 'msk'], agentIds: [A1, A2] });
  });
});

describe('expiring certificates', () => {
  it('at most the configured whole days left as of now (core sslDaysLeft), an expired one too', () => {
    const days = OVERVIEW_PARAMS.sslExpiringDays;
    expect(expiringCount([cert(S1, days)], NOW, days)).toBe(1);
    // days + 0.99 is still `days` whole days
    expect(expiringCount([cert(S1, days + 0.99)], NOW, days)).toBe(1);
    expect(expiringCount([cert(S1, days + 1)], NOW, days)).toBe(0);
    expect(expiringCount([cert(S1, -3)], NOW, days)).toBe(1);
  });

  it('per service the certificate that expires first, rounded down once from valid_to; the last day is 0, not -1 (T-553)', () => {
    const looks = [cert(S1, 75.9), cert(S1, 90), cert(S2, 7.5), cert(DB, -0.5)];
    expect(daysLeftByService(looks, NOW)).toEqual(new Map([[S1, 75], [S2, 7], [DB, -1]]));
    expect(daysLeftByService([cert(S1, 0.5)], NOW).get(S1)).toBe(0);
    expect(daysLeftByService([], NOW).size).toBe(0);
  });

  it('valid_to of a stored chain: the earliest readable one; anything else is no reading (T-553)', () => {
    const at = (days: number): string => new Date(NOW.getTime() + days * DAY).toISOString();
    expect(chainValidTo([{ valid_to: at(80) }, { valid_to: at(30) }, { valid_to: at(900) }])).toBe(NOW.getTime() + 30 * DAY);
    expect(chainValidTo([{ valid_to: null }, { valid_to: '2027-01-01' }, { valid_to: '2027-02-30T00:00:00.000Z' }, 'x', null, { valid_to: at(9) }])).toBe(NOW.getTime() + 9 * DAY);
    expect(chainValidTo([{ valid_to: null }])).toBeNull();
    expect(chainValidTo({ valid_to: at(9) })).toBeNull();
    expect(chainValidTo(null)).toBeNull();
    // only the first MAX_CHAIN_READ entries are read
    expect(chainValidTo([...Array.from({ length: MAX_CHAIN_READ }, () => ({ valid_to: at(50) })), { valid_to: at(1) }])).toBe(NOW.getTime() + 50 * DAY);
  });
});

describe('the strip of a service', () => {
  it('OVERVIEW_DAYS UTC days, the last one today', () => {
    const today = Date.parse('2026-12-09T00:00:00.000Z');
    expect(stripStart(NOW).getTime()).toBe(today - (OVERVIEW_DAYS - 1) * DAY);
    const strip = stripOf([{ day: today, valid: 10, failed: 1 }, { day: today - DAY, valid: 10, failed: 0 }, { day: stripStart(NOW).getTime() - DAY, valid: 1, failed: 1 }], NOW, DAY_PARAMS);
    expect(strip).toHaveLength(OVERVIEW_DAYS);
    expect(strip.slice(-3)).toEqual(['none', 'up', 'down']);
    expect(strip.filter((d) => d !== 'none')).toHaveLength(2);
  });

  it('the usual response time reads USUAL_WINDOW_DAYS UTC days, the last one today (T-553)', () => {
    expect(usualStart(NOW).toISOString()).toBe(new Date(Date.parse('2026-12-09T00:00:00.000Z') - (USUAL_WINDOW_DAYS - 1) * DAY).toISOString());
    expect(usualStart(new Date('2026-12-09T00:00:00.000Z')).getTime()).toBe(usualStart(NOW).getTime());
  });
});

describe('the answer', () => {
  it('fits the contract and carries the A1 blocks', () => {
    const answer = Overview.parse(buildOverview(input()));
    expect(answer.services[0]).toMatchObject({ id: S1, state: 'critical', uptime: 99, check_kinds: ['http', 'ssl'], regions: ['fra'], env_ids: [PROD] });
    // An agent that no longer exists is left out; a caller of every environment sees the name.
    expect(answer.services[0]?.agents).toEqual([{ id: A1, name: 'acme-dc-1' }]);
    expect(answer.services[0]?.days).toHaveLength(OVERVIEW_DAYS);
    expect(answer.services[1]).toMatchObject({ id: S2, state: 'ok', check_kinds: [], agents: [], env_ids: [PROD, DEV] });
    expect(answer.open_incidents[0]).toMatchObject({ title: '/health 503', acked_by: U1, acked_by_name: 'Аня Ковалёва', cause: { incident_id: ROOT, service_id: DB, name: 'postgres-main' } });
    expect(answer.kpis).toEqual({ services_total: 2, services_ok: 1, services_failing: 1, open_incidents: 1, uptime: 99.75, checks_total: 3, mtta: 100, ssl_expiring: 1, slo_target: 99.9 });
  });

  it('SV1/SV2 per service: days of the certificate, usual and slow response times; null, not 0, without data (T-553)', () => {
    const answer = Overview.parse(buildOverview(input()));
    expect(answer.services[0]).toMatchObject({ id: S1, ssl_days_left: 9, usual_ms: 92, slow_ms: 180 });
    expect(answer.services[1]).toMatchObject({ id: S2, ssl_days_left: null, usual_ms: null, slow_ms: null });
    // A certificate or a latency of a service that is not in the answer changes nothing.
    const other = buildOverview(input({ certificates: [cert(DB, 1)], latency: new Map([[DB, { usual: 5, slow: 9 }]]) }));
    expect(other.services.map((s) => [s.ssl_days_left, s.usual_ms, s.slow_ms])).toEqual([[null, null, null], [null, null, null]]);
  });

  it('a member limited to some environments gets agent ids without names (Q-57 interim)', () => {
    const answer = buildOverview(input({ subject: { role: 'viewer', envScope: [PROD] }, envIds: [PROD] }));
    expect(answer.services[0]?.agents).toEqual([{ id: A1, name: null }]);
    expect(buildOverview(input({ subject: { role: 'viewer', envScope: [PROD] }, params: { ...OVERVIEW_PARAMS, agentNamesForLimited: true } })).services[0]?.agents).toEqual([{ id: A1, name: 'acme-dc-1' }]);
  });

  it('a cause in a service the member does not see is not named; no root, no cause; an unknown acker has no name', () => {
    const limited = buildOverview(input({ subject: { role: 'viewer', envScope: [DEV] }, causeServices: new Map([[DB, service(DB, 'postgres-main', [PROD])]]) }));
    expect(limited.open_incidents[0]?.cause).toBeNull();
    expect(buildOverview(input({ roots: new Map() })).open_incidents[0]?.cause).toBeNull();
    // The service of the cause is visible, but the root incident is of an environment not shown: not named.
    const devRoot = input({ roots: new Map([[ROOT, { serviceId: DB, envId: DEV }]]), causeServices: new Map([[DB, service(DB, 'postgres-main', [PROD, DEV])]]) });
    expect(buildOverview(devRoot).open_incidents[0]?.cause).toMatchObject({ service_id: DB });
    expect(buildOverview({ ...devRoot, envIds: [PROD] }).open_incidents[0]?.cause).toBeNull();
    expect(buildOverview(input({ incidents: [incident({ groupedInto: null, ackedBy: null, ackedAt: null, status: 'triggered' })] })).open_incidents[0]).toMatchObject({ cause: null, acked_by_name: null, acked_at: null });
    expect(buildOverview(input({ memberNames: new Map() })).open_incidents[0]?.acked_by_name).toBeNull();
  });

  it('the first services by name, truncated said; incidents capped, all counted', () => {
    const many = Array.from({ length: MAX_OVERVIEW_INCIDENTS + 5 }, (_, i) => incident({ id: `0190a5b0-0000-7000-8000-${String(i).padStart(12, '0')}`, number: i + 1 }));
    const answer = Overview.parse(buildOverview(input({ maxServices: 1, incidents: many })));
    expect(answer.truncated).toBe(true);
    expect(answer.services.map((s) => s.id)).toEqual([S1]);
    expect(answer.open_incidents).toHaveLength(MAX_OVERVIEW_INCIDENTS);
    expect(answer.kpis.open_incidents).toBe(MAX_OVERVIEW_INCIDENTS + 5);
    // figures and checks only of the services shown
    expect(answer.kpis).toMatchObject({ services_total: 1, uptime: 99, checks_total: 3 });
  });

  it('a service type the column does not allow is broken data, not an answer', () => {
    expect(() => buildOverview(input({ services: [{ ...service(S1, 'api', [PROD]), type: 'ftp' }] }))).toThrow(/unknown service type/);
  });
});

describe('who sees an open incident', () => {
  it('an incident of a service needs an environment the service still has; one without a service only its own', () => {
    const limited = { role: 'viewer', envScope: [DEV] };
    expect(seesIncident(limited, { serviceId: S1, envId: DEV }, [PROD, DEV], [PROD, DEV])).toBe(true);
    expect(seesIncident(limited, { serviceId: S1, envId: DEV }, [PROD], [PROD, DEV])).toBe(false);
    expect(seesIncident(limited, { serviceId: S1, envId: DEV }, undefined, [PROD, DEV])).toBe(false);
    expect(seesIncident(limited, { serviceId: null, envId: DEV }, undefined, [PROD, DEV])).toBe(true);
    expect(seesIncident(limited, { serviceId: null, envId: PROD }, undefined, [PROD, DEV])).toBe(false);
  });

  it('names are cut by code points', () => {
    expect(fit('ab😀c', 3)).toBe('ab😀');
    expect(fit('abc', 3)).toBe('abc');
  });
});
