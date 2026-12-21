// T-413: the state of services in lists (S2 summary, K2 node state) by the rules of GET /overview, without a database: which statements
// run, how many, and what they make of the rows.
import { ServiceSummary as ServiceSummaryContract } from '@dozor/contracts/services';
import type { Subject } from '@dozor/core/config';
import { describe, expect, it } from 'vitest';
import type { RequestContext } from '../../app/index.ts';
import type { StoredService, Tenant } from './store.ts';
import { serviceStates, serviceSummaries, subjectOf } from './summary.ts';

const ORG = '0190a000-0000-7000-8000-000000000001';
const PROD = '0190a000-0000-7000-8000-0000000000e1';
const DEV = '0190a000-0000-7000-8000-0000000000e2';
const NOW = new Date('2026-12-22T10:30:00Z');
const OWNER: Subject = { role: 'owner', envScope: null };
const DEV_ONLY: Subject = { role: 'viewer', envScope: [DEV] };

const sid = (n: number): string => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
function svc(n: number, envs: readonly string[] = [PROD, DEV]): StoredService {
  return { id: sid(n), name: `svc-${String(n)}`, type: 'http', ownerTeam: null, managedBy: null, createdAt: NOW, envs: envs.map((envId) => ({ envId, baseUrl: null, addressVia: 'cloud', enabled: true })), deps: [] };
}

interface Data {
  /** service id -> [total, failed, no_data] over 30 days */
  readonly uptime?: Readonly<Record<string, readonly [number, number, number]>>;
  /** service id -> [total, no_data] of the last 24 hours */
  readonly hours?: Readonly<Record<string, readonly [number, number]>>;
  readonly incidents?: readonly { serviceId: string | null; envId: string; severity: 'warning' | 'critical' }[];
  /** service id -> number of checks */
  readonly checks?: Readonly<Record<string, number>>;
}

/** A tenant that answers the four reads of the overview from `data`; any other statement or a model call fails the test. */
function fakeTenant(data: Data): { tenant: Tenant; calls: { sql: string; values: readonly unknown[] }[] } {
  const calls: { sql: string; values: readonly unknown[] }[] = [];
  const query = (sql: string, values: readonly unknown[] = []): Promise<Record<string, unknown>[]> => {
    calls.push({ sql, values });
    if (sql.includes('uptime_daily_of_org')) {
      return Promise.resolve(Object.entries(data.uptime ?? {}).map(([id, [total, failed, noData]]) => ({ service_id: id, total, failed, no_data: noData })));
    }
    if (sql.includes('check_results_1h_of_org')) {
      return Promise.resolve(Object.entries(data.hours ?? {}).map(([id, [total, noData]]) => ({ service_id: id, total, no_data: noData, latency_max: null, latency_histogram: null })));
    }
    if (sql.includes('FROM public.incidents')) {
      const shown = values[1];
      return Promise.resolve(
        (data.incidents ?? [])
          .filter((i) => Array.isArray(shown) && shown.includes(i.envId))
          .map((i, n) => ({ id: sid(9000 + n), number: n + 1, root_service_id: i.serviceId, env_id: i.envId, severity: i.severity, status: 'triggered', title: 't', started_at: NOW, acked_at: null, acked_by: null, grouped_into: null })),
      );
    }
    if (sql.includes('FROM public.checks AS c')) {
      return Promise.resolve(Object.entries(data.checks ?? {}).map(([id, checks]) => ({ service_id: id, checks: String(checks), kinds: ['http'], locations: ['fra'] })));
    }
    return Promise.reject(new Error(`unexpected statement: ${sql}`));
  };
  const tenant = {
    orgId: ORG,
    query,
    get models(): never {
      throw new Error('the summary reads no model');
    },
  } as unknown as Tenant;
  return { tenant, calls };
}

describe('serviceSummaries', () => {
  it('the rules of the overview: worst open incident, else ok with a result with data in 24 hours, else no_data; checks counted', async () => {
    const services = [svc(1), svc(2), svc(3), svc(4), svc(5)];
    const { tenant } = fakeTenant({
      uptime: { [sid(1)]: [100, 0, 0], [sid(4)]: [100, 0, 0] },
      hours: { [sid(1)]: [10, 0], [sid(2)]: [10, 0], [sid(3)]: [10, 0], [sid(4)]: [5, 5] },
      incidents: [
        { serviceId: sid(2), envId: PROD, severity: 'warning' },
        { serviceId: sid(3), envId: PROD, severity: 'warning' },
        { serviceId: sid(3), envId: DEV, severity: 'critical' },
        { serviceId: null, envId: PROD, severity: 'critical' },
      ],
      checks: { [sid(1)]: 3, [sid(2)]: 1 },
    });
    const out = await serviceSummaries(tenant, OWNER, services, [PROD, DEV], [PROD, DEV], NOW);
    expect(Object.fromEntries(out)).toEqual({
      [sid(1)]: { state: 'ok', checks: 3 },
      [sid(2)]: { state: 'warning', checks: 1 },
      [sid(3)]: { state: 'critical', checks: 0 },
      // 30 days of uptime but only no_data in the last 24 hours: nothing is known about now (T-183)
      [sid(4)]: { state: 'no_data', checks: 0 },
      // nothing at all: still answered, as no data
      [sid(5)]: { state: 'no_data', checks: 0 },
    });
    for (const s of out.values()) expect(ServiceSummaryContract.safeParse(s).success).toBe(true);
  });

  it('every figure from the environments shown only (the env of the list): their ids go to every statement', async () => {
    const { tenant, calls } = fakeTenant({ incidents: [{ serviceId: sid(1), envId: PROD, severity: 'critical' }], hours: { [sid(1)]: [1, 0] } });
    const out = await serviceSummaries(tenant, OWNER, [svc(1)], [DEV], [PROD, DEV], NOW);
    expect(out.get(sid(1))).toEqual({ state: 'ok', checks: 0 });
    expect(calls).toHaveLength(4);
    for (const call of calls) expect(call.values.some((v) => Array.isArray(v) && v.length === 1 && v[0] === DEV), call.sql).toBe(true);
  });

  it('a member limited to dev: an incident of a service in an environment the service does not have is not seen (objectView)', async () => {
    // svc 1 lives in prod only; its incident sits in dev (left from before the service left dev)
    const { tenant } = fakeTenant({ incidents: [{ serviceId: sid(1), envId: DEV, severity: 'critical' }], hours: { [sid(1)]: [1, 0] } });
    expect((await serviceStates(tenant, DEV_ONLY, [svc(1, [PROD])], [DEV], [PROD, DEV], NOW)).get(sid(1))).toBe('ok');
    const { tenant: other } = fakeTenant({ incidents: [{ serviceId: sid(1), envId: DEV, severity: 'critical' }], hours: { [sid(1)]: [1, 0] } });
    expect((await serviceStates(other, DEV_ONLY, [svc(1)], [DEV], [PROD, DEV], NOW)).get(sid(1))).toBe('critical');
  });

  it('a fixed number of statements: four for one service and for 100, three for states only, none for no service or no environment', async () => {
    for (const n of [1, 100]) {
      const { tenant, calls } = fakeTenant({ incidents: [{ serviceId: sid(5000), envId: PROD, severity: 'critical' }] });
      const out = await serviceSummaries(tenant, OWNER, Array.from({ length: n }, (_, i) => svc(i + 1)), [PROD, DEV], [PROD, DEV], NOW);
      expect(out.size).toBe(n);
      expect(calls).toHaveLength(4);
    }
    const states = fakeTenant({});
    await serviceStates(states.tenant, OWNER, [svc(1), svc(2)], [PROD], [PROD, DEV], NOW);
    expect(states.calls).toHaveLength(3);
    const none = fakeTenant({});
    expect((await serviceSummaries(none.tenant, OWNER, [], [PROD], [PROD, DEV], NOW)).size).toBe(0);
    expect(Object.fromEntries(await serviceSummaries(none.tenant, DEV_ONLY, [svc(1)], [], [PROD, DEV], NOW))).toEqual({ [sid(1)]: { state: 'no_data', checks: 0 } });
    expect(none.calls).toHaveLength(0);
  });

  it('a failing read fails the answer, never a made-up state', async () => {
    const tenant = { orgId: ORG, query: () => Promise.reject(new Error('boom')) } as unknown as Tenant;
    await expect(serviceSummaries(tenant, OWNER, [svc(1)], [PROD], [PROD], NOW)).rejects.toThrow('boom');
  });
});

describe('subjectOf', () => {
  const ctx = (over: Partial<RequestContext>): RequestContext => ({ member: null, principal: { kind: 'user' }, ...over }) as unknown as RequestContext;

  it('a member as it is; a token as a viewer of its environments; anything else is refused', () => {
    expect(subjectOf(ctx({ member: { userId: sid(1), role: 'engineer', envScope: [DEV] } }))).toEqual({ role: 'engineer', envScope: [DEV] });
    expect(subjectOf(ctx({ principal: { kind: 'token', tokenId: sid(2), orgId: ORG, scopes: [], envScope: null } }))).toEqual({ role: 'viewer', envScope: null });
    expect(() => subjectOf(ctx({}))).toThrow();
  });
});
