// Rules of the services module without a database: the routes, what a reader is shown, the copy plan as rows, the address rule
// and the conditions of deleting an environment. The HTTP way on a real database is services.integration.ts.
import 'reflect-metadata';
import { Overview } from './descriptors.ts';
import { Service } from '@dozor/contracts/services';
import { canChange } from '@dozor/core/config';
import { describe, expect, it } from 'vitest';
import { checkRoutes, routesOfModule } from '../../app/route.ts';
import { changedService } from './access.ts';
import { checkAddress } from './addresses.ts';
import { planCopy, plannedRows, previewOf, type CopySource } from './copy.ts';
import { deletionRefusal } from './environment-rules.ts';
import { apiModule } from './module.ts';
import type { StoredService } from './store.ts';
import { serviceView } from './view.ts';
import { percentileOf, stateOf } from './overview.ts';
import { conditionalUpdate, RESTORE_MS } from './archive.ts';
import { isRestorable } from './environments.controller.ts';

const PROD = '0190a5b0-0000-7000-8000-00000000000a';
const DEV = '0190a5b0-0000-7000-8000-00000000000b';
const GONE = '0190a5b0-0000-7000-8000-00000000000c';
const S1 = '0190a5b0-0000-7000-8000-0000000000a1';
const S2 = '0190a5b0-0000-7000-8000-0000000000a2';
const AT = new Date(Date.UTC(2026, 11, 1));

function service(id: string, name: string, envs: StoredService['envs'], deps: StoredService['deps'] = []): StoredService {
  return { id, name, type: 'http', ownerTeam: null, managedBy: null, createdAt: AT, envs, deps };
}

describe('routes', () => {
  it('every route passes the start-up checks; the graph is routed before /services/{id}', () => {
    const routes = routesOfModule(apiModule.module);
    expect(() => checkRoutes(routes)).not.toThrow();
    const paths = routes.map((r) => `${r.endpoint.method} ${r.endpoint.path}`);
    expect(paths.indexOf('GET /api/v1/services/graph')).toBeLessThan(paths.indexOf('GET /api/v1/services/{id}'));
    expect(routes.map((r) => r.endpoint.id).sort()).toEqual(
      [
        'environments.copy',
        'environments.archived',
        'environments.create',
        'environments.delete',
        'environments.restore',
        'environments.list',
        'environments.update',
        'overview.get',
        'services.create',
        'services.delete',
        'services.get',
        'services.graph',
        'services.list',
        'services.setDeps',
        'services.setEnv',
        'services.update',
        'services.updateDep',
      ].sort(),
    );
  });
});

describe('what a reader is shown (Q-51, Q-58)', () => {
  const s = service(S1, 'api', [
    { envId: PROD, baseUrl: 'https://api.example.com', addressVia: 'cloud', enabled: true },
    { envId: DEV, baseUrl: 'https://dev.api.example.com', addressVia: 'cloud', enabled: false },
  ], [{ dependsOnId: S2, source: 'traffic', confirmedAt: null }]);

  it('only the addresses of the environments in view; every dependency', () => {
    const limited = Service.parse(serviceView(s, [DEV]));
    expect(limited.envs).toEqual([{ env_id: DEV, base_url: 'https://dev.api.example.com', enabled: false }]);
    expect(limited.deps).toEqual([{ depends_on_id: S2, source: 'traffic', confirmed: false }]);
    expect(Service.parse(serviceView(s, null)).envs).toHaveLength(2);
  });

  it('the overview schema accepts the answer without data', () => {
    expect(() =>
      Overview.parse({ as_of: AT.toISOString(), env_id: null, truncated: false, services: [{ id: S1, name: 'api', type: 'http', state: 'no_data', uptime: null, p95_ms: null, env_ids: [PROD] }], open_incidents: [], kpis: { services_total: 1, services_ok: 0, services_failing: 0, open_incidents: 0, uptime: null } }),
    ).not.toThrow();
  });
});

describe('changes through canChange', () => {
  it('environments that are gone are dropped from the checks of the stored service', () => {
    expect(changedService([PROD], [PROD, GONE], [PROD, DEV])).toEqual({ kind: 'service', envIds: [PROD], checkEnvIds: [PROD] });
  });

  it('a member limited to dev cannot add dev to a service of production, an unlimited engineer can', () => {
    const before = changedService([PROD], [], [PROD, DEV]);
    const after = changedService([PROD, DEV], [], [PROD, DEV]);
    expect(canChange({ role: 'engineer', envScope: [DEV] }, 'services.manage', { before, after }, [PROD, DEV])).toBe(false);
    expect(canChange({ role: 'engineer', envScope: null }, 'services.manage', { before, after }, [PROD, DEV])).toBe(true);
    expect(canChange({ role: 'engineer', envScope: [DEV] }, 'services.manage', { before: 'new', after: changedService([DEV], [], [PROD, DEV]) }, [PROD, DEV])).toBe(true);
  });
});

describe('environment copy', () => {
  const sources: CopySource[] = [
    { service: service(S1, 'api', []), env: { envId: PROD, baseUrl: 'https://api.padelapp.club', addressVia: 'cloud', enabled: true } },
    { service: service(S2, 'db', []), env: { envId: PROD, baseUrl: 'db.internal:5432', addressVia: 'cloud', enabled: true } },
  ];
  const body = { name: 'Stage', key: 'stage', rewrite: { from: '{service}.padelapp.club', to: 'stage-{service}.padelapp.club' }, copy: { checks: true, rules: true, secrets: false, oncall: false } };

  it('a matched host is rewritten; an unmatched address is copied as is and switched off', () => {
    const plan = planCopy(body, [{ id: PROD, name: 'Production', key: 'production', oncallEnabled: true, copiedFrom: null, createdAt: AT, archivedAt: null }], sources);
    expect(plan.valid).toBe(true);
    expect(plannedRows(plan, sources)).toEqual([
      { serviceId: S1, baseUrl: 'https://stage-api.padelapp.club', addressVia: 'cloud', enabled: true },
      { serviceId: S2, baseUrl: 'db.internal:5432', addressVia: 'cloud', enabled: false },
    ]);
    expect(previewOf(plan).items.map((i) => i.matched)).toEqual([true, false]);
  });

  it('a taken key is an error of the plan', () => {
    const plan = planCopy({ ...body, key: 'production' }, [{ id: PROD, name: 'Production', key: 'production', oncallEnabled: true, copiedFrom: null, createdAt: AT, archivedAt: null }], sources);
    expect(plan.errors[0]).toMatchObject({ field: 'key' });
  });
});

describe('addresses', () => {
  it('a URL follows the cloud rule of core; host[:port] is left to the database', () => {
    expect(() => checkAddress('https://api.example.com', 'f')).not.toThrow();
    expect(() => checkAddress(null, 'f')).not.toThrow();
    expect(() => checkAddress('db.internal:5432', 'f')).not.toThrow();
    expect(() => checkAddress('http://api.example.com', 'f')).toThrow(/base_url_https_required/);
    expect(() => checkAddress('https://10.0.0.1', 'f')).toThrow(/base_url_ip_literal/);
  });
});

describe('deleting an environment (Q-65)', () => {
  const holders = { agents: [] as string[][], scopes: [] as string[][] };
  it('production never; an agent or a scope that names only this environment blocks it', () => {
    expect(deletionRefusal({ key: 'prod', name: 'Prod' }, PROD, [PROD, DEV], holders)).toBe('production');
    expect(deletionRefusal({ key: 'dev', name: 'Dev' }, DEV, [PROD, DEV], { agents: [[DEV]], scopes: [] })).toBe('agent_only_here');
    expect(deletionRefusal({ key: 'dev', name: 'Dev' }, DEV, [PROD, DEV], { agents: [], scopes: [[DEV, GONE]] })).toBe('scope_only_here');
    expect(deletionRefusal({ key: 'dev', name: 'Dev' }, DEV, [PROD, DEV], { agents: [[DEV, PROD]], scopes: [[PROD, DEV]] })).toBeNull();
  });
});

describe('overview figures', () => {
  it('p95 from a Timescale histogram, interpolated inside its bucket of 100 ms', () => {
    const h = new Array<number>(102).fill(0);
    for (const ms of [100, 200, 300, 400]) h[Math.floor(ms / 100) + 1] = (h[Math.floor(ms / 100) + 1] ?? 0) + 1;
    expect(percentileOf(h, 0.95)).toBe(480);
    expect(percentileOf(new Array<number>(102).fill(0), 0.95)).toBeNull();
    const slow = new Array<number>(102).fill(0);
    slow[101] = 3;
    expect(percentileOf(slow, 0.95)).toBe(10_000);
  });

  it('p95 of a fast service is not above its max (interpolation inside the 100 ms bucket)', () => {
    const h = new Array<number>(102).fill(0);
    h[1] = 10; // ten answers of 20-40 ms, all in [0, 100)
    expect(percentileOf(h, 0.95)).toBe(95);
    expect(percentileOf(h, 0.95, 40)).toBe(40);
    // a max above the interpolated value changes nothing; an unknown max does not cap
    expect(percentileOf(h, 0.95, 5000)).toBe(95);
    expect(percentileOf(h, 0.95, null)).toBe(95);
    expect(percentileOf(h, 0.95, Number.NaN)).toBe(95);
    expect(percentileOf(new Array<number>(102).fill(0), 0.95, 40)).toBeNull();
  });

  it('an archived environment is restorable exactly until archived_at + 30 days', () => {
    const at = new Date('2026-01-01T00:00:00.000Z');
    expect(isRestorable(at, new Date(at.getTime() + RESTORE_MS - 1))).toBe(true);
    expect(isRestorable(at, new Date(at.getTime() + RESTORE_MS))).toBe(true);
    expect(isRestorable(at, new Date(at.getTime() + RESTORE_MS + 1))).toBe(false);
  });

  it('ok needs a result in the last 24 hours; 30 days alone say no_data', () => {
    expect(stateOf(S1, [], { counted: 10, failed: 0, p95: null, recent: 0 })).toBe('no_data');
    expect(stateOf(S1, [], { counted: 10, failed: 0, p95: 5, recent: 2 })).toBe('ok');
    expect(stateOf(S1, [], undefined)).toBe('no_data');
  });
});

describe('the incident write of an archive', () => {
  it('one conditional UPDATE: the patch of core, compared on the columns of expect', () => {
    const at = Date.UTC(2026, 11, 4);
    const update = conditionalUpdate('i1', { status: 'resolved', resolvedAt: at, escalateAt: null, closedRoundAt: null }, { status: 'triggered' });
    expect(update.sql).toBe('UPDATE public.incidents SET status = $1, resolved_at = $2, escalate_at = $3, closed_round_at = $4 WHERE id = $5 AND status IS NOT DISTINCT FROM $6 RETURNING id');
    expect(update.values).toEqual(['resolved', new Date(at), null, null, 'i1', 'triggered']);
  });
});
