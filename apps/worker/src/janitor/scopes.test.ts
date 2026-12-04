// The scope janitor with database stand-ins: what it asks, in which order, how it walks the companies. The real statements run in
// scopes.integration.ts.
import type { AppDatabase, SystemDatabase } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../logger.ts';
import { AUDIT_ACTION, AUDIT_SOURCE, COMPANIES_SQL, cutoffOf, LOCK_COMPANY_SQL, RESTORE_MS, ScopeJanitor, stripSql, TABLES } from './scopes.ts';

const org = (n: number): string => `0190a5b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

interface Call {
  /** 'system', or the company of the tenant scope. */
  readonly where: string;
  readonly sql: string;
  readonly values: readonly unknown[];
}

interface Fake {
  /** Companies the system query knows, in order of id. */
  companies: string[];
  /** Rows each strip statement returns, per company and table. */
  changed: (orgId: string, table: string) => number;
  /** Companies whose row is gone. */
  gone: Set<string>;
  /** Companies whose transaction fails. */
  failing: Set<string>;
  calls: Call[];
  errors: { event: string; fields: unknown }[];
  infos: { event: string; fields: unknown }[];
}

function fake(): Fake {
  return { companies: [], changed: () => 0, gone: new Set(), failing: new Set(), calls: [], errors: [], infos: [] };
}

function janitor(f: Fake, options: { now?: () => number; companiesPerRun?: number; rowsPerStatement?: number; graceMs?: number } = {}): ScopeJanitor {
  const system = {
    system: (fn: (scope: unknown) => Promise<unknown>) =>
      fn({
        query: (sql: string, values: readonly unknown[]) => {
          f.calls.push({ where: 'system', sql, values });
          const [, after, limit] = values as [Date, string | null, number];
          return Promise.resolve(f.companies.filter((id) => after === null || id > after).slice(0, limit).map((id) => ({ org_id: id })));
        },
      }),
  } as unknown as SystemDatabase<unknown>;
  const app = {
    tenant: (orgId: string, _options: unknown, fn: (scope: unknown) => Promise<unknown>) => {
      const query = (sql: string, values: readonly unknown[]) => {
        f.calls.push({ where: orgId, sql, values });
        if (f.failing.has(orgId)) return Promise.reject(new Error('database down'));
        if (sql === LOCK_COMPANY_SQL) return Promise.resolve(f.gone.has(orgId) ? [] : [{ id: orgId }]);
        const table = TABLES.find((t) => sql === stripSql(t));
        if (table === undefined) return Promise.reject(new Error('unexpected statement'));
        return Promise.resolve(Array.from({ length: f.changed(orgId, table.table) }, (_, i) => ({ object_id: String(i) })));
      };
      return fn({ orgId, query });
    },
  } as unknown as AppDatabase<unknown>;
  const logger: Logger = {
    info: (event, fields) => f.infos.push({ event, fields }),
    warn: () => undefined,
    error: (event, _error, fields) => f.errors.push({ event, fields }),
  };
  return new ScopeJanitor({ system, app, logger, now: options.now ?? (() => NOW), ...options });
}

const tenantCalls = (f: Fake, orgId: string): string[] =>
  f.calls.filter((c) => c.where === orgId).map((c) => (c.sql === LOCK_COMPANY_SQL ? 'lock' : (TABLES.find((t) => c.sql === stripSql(t))?.table ?? '?')));

describe('options and clock fail closed', () => {
  it('refuses a grace shorter than the restore window and limits that are not positive integers', () => {
    const f = fake();
    expect(() => janitor(f, { graceMs: RESTORE_MS - 1 })).toThrow(RangeError);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => janitor(f, { companiesPerRun: bad })).toThrow(RangeError);
      expect(() => janitor(f, { rowsPerStatement: bad })).toThrow(RangeError);
      expect(() => janitor(f, { graceMs: bad })).toThrow(RangeError);
    }
    expect(() => janitor(f, { graceMs: RESTORE_MS })).not.toThrow();
  });

  it('a clock that is not a finite number stops the run before any statement', async () => {
    expect(() => cutoffOf(Number.NaN, RESTORE_MS)).toThrow(RangeError);
    expect(() => cutoffOf(Number.POSITIVE_INFINITY, RESTORE_MS)).toThrow(RangeError);
    const f = fake();
    f.companies = [org(1)];
    await expect(janitor(f, { now: () => Number.NaN }).run()).rejects.toThrow(RangeError);
    expect(f.calls).toEqual([]);
  });

  it('the cutoff is exactly now minus the grace: an environment archived exactly 30 days ago is still restorable and stays', () => {
    expect(cutoffOf(NOW, RESTORE_MS).getTime()).toBe(NOW - RESTORE_MS);
    // the statements compare archived_at < cutoff (strictly)
    expect(COMPANIES_SQL).toContain('archived_at < $1');
    for (const table of TABLES) expect(stripSql(table)).toContain('e.archived_at < $2');
  });
});

describe('one company', () => {
  it('locks the company row first, then one statement per table in the lock order memberships, api_tokens, invites', async () => {
    const f = fake();
    f.companies = [org(1)];
    f.changed = (_o, table) => (table === 'api_tokens' ? 2 : table === 'memberships' ? 1 : 0);
    const report = await janitor(f, { rowsPerStatement: 10 }).run();
    expect(tenantCalls(f, org(1))).toEqual(['lock', 'memberships', 'api_tokens', 'invites']);
    expect(report).toEqual({ companies: 1, failed: 0, wrapped: true, memberships: 1, apiTokens: 2, invites: 0 });
    const strip = f.calls.filter((c) => c.where === org(1) && c.sql !== LOCK_COMPANY_SQL);
    expect(strip.map((c) => c.values)).toEqual(
      TABLES.map((t) => [org(1), new Date(NOW - RESTORE_MS), 10, AUDIT_ACTION, t.objectType, AUDIT_SOURCE]),
    );
    expect(f.infos.map((i) => i.event)).toEqual(['janitor.scopes_stripped']);
  });

  it('a company deleted since it was found: no statement after the lock', async () => {
    const f = fake();
    f.companies = [org(1)];
    f.gone.add(org(1));
    expect(await janitor(f).run()).toMatchObject({ companies: 1, memberships: 0, apiTokens: 0, invites: 0 });
    expect(tenantCalls(f, org(1))).toEqual(['lock']);
    expect(f.infos).toEqual([]);
  });

  it('only scopes of kind list, and only through archived environments of the same company', () => {
    for (const table of TABLES) {
      const sql = stripSql(table);
      expect(sql).toContain(`FROM ${table.table} s`);
      expect(sql).toContain("s.scope_kind = 'list'");
      expect(sql).toContain('e.org_id = $1 AND e.archived_at IS NOT NULL');
      expect(sql).toContain('s.org_id = $1');
      expect(sql).toContain(`LIMIT $3`);
      expect(sql).toContain('FOR NO KEY UPDATE OF s');
      expect(sql).toContain("'system', NULL");
    }
  });
});

describe('walking the companies', () => {
  it('a bounded batch per run, the cursor moves on, and the pass wraps to the first company', async () => {
    const f = fake();
    f.companies = [org(1), org(2), org(3)];
    const j = janitor(f, { companiesPerRun: 2 });
    expect(await j.run()).toMatchObject({ companies: 2, wrapped: false });
    expect(j.cursor).toBe(org(2));
    expect(f.calls[0]?.values).toEqual([new Date(NOW - RESTORE_MS), null, 2]);
    expect(await j.run()).toMatchObject({ companies: 1, wrapped: true });
    expect(f.calls.filter((c) => c.where === 'system')[1]?.values).toEqual([new Date(NOW - RESTORE_MS), org(2), 2]);
    expect(j.cursor).toBeNull();
    // exactly a full batch left: one more run finds nothing and wraps
    f.companies = [org(1), org(2)];
    expect(await j.run()).toMatchObject({ companies: 2, wrapped: false });
    expect(await j.run()).toMatchObject({ companies: 0, wrapped: true });
    expect(j.cursor).toBeNull();
  });

  it('a company with more rows than one statement takes is the first of the next run again', async () => {
    const f = fake();
    f.companies = [org(1), org(2), org(3)];
    f.changed = (o, table) => (o === org(2) && table === 'invites' ? 5 : 0);
    const j = janitor(f, { companiesPerRun: 10, rowsPerStatement: 5 });
    expect(await j.run()).toMatchObject({ companies: 2, wrapped: false, invites: 5 });
    expect(j.cursor).toBe(org(1));
    expect(tenantCalls(f, org(3))).toEqual([]);
    f.changed = () => 0;
    expect(await j.run()).toMatchObject({ companies: 2, wrapped: true });
    expect(tenantCalls(f, org(3))).toEqual(['lock', 'memberships', 'api_tokens', 'invites']);
  });

  it('a company that fails is logged with its id only and skipped; the others are done', async () => {
    const f = fake();
    f.companies = [org(1), org(2), org(3)];
    f.failing.add(org(2));
    f.changed = () => 1;
    const report = await janitor(f).run();
    expect(report).toMatchObject({ companies: 2, failed: 1, wrapped: true, memberships: 2 });
    expect(f.errors).toEqual([{ event: 'janitor.scopes_failed', fields: { orgId: org(2) } }]);
    expect(tenantCalls(f, org(3))).toEqual(['lock', 'memberships', 'api_tokens', 'invites']);
  });

  it('nothing to do: no tenant scope, no log line', async () => {
    const f = fake();
    expect(await janitor(f).run()).toEqual({ companies: 0, failed: 0, wrapped: true, memberships: 0, apiTokens: 0, invites: 0 });
    expect(f.calls.every((c) => c.where === 'system')).toBe(true);
    expect(f.infos).toEqual([]);
  });
});
