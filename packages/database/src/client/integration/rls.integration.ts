// Isolation of every table, with a plain driver connection: the product client takes no part, only Postgres.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS } from './areas.ts';
import { type Account, type App, appDatabase, asContext, type Company, connect, createAccount, createCompany, randomHash, stateOf, withClient } from './support.ts';

const allTables = Object.entries(ACCESS.tables).filter(([table]) => ACCESS.withoutRls[table] === undefined);
/**
 * Tables the app cannot read (T-197): the operator tables (policies of dozor_operator only) and org_signups (the app only appends). Their
 * isolation is tested below in "tables the app cannot read" and in models/operator/operator.integration.ts.
 */
const unreadable = allTables.filter(([, rights]) => rights.app.select === undefined).map(([table, rights]) => ({ table, rights }));
const operatorTables = allTables.filter(([, rights]) => Object.values(rights.policies).some((p) => p.role === 'dozor_operator')).map(([table]) => table);
const tables = allTables
  .filter(([, rights]) => rights.app.select !== undefined)
  .map(([table, rights]) => {
    const policies = Object.values(rights.policies);
    // Whose rows they are: the context of the policy that also allows writing, otherwise of the first one.
    const main = policies.find((p) => p.command === 'ALL' || p.command === 'INSERT') ?? policies[0];
    const tenant = main?.settings[0] === 'app.org_id';
    return { table, rights, tenant, key: rights.key ?? (tenant ? 'org_id' : 'user_id') };
  });
/** Tables whose rows an account sees without a company: a SELECT policy that reads both settings. */
const ownReadable = tables.filter((t) => t.tenant && Object.values(t.rights.policies).some((p) => p.command === 'SELECT' && p.settings.includes('app.user_id'))).map((t) => t.table);
/** Account tables a company may read (the users of its members). */
const memberReadable = tables.filter((t) => !t.tenant && Object.values(t.rights.policies).some((p) => p.command === 'SELECT' && p.settings[0] === 'app.org_id')).map((t) => t.table);
const hashLookup = tables.filter((t) => Object.values(t.rights.policies).some((p) => p.settings[0] === 'app.lookup_hash')).map((t) => t.table);
const tenantTables = tables.filter((t) => t.tenant);
const accountTables = tables.filter((t) => !t.tenant);

let db: App;
let app: pg.Client;
let a: Company;
let b: Company;

beforeAll(async () => {
  db = appDatabase();
  a = await createCompany(db);
  b = await createCompany(db);
  app = await connect('dozor_app');
});
afterAll(async () => {
  await app.end();
  await db.close();
});

const inOrg = <T>(orgId: string, fn: () => Promise<T>): Promise<T> => asContext(app, { 'app.org_id': orgId }, fn);
const inUser = <T>(userId: string, fn: () => Promise<T>): Promise<T> => asContext(app, { 'app.user_id': userId }, fn);
async function keys(table: string, key: string): Promise<string[]> {
  const { rows } = await app.query<{ k: string }>(`SELECT DISTINCT ${key} AS k FROM public.${table}`);
  return rows.map((row) => row.k);
}

describe('every table', () => {
  it('is covered by this test', () => {
    const expected = Object.keys(ACCESS.tables).filter((table) => ACCESS.withoutRls[table] === undefined);
    expect([...tables.map((t) => t.table), ...unreadable.map((t) => t.table)].sort()).toEqual(expected.sort());
    expect(tables.length).toBeGreaterThanOrEqual(27);
    // Exactly these four (T-197): a table the app cannot read is declared on purpose, never by a missing grant.
    expect(unreadable.map((t) => t.table).sort()).toEqual(['abuse_flags', 'operator_audit_log', 'operators', 'org_signups']);
    expect(operatorTables.sort()).toEqual(['abuse_flags', 'operator_audit_log', 'operators']);
  });

  it.each(tables)('$table: a query without a context sees nothing', async ({ table, key }) => {
    expect(await keys(table, key)).toEqual([]);
    await asContext(app, {}, async () => expect(await keys(table, key)).toEqual([]));
  });

  it.each(tables)('$table: an empty context sees nothing', async ({ table, key }) => {
    const empty = {
      'app.org_id': '',
      'app.user_id': '',
      'app.lookup_email': '',
      'app.lookup_hash': '',
      'app.lookup_identity': '',
      'app.lookup_public': '',
      'app.operator_id': '',
    };
    await asContext(app, empty, async () => expect(await keys(table, key)).toEqual([]));
  });

  it.each(tables)('$table: a malformed context is an error or sees nothing', async ({ table, key, tenant }) => {
    const setting = tenant ? 'app.org_id' : 'app.user_id';
    for (const value of ['x', "' OR true --", '%', 'null', `${a.orgId} `.repeat(2), '{}']) {
      await asContext(app, { [setting]: value }, async () => {
        expect(await stateOf(() => keys(table, key))).toBe('22P02');
      });
    }
    await asContext(app, { 'app.lookup_hash': 'zz' }, async () => {
      // Not hexadecimal: an error exactly where the policy reads it, no rows elsewhere.
      expect(await stateOf(async () => expect(await keys(table, key)).toEqual([]))).toBe(hashLookup.includes(table) ? '22023' : null);
    });
  });

  it.each([...tables, ...unreadable])('$table: the owner under FORCE sees nothing, also with a context', async ({ table }) => {
    await withClient('dozor_owner', async (owner) => {
      for (const settings of [{}, { 'app.org_id': a.orgId, 'app.user_id': a.owner.userId, 'app.operator_id': a.owner.userId }]) {
        await asContext(owner, settings, async () => {
          expect((await owner.query(`SELECT 1 FROM public.${table} LIMIT 1`)).rowCount).toBe(0);
        });
      }
    });
  });
});

describe.each(tenantTables)('tenant table $table', ({ table, key, rights }) => {
  it('each company sees its own rows and no other', async () => {
    await inOrg(a.orgId, async () => expect(await keys(table, key)).toEqual([a.orgId]));
    await inOrg(b.orgId, async () => expect(await keys(table, key)).toEqual([b.orgId]));
  });

  it('an unknown company sees nothing', async () => {
    await inOrg('0190a000-0000-7000-8000-000000000000', async () => expect(await keys(table, key)).toEqual([]));
  });

  it('rows of another company cannot be changed or deleted', async () => {
    const column = rights.app.update?.[0];
    await inOrg(a.orgId, async () => {
      if (typeof rights.app.update === 'object' && column !== undefined) {
        const { rowCount } = await app.query(`UPDATE public.${table} SET ${column} = ${column} WHERE ${key} = $1`, [b.orgId]);
        expect(rowCount).toBe(0);
        // Own rows can be reached by the same statement: the zero above is not a wrong statement.
        expect((await app.query(`UPDATE public.${table} SET ${column} = ${column} WHERE ${key} = $1`, [a.orgId])).rowCount).toBeGreaterThan(0);
      }
      if (rights.app.delete === true) {
        expect((await app.query(`DELETE FROM public.${table} WHERE ${key} = $1`, [b.orgId])).rowCount).toBe(0);
      }
    });
    await inOrg(b.orgId, async () => expect(await keys(table, key)).toEqual([b.orgId]));
  });

  it('a row cannot be written for another company', async () => {
    const { rows } = await inOrg(b.orgId, () => app.query<{ row: object }>(`SELECT to_jsonb(t) AS row FROM public.${table} t LIMIT 1`));
    const columns = typeof rights.app.insert === 'object' ? rights.app.insert.join(', ') : null;
    const values = `SELECT ${columns ?? '*'} FROM jsonb_populate_record(NULL::public.${table}, $1)`;
    await inOrg(a.orgId, async () => {
      const state = await stateOf(() => app.query(`INSERT INTO public.${table} ${columns === null ? '' : `(${columns})`} ${values}`, [rows[0]?.row]));
      // The policy, or a trigger that cannot see the references in the other company.
      expect(['42501', '23503']).toContain(state);
    });
  });

  it('a row cannot be moved to another company', async () => {
    await inOrg(a.orgId, async () => {
      expect(await stateOf(() => app.query(`UPDATE public.${table} SET ${key} = $1`, [b.orgId]))).toBe('42501');
    });
  });

  it('what is not granted is refused', async () => {
    await inOrg(a.orgId, async () => {
      expect(await stateOf(() => app.query(`TRUNCATE public.${table}`))).toBe('42501');
    });
    if (rights.app.delete !== true) {
      await inOrg(a.orgId, async () => expect(await stateOf(() => app.query(`DELETE FROM public.${table}`))).toBe('42501'));
    }
  });

  it('the account context alone shows nothing, except own memberships and companies', async () => {
    await inUser(a.owner.userId, async () => {
      expect(await keys(table, key)).toEqual(ownReadable.includes(table) ? [a.orgId] : []);
    });
  });
});

describe.each(accountTables)('account table $table', ({ table, key, rights }) => {
  it('each account sees its own rows and no other', async () => {
    await inUser(a.owner.userId, async () => expect(await keys(table, key)).toEqual([a.owner.userId]));
    await inUser(b.owner.userId, async () => expect(await keys(table, key)).toEqual([b.owner.userId]));
  });

  it('a company sees nothing of it, only the users rows of its members', async () => {
    await inOrg(a.orgId, async () => expect(await keys(table, key)).toEqual(memberReadable.includes(table) ? [a.owner.userId] : []));
  });

  it('a company together with an account sees only that account', async () => {
    await asContext(app, { 'app.org_id': a.orgId, 'app.user_id': b.owner.userId }, async () => {
      const expected = memberReadable.includes(table) ? [a.owner.userId, b.owner.userId].sort() : [b.owner.userId];
      expect((await keys(table, key)).sort()).toEqual(expected);
    });
  });

  it('a row cannot be written for another account', async () => {
    const { rows } = await inUser(b.owner.userId, () => app.query<{ row: object }>(`SELECT to_jsonb(t) AS row FROM public.${table} t LIMIT 1`));
    const columns = typeof rights.app.insert === 'object' ? rights.app.insert.join(', ') : null;
    const values = `SELECT ${columns ?? '*'} FROM jsonb_populate_record(NULL::public.${table}, $1)`;
    await inUser(a.owner.userId, async () => {
      const sql = `INSERT INTO public.${table} ${columns === null ? '' : `(${columns})`} ${values}`;
      expect(await stateOf(() => app.query(sql, [rows[0]?.row]))).toBe('42501');
    });
  });

  it('rows of another account cannot be changed', async () => {
    const column = rights.app.update?.[0];
    if (typeof rights.app.update !== 'object' || column === undefined) {
      await inUser(a.owner.userId, async () => expect(await stateOf(() => app.query(`UPDATE public.${table} SET ${key} = ${key}`))).toBe('42501'));
      return;
    }
    await inUser(a.owner.userId, async () => {
      expect((await app.query(`UPDATE public.${table} SET ${column} = ${column} WHERE ${key} = $1`, [b.owner.userId])).rowCount).toBe(0);
      expect((await app.query(`UPDATE public.${table} SET ${column} = ${column}`)).rowCount).toBeGreaterThan(0);
    });
  });
});

describe('users rows in a company', () => {
  it('a fellow member is visible, read only, without credentials', async () => {
    const guest = await createAccount(db);
    await db.tenant(a.orgId, { userId: guest.userId }, async ({ models, transaction }) => {
      await models.Membership.create(
        { orgId: a.orgId, userId: guest.userId, role: 'viewer', scopeKind: 'list', envScope: [a.envId] },
        { transaction },
      );
    });
    await inOrg(a.orgId, async () => {
      expect((await keys('users', 'id')).sort()).toEqual([a.owner.userId, guest.userId].sort());
      expect((await app.query('UPDATE public.users SET name = $1', ['x'])).rowCount).toBe(0);
      expect(await keys('user_credentials', 'user_id')).toEqual([]);
    });
    await inOrg(b.orgId, async () => expect(await keys('users', 'id')).toEqual([b.owner.userId]));
  });

  it('a company cannot make somebody a member: only the person in the context can become one', async () => {
    const stranger = await createAccount(db);
    const insert = `INSERT INTO public.memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'viewer', 'all', '{}')`;
    await inOrg(a.orgId, async () => expect(await stateOf(() => app.query(insert, [a.orgId, stranger.userId]))).toBe('42501'));
    await asContext(app, { 'app.org_id': a.orgId, 'app.user_id': a.owner.userId }, async () => {
      expect(await stateOf(() => app.query(insert, [a.orgId, stranger.userId]))).toBe('42501');
    });
    await asContext(app, { 'app.org_id': b.orgId, 'app.user_id': stranger.userId }, async () => {
      expect(await stateOf(() => app.query(insert, [a.orgId, stranger.userId]))).toBe('42501');
    });
  });

  it('own memberships of other companies are hidden while a company is set', async () => {
    const both = await createCompany(db, a.owner);
    await inUser(a.owner.userId, async () => expect((await keys('orgs', 'id')).sort()).toEqual([a.orgId, both.orgId].sort()));
    await asContext(app, { 'app.org_id': a.orgId, 'app.user_id': a.owner.userId }, async () => {
      expect(await keys('orgs', 'id')).toEqual([a.orgId]);
      expect(await keys('memberships', 'org_id')).toEqual([a.orgId]);
    });
  });
});

describe('lookups before sign-in', () => {
  const hashTables = ['sessions', 'refresh_tokens', 'password_reset_tokens', 'pairing_codes', 'invites', 'api_tokens', 'agents', 'checks'];

  async function visible(settings: Record<string, string>): Promise<Record<string, number>> {
    return asContext(app, settings, async () => {
      const out: Record<string, number> = {};
      for (const { table } of tables) {
        const { rows } = await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table}`);
        if (rows[0] !== undefined && rows[0].n > 0) out[table] = rows[0].n;
      }
      return out;
    });
  }

  it.each(hashTables)('a token hash shows exactly one row of %s and nothing else', async (table) => {
    const hashes: Record<string, Buffer> = {
      sessions: a.owner.sessionHash,
      refresh_tokens: a.owner.refreshHash,
      password_reset_tokens: a.owner.resetHash,
      pairing_codes: a.owner.pairingHash,
      invites: a.inviteHash,
      api_tokens: a.apiTokenHash,
      agents: a.agentHash,
      checks: a.heartbeatHash,
    };
    const hash = hashes[table]?.toString('hex') ?? '';
    expect(await visible({ 'app.lookup_hash': hash })).toEqual({ [table]: 1 });
    // A prefix and a changed hash show nothing.
    expect(await visible({ 'app.lookup_hash': hash.slice(0, 62) })).toEqual({});
    expect(await visible({ 'app.lookup_hash': `${hash.slice(0, 62)}${hash.endsWith('00') ? '01' : '00'}` })).toEqual({});
  });

  it('an email shows exactly one users row, whatever its case, and no pattern matches', async () => {
    expect(await visible({ 'app.lookup_email': a.owner.email })).toEqual({ users: 1 });
    expect(await visible({ 'app.lookup_email': a.owner.email.toUpperCase() })).toEqual({ users: 1 });
    expect(await visible({ 'app.lookup_email': '%' })).toEqual({});
    expect(await visible({ 'app.lookup_email': a.owner.email.slice(1) })).toEqual({});
  });

  it('an OAuth identity shows exactly one row', async () => {
    expect(await visible({ 'app.lookup_identity': `github:${a.owner.subject}` })).toEqual({ user_identities: 1 });
    expect(await visible({ 'app.lookup_identity': `google:${a.owner.subject}` })).toEqual({});
    expect(await visible({ 'app.lookup_identity': a.owner.subject })).toEqual({});
  });

  it('a lookup is read only', async () => {
    await asContext(app, { 'app.lookup_hash': a.agentHash.toString('hex') }, async () => {
      expect((await app.query('UPDATE public.agents SET name = $1', ['x'])).rowCount).toBe(0);
      expect((await app.query('DELETE FROM public.agents')).rowCount).toBe(0);
    });
    await asContext(app, { 'app.lookup_email': a.owner.email }, async () => {
      expect((await app.query('UPDATE public.users SET name = $1', ['x'])).rowCount).toBe(0);
    });
  });
});

describe('dozor_system', () => {
  it('sees all companies, but only the granted columns', async () => {
    await withClient('dozor_system', async (system) => {
      for (const { table, rights } of [...tables, ...unreadable]) {
        const granted = rights.system.select;
        expect(await stateOf(() => system.query(`SELECT * FROM public.${table} LIMIT 1`)), table).toBe(granted === 'all' ? null : '42501');
        if (Array.isArray(granted)) {
          expect(await stateOf(() => system.query(`SELECT ${granted.join(', ')} FROM public.${table} LIMIT 1`)), table).toBeNull();
        }
        if (rights.system.delete !== true) expect(await stateOf(() => system.query(`DELETE FROM public.${table}`)), table).toBe('42501');
        expect(await stateOf(() => system.query(`TRUNCATE public.${table}`)), table).toBe('42501');
      }
      const { rows } = await system.query<{ org_id: string }>('SELECT DISTINCT org_id FROM public.checks WHERE org_id = ANY ($1)', [[a.orgId, b.orgId]]);
      expect(rows).toHaveLength(2);
      expect(await stateOf(() => system.query('SELECT config FROM public.checks LIMIT 1'))).toBe('42501');
      expect(await stateOf(() => system.query('SELECT heartbeat_token_enc FROM public.checks LIMIT 1'))).toBe('42501');
      expect(await stateOf(() => system.query('UPDATE public.agents SET name = name'))).toBe('42501');
    });
  });
});

describe('tables the app cannot read (T-197)', () => {
  const contexts = (): Record<string, string>[] => [
    {},
    { 'app.org_id': a.orgId },
    { 'app.user_id': a.owner.userId },
    { 'app.org_id': a.orgId, 'app.user_id': a.owner.userId },
    // The setting of the operator scope means nothing to the app: its policies are for dozor_operator only.
    { 'app.operator_id': a.owner.userId },
    { 'app.lookup_hash': randomHash().toString('hex') },
  ];

  it.each(unreadable)('$table: no SELECT, UPDATE, DELETE or TRUNCATE in any context', async ({ table }) => {
    // One transaction per statement: a refused statement ends its transaction.
    const time = table === 'operator_audit_log' ? 'at' : 'created_at';
    for (const settings of contexts()) {
      for (const sql of [`SELECT 1 FROM public.${table}`, `UPDATE public.${table} SET ${time} = ${time}`, `DELETE FROM public.${table}`, `TRUNCATE public.${table}`]) {
        const state = await asContext(app, settings, () => stateOf(() => app.query(sql)));
        expect(state, `${table} ${JSON.stringify(settings)}: ${sql}`).toBe('42501');
      }
    }
  });

  it.each(operatorTables)('%s: the app cannot write it, also with an operator id', async (table) => {
    for (const settings of contexts()) {
      await asContext(app, settings, async () => {
        expect(await stateOf(() => app.query(`INSERT INTO public.${table} DEFAULT VALUES`)), JSON.stringify(settings)).toBe('42501');
      });
    }
  });

  it('org_signups: a company appends only its own address', async () => {
    const insert = 'INSERT INTO public.org_signups (org_id, ip) VALUES ($1, $2::inet)';
    // Company b has its row from the fixture: a second one is a duplicate, the policy let it through.
    await inOrg(b.orgId, async () => expect(await stateOf(() => app.query(insert, [b.orgId, '192.0.2.1']))).toBe('23505'));
    await inOrg(a.orgId, async () => expect(await stateOf(() => app.query(insert, [b.orgId, '192.0.2.1']))).toBe('42501'));
    await inUser(a.owner.userId, async () => expect(await stateOf(() => app.query(insert, [a.orgId, '192.0.2.1']))).toBe('42501'));
    await asContext(app, {}, async () => expect(await stateOf(() => app.query(insert, [a.orgId, '192.0.2.1']))).toBe('42501'));
    // Only the two granted columns: not the time.
    await inOrg(a.orgId, async () => {
      const sql = `INSERT INTO public.org_signups (org_id, ip, created_at) VALUES ($1, '192.0.2.1', now() - interval '1 year')`;
      expect(await stateOf(() => app.query(sql, [a.orgId]))).toBe('42501');
    });
  });
});

describe('dozor_operator (T-197)', () => {
  const companyTables = (): typeof tables => tables.filter((t) => !operatorTables.includes(t.table));

  it('has no right on any table of a company or an account, in any context', async () => {
    await withClient('dozor_operator', async (operator) => {
      for (const settings of [{}, { 'app.operator_id': a.owner.userId }, { 'app.org_id': a.orgId, 'app.user_id': a.owner.userId }]) {
        // One transaction per statement: a refused statement ends its transaction.
        const refused = (sql: string): Promise<string | null> => asContext(operator, settings, () => stateOf(() => operator.query(sql)));
        for (const { table } of [...companyTables(), ...unreadable.filter((t) => !operatorTables.includes(t.table))]) {
          for (const sql of [`SELECT 1 FROM public.${table} LIMIT 1`, `DELETE FROM public.${table}`, `TRUNCATE public.${table}`, `INSERT INTO public.${table} DEFAULT VALUES`]) {
            expect(await refused(sql), `${table}: ${sql}`).toBe('42501');
          }
        }
        for (const table of Object.keys(ACCESS.withoutRls)) expect(await refused(`SELECT 1 FROM public."${table}"`), table).toBe('42501');
      }
    });
  });

  it('the operator tables: no DELETE, no TRUNCATE, nothing without its scope', async () => {
    await withClient('dozor_operator', async (operator) => {
      for (const table of operatorTables) {
        expect(await stateOf(() => operator.query(`DELETE FROM public.${table}`)), table).toBe('42501');
        expect(await stateOf(() => operator.query(`TRUNCATE public.${table}`)), table).toBe('42501');
      }
      // One row in each, made in the scope of an operator and rolled back with the rest: what follows sees a table that is not empty.
      const operatorId = '0190c000-0000-7000-8000-0000000000aa';
      for (const table of operatorTables) {
        await asContext(operator, { 'app.operator_id': operatorId }, async () => {
          await operator.query(`INSERT INTO public.operators (id, name, credential_hash) VALUES ($1, 'rls', $2)`, [operatorId, randomHash()]);
          await operator.query(`INSERT INTO public.operator_audit_log (id, operator_id, action, object_type) VALUES (gen_random_uuid(), $1, 'x', 'y')`, [operatorId]);
          await operator.query(`INSERT INTO public.abuse_flags (org_id, flag) VALUES ($1, 'port_scan')`, [a.orgId]);
          expect((await operator.query(`SELECT 1 FROM public.${table}`)).rowCount, table).toBeGreaterThan(0);
          for (const settings of [{}, { 'app.org_id': a.orgId, 'app.user_id': a.owner.userId }, { 'app.lookup_hash': randomHash().toString('hex') }]) {
            const all: Record<string, string> = { 'app.operator_id': '', 'app.org_id': '', 'app.user_id': '', 'app.lookup_hash': '', ...settings };
            for (const [name, value] of Object.entries(all)) await operator.query('SELECT set_config($1, $2, true)', [name, value]);
            expect((await operator.query(`SELECT 1 FROM public.${table}`)).rowCount, `${table} ${JSON.stringify(settings)}`).toBe(0);
          }
          await operator.query(`SELECT set_config('app.operator_id', 'x', true)`);
          expect(await stateOf(() => operator.query(`SELECT 1 FROM public.${table}`)), table).toBe('22P02');
        });
      }
    });
  });
});

describe('the audit logs', () => {
  it('are append only, with the time of the database', async () => {
    await inOrg(a.orgId, async () => {
      expect(await stateOf(() => app.query('UPDATE public.audit_log SET action = action'))).toBe('42501');
    });
    await inOrg(a.orgId, async () => expect(await stateOf(() => app.query('DELETE FROM public.audit_log'))).toBe('42501'));
    await inOrg(a.orgId, async () => {
      const sql = `INSERT INTO public.audit_log (org_id, id, actor_type, action, object_type, source, at)
        VALUES ($1, gen_random_uuid(), 'system', 'x', 'y', 'api', now() - interval '1 year')`;
      expect(await stateOf(() => app.query(sql, [a.orgId]))).toBe('42501');
    });
    await inUser(a.owner.userId, async () => expect(await stateOf(() => app.query('DELETE FROM public.account_audit_log'))).toBe('42501'));
  });

  it('a row without a company does not exist', async () => {
    const sql = `INSERT INTO public.audit_log (org_id, id, actor_type, action, object_type, source)
      VALUES (NULL, gen_random_uuid(), 'system', 'x', 'y', 'api')`;
    await inOrg(a.orgId, async () => expect(['42501', '23502']).toContain(await stateOf(() => app.query(sql))));
    await asContext(app, {}, async () => expect(['42501', '23502']).toContain(await stateOf(() => app.query(sql))));
  });
});

describe('uniqueness does not reveal other companies', () => {
  it('the same ids, names, keys and domains may exist in two companies', async () => {
    const person: Account = await createAccount(db);
    const twin = { orgId: '0190b000-0000-7000-8000-00000000000a' };
    await asContext(app, { 'app.org_id': twin.orgId, 'app.user_id': person.userId }, async () => {
      await app.query(`INSERT INTO orgs (id, name, slug, region, timezone) VALUES ($1, 'T', 'twin-${Date.now()}', 'eu', 'UTC')`, [twin.orgId]);
      await app.query(`INSERT INTO environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, 'Production', 'production', true)`, [twin.orgId, a.envId]);
      await app.query(`INSERT INTO services (org_id, id, name, type) VALUES ($1, $2, 'gateway', 'http')`, [twin.orgId, a.serviceId]);
      await app.query(`INSERT INTO service_envs (org_id, service_id, env_id) VALUES ($1, $2, $3)`, [twin.orgId, a.serviceId, a.envId]);
      await app.query(`INSERT INTO secrets (org_id, id, name, type) VALUES ($1, $2, 'db-password', 'password')`, [twin.orgId, a.secretId]);
      await app.query(
        `INSERT INTO domain_verifications (org_id, id, domain, method, challenge) VALUES ($1, gen_random_uuid(), 'example.com', 'dns', 'dozor-verify-0123456789')`,
        [twin.orgId],
      );
      // Everything above is in the own company, company A is untouched and invisible.
      expect(await keys('services', 'org_id')).toEqual([twin.orgId]);
    });
  });

  it('every unique index of a tenant table starts with org_id, except the random token hashes and the public slug', async () => {
    const { rows } = await app.query<{ name: string; def: string }>(
      `SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid WHERE i.indisunique AND t.relname = ANY ($1)`,
      [tenantTables.map((t) => t.table)],
    );
    const global = rows.filter((row) => !/\(org_id[,)]/.test(row.def)).map((row) => row.name);
    const declared = Object.keys(ACCESS.globalUnique ?? {});
    expect(global.sort()).toEqual(declared.sort());
  });

  it('every foreign key between tenant tables is composite with org_id, and every ON DELETE is explicit', async () => {
    const { rows } = await app.query<{ name: string; def: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`,
    );
    expect(rows.length).toBeGreaterThan(30);
    for (const { name, def } of rows) {
      expect(def, name).toMatch(/ON DELETE (CASCADE|RESTRICT|SET NULL \(\w+\))/);
      const target = /REFERENCES (?:public\.)?(\w+)\(/.exec(def)?.[1] ?? '';
      // The operator registry belongs to no company and no account (T-197): its references are single columns.
      if (target === 'orgs' || target === 'users' || target === 'operators') continue;
      // Any number of columns, the first is the company or the account on both sides, the same one.
      const sides = /^FOREIGN KEY \((\w+), [\w, ]+\) REFERENCES (?:public\.)?\w+\((\w+), [\w, ]+\)/.exec(def);
      expect(['org_id', 'user_id'], name).toContain(sides?.[1]);
      // memberships is keyed by org_id and user_id, a reference to it starts with org_id like every other.
      expect(sides?.[2], name).toBe(sides?.[1]);
    }
  });
});

describe('tables without RLS', () => {
  it.each(Object.keys(ACCESS.withoutRls))('%s: the app has no right on it', async (table) => {
    for (const sql of [`SELECT 1 FROM public."${table}"`, `DELETE FROM public."${table}"`, `INSERT INTO public."${table}" DEFAULT VALUES`]) {
      expect(await asContext(app, { 'app.org_id': a.orgId }, () => stateOf(() => app.query(sql)))).toBe('42501');
    }
  });
});

describe.each(Object.entries(ACCESS.views ?? {}).map(([view, rights]) => ({ view, key: rights.key ?? 'org_id', readable: rights.app.select !== undefined })))('view $view', ({ view, key, readable }) => {
  it('shows each company its own rows, nothing without a context, and an error for a malformed one', async () => {
    const seen = async (): Promise<string[]> => (await app.query<{ k: string }>(`SELECT DISTINCT ${key} AS k FROM public.${view}`)).rows.map((row) => row.k);
    if (!readable) {
      expect(await stateOf(seen)).toBe('42501');
      return;
    }
    expect(await seen()).toEqual([]);
    await inOrg(a.orgId, async () => expect(await seen()).toEqual([a.orgId]));
    await inOrg(b.orgId, async () => expect(await seen()).toEqual([b.orgId]));
    await inUser(a.owner.userId, async () => expect(await seen()).toEqual([]));
    await asContext(app, { 'app.org_id': 'x' }, async () => expect(await stateOf(seen)).toBe('22P02'));
  });
});

describe('Idempotency-Key', () => {
  it('belongs to a company and an actor, or to an account: the same key elsewhere is another key', async () => {
    const key = randomHash();
    const put = (c: Company, actorId: string): Promise<string | null> =>
      inOrg(c.orgId, () =>
        stateOf(() =>
          app.query(
            `INSERT INTO idempotency_keys (org_id, actor_type, actor_id, key_hash, endpoint, request_hash, expires_at) VALUES ($1, 'user', $2, $3, 'x', $3, now())`,
            [c.orgId, actorId, key],
          ),
        ),
      );
    await db.tenant(a.orgId, ({ models, transaction }) =>
      models.IdempotencyKey.create(
        { orgId: a.orgId, actorType: 'user', actorId: a.owner.userId, keyHash: key, endpoint: 'x', requestHash: key, expiresAt: new Date() },
        { transaction },
      ),
    );
    expect(await put(a, a.owner.userId)).toBe('23505');
    expect(await put(a, b.owner.userId)).toBeNull();
    expect(await put(b, a.owner.userId)).toBeNull();
  });

  it('an answer exists only for a finished call, a finished call may have none (Q-54)', async () => {
    const set = (sql: string): Promise<string | null> => inOrg(a.orgId, () => stateOf(() => app.query(`UPDATE idempotency_keys SET ${sql}`)));
    expect(await set(`response_status = 201, completed_at = now()`)).toBeNull();
    expect(await set(`response_status = 201, completed_at = now(), response_body = '{"id": 1}'`)).toBeNull();
    expect(await set(`response_status = 201`)).toBe('23514');
    expect(await set(`completed_at = now()`)).toBe('23514');
    expect(await set(`response_body = '{}'`)).toBe('23514');
    expect(await set(`response_status = 99, completed_at = now()`)).toBe('23514');
    expect(await set(`key_hash = key_hash`)).toBe('42501');
    expect(await set(`response_status = 200, completed_at = now(), response_body = to_jsonb(repeat('x', 1048577))`)).toBe('23514');
    expect(await inOrg(a.orgId, () => stateOf(() => app.query('DELETE FROM idempotency_keys')))).toBeNull();
  });
});
