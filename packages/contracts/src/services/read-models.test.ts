// The read models of the service screens (T-342): GET /overview (A1) keeps every field T-032 served and adds the A1 blocks; GET
// /services/{id}/history (S3/K6) is one timeline of four kinds with a heat map.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  MAX_HISTORY_DAYS,
  OVERVIEW_DAYS,
  Overview,
  ServiceHistory,
  ServiceHistoryQuery,
  USUAL_WINDOW_DAYS,
  endpoints,
  overviewGet,
  servicesHistory,
} from './index.ts';

const ID = '0190a5b0-0000-7000-8000-000000000001';
const ENV = '0190a5b0-0000-7000-8000-00000000000a';
const AT = '2026-12-01T10:00:00.000Z';

/** What T-032 answered before this task (the local descriptor of the API). */
const OLD_SERVICE = { id: ID, name: 'api', type: 'http', state: 'no_data', uptime: null, p95_ms: null, env_ids: [ENV] };
const OLD_INCIDENT = { id: ID, number: 7, service_id: ID, env_id: ENV, severity: 'critical', status: 'triggered', opened_at: AT };
const OLD_KPIS = { services_total: 1, services_ok: 0, services_failing: 0, open_incidents: 1, uptime: null };

const fullService = { ...OLD_SERVICE, check_kinds: ['http', 'ssl'], regions: ['fra'], agents: [{ id: ID, name: null }], days: new Array<string>(OVERVIEW_DAYS).fill('none') };
const fullIncident = { ...OLD_INCIDENT, title: 'down', acked_at: null, acked_by: null, acked_by_name: null, cause: { incident_id: ID, service_id: ID, name: 'db' } };
const fullKpis = { ...OLD_KPIS, checks_total: 2, mtta: 100, ssl_expiring: 1, slo_target: 99.9 };

describe('GET /overview (A1)', () => {
  it('is a contract endpoint now, with the id and path the API served', () => {
    expect(overviewGet).toMatchObject({ id: 'overview.get', method: 'GET', path: '/api/v1/overview', action: 'services.view' });
    expect(endpoints.map((e) => e.id)).toEqual(expect.arrayContaining(['overview.get', 'services.history']));
  });

  it('accepts the full answer, and the client of the old answer finds every field it read', () => {
    const answer = { as_of: AT, env_id: null, truncated: false, services: [fullService], open_incidents: [fullIncident], kpis: fullKpis };
    const parsed = Overview.parse(answer);
    expect(parsed.services[0]).toMatchObject(OLD_SERVICE);
    expect(parsed.open_incidents[0]).toMatchObject(OLD_INCIDENT);
    expect(parsed.kpis).toMatchObject(OLD_KPIS);
  });

  it('refuses a day state it does not know and a strip longer than OVERVIEW_DAYS', () => {
    const answer = (service: object) => ({ as_of: AT, env_id: null, truncated: false, services: [service], open_incidents: [], kpis: fullKpis });
    expect(z.safeParse(Overview, answer({ ...fullService, days: ['up', 'sunny'] })).success).toBe(false);
    expect(z.safeParse(Overview, answer({ ...fullService, days: new Array<string>(OVERVIEW_DAYS + 1).fill('up') })).success).toBe(false);
    expect(z.safeParse(Overview, answer({ ...fullService, check_kinds: ['smtp'] })).success).toBe(false);
  });

  it('T-553: days of the certificate (negative once expired), usual and slow response times; an older answer without them still parses', () => {
    const answer = (service: object) => ({ as_of: AT, env_id: null, truncated: true, services: [service], open_incidents: [], kpis: fullKpis });
    const parsed = Overview.parse(answer({ ...fullService, ssl_days_left: -2, usual_ms: 92, slow_ms: 180 }));
    expect(parsed.services[0]).toMatchObject({ ssl_days_left: -2, usual_ms: 92, slow_ms: 180 });
    expect(parsed.truncated).toBe(true);
    expect(z.safeParse(Overview, answer({ ...fullService, ssl_days_left: null, usual_ms: null, slow_ms: null })).success).toBe(true);
    expect(z.safeParse(Overview, answer(fullService)).success).toBe(true);
    expect(z.safeParse(Overview, answer({ ...fullService, ssl_days_left: 7.5 })).success).toBe(false);
    expect(z.safeParse(Overview, answer({ ...fullService, usual_ms: -1 })).success).toBe(false);
    expect(z.safeParse(Overview, answer({ ...fullService, slow_ms: 1.5 })).success).toBe(false);
    expect(USUAL_WINDOW_DAYS).toBe(7);
  });

  it('null, not 0, for figures without data; a percent above 100 is refused', () => {
    expect(z.safeParse(Overview, { as_of: AT, env_id: null, truncated: false, services: [], open_incidents: [], kpis: { ...fullKpis, mtta: null, slo_target: null } }).success).toBe(true);
    expect(z.safeParse(Overview, { as_of: AT, env_id: null, truncated: false, services: [], open_incidents: [], kpis: { ...fullKpis, slo_target: 100.5 } }).success).toBe(false);
  });
});

describe('GET /services/{id}/history (S3/K6)', () => {
  const day = { date: '2026-12-01', state: 'up', uptime: 100, partial: false };
  const base = { service_id: ID, env_ids: [ENV], from: AT, to: AT, uptime: null, days: [day], next_cursor: null };
  const items = [
    { kind: 'incident', id: ID, at: AT, env_id: ENV, number: 1, title: 'down', severity: 'warning', status: 'resolved', ended_at: AT },
    { kind: 'deploy', id: ID, at: AT, env_id: ENV, version: '1.4.2', deployed_by: 'ci', source: 'ci' },
    { kind: 'maintenance', id: ID, at: AT, env_id: null, title: 'works', ended_at: AT },
    { kind: 'check_change', id: ID, at: AT, env_id: null, check_id: ID, change: 'updated', check_kind: 'http', name: 'GET /health', fields: ['interval_s'], actor_type: 'user' },
  ];

  it('accepts one item of every kind', () => {
    expect(ServiceHistory.parse({ ...base, items }).items.map((i) => i.kind)).toEqual(['incident', 'deploy', 'maintenance', 'check_change']);
  });

  it('refuses an unknown kind, a maintenance window with an environment and a malformed day', () => {
    expect(z.safeParse(ServiceHistory, { ...base, items: [{ ...items[1], kind: 'note' }] }).success).toBe(false);
    expect(z.safeParse(ServiceHistory, { ...base, items: [{ ...items[2], env_id: ENV }] }).success).toBe(false);
    expect(z.safeParse(ServiceHistory, { ...base, items: [], days: [{ ...day, date: '2026-1-01' }] }).success).toBe(false);
    expect(z.safeParse(ServiceHistory, { ...base, items: [], days: new Array(MAX_HISTORY_DAYS + 1).fill(day) }).success).toBe(false);
    expect(z.safeParse(ServiceHistory, { ...base, items: [], days: new Array(MAX_HISTORY_DAYS).fill(day) }).success).toBe(true);
  });

  it('the query is strict: env, from, to, cursor and limit only, limit within the page bounds', () => {
    expect(ServiceHistoryQuery.parse({}).limit).toBe(50);
    expect(z.safeParse(ServiceHistoryQuery, { env: ENV, from: AT, to: AT, limit: '200' }).success).toBe(true);
    expect(z.safeParse(ServiceHistoryQuery, { limit: '201' }).success).toBe(false);
    expect(z.safeParse(ServiceHistoryQuery, { limit: '0' }).success).toBe(false);
    expect(z.safeParse(ServiceHistoryQuery, { from: 'yesterday' }).success).toBe(false);
    expect(z.safeParse(ServiceHistoryQuery, { kind: 'deploy' }).success).toBe(false);
    expect(servicesHistory).toMatchObject({ id: 'services.history', method: 'GET', path: '/api/v1/services/{id}/history', action: 'services.view' });
  });
});
