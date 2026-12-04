import { describe, expect, it } from 'vitest';
import { CreateDeployRequest, ListServiceDeploysQuery, MetricsQuery, ServiceDeploy, ServiceMetrics, deploysList, endpoints, servicesMetrics } from './index.ts';

const ID = '0190a5b0-0000-7000-8000-000000000001';
const DEPLOY = { id: ID, env_id: ID, service_id: ID, version: '1.0', deployed_by: 'ci', source: 'ci', at: '2026-12-01T00:00:00Z' };

describe('deploys (T-154)', () => {
  it('deployed_by is optional in the body (a person is stamped by the server) but never empty', () => {
    expect(CreateDeployRequest.safeParse({ service: 'gateway', env: 'production', version: '1' }).success).toBe(true);
    expect(CreateDeployRequest.safeParse({ service: 'gateway', env: 'production', version: '1', deployed_by: '' }).success).toBe(false);
    expect(CreateDeployRequest.safeParse({ service: 'gateway', env: 'production', version: '1', source: 'ci' }).success).toBe(false);
  });

  it('a row of the list is a Deploy with a note and the first incident, both nullable but present', () => {
    expect(ServiceDeploy.safeParse({ ...DEPLOY, message: null, first_incident: { title: 'INC-1', after_s: 120 } }).success).toBe(true);
    expect(ServiceDeploy.safeParse({ ...DEPLOY, message: null, first_incident: null }).success).toBe(true);
    expect(ServiceDeploy.safeParse(DEPLOY).success).toBe(false);
    expect(ServiceDeploy.safeParse({ ...DEPLOY, message: null, first_incident: { title: 'x', after_s: 86_401 } }).success).toBe(false);
  });

  it('the list and the metrics are reading routes of a person with the action of services', () => {
    for (const e of [deploysList, servicesMetrics]) {
      expect([e.method, e.action, e.minRole, e.audited, e.idempotent]).toEqual(['GET', 'services.view', 'viewer', false, false]);
      expect(endpoints).toContain(e);
    }
    expect(deploysList.path).toBe('/api/v1/services/{id}/deploys');
    expect(servicesMetrics.path).toBe('/api/v1/services/{id}/metrics');
  });

  it('queries: the environment is an id, the range one of three and 24h by default, unknown keys are refused', () => {
    expect(ListServiceDeploysQuery.parse({}).limit).toBeGreaterThan(0);
    expect(ListServiceDeploysQuery.safeParse({ env: 'production' }).success).toBe(false);
    expect(MetricsQuery.parse({}).range).toBe('24h');
    expect(MetricsQuery.safeParse({ range: '30d' }).success).toBe(false);
    expect(MetricsQuery.safeParse({ env: ID, what: 1 }).success).toBe(false);
  });

  it('the metrics answer has the points, the summary and the routes the screen reads; a percentage is within 0..100', () => {
    const summary = { rps: 1, rps_prev: null, p95_ms: 10, err_pct: 0, err_pct_after_deploy: null, sql_p95_ms: null };
    const answer = { source: { kind: 'checks', metrics: ['latency_p95'] }, points: [{ at: '2026-12-01T00:00:00Z', p50_ms: 1, p95_ms: 2, p99_ms: 3, rps: 0.5, err_pct: 0 }], summary, routes: [{ route: 'http 0190a5b0', rps: 1, p95_ms: null, err_pct: 2.5 }] };
    expect(ServiceMetrics.safeParse(answer).success).toBe(true);
    expect(ServiceMetrics.safeParse({ ...answer, source: null }).success).toBe(true);
    expect(ServiceMetrics.safeParse({ ...answer, summary: { ...summary, err_pct: 101 } }).success).toBe(false);
    expect(ServiceMetrics.safeParse({ ...answer, points: [{ ...answer.points[0], err_pct: -1 }] }).success).toBe(false);
  });
});
