// Rules of the services module without a database: the routes, what a reader is shown, the copy plan as rows, the address rule
// and the conditions of deleting an environment. The HTTP way on a real database is services.integration.ts.
import 'reflect-metadata';
import { Service } from '@dozor/contracts/services';
import { canChange } from '@dozor/core/config';
import { describe, expect, it } from 'vitest';
import { checkRoutes, routesOfModule } from '../../app/route.ts';
import { changedService } from './access.ts';
import { checkAddress } from './addresses.ts';
import { CopiedEnvironment, CopyPreview, CopyReport } from '@dozor/contracts/environments';
import { auditOfReport, copyReport, copyRules, planCopy, plannedRows, previewOf, sourceRules, type CopySource } from './copy.ts';
import { deletionRefusal } from './environment-rules.ts';
import { apiModule } from './module.ts';
import type { StoredService } from './store.ts';
import { serviceView } from './view.ts';
import { type Figures, percentileOf, stateOf } from './overview.ts';
import { RESTORE_MS as CORE_RESTORE_MS } from '@dozor/core/environments';
import { conditionalUpdate, markArchived, RESTORE_MS, restorableIds, restoreArchived } from './archive.ts';
import type { Tenant } from './store.ts';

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
        'services.create',
        'services.delete',
        'services.get',
        'services.graph',
        'services.history',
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
    const preview = CopyPreview.parse(previewOf(plan, copyReport(body.copy, null)));
    expect(preview.items.map((i) => i.matched)).toEqual([true, false]);
    expect(preview.report?.rules).toEqual({ requested: true, source_has_rules: false, source: null, copied: false });
  });

  it('a taken key is an error of the plan', () => {
    const plan = planCopy({ ...body, key: 'production' }, [{ id: PROD, name: 'Production', key: 'production', oncallEnabled: true, copiedFrom: null, createdAt: AT, archivedAt: null }], sources);
    expect(plan.errors[0]).toMatchObject({ field: 'key' });
  });
});

describe('environment copy: alert rules and on-call (T-179, Q-84)', () => {
  const flags = { checks: true, rules: true, secrets: false, oncall: false };
  const stored = { rules: { flap_n: 3, flap_m: 5, thresholds: { node: { disk: { warning: 70, critical: 90 } } } } };

  it('copy.rules with rules in the source: copied, and the report shows them as the contract does', () => {
    const report = CopyReport.parse(copyReport(flags, stored));
    expect(report.rules).toEqual({ requested: true, source_has_rules: true, source: stored.rules, copied: true });
    expect(report.not_copied).toEqual([]);
  });

  it('copy.rules off: the source rules are shown, nothing is copied', () => {
    expect(copyReport({ ...flags, rules: false }, stored).rules).toEqual({ requested: false, source_has_rules: true, source: stored.rules, copied: false });
  });

  it('a source without rules: nothing to copy, whatever the flag', () => {
    expect(copyReport(flags, null).rules).toEqual({ requested: true, source_has_rules: false, source: null, copied: false });
    expect(copyReport({ ...flags, rules: false }, null).rules.copied).toBe(false);
  });

  it('stored rules the contract cannot show: still copied, shown as null (never a broken answer)', () => {
    for (const rules of [{ flap_n: 'many' }, { flap_n: 9, flap_m: 2 }, { thresholds: { node: { disk: { warning: -1, critical: null } } } }, { flap_n: Number.NaN }]) {
      const report = CopyReport.parse(copyReport(flags, { rules }));
      expect(report.rules).toEqual({ requested: true, source_has_rules: true, source: null, copied: true });
    }
  });

  it('copy.oncall: schedules and escalation policies are reported as not copied (company-wide); without it nothing is listed', () => {
    expect(copyReport({ ...flags, oncall: true }, null).not_copied).toEqual([
      { part: 'oncall_schedules', reason: 'company_wide' },
      { part: 'escalation_policies', reason: 'company_wide' },
    ]);
    expect(copyReport({ ...flags, oncall: false }, null).not_copied).toEqual([]);
  });

  it('the audit holds the same report', () => {
    const report = copyReport({ ...flags, oncall: true }, stored);
    expect(auditOfReport(report)).toEqual({ rules: report.rules, not_copied: report.not_copied });
  });

  it('the answer of a copy keeps the report through the contract (stripped otherwise)', () => {
    const env = { id: PROD, name: 'Stage', key: 'stage', oncall_enabled: false, copied_from: DEV, created_at: AT.toISOString() };
    const report = copyReport({ ...flags, oncall: true }, stored);
    expect(CopiedEnvironment.parse({ ...env, report }).report).toEqual(report);
  });

  /** A scope that records the statements and answers `rows` to each. */
  function scope(rows: Record<string, unknown>[]): { tenant: Tenant; sent: { sql: string; values: unknown[] }[] } {
    const sent: { sql: string; values: unknown[] }[] = [];
    const query = (sql: string, values: unknown[] = []): Promise<Record<string, unknown>[]> => {
      sent.push({ sql, values });
      return Promise.resolve(rows);
    };
    return { tenant: { orgId: S1, query } as unknown as Tenant, sent };
  }

  it('sourceRules: the company and the environment in the statement, FOR SHARE only for a copy; a stored value that is not an object fails', async () => {
    const copy = scope([{ rules: stored.rules }]);
    expect(await sourceRules(copy.tenant, PROD, true)).toEqual(stored);
    expect(copy.sent[0]?.sql).toMatch(/WHERE org_id = \$1 AND env_id = \$2 FOR SHARE$/);
    expect(copy.sent[0]?.values).toEqual([S1, PROD]);
    const preview = scope([]);
    expect(await sourceRules(preview.tenant, PROD, false)).toBeNull();
    expect(preview.sent[0]?.sql).not.toContain('FOR SHARE');
    for (const bad of [null, 'x', 3, [1]]) await expect(sourceRules(scope([{ rules: bad }]).tenant, PROD, true)).rejects.toThrow(/not one JSON object/);
    await expect(sourceRules(scope([{ rules: {} }, { rules: {} }]).tenant, PROD, true)).rejects.toThrow(/not one JSON object/);
  });

  it('copyRules: copied inside the database from the source row of the company; anything but one row written fails', async () => {
    const one = scope([{ env_id: DEV }]);
    await copyRules(one.tenant, PROD, DEV);
    expect(one.sent[0]?.sql).toContain('SELECT org_id, $3, rules FROM public.alert_rule_overrides WHERE org_id = $1 AND env_id = $2');
    expect(one.sent[0]?.values).toEqual([S1, PROD, DEV]);
    await expect(copyRules(scope([]).tenant, PROD, DEV)).rejects.toThrow(/not copied/);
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

  it('the restore window is the one value of core (T-296)', () => {
    expect(RESTORE_MS).toBe(CORE_RESTORE_MS);
    expect(RESTORE_MS).toBe(30 * 24 * 3600 * 1000);
  });

  it('ok needs a result in the last 24 hours; 30 days alone say no_data', () => {
    // whole figures of the overview: stateOf reads only `recent` of them (T-413 reads the 24 hours alone)
    const quiet: Figures = { counted: 10, failed: 0, p95: null, recent: 0 };
    const busy: Figures = { counted: 10, failed: 0, p95: 5, recent: 2 };
    expect(stateOf(S1, [], quiet)).toBe('no_data');
    expect(stateOf(S1, [], busy)).toBe('ok');
    expect(stateOf(S1, [], { recent: 1 })).toBe('ok');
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

describe('archive and restore on the database clock (T-296)', () => {
  const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
  const ENV = '0190a5b0-0000-7000-8000-0000000000e3';
  const AT = new Date('2026-12-01T10:00:00.000Z');
  /** A scope that records the statements and answers `rows` to each. */
  function scope(rows: Record<string, unknown>[]): { tenant: Tenant; sent: { sql: string; values: unknown[] }[] } {
    const sent: { sql: string; values: unknown[] }[] = [];
    const query = (sql: string, values: unknown[] = []): Promise<Record<string, unknown>[]> => {
      sent.push({ sql, values });
      return Promise.resolve(rows);
    };
    return { tenant: { orgId: ORG, query } as unknown as Tenant, sent };
  }
  const WINDOW = 'archived_at IS NOT NULL AND archived_at >= now() - make_interval(secs => 2592000)';

  it('markArchived writes now() of the database, never a time of the API, and answers the stored time', async () => {
    const { tenant, sent } = scope([{ archived_at: AT }]);
    expect(await markArchived(tenant, ENV)).toEqual(AT);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.sql).toContain('SET archived_at = now()');
    expect(sent[0]?.sql).toContain('archived_at IS NULL');
    expect(sent[0]?.values).toEqual([ORG, ENV]);
    expect(sent[0]?.values.some((v) => v instanceof Date)).toBe(false);
    expect(await markArchived(scope([{ archived_at: AT.toISOString() }]).tenant, ENV)).toEqual(AT);
  });

  it('markArchived fails closed: no row, two rows or a time that is not one is a defect, not a success', async () => {
    await expect(markArchived(scope([]).tenant, ENV)).rejects.toThrow(/not archived/);
    await expect(markArchived(scope([{ archived_at: AT }, { archived_at: AT }]).tenant, ENV)).rejects.toThrow(/not archived/);
    for (const bad of [null, undefined, 'soon', 42]) {
      await expect(markArchived(scope([{ archived_at: bad }]).tenant, ENV)).rejects.toThrow(/not archived/);
    }
  });

  it('restorableIds and restoreArchived judge the window inclusively in SQL against now()', async () => {
    const listed = scope([{ id: ENV.toUpperCase() }]);
    expect([...(await restorableIds(listed.tenant))]).toEqual([ENV]);
    expect(listed.sent[0]?.sql).toContain(WINDOW);
    expect(listed.sent[0]?.values).toEqual([ORG]);
    const restored = scope([{ id: ENV }]);
    expect(await restoreArchived(restored.tenant, ENV)).toBe(true);
    expect(restored.sent[0]?.sql).toContain('SET archived_at = NULL');
    expect(restored.sent[0]?.sql).toContain(WINDOW);
    expect(restored.sent[0]?.values).toEqual([ORG, ENV]);
    // Out of the window (or not archived): no row changed, the caller refuses.
    expect(await restoreArchived(scope([]).tenant, ENV)).toBe(false);
  });
});
