// Database tests of the operator area (T-197; Q-98, Q-24; migrations 0004-24 and 0004-25): who may read and write the four tables, the
// aggregate functions of dozor_stats (only aggregates, correct counts, refused arguments, nobody else may run them), the append-only
// operator audit log, the abuse flags and the 90 days of org_signups. Catalog, isolation and model tests cover the tables through area.ts.
// The aggregates count every company of the slot: counts are compared as differences around what a test makes, or over companies made
// after a time taken from the database.
import type pg from 'pg';
import type { Model, ModelStatic } from 'sequelize';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DbError } from '../../client/errors.ts';
import { createOperatorDatabase, uuidv7 } from '../../client/index.ts';
import type { CoreModels } from '../core/index.ts';
import {
  type App,
  appDatabase,
  asContext,
  type Company,
  connect,
  createCompany,
  defineAll,
  type Operator,
  operatorDatabase,
  options,
  randomHash,
  stateOf,
  type System,
  systemDatabase,
  withClient,
} from '../../client/integration/support.ts';
import {
  deleteExpiredSignups,
  MAX_STATS_PAGE,
  recordSignup,
  SIGNUP_ADDRESS_DAYS,
  STATS_FUNCTIONS,
  statsCheckLoad,
  statsCompanies,
  statsDeliveries,
  statsHealth,
  statsOutbox,
  statsSignupSignals,
  statsTotals,
  type CompanyAggregate,
} from './index.ts';

let db: App;
let operators: Operator;
let system: System;
let app: pg.Client;
let op: pg.Client;
let a: Company;
let b: Company;
/** Two operators of the registry, made in their own scope (the first one of an installation is made like this too). */
const first = { id: uuidv7(), hash: randomHash() };
const second = { id: uuidv7(), hash: randomHash() };

beforeAll(async () => {
  db = appDatabase();
  operators = operatorDatabase();
  system = systemDatabase();
  a = await createCompany(db);
  b = await createCompany(db);
  app = await connect('dozor_app');
  op = await connect('dozor_operator');
  for (const one of [first, second]) {
    await operators.operator(one.id, ({ query }) => query('INSERT INTO operators (id, name, credential_hash) VALUES ($1, $2, $3)', [one.id, 'Operator', one.hash]));
  }
});
afterAll(async () => {
  await app.end();
  await op.end();
  await db.close();
  await operators.close();
  await system.close();
});

/** The time of the database: the clock of the stand and of this machine may differ. */
async function dbNow(): Promise<Date> {
  const { rows } = await op.query<{ t: Date }>('SELECT clock_timestamp() AS t');
  const t = rows[0]?.t;
  if (!(t instanceof Date)) throw new Error('no time');
  return t;
}
/** Statements of the owner on tables without FORCE, committed: rows the product roles may not shape (old times, other addresses). */
async function asOwner(tables: readonly string[], fn: (owner: pg.Client) => Promise<void>): Promise<void> {
  await withClient('dozor_owner', async (owner) => {
    await owner.query('BEGIN');
    try {
      for (const table of tables) await owner.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      await fn(owner);
      for (const table of tables) await owner.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    }
  });
}
/** The model Operator on the instance of a scope: the typed models of the test client are those of core. */
function operatorModel(models: CoreModels): ModelStatic<Model> {
  const model = models.User.sequelize?.models.Operator;
  if (model === undefined) throw new Error('the operator models are not defined');
  return model;
}
const inOperator = <T>(operatorId: string, fn: () => Promise<T>): Promise<T> => asContext(op, { 'app.operator_id': operatorId }, fn);
/** One number of the company, read by the app in its own scope. */
async function ofCompany(orgId: string, sql: string, values: readonly unknown[] = []): Promise<number> {
  return db.tenant(orgId, async ({ query }) => Number((await query(sql, values))[0]?.n));
}
/** The row of a company in stats_companies, page by page. */
async function companyRow(orgId: string, since: Date): Promise<CompanyAggregate | undefined> {
  let after: string | null = null;
  for (;;) {
    const page: CompanyAggregate[] = await operators.operator(first.id, (scope) => statsCompanies(scope, { region: 'all', since, after, limit: MAX_STATS_PAGE }));
    const hit = page.find((row) => row.orgId === orgId);
    if (hit !== undefined || page.length < MAX_STATS_PAGE) return hit;
    after = page.at(-1)?.orgId ?? null;
  }
}

describe('who may read what', () => {
  it('the app reads none of the four tables, in no context', async () => {
    for (const settings of [{ 'app.org_id': a.orgId }, { 'app.user_id': a.owner.userId }, { 'app.operator_id': first.id }, { 'app.lookup_hash': first.hash.toString('hex') }]) {
      for (const table of ['operators', 'operator_audit_log', 'abuse_flags', 'org_signups']) {
        const state = await asContext(app, settings, () => stateOf(() => app.query(`SELECT 1 FROM public.${table}`)));
        expect(state, `${table} ${JSON.stringify(settings)}`).toBe('42501');
      }
    }
    // Through the product client too: the models of the area exist, the rights do not.
    await expect(db.tenant(a.orgId, ({ models, transaction }) => operatorModel(models).findAll({ transaction }))).rejects.toMatchObject({
      code: 'permission_denied',
    });
  });

  it('dozor_operator reads no table of a company directly, also not through the product client', async () => {
    for (const table of ['orgs', 'memberships', 'users', 'checks', 'incidents', 'audit_log', 'outbox', 'sessions', 'org_signups']) {
      expect(await inOperator(first.id, () => stateOf(() => op.query(`SELECT count(*) FROM public.${table}`))), table).toBe('42501');
    }
    await expect(operators.operator(first.id, ({ models, transaction }) => models.Org.findAll({ transaction }))).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(operators.operator(first.id, ({ models, transaction }) => models.Check.findAll({ transaction }))).rejects.toMatchObject({
      code: 'permission_denied',
    });
  });

  it('nobody but dozor_operator may run an aggregate', async () => {
    for (const role of ['dozor_app', 'dozor_system'] as const) {
      await withClient(role, async (client) => {
        for (const sql of ['SELECT * FROM public.stats_check_load()', 'SELECT * FROM public.stats_totals(now(), now())', 'SELECT * FROM public.stats_health(now())']) {
          expect(await stateOf(() => client.query(sql)), `${role}: ${sql}`).toBe('42501');
        }
      });
    }
    expect(STATS_FUNCTIONS).toHaveLength(7);
  });

  it('the client of the admin API takes dozor_operator only, and a real operator id', async () => {
    const wrong = createOperatorDatabase(options('dozor_app'), defineAll);
    try {
      await expect(wrong.operator(first.id, () => Promise.resolve(1))).rejects.toMatchObject({ code: 'wrong_role' });
    } finally {
      await wrong.close();
    }
    await expect(operators.operator('x', () => Promise.resolve(1))).rejects.toMatchObject({ code: 'invalid_context' });
    await expect(operators.operator('', () => Promise.resolve(1))).rejects.toMatchObject({ code: 'invalid_context' });
  });
});

describe('operators', () => {
  it('a credential hash finds exactly its operator; a prefix, another hash and the scope of nobody find none', async () => {
    const seen = (hash: Uint8Array) => operators.lookup(hash, ({ models, transaction }) => operatorModel(models).findAll({ transaction }));
    const rows = await seen(first.hash);
    expect(rows.map((row) => row.get('id'))).toEqual([first.id]);
    expect(await seen(randomHash())).toEqual([]);
    expect(await stateOf(() => seen(first.hash.subarray(0, 31)))).not.toBeNull();
    await asContext(op, { 'app.lookup_hash': first.hash.toString('hex').slice(0, 62) }, async () => {
      expect((await op.query('SELECT 1 FROM public.operators')).rowCount).toBe(0);
    });
    // A lookup is read only.
    await asContext(op, { 'app.lookup_hash': first.hash.toString('hex') }, async () => {
      expect(await stateOf(() => op.query(`UPDATE public.operators SET name = 'x'`))).toBeNull();
      expect((await op.query(`UPDATE public.operators SET name = 'x'`)).rowCount).toBe(0);
    });
  });

  it('hashes are 32 bytes and unique, there is no DELETE, disabling is an UPDATE in a scope', async () => {
    await inOperator(first.id, async () => {
      const insert = 'INSERT INTO public.operators (id, name, credential_hash) VALUES (gen_random_uuid(), $1, $2)';
      expect(await stateOf(() => op.query(insert, ['dup', second.hash]))).toBe('23505');
    });
    await inOperator(first.id, async () => expect(await stateOf(() => op.query('INSERT INTO public.operators (id, name, credential_hash) VALUES (gen_random_uuid(), $1, $2)', ['short', Buffer.alloc(31)]))).toBe('23514'));
    await inOperator(first.id, async () => expect(await stateOf(() => op.query('DELETE FROM public.operators'))).toBe('42501'));
    await inOperator(first.id, async () => {
      expect(await stateOf(() => op.query(`UPDATE public.operators SET disabled_at = created_at - interval '1 second' WHERE id = $1`, [second.id]))).toBe('23514');
    });
    await inOperator(first.id, async () => {
      expect((await op.query('UPDATE public.operators SET disabled_at = now() WHERE id = $1', [second.id])).rowCount).toBe(1);
      // created_at is the time of the database, not of the caller
      expect(await stateOf(() => op.query(`UPDATE public.operators SET created_at = now() WHERE id = $1`, [second.id]))).toBe('42501');
    });
  });
});

describe('the operator audit log', () => {
  it('takes rows of the operator of the scope only', async () => {
    const insert = `INSERT INTO public.operator_audit_log (id, operator_id, action, object_type, object_id, org_id, diff) VALUES (gen_random_uuid(), $1, 'org.flag', 'org', $2::text, $2::uuid, '{"flag": "port_scan"}')`;
    await inOperator(first.id, async () => expect(await stateOf(() => op.query(insert, [first.id, a.orgId]))).toBeNull());
    await inOperator(first.id, async () => expect(await stateOf(() => op.query(insert, [second.id, a.orgId]))).toBe('42501'));
    await asContext(op, {}, async () => expect(await stateOf(() => op.query(insert, [first.id, a.orgId]))).toBe('42501'));
    // The time is the database's: `at` is not granted.
    await inOperator(first.id, async () => {
      const sql = `INSERT INTO public.operator_audit_log (id, operator_id, action, object_type, at) VALUES (gen_random_uuid(), $1, 'x', 'y', now() - interval '1 year')`;
      expect(await stateOf(() => op.query(sql, [first.id]))).toBe('42501');
    });
    // A company that is gone keeps its entries: org_id has no foreign key.
    await inOperator(first.id, async () => expect(await stateOf(() => op.query(insert, [first.id, uuidv7()]))).toBeNull());
  });

  it('refuses UPDATE, DELETE and TRUNCATE to everybody, the owner without FORCE too', async () => {
    await operators.operator(first.id, ({ query }) =>
      query(`INSERT INTO operator_audit_log (id, operator_id, action, object_type) VALUES ($1, $2, 'op.test', 'operator')`, [uuidv7(), first.id]),
    );
    for (const sql of ['UPDATE public.operator_audit_log SET action = action', 'DELETE FROM public.operator_audit_log', 'TRUNCATE public.operator_audit_log']) {
      await inOperator(first.id, async () => expect(await stateOf(() => op.query(sql)), sql).toBe('42501'));
      await withClient('dozor_system', async (s) => expect(await stateOf(() => s.query(sql)), sql).toBe('42501'));
    }
    // The owner has every right on its table: the trigger is what refuses it.
    for (const sql of ['UPDATE public.operator_audit_log SET action = action', 'DELETE FROM public.operator_audit_log', 'TRUNCATE public.operator_audit_log']) {
      const state = await stateOf(() => asOwner(['operator_audit_log'], async (owner) => void (await owner.query(sql))));
      expect(state, sql).toBe('42501');
    }
    const { rows } = await inOperator(first.id, () => op.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.operator_audit_log WHERE action = 'op.test'`));
    expect(rows[0]?.n).toBeGreaterThan(0);
  });
});

describe('abuse flags', () => {
  /** One committed statement of dozor_operator in the scope of `operatorId` (or none): its SQLSTATE (null when it passed) and row count. */
  async function committed(operatorId: string | null, sql: string, values: readonly unknown[] = []): Promise<{ state: string | null; rows: number }> {
    await op.query('BEGIN');
    try {
      if (operatorId !== null) await op.query(`SELECT set_config('app.operator_id', $1, true)`, [operatorId]);
      const result = await op.query(sql, [...values]);
      await op.query('COMMIT');
      return { state: null, rows: result.rowCount ?? 0 };
    } catch (error) {
      await op.query('ROLLBACK');
      const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
      return { state: typeof code === 'string' ? code : 'no-code', rows: 0 };
    }
  }

  it('are set by any operator, cleared with both columns, and a flag cleared by one operator is not changed by another', async () => {
    const flag = (who: string | null, name: string) => committed(who, 'INSERT INTO public.abuse_flags (org_id, flag) VALUES ($1, $2)', [b.orgId, name]);
    expect((await flag(first.id, 'check_burst')).state).toBeNull();
    expect((await flag(null, 'port_scan')).state).toBe('42501');
    expect((await flag(first.id, 'sanctions')).state).toBe('23514');
    expect((await flag(first.id, 'check_burst')).state).toBe('23505');
    // A flag is created open: cleared_by is not granted on INSERT.
    const closed = `INSERT INTO public.abuse_flags (org_id, flag, cleared_at, cleared_by) VALUES ($1, 'port_scan', now(), $2)`;
    expect((await committed(first.id, closed, [b.orgId, first.id])).state).toBe('42501');
    const set = 'UPDATE public.abuse_flags SET cleared_at = $1, cleared_by = $2 WHERE org_id = $3';
    expect((await committed(first.id, 'UPDATE public.abuse_flags SET cleared_at = now() WHERE org_id = $1', [b.orgId])).state).toBe('23514');
    // Clearing in the name of another operator: the row would leave what this operator may change.
    expect((await committed(first.id, set, [new Date(), second.id, b.orgId])).state).toBe('42501');
    expect(await committed(first.id, set, [new Date(), first.id, b.orgId])).toEqual({ state: null, rows: 1 });
    // Cleared by the first operator: the second one does not reach the row, nor does a scope without an operator.
    expect(await committed(second.id, set, [null, null, b.orgId])).toEqual({ state: null, rows: 0 });
    expect(await committed(null, set, [null, null, b.orgId])).toEqual({ state: null, rows: 0 });
    // The first one may open it again; then anybody may clear it.
    expect(await committed(first.id, set, [null, null, b.orgId])).toEqual({ state: null, rows: 1 });
    expect(await committed(second.id, set, [new Date(), second.id, b.orgId])).toEqual({ state: null, rows: 1 });
    expect((await committed(first.id, 'DELETE FROM public.abuse_flags')).state).toBe('42501');
    expect((await committed(first.id, 'UPDATE public.abuse_flags SET flag = flag')).state).toBe('42501');
  });
});

describe('org_signups', () => {
  it('a company records its address in its own scope; the mapped and network forms are refused', async () => {
    const c = await createCompany(db);
    // The fixture of the area wrote the address of c already: one row per company.
    await expect(db.tenant(c.orgId, (scope) => recordSignup(scope, '203.0.113.5'))).rejects.toMatchObject({ code: 'unique_violation' });
    await asOwner(['org_signups'], async (owner) => void (await owner.query('DELETE FROM public.org_signups WHERE org_id = $1', [c.orgId])));
    await expect(db.tenant(c.orgId, (scope) => recordSignup(scope, 'not an address'))).rejects.toMatchObject({ code: 'invalid_value' });
    await db.tenant(c.orgId, (scope) => recordSignup(scope, '::ffff:203.0.113.5'));
    await asOwner(['org_signups'], async (owner) => {
      const { rows } = await owner.query<{ ip: string }>('SELECT host(ip) AS ip FROM public.org_signups WHERE org_id = $1', [c.orgId]);
      expect(rows).toEqual([{ ip: '203.0.113.5' }]);
    });
    for (const ip of ['::ffff:203.0.113.6', '10.0.0.0/8', '2001:db8::/64']) {
      const state = await stateOf(() => asOwner(['org_signups'], async (owner) => void (await owner.query('UPDATE public.org_signups SET ip = $1::inet WHERE org_id = $2', [ip, c.orgId]))));
      expect(state, ip).toBe('23514');
    }
  });

  it(`the janitor deletes rows older than ${SIGNUP_ADDRESS_DAYS} days and is refused a younger one`, async () => {
    const old = await createCompany(db);
    const young = await createCompany(db);
    await asOwner(['org_signups'], async (owner) => {
      await owner.query(`UPDATE public.org_signups SET created_at = now() - interval '91 days' WHERE org_id = $1`, [old.orgId]);
      await owner.query(`UPDATE public.org_signups SET created_at = now() - interval '89 days' WHERE org_id = $1`, [young.orgId]);
    });
    await expect(system.system((scope) => deleteExpiredSignups(scope, 0))).rejects.toMatchObject({ code: 'invalid_value' });
    expect(await system.system((scope) => deleteExpiredSignups(scope, 10_000))).toBeGreaterThanOrEqual(1);
    const left = await system.system(async ({ query }) => (await query('SELECT org_id FROM org_signups WHERE org_id = ANY ($1)', [[old.orgId, young.orgId]])).map((r) => r.org_id));
    expect(left).toEqual([young.orgId]);
    // A DELETE that ignores the 90 days is refused by the trigger, whatever the statement says.
    await withClient('dozor_system', async (s) => {
      expect(await stateOf(() => s.query('DELETE FROM public.org_signups WHERE org_id = $1', [young.orgId]))).toBe('42501');
      expect(await stateOf(() => s.query('SELECT ip FROM public.org_signups LIMIT 1'))).toBe('42501');
      expect(await stateOf(() => s.query('UPDATE public.org_signups SET created_at = created_at'))).toBe('42501');
    });
  });

  it('a deleted company takes its young address along: the cascade runs as the owner of the table, the trigger lets it', async () => {
    const gone = await createCompany(db);
    await asOwner(['orgs', 'org_signups'], async (owner) => {
      await owner.query('DELETE FROM public.orgs WHERE id = $1', [gone.orgId]);
      const { rowCount } = await owner.query('SELECT 1 FROM public.org_signups WHERE org_id = $1', [gone.orgId]);
      expect(rowCount).toBe(0);
    });
  });
});

describe('the aggregates', () => {
  it('return exactly their columns: counts, times and the name of a company, never a person, an address or a payload', async () => {
    const columns = async (sql: string, values: unknown[] = []): Promise<string[]> =>
      inOperator(first.id, async () => (await op.query(sql, values)).fields.map((f) => f.name));
    const now = await dbNow();
    expect(await columns('SELECT * FROM public.stats_totals($1, $1)', [now])).toEqual([
      'companies',
      'companies_new',
      'companies_deleting',
      'companies_active_members',
      'companies_active_audit',
    ]);
    expect(await columns(`SELECT * FROM public.stats_companies('all', $1, NULL, 1)`, [now])).toEqual([
      'org_id',
      'name',
      'slug',
      'region',
      'created_at',
      'deleting',
      'members',
      'checks',
      'incidents',
      'alerts',
      'last_seen_at',
      'last_audit_at',
    ]);
    expect(await columns('SELECT * FROM public.stats_check_load()')).toEqual(['region', 'checks', 'runs_per_minute']);
    expect(await columns('SELECT * FROM public.stats_deliveries($1)', [now])).toEqual(['channel', 'status', 'deliveries']);
    expect(await columns('SELECT * FROM public.stats_outbox($1)', [now])).toEqual(['kind', 'pending', 'late']);
    expect(await columns('SELECT * FROM public.stats_health($1)', [now])).toEqual(['agents', 'agents_online', 'checks_due_late']);
    expect(await columns(`SELECT * FROM public.stats_signup_signals($1, interval '1 hour', NULL, 1)`, [now])).toEqual([
      'org_id',
      'created_at',
      'has_address',
      'companies_from_address',
      'checks_in_first_window',
    ]);
  });

  it('refuse a missing or infinite time, a bad region, page or window (22023)', async () => {
    const refused = [
      [`SELECT * FROM public.stats_totals(NULL, now())`],
      [`SELECT * FROM public.stats_totals(now(), 'infinity')`],
      [`SELECT * FROM public.stats_companies('us', now(), NULL, 10)`],
      [`SELECT * FROM public.stats_companies(NULL, now(), NULL, 10)`],
      [`SELECT * FROM public.stats_companies('all', '-infinity', NULL, 10)`],
      [`SELECT * FROM public.stats_companies('all', now(), NULL, 0)`],
      [`SELECT * FROM public.stats_companies('all', now(), NULL, 501)`],
      [`SELECT * FROM public.stats_deliveries(NULL)`],
      [`SELECT * FROM public.stats_outbox('infinity')`],
      [`SELECT * FROM public.stats_health(NULL)`],
      [`SELECT * FROM public.stats_signup_signals(now(), interval '0', NULL, 10)`],
      [`SELECT * FROM public.stats_signup_signals(now(), interval '-1 hour', NULL, 10)`],
      [`SELECT * FROM public.stats_signup_signals(now(), interval '1 hour', NULL, NULL)`],
    ];
    for (const [sql] of refused) {
      await inOperator(first.id, async () => expect(await stateOf(() => op.query(sql ?? ''))).toBe('22023'));
    }
    // The wrappers refuse before the database.
    await expect(operators.operator(first.id, (s) => statsCompanies(s, { region: 'all', since: new Date(), after: null, limit: 501 }))).rejects.toBeInstanceOf(DbError);
    await expect(operators.operator(first.id, (s) => statsCompanies(s, { region: 'all', since: new Date(), after: 'x', limit: 1 }))).rejects.toMatchObject({ code: 'invalid_value' });
    await expect(operators.operator(first.id, (s) => statsTotals(s, { newSince: new Date(Number.NaN), activeSince: new Date() }))).rejects.toMatchObject({ code: 'invalid_value' });
    await expect(operators.operator(first.id, (s) => statsSignupSignals(s, { since: new Date(), firstWindowMs: 0, after: null, limit: 1 }))).rejects.toMatchObject({ code: 'invalid_value' });
  });

  it('stats_totals, stats_check_load and stats_health count a new company exactly once', async () => {
    const t0 = await dbNow();
    const read = () =>
      operators.operator(first.id, async (scope) => ({
        totals: await statsTotals(scope, { newSince: t0, activeSince: t0 }),
        load: (await statsCheckLoad(scope)).find((row) => row.region === 'eu'),
        health: await statsHealth(scope, { lateBefore: new Date(t0.getTime() + 3_600_000) }),
      }));
    const before = await read();
    const c = await createCompany(db);
    const after = await read();
    expect(after.totals.companies - before.totals.companies).toBe(1);
    expect(after.totals.companiesNew - before.totals.companiesNew).toBe(1);
    expect(after.totals.companiesDeleting - before.totals.companiesDeleting).toBe(0);
    expect(after.totals.companiesNew).toBeLessThanOrEqual(after.totals.companies);
    const seen = await ofCompany(c.orgId, 'SELECT count(*)::int AS n FROM memberships m');
    expect(seen).toBe(1);
    const checks = await ofCompany(c.orgId, 'SELECT count(*)::int AS n FROM checks');
    const runs = await ofCompany(
      c.orgId,
      `SELECT coalesce(sum(60.0 / k.interval_s * cardinality(k.run_from) * coalesce(cardinality(k.env_ids),
         (SELECT count(*) FROM service_envs e WHERE e.service_id = k.service_id AND e.enabled))), 0)::float8 AS n FROM checks k`,
    );
    expect((after.load?.checks ?? 0) - (before.load?.checks ?? 0)).toBe(checks);
    expect((after.load?.runsPerMinute ?? 0) - (before.load?.runsPerMinute ?? 0)).toBeCloseTo(runs, 6);
    const agents = await ofCompany(c.orgId, 'SELECT count(*)::int AS n FROM agents');
    const online = await ofCompany(c.orgId, `SELECT count(*)::int AS n FROM agents WHERE status = 'online'`);
    expect(after.health.agents - before.health.agents).toBe(agents);
    expect(after.health.agentsOnline - before.health.agentsOnline).toBe(online);
    expect(after.health.checksDueLate).toBeGreaterThanOrEqual(before.health.checksDueLate);
    // A company that asks for its deletion is counted as such.
    await asOwner(['orgs'], async (owner) => void (await owner.query('UPDATE public.orgs SET deletion_requested_at = now() WHERE id = $1', [c.orgId])));
    const deleting = await read();
    expect(deleting.totals.companiesDeleting - after.totals.companiesDeleting).toBe(1);
    expect((await companyRow(c.orgId, t0))?.deleting).toBe(true);
  });

  it('stats_companies gives the numbers of a company as the company itself counts them, by region and page', async () => {
    const since = new Date((await dbNow()).getTime() - 86_400_000);
    const row = await companyRow(a.orgId, since);
    expect(row).toBeDefined();
    expect(row?.slug).toBe(a.slug);
    expect(row?.region).toBe('eu');
    expect(row?.deleting).toBe(false);
    expect(row?.members).toBe(await ofCompany(a.orgId, 'SELECT count(*)::int AS n FROM memberships'));
    expect(row?.checks).toBe(await ofCompany(a.orgId, 'SELECT count(*)::int AS n FROM checks'));
    expect(row?.incidents).toBe(await ofCompany(a.orgId, 'SELECT count(*)::int AS n FROM incidents WHERE started_at >= $1', [since]));
    expect(row?.alerts).toBe(await ofCompany(a.orgId, 'SELECT coalesce(sum(count), 0)::int AS n FROM incident_alerts WHERE first_at >= $1', [since]));
    const lastAudit = await db.tenant(a.orgId, async ({ query }) => (await query('SELECT max(at) AS t FROM audit_log'))[0]?.t ?? null);
    expect(row?.lastAuditAt ?? null).toEqual(lastAudit);
    const lastSeen = await db.user(a.owner.userId, async ({ query }) => (await query('SELECT max(last_seen_at) AS t FROM sessions'))[0]?.t ?? null);
    expect(row?.lastSeenAt ?? null).toEqual(lastSeen);
    // Another region does not list it; a page is ordered by id and starts after the cursor.
    const ru = await operators.operator(first.id, (s) => statsCompanies(s, { region: 'ru', since, after: null, limit: MAX_STATS_PAGE }));
    expect(ru.map((r) => r.orgId)).not.toContain(a.orgId);
    expect(ru.every((r) => r.region === 'ru')).toBe(true);
    const two = await operators.operator(first.id, (s) => statsCompanies(s, { region: 'all', since, after: null, limit: 2 }));
    expect(two).toHaveLength(2);
    const next = await operators.operator(first.id, (s) => statsCompanies(s, { region: 'all', since, after: two[0]?.orgId ?? null, limit: 1 }));
    expect(next.map((r) => r.orgId)).toEqual([two[1]?.orgId]);
    expect((two[0]?.orgId ?? '') < (two[1]?.orgId ?? '')).toBe(true);
  });

  it('stats_deliveries and stats_outbox count the rows of the fan-out per channel, status and kind', async () => {
    const t0 = await dbNow();
    const inAnHour = new Date(t0.getTime() + 3_600_000);
    const read = () =>
      operators.operator(first.id, async (scope) => ({
        deliveries: await statsDeliveries(scope, { since: t0 }),
        late: await statsOutbox(scope, { lateBefore: inAnHour }),
        early: await statsOutbox(scope, { lateBefore: new Date(t0.getTime() - 3_600_000) }),
      }));
    const before = await read();
    await db.tenant(a.orgId, async ({ query }) => {
      for (const payload of [{ source: 'delivery', channel: 'telegram' }, { source: 'delivery', channel: 'sms' }, { source: 'fanout' }]) {
        await query(`INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2)`, [a.orgId, JSON.stringify(payload)]);
      }
    });
    const after = await read();
    const count = (rows: { channel: string; status: string; deliveries: number }[], channel: string) =>
      rows.find((r) => r.channel === channel && r.status === 'pending')?.deliveries ?? 0;
    expect(count(after.deliveries, 'telegram') - count(before.deliveries, 'telegram')).toBe(1);
    expect(count(after.deliveries, 'other') - count(before.deliveries, 'other')).toBe(1);
    expect(after.deliveries.reduce((n, r) => n + r.deliveries, 0) - before.deliveries.reduce((n, r) => n + r.deliveries, 0)).toBe(2);
    const notify = (rows: { kind: string; pending: number; late: number }[]) => rows.find((r) => r.kind === 'notify') ?? { pending: 0, late: 0 };
    expect(notify(after.late).pending - notify(before.late).pending).toBe(3);
    expect(notify(after.late).late - notify(before.late).late).toBe(3);
    expect(notify(after.early).late - notify(before.early).late).toBe(0);
    expect(after.late.map((r) => r.kind)).not.toContain('realtime');
  });

  it('stats_signup_signals groups the companies of one address (IPv4, IPv6 /64) made since the time, and counts the first checks', async () => {
    const t1 = await dbNow();
    const made: Company[] = [];
    for (let i = 0; i < 6; i += 1) made.push(await createCompany(db));
    const [s1, s2, s3, s4, s5, s6] = made;
    if (s1 === undefined || s2 === undefined || s3 === undefined || s4 === undefined || s5 === undefined || s6 === undefined) throw new Error('no companies');
    // s1, s2 keep the address of the fixture (as a and b, made before t1: not counted); s3 another one; s4 none; s5, s6 one IPv6 /64.
    await asOwner(['org_signups', 'checks'], async (owner) => {
      const set = (orgId: string, ip: string) => owner.query('UPDATE public.org_signups SET ip = $1::inet WHERE org_id = $2', [ip, orgId]);
      await set(s3.orgId, '198.51.100.7');
      await owner.query('DELETE FROM public.org_signups WHERE org_id = $1', [s4.orgId]);
      await set(s5.orgId, '2001:db8:1:2::1');
      await set(s6.orgId, '2001:db8:1:2:ffff::9');
      // One check of s3 made two days after the company.
      await owner.query(`UPDATE public.checks SET created_at = created_at + interval '2 days' WHERE org_id = $1 AND id = $2`, [s3.orgId, s3.checkId]);
    });
    const signals = await operators.operator(first.id, (scope) => statsSignupSignals(scope, { since: t1, firstWindowMs: 86_400_000, after: null, limit: MAX_STATS_PAGE }));
    const byOrg = new Map(signals.map((row) => [row.orgId, row]));
    expect([...byOrg.keys()].sort()).toEqual(made.map((c) => c.orgId).sort());
    expect(byOrg.get(s1.orgId)?.companiesFromAddress).toBe(2);
    expect(byOrg.get(s2.orgId)?.companiesFromAddress).toBe(2);
    expect(byOrg.get(s3.orgId)?.companiesFromAddress).toBe(1);
    expect(byOrg.get(s5.orgId)?.companiesFromAddress).toBe(2);
    expect(byOrg.get(s6.orgId)?.companiesFromAddress).toBe(2);
    expect(byOrg.get(s1.orgId)?.hasAddress).toBe(true);
    const checks = await ofCompany(s3.orgId, 'SELECT count(*)::int AS n FROM checks');
    expect(byOrg.get(s3.orgId)?.checksInFirstWindow).toBe(checks - 1);
    expect(byOrg.get(s1.orgId)?.checksInFirstWindow).toBe(await ofCompany(s1.orgId, 'SELECT count(*)::int AS n FROM checks'));
    const s4Row = byOrg.get(s4.orgId);
    expect(s4Row?.hasAddress).toBe(false);
    expect(s4Row?.companiesFromAddress).toBeNull();
  });
});
