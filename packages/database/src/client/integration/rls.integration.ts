// Isolation of every table, with a plain driver connection: the product client takes no part, only Postgres.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AreaAccess } from '../catalog.ts';
import { type Account, type App, appDatabase, asContext, type Company, connect, createAccount, createCompany, declaredAccess, stateOf, withClient } from './support.ts';
import { access } from '../../models/core/access.ts';

const ORG_KEY = (table: string): string => (table === 'orgs' ? 'id' : 'org_id');
const tables = Object.entries(access.tables).map(([table, rights]) => {
  const policies = Object.values(rights.policies);
  const tenant = policies.some((p) => p.settings[0] === 'app.org_id') && table !== 'users';
  return { table, rights, tenant, key: tenant ? ORG_KEY(table) : table === 'users' ? 'id' : 'user_id' };
});
const tenantTables = tables.filter((t) => t.tenant);
const accountTables = tables.filter((t) => !t.tenant);

let db: App;
let app: pg.Client;
let a: Company;
let b: Company;
let area: AreaAccess;

beforeAll(async () => {
  db = appDatabase();
  a = await createCompany(db);
  b = await createCompany(db);
  app = await connect('dozor_app');
  area = await declaredAccess();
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
    expect(tables.map((t) => t.table).sort()).toEqual(Object.keys(access.tables).sort());
    expect(Object.keys(area.tables)).toEqual(expect.arrayContaining(Object.keys(access.tables)));
    expect(tenantTables.length).toBe(15);
    expect(accountTables.length).toBe(10);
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
      const state = await stateOf(async () => expect(await keys(table, key)).toEqual([]));
      expect([null, '22023']).toContain(state);
    });
  });

  it.each(tables)('$table: the owner under FORCE sees nothing, also with a context', async ({ table }) => {
    await withClient('dozor_owner', async (owner) => {
      for (const settings of [{}, { 'app.org_id': a.orgId, 'app.user_id': a.owner.userId }]) {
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
      expect(await keys(table, key)).toEqual(['orgs', 'memberships'].includes(table) ? [a.orgId] : []);
    });
  });
});

describe.each(accountTables)('account table $table', ({ table, key, rights }) => {
  it('each account sees its own rows and no other', async () => {
    await inUser(a.owner.userId, async () => expect(await keys(table, key)).toEqual([a.owner.userId]));
    await inUser(b.owner.userId, async () => expect(await keys(table, key)).toEqual([b.owner.userId]));
  });

  it('a company sees nothing of it, only the users rows of its members', async () => {
    await inOrg(a.orgId, async () => expect(await keys(table, key)).toEqual(table === 'users' ? [a.owner.userId] : []));
  });

  it('a company together with an account sees only that account', async () => {
    await asContext(app, { 'app.org_id': a.orgId, 'app.user_id': b.owner.userId }, async () => {
      const expected = table === 'users' ? [a.owner.userId, b.owner.userId].sort() : [b.owner.userId];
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
      for (const { table, rights } of tables) {
        const granted = rights.system.select;
        expect(await stateOf(() => system.query(`SELECT * FROM public.${table} LIMIT 1`)), table).toBe(granted === 'all' ? null : '42501');
        if (Array.isArray(granted)) {
          expect(await stateOf(() => system.query(`SELECT ${granted.join(', ')} FROM public.${table} LIMIT 1`)), table).toBeNull();
        }
        expect(await stateOf(() => system.query(`DELETE FROM public.${table}`)), table).toBe('42501');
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
    expect(global.sort()).toEqual([
      'agents_token_hash_key',
      'api_tokens_token_hash_key',
      'checks_heartbeat_token_hash_key',
      'invites_token_hash_key',
      'orgs_pkey',
      'orgs_slug_key',
    ]);
  });

  it('every foreign key between tenant tables is composite with org_id, and every ON DELETE is explicit', async () => {
    const { rows } = await app.query<{ name: string; def: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`,
    );
    expect(rows.length).toBeGreaterThan(30);
    for (const { name, def } of rows) {
      expect(def, name).toMatch(/ON DELETE (CASCADE|RESTRICT|SET NULL \(\w+\))/);
      const target = /REFERENCES (?:public\.)?(\w+)\(/.exec(def)?.[1] ?? '';
      if (target === 'orgs' || target === 'users') continue;
      expect(def, name).toMatch(/^FOREIGN KEY \((org_id|user_id), \w+\) REFERENCES (?:public\.)?\w+\((org_id|user_id), \w+\)/);
    }
  });
});
