// The pure parts of POST /incidents/{id}/status-page and /snooze (T-268): which pages, which environments, the snooze bounds and
// statement. The routes themselves run against the database in status-page.integration.ts.
import { MAX_SNOOZE_MINUTES } from '@dozor/contracts/incidents';
import { describe, expect, it } from 'vitest';
import { DbError } from '@dozor/database/client';
import { ApiError, FoundationError } from '../../app/index.ts';
import type { Query } from './escalate.ts';
import { isSnoozeMinutes, snoozeIncident } from './snooze.ts';
import { assertPublishable, INCIDENT_PAGE_PARAMS, type IncidentPageParams, targetPages } from './status-page.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const SERVICE = '01890000-0000-7000-8000-000000000002';
const ENV = '01890000-0000-7000-8000-000000000003';

interface Statement {
  readonly sql: string;
  readonly values: readonly unknown[];
}

function fake(answer: (sql: string, values: readonly unknown[]) => Record<string, unknown>[]): { query: Query; statements: Statement[] } {
  const statements: Statement[] = [];
  const query: Query = (sql, values = []) => {
    statements.push({ sql, values });
    return Promise.resolve(answer(sql, values));
  };
  return { query, statements };
}

const page = (n: number) => ({ id: `01890000-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`, slug: `page-${String(n)}` });
const params = (over: Partial<IncidentPageParams> = {}): IncidentPageParams => ({ ...INCIDENT_PAGE_PARAMS, ...over });

describe('targetPages', () => {
  it('the interim parameters: refuse an incident no page shows, production only, at most 50 pages', () => {
    expect(INCIDENT_PAGE_PARAMS).toEqual({ whenNoPage: 'refuse', environments: 'production', maxPages: 50 });
  });

  it('the pages whose components show the root service, share-locked, bounded by maxPages + 1', async () => {
    const { query, statements } = fake(() => [page(1), page(2)]);
    const found = await targetPages(query, ORG, SERVICE, params());
    expect(found).toEqual({ pages: [page(1), page(2)], cut: false });
    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toMatch(/\$2::uuid = ANY \(c\.service_ids\)/);
    expect(statements[0]?.sql).toMatch(/FOR KEY SHARE OF p/);
    expect(statements[0]?.values).toEqual([ORG, SERVICE, 51]);
  });

  it('more pages than the bound: the first maxPages, cut reported', async () => {
    const { query } = fake(() => [page(1), page(2), page(3)]);
    expect(await targetPages(query, ORG, SERVICE, params({ maxPages: 2 }))).toEqual({ pages: [page(1), page(2)], cut: true });
  });

  it('refuse: no page of the service, or no service at all, gives no page and never reads all pages', async () => {
    const none = fake(() => []);
    expect(await targetPages(none.query, ORG, SERVICE, params())).toEqual({ pages: [], cut: false });
    expect(none.statements).toHaveLength(1);
    const noService = fake(() => [page(9)]);
    expect(await targetPages(noService.query, ORG, null, params())).toEqual({ pages: [], cut: false });
    expect(noService.statements).toHaveLength(0);
  });

  it('all_pages: an incident no page shows goes to every page of the company', async () => {
    const { query, statements } = fake((sql) => (sql.includes('EXISTS') ? [] : [page(1)]));
    expect(await targetPages(query, ORG, SERVICE, params({ whenNoPage: 'all_pages' }))).toEqual({ pages: [page(1)], cut: false });
    expect(statements).toHaveLength(2);
    const noService = fake(() => [page(4)]);
    expect(await targetPages(noService.query, ORG, null, params({ whenNoPage: 'all_pages' }))).toEqual({ pages: [page(4)], cut: false });
    // a page of the service exists: only those pages, never all of them
    const own = fake((sql) => (sql.includes('EXISTS') ? [page(2)] : [page(1), page(2)]));
    expect(await targetPages(own.query, ORG, SERVICE, params({ whenNoPage: 'all_pages' }))).toEqual({ pages: [page(2)], cut: false });
  });
});

describe('assertPublishable', () => {
  const env = (row: Record<string, unknown> | null) => fake(() => (row === null ? [] : [row])).query;
  const refusal = async (p: Promise<void>): Promise<string | null> => {
    try {
      await p;
      return null;
    } catch (error) {
      if (error instanceof ApiError) return error.code;
      throw error;
    }
  };

  it('production passes; another environment and a gone one are 409 invalid_state', async () => {
    expect(await refusal(assertPublishable(env({ name: 'Production', key: 'prod' }), ORG, ENV, params()))).toBeNull();
    expect(await refusal(assertPublishable(env({ name: 'Staging', key: 'staging' }), ORG, ENV, params()))).toBe('invalid_state');
    expect(await refusal(assertPublishable(env(null), ORG, ENV, params()))).toBe('invalid_state');
  });

  it('`any` publishes every environment without reading it', async () => {
    const { query, statements } = fake(() => []);
    expect(await refusal(assertPublishable(query, ORG, ENV, params({ environments: 'any' })))).toBeNull();
    expect(statements).toHaveLength(0);
  });
});

describe('snooze', () => {
  it('minutes: integers 1..MAX_SNOOZE_MINUTES of the contract; NaN, fractions, strings and out of range are refused', () => {
    expect(MAX_SNOOZE_MINUTES).toBe(1440);
    for (const ok of [1, 30, MAX_SNOOZE_MINUTES]) expect(isSnoozeMinutes(ok)).toBe(true);
    for (const bad of [0, -1, MAX_SNOOZE_MINUTES + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '30', null, undefined]) expect(isSnoozeMinutes(bad)).toBe(false);
  });

  it('one upsert per person and incident with the end on the database clock; the stored end is returned', async () => {
    const until = new Date('2026-12-09T12:30:00Z');
    const { query, statements } = fake(() => [{ until }]);
    expect(await snoozeIncident(query, ORG, 'inc', 'user', 30)).toEqual({ until });
    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toMatch(/INSERT INTO incident_snoozes \(org_id, incident_id, user_id, until\) VALUES \(\$1, \$2, \$3, now\(\) \+ make_interval\(mins => \$4::int\)\)/);
    expect(statements[0]?.sql).toMatch(/ON CONFLICT \(org_id, incident_id, user_id\) DO UPDATE SET until = EXCLUDED\.until/);
    expect(statements[0]?.values).toEqual([ORG, 'inc', 'user', 30]);
  });

  it('a person who is not a member (the membership foreign key of T-310) is 403 forbidden; any other database error stays one', async () => {
    const failing = (error: Error): Query => () => Promise.reject(error);
    const refused = await snoozeIncident(failing(new DbError('foreign_key_violation')), ORG, 'inc', 'user', 5).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused instanceof ApiError ? refused.code : null).toBe('forbidden');
    await expect(snoozeIncident(failing(new DbError('unique_violation')), ORG, 'inc', 'user', 5)).rejects.toBeInstanceOf(DbError);
  });

  it('fails closed: minutes outside the bounds write nothing; a missing or broken end is a server fault', async () => {
    const none = fake(() => [{ until: new Date() }]);
    await expect(snoozeIncident(none.query, ORG, 'inc', 'user', 0)).rejects.toBeInstanceOf(FoundationError);
    await expect(snoozeIncident(none.query, ORG, 'inc', 'user', Number.NaN)).rejects.toBeInstanceOf(FoundationError);
    expect(none.statements).toHaveLength(0);
    await expect(snoozeIncident(fake(() => []).query, ORG, 'inc', 'user', 5)).rejects.toBeInstanceOf(FoundationError);
    await expect(snoozeIncident(fake(() => [{ until: new Date(Number.NaN) }]).query, ORG, 'inc', 'user', 5)).rejects.toBeInstanceOf(FoundationError);
  });
});
