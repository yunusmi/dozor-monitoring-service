// The scope janitor with database stand-ins: what it asks, in which order, how it walks the companies. The real statements run in
// scopes.integration.ts.
import type { AppDatabase, SystemDatabase } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { ARCHIVED_ENV_PURGE_AFTER_MS } from '../jobs/janitor/params.ts';
import type { Logger } from '../logger.ts';
import { AUDIT_ACTION, AUDIT_SOURCE, COMPANIES_SQL, LOCK_COMPANY_SQL, PENDING_SQL, RESTORE_MS, ScopeJanitor, STRIP_AFTER_MS, stripSql, TABLES } from './scopes.ts';

const org = (n: number): string => `0190a5b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const GRACE_S = STRIP_AFTER_MS / 1000;

interface Call {
  /** 'system', or the company of the tenant scope. */
  readonly where: string;
  readonly sql: string;
  readonly values: readonly unknown[];
}

interface Fake {
  /** Companies the system query knows, in order of id. */
  companies: string[];
  /** Whether a company still has a scope to strip (the plain read before the lock). */
  pending: (orgId: string) => boolean;
  /** Rows each strip statement returns, per company and table. */
  changed: (orgId: string, table: string) => number;
  /** Companies whose row is gone. */
  gone: Set<string>;
  /** Companies whose transaction fails. */
  failing: Set<string>;
  calls: Call[];
  /** Companies whose transaction holds until the signal of its scope aborts, then fails as a cancelled statement does. */
  held: Set<string>;
  /** The signal of every scope, system first, then each company. */
  signals: (AbortSignal | undefined)[];
  errors: { event: string; fields: unknown }[];
  infos: { event: string; fields: unknown }[];
}

function fake(): Fake {
  return { companies: [], pending: () => true, changed: () => 0, gone: new Set(), failing: new Set(), calls: [], held: new Set(), signals: [], errors: [], infos: [] };
}

function janitor(f: Fake, options: { companiesPerRun?: number; rowsPerStatement?: number; graceMs?: number } = {}): ScopeJanitor {
  const system = {
    system: (fn: (scope: unknown) => Promise<unknown>, options?: { signal?: AbortSignal }) => {
      f.signals.push(options?.signal);
      return fn({
        query: (sql: string, values: readonly unknown[]) => {
          f.calls.push({ where: 'system', sql, values });
          const [, after, limit] = values as [number, string | null, number];
          return Promise.resolve(f.companies.filter((id) => after === null || id > after).slice(0, limit).map((id) => ({ org_id: id })));
        },
      });
    },
  } as unknown as SystemDatabase<unknown>;
  const app = {
    tenant: async (orgId: string, options: { signal?: AbortSignal } | undefined, fn: (scope: unknown) => Promise<unknown>) => {
      f.signals.push(options?.signal);
      const signal = options?.signal;
      if (f.held.has(orgId) && signal !== undefined) {
        f.calls.push({ where: orgId, sql: 'held', values: [] });
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        throw new Error('database: cancelled');
      }
      const query = (sql: string, values: readonly unknown[]) => {
        f.calls.push({ where: orgId, sql, values });
        if (f.failing.has(orgId)) return Promise.reject(new Error('database down'));
        if (sql === PENDING_SQL) return Promise.resolve([{ pending: f.pending(orgId) }]);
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
  return new ScopeJanitor({ system, app, logger, ...options });
}

const tenantCalls = (f: Fake, orgId: string): string[] =>
  f.calls
    .filter((c) => c.where === orgId)
    .map((c) => (c.sql === PENDING_SQL ? 'pending' : c.sql === LOCK_COMPANY_SQL ? 'lock' : (TABLES.find((t) => c.sql === stripSql(t))?.table ?? '?')));

describe('options and the clock', () => {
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

  it('waits 31 days by default, the purge delay of the T-058 janitor: a restore that started inside 30 days never races the strip', async () => {
    expect(STRIP_AFTER_MS).toBe(ARCHIVED_ENV_PURGE_AFTER_MS);
    expect(STRIP_AFTER_MS).toBe(31 * 24 * 60 * 60 * 1000);
    const f = fake();
    await janitor(f).run();
    expect(f.calls[0]?.values[0]).toBe(31 * 24 * 60 * 60);
  });

  it('the cutoff is now() of the database minus the grace, strictly before: archived exactly the grace ago stays', () => {
    expect(COMPANIES_SQL).toContain('archived_at < now() - make_interval(secs => $1)');
    expect(PENDING_SQL).toContain('e.archived_at < now() - make_interval(secs => $2)');
    for (const table of TABLES) expect(stripSql(table)).toContain('e.archived_at < now() - make_interval(secs => $2)');
    // the worker's clock is not part of any statement
    expect(`${COMPANIES_SQL}${PENDING_SQL}${TABLES.map(stripSql).join('')}`).not.toMatch(/\$\d+::timestamptz/);
  });
});

describe('one company', () => {
  it('reads whether anything is left, locks the company row, then one statement per table in the order memberships, api_tokens, invites', async () => {
    const f = fake();
    f.companies = [org(1)];
    f.changed = (_o, table) => (table === 'api_tokens' ? 2 : table === 'memberships' ? 1 : 0);
    const report = await janitor(f, { rowsPerStatement: 10 }).run();
    expect(tenantCalls(f, org(1))).toEqual(['pending', 'lock', 'memberships', 'api_tokens', 'invites']);
    expect(report).toEqual({ companies: 1, failed: 0, wrapped: true, memberships: 1, apiTokens: 2, invites: 0 });
    expect(f.calls[0]?.values).toEqual([GRACE_S, null, 50]);
    expect(f.calls.find((c) => c.sql === PENDING_SQL)?.values).toEqual([org(1), GRACE_S]);
    const strip = f.calls.filter((c) => c.where === org(1) && TABLES.some((t) => c.sql === stripSql(t)));
    // The literal, not the constant: a source other than `system` (a job of the worker, migration 0003-99) fails here.
    expect(AUDIT_SOURCE).toBe('system');
    expect(strip.map((c) => c.values)).toEqual(TABLES.map((t) => [org(1), GRACE_S, 10, AUDIT_ACTION, t.objectType, 'system']));
    expect(f.infos.map((i) => i.event)).toEqual(['janitor.scopes_stripped']);
  });

  it('nothing left to strip: the company row is not locked', async () => {
    const f = fake();
    f.companies = [org(1)];
    f.pending = () => false;
    expect(await janitor(f).run()).toMatchObject({ companies: 1, memberships: 0, apiTokens: 0, invites: 0 });
    expect(tenantCalls(f, org(1))).toEqual(['pending']);
  });

  it('a company deleted since it was found: no statement after the lock', async () => {
    const f = fake();
    f.companies = [org(1)];
    f.gone.add(org(1));
    expect(await janitor(f).run()).toMatchObject({ companies: 1, memberships: 0, apiTokens: 0, invites: 0 });
    expect(tenantCalls(f, org(1))).toEqual(['pending', 'lock']);
    expect(f.infos).toEqual([]);
  });

  it('only scopes of kind list of the company, through its archived environments; rows held by a request are skipped, never waited for', () => {
    for (const table of TABLES) {
      const sql = stripSql(table);
      expect(sql).toContain(`FROM ${table.table} s`);
      expect(sql).toContain("s.scope_kind = 'list'");
      expect(sql).toContain('e.org_id = $1 AND e.archived_at IS NOT NULL');
      expect(sql).toContain('s.org_id = $1');
      expect(sql).toContain('LIMIT $3');
      expect(sql).toContain('FOR NO KEY UPDATE OF s SKIP LOCKED');
      expect(sql).toContain("'system', NULL");
    }
    expect(PENDING_SQL).not.toMatch(/FOR (NO KEY )?UPDATE|FOR (KEY )?SHARE/);
  });
});

describe('walking the companies', () => {
  it('a bounded batch per run, the cursor moves on, and the pass wraps to the first company', async () => {
    const f = fake();
    f.companies = [org(1), org(2), org(3)];
    const j = janitor(f, { companiesPerRun: 2 });
    expect(await j.run()).toMatchObject({ companies: 2, wrapped: false });
    expect(j.cursor).toBe(org(2));
    expect(f.calls[0]?.values).toEqual([GRACE_S, null, 2]);
    expect(await j.run()).toMatchObject({ companies: 1, wrapped: true });
    expect(f.calls.filter((c) => c.where === 'system')[1]?.values).toEqual([GRACE_S, org(2), 2]);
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
    expect(tenantCalls(f, org(3))).toEqual(['pending', 'lock', 'memberships', 'api_tokens', 'invites']);
  });

  it('a company that fails is logged with its id only and skipped; the others are done', async () => {
    const f = fake();
    f.companies = [org(1), org(2), org(3)];
    f.failing.add(org(2));
    f.changed = () => 1;
    const report = await janitor(f).run();
    expect(report).toMatchObject({ companies: 2, failed: 1, wrapped: true, memberships: 2 });
    expect(f.errors).toEqual([{ event: 'janitor.scopes_failed', fields: { orgId: org(2) } }]);
    expect(tenantCalls(f, org(3))).toEqual(['pending', 'lock', 'memberships', 'api_tokens', 'invites']);
  });

  it('nothing to do: no tenant scope, no log line', async () => {
    const f = fake();
    expect(await janitor(f).run()).toEqual({ companies: 0, failed: 0, wrapped: true, memberships: 0, apiTokens: 0, invites: 0 });
    expect(f.calls.every((c) => c.where === 'system')).toBe(true);
    expect(f.infos).toEqual([]);
  });
});

describe('the stop of the worker (T-238)', () => {
  it('an abort ends the company in flight and starts no further one; it is no failure and the cursor stays before that company', async () => {
    const f = fake();
    f.companies = [org(1), org(2), org(3)];
    f.held.add(org(2));
    const j = janitor(f, { companiesPerRun: 10 });
    const abort = new AbortController();
    const running = j.run(abort.signal);
    // The second company is in flight (a latch, not a guess of time): the stop arrives now.
    while (!f.calls.some((c) => c.where === org(2))) await new Promise((resolve) => setTimeout(resolve, 1));
    abort.abort();
    const report = await running;
    expect(report).toEqual({ companies: 1, failed: 0, wrapped: false, memberships: 0, apiTokens: 0, invites: 0 });
    expect(f.calls.some((c) => c.where === org(3))).toBe(false);
    expect(f.errors).toEqual([]);
    expect(j.cursor).toBe(org(1));
    // Every scope got the signal, the list of companies too.
    expect(f.signals).toEqual([abort.signal, abort.signal, abort.signal]);
  });

  it('an abort before the run starts reads nothing', async () => {
    const f = fake();
    f.companies = [org(1)];
    const abort = new AbortController();
    abort.abort();
    expect(await janitor(f).run(abort.signal)).toEqual({ companies: 0, failed: 0, wrapped: false, memberships: 0, apiTokens: 0, invites: 0 });
    expect(f.calls).toEqual([]);
  });

  it('without a signal a run goes on as before', async () => {
    const f = fake();
    f.companies = [org(1), org(2)];
    expect((await janitor(f).run()).companies).toBe(2);
    expect(f.signals).toEqual([undefined, undefined, undefined]);
  });
});
