// T-461 against the slot database: the janitor deletes the addresses companies were created from (org_signups, Q-98) once they are older
// than 90 days, as dozor_system, in batches of rowsPerStatement, and keeps younger ones; a second tick changes nothing. The API writes
// the rows as dozor_app (recordSignup); their age is set by the owner, which lifts FORCE row level security in its own transaction.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { recordSignup } from '@dozor/database/models/operator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany, OWNER_URL, type System, systemDatabase } from '../../integration/support.ts';
import { silentLogger } from '../../logger.ts';
import { Janitor, janitorDatabases } from './janitor.ts';
import { ANSWERED_JANITOR_PARAMS, DAY_MS } from './params.ts';

let app: App;
let system: System;
beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
afterAll(async () => {
  await app.close();
  await system.close();
});

interface PgClient {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

/** Sets created_at of the sign-up row of each company to `minutes` before the database clock (committed). */
async function ageSignups(ages: readonly (readonly [Company, number])[]): Promise<void> {
  const load = createRequire(join(import.meta.dirname, '..', '..', '..', '..', '..', 'packages', 'database', 'package.json'));
  const { Client } = load('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: OWNER_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE public.org_signups NO FORCE ROW LEVEL SECURITY');
    for (const [c, minutes] of ages) {
      await client.query("UPDATE public.org_signups SET created_at = now() - $2::integer * interval '1 minute' WHERE org_id = $1", [c.orgId, minutes]);
    }
    await client.query('ALTER TABLE public.org_signups FORCE ROW LEVEL SECURITY');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

/** The companies of `of` that still have a sign-up row (dozor_system may read org_id). */
const left = async (of: readonly Company[]): Promise<string[]> =>
  (await system.system(({ query }) => query('SELECT org_id FROM org_signups WHERE org_id = ANY ($1::uuid[])', [of.map((c) => c.orgId)])))
    .map((row) => String(row['org_id']))
    .sort();

const janitor = (rowsPerStatement: number, stepsPerTask: number): Janitor =>
  new Janitor({
    db: janitorDatabases(app, system, 20_000),
    logger: silentLogger,
    params: { ...ANSWERED_JANITOR_PARAMS, heartbeatRunsRetentionMs: 30 * DAY_MS },
    rowsPerStatement,
    stepsPerTask,
  });

const DAY_MIN = 24 * 60;

describe('sign-up addresses (T-461, Q-98: 90 days)', () => {
  it('deletes the rows older than 90 days in batches as dozor_system, keeps younger ones, and a second tick changes nothing', async () => {
    const companies: Company[] = [];
    for (let i = 0; i < 5; i += 1) {
      const c = await createCompany(app, 0);
      await app.tenant(c.orgId, (scope) => recordSignup(scope, `203.0.113.${String(10 + i)}`));
      companies.push(c);
    }
    const [old1, old2, old3, young, fresh] = companies as [Company, Company, Company, Company, Company];
    // 90 days and a minute, a year, 91 days: gone; 90 days less a minute and now: kept
    await ageSignups([
      [old1, 90 * DAY_MIN + 1],
      [old2, 365 * DAY_MIN],
      [old3, 91 * DAY_MIN],
      [young, 90 * DAY_MIN - 1],
    ]);
    // the slot may hold old rows of earlier runs: they go too, so the old ones of this test are counted as a lower bound
    const first = await janitor(2, 10).tick();
    expect(first.failed).toBe(0);
    expect(first.orgSignups).toBeGreaterThanOrEqual(3);
    expect(await left(companies)).toEqual([young.orgId, fresh.orgId].sort());
    const second = await janitor(2, 10).tick();
    expect(second).toMatchObject({ orgSignups: 0, failed: 0 });
    expect(await left(companies)).toEqual([young.orgId, fresh.orgId].sort());
  });

  it('one tick deletes at most stepsPerTask batches of rowsPerStatement, oldest first; the next tick goes on', async () => {
    // whatever earlier runs left is cleared first, so this test counts exactly its own rows
    await janitor(5000, 100).tick();
    const companies: Company[] = [];
    for (let i = 0; i < 5; i += 1) {
      const c = await createCompany(app, 0);
      await app.tenant(c.orgId, (scope) => recordSignup(scope, `2001:db8:461::${String(i + 1)}`));
      companies.push(c);
    }
    // oldest first: companies[0] is the oldest
    await ageSignups(companies.map((c, i) => [c, (100 - i) * DAY_MIN] as const));
    const tick = await janitor(2, 1).tick();
    expect(tick).toMatchObject({ orgSignups: 2, failed: 0 });
    expect(await left(companies)).toEqual(companies.slice(2).map((c) => c.orgId).sort());
    expect(await janitor(2, 10).tick()).toMatchObject({ orgSignups: 3, failed: 0 });
    expect(await left(companies)).toEqual([]);
  });

  it('dozor_system is refused a younger row whatever it asks (the trigger), so the janitor cannot delete one by mistake', async () => {
    const c = await createCompany(app, 0);
    await app.tenant(c.orgId, (scope) => recordSignup(scope, '198.51.100.20'));
    await expect(system.system(({ query }) => query('DELETE FROM org_signups WHERE org_id = $1', [c.orgId]))).rejects.toMatchObject({
      code: 'permission_denied',
    });
    expect(await left([c])).toEqual([c.orgId]);
  });
});
