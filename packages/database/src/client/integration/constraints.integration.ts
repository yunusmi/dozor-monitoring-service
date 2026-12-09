// Rules the database keeps by itself: references inside arrays, stored scopes, addresses of agent checks, envelopes, heartbeat tokens,
// sign-in lookups, the flows that need a company and an account, locks.
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  findAgentByHash,
  findApiTokenByHash,
  findHeartbeatCheckByHash,
  findInviteByHash,
  findPairingCodeByHash,
  findPasswordResetByHash,
  findRefreshTokenByHash,
  findSessionByTokenHash,
  findUserIdByEmail,
  findUserIdByIdentity,
  fromEnvScope,
  intersectEnvScope,
  loadMember,
  loadServiceEnvIds,
  StoredAccessError,
  toEnvScope,
} from '../../models/core/index.ts';
import { DbError, uuidv7 } from '../index.ts';
import { type App, appDatabase, asContext, type Company, connect, createAccount, createCompany, envelope, failure, inAnHour, randomHash, raw, stateOf } from './support.ts';

let db: App;
let app: pg.Client;
let a: Company;
let b: Company;

beforeAll(async () => {
  db = appDatabase();
  app = await connect('dozor_app');
});
beforeEach(async () => {
  a = await createCompany(db);
  b = await createCompany(db);
});
afterAll(async () => {
  await app.end();
  await db.close();
});

/** SQLSTATE and constraint of one statement in company A, rolled back. */
async function tried(sql: string, values: unknown[] = []): Promise<string> {
  return asContext(app, { 'app.org_id': a.orgId }, async () => {
    try {
      await app.query(sql, values);
      return 'ok';
    } catch (error) {
      const read = (key: string): string => String(Reflect.get(error as object, key) ?? '');
      return `${read('code')} ${read('constraint')}`.trim();
    }
  });
}
const value = <T>(setting: string, v: string, sql: string): Promise<T[]> =>
  asContext(app, { [setting]: v }, async () => (await app.query<{ v: T }>(sql)).rows.map((row) => row.v));

describe('environment lists', () => {
  const cases: [string, (ids: string[]) => Promise<string>, string][] = [
    ['memberships.env_scope', (ids) => tried(`UPDATE memberships SET role = 'admin', scope_kind = 'list', env_scope = $1`, [ids]), 'memberships_env_refs'],
    [
      'invites.env_scope',
      (ids) =>
        tried(
          `INSERT INTO invites (org_id, id, email, role, scope_kind, env_scope, token_hash, expires_at) VALUES ($1, gen_random_uuid(), 'a@b.c', 'viewer', 'list', $2, $3, now())`,
          [a.orgId, ids, randomHash()],
        ),
      'invites_env_refs',
    ],
    [
      'api_tokens.env_scope',
      (ids) =>
        tried(
          `INSERT INTO api_tokens (org_id, id, name, token_hash, mask, scopes, scope_kind, env_scope) VALUES ($1, gen_random_uuid(), 'x', $2, 'm', '{deploys:write}', 'list', $3)`,
          [a.orgId, randomHash(), ids],
        ),
      'api_tokens_env_refs',
    ],
    ['agents.env_ids', (ids) => tried('UPDATE agents SET env_ids = $1', [ids]), 'agents_env_refs'],
    ['checks.env_ids', (ids) => tried('UPDATE checks SET env_ids = $1 WHERE id = $2', [ids, a.checkId]), 'checks_env_refs'],
  ];
  it.each(cases)('%s: only environments of the own company, each once', async (_name, write, constraint) => {
    expect(await write([a.envId])).toBe('ok');
    expect(await write([a.envId, a.otherEnvId])).toBe('ok');
    expect(await write([b.envId])).toBe(`23503 ${constraint}`);
    expect(await write([a.envId, b.envId])).toBe(`23503 ${constraint}`);
    expect(await write([uuidv7()])).toBe(`23503 ${constraint}`);
    expect(await write([a.envId, a.envId])).toBe(`23503 ${constraint}`);
  });

  it('a NULL element, two dimensions and too many elements are refused', async () => {
    expect(await tried(`UPDATE memberships SET role = 'admin', scope_kind = 'list', env_scope = ARRAY[$1, NULL]::uuid[]`, [a.envId])).toMatch(/^23(503|514)/);
    expect(await tried(`UPDATE memberships SET role = 'admin', scope_kind = 'list', env_scope = ARRAY[ARRAY[$1], ARRAY[$2]]::uuid[]`, [a.envId, a.otherEnvId])).toMatch(
      /^(?:0A000|23514)/,
    );
    expect(await tried(`UPDATE memberships SET teams = array_fill('x'::text, ARRAY[21])`)).toBe('23514 memberships_teams_check');
    expect(await tried(`UPDATE memberships SET teams = ARRAY[NULL]::text[]`)).toBe('23514 memberships_teams_check');
  });

  it('an environment cannot be deleted while a scope that names it is being written', async () => {
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.org_id', $1, true)`, [a.orgId]);
    await app.query(`UPDATE memberships SET role = 'admin', scope_kind = 'list', env_scope = $1`, [[a.otherEnvId]]);
    const other = await connect('dozor_app');
    try {
      await other.query('BEGIN');
      await other.query(`SELECT set_config('app.org_id', $1, true), set_config('lock_timeout', '300', true)`, [a.orgId]);
      expect(await stateOf(() => other.query('DELETE FROM environments WHERE id = $1', [a.otherEnvId]))).toBe('55P03');
    } finally {
      await other.query('ROLLBACK');
      await other.end();
      await app.query('ROLLBACK');
    }
  });
});

describe('stored scope: NULL never means everything', () => {
  const tables = ['memberships', 'invites', 'api_tokens'];

  it.each(tables)('%s: both columns are NOT NULL and tied together', async (table) => {
    const update = (set: string): Promise<string> =>
      table === 'memberships'
        ? tried(`UPDATE memberships SET role = 'admin', ${set}`)
        : asContext(app, {}, async () => {
            // scope_kind of invites and tokens cannot be changed at all; env_scope only by the janitor (0003-95, T-177), never to NULL.
            await app.query(`SELECT set_config('app.org_id', $1, true)`, [a.orgId]);
            return (await stateOf(() => app.query(`UPDATE ${table} SET ${set}`))) ?? 'ok';
          });
    if (table === 'memberships') {
      expect(await update('env_scope = NULL')).toBe('23502');
      expect(await update('scope_kind = NULL')).toBe('23502');
      expect(await update(`scope_kind = 'none'`)).toBe('23514 memberships_scope_kind_check');
      expect(await update(`scope_kind = 'all', env_scope = ARRAY['${a.envId}']::uuid[]`)).toBe('23514 memberships_scope_check');
      expect(await update(`scope_kind = 'list', env_scope = '{}'`)).toBe('ok');
      expect(await update(`scope_kind = 'all', env_scope = '{}'`)).toBe('ok');
    } else {
      expect(await update('env_scope = NULL')).toBe('23502');
      expect(await update(`scope_kind = 'all'`)).toBe('42501');
    }
    const columns = await value<string>(
      'app.org_id',
      a.orgId,
      `SELECT column_name || ' ' || is_nullable || ' ' || coalesce(column_default, '-') AS v FROM information_schema.columns
        WHERE table_name = '${table}' AND column_name IN ('scope_kind', 'env_scope') ORDER BY 1`,
    );
    expect(columns).toEqual(['env_scope NO -', 'scope_kind NO -']);
  });

  it('an owner is never limited', async () => {
    expect(await tried(`UPDATE memberships SET scope_kind = 'list', env_scope = '{}'`)).toBe('23514 memberships_owner_unlimited_check');
  });

  it('what SQL makes of a missing row is refused by the loader, not read as "everything"', async () => {
    const { rows } = await asContext(app, { 'app.org_id': a.orgId }, () =>
      app.query<{ scopeKind: unknown; envScope: unknown }>(
        `SELECT m.scope_kind AS "scopeKind", m.env_scope AS "envScope" FROM environments e LEFT JOIN memberships m ON m.user_id = e.id LIMIT 1`,
      ),
    );
    expect(rows[0]).toEqual({ scopeKind: null, envScope: null });
    expect(() => toEnvScope(rows[0] ?? { scopeKind: 'all', envScope: [] })).toThrow(StoredAccessError);
    const aggregated = await asContext(app, { 'app.org_id': a.orgId }, () =>
      app.query<{ envScope: unknown }>(`SELECT array_agg(env_id) AS "envScope" FROM service_envs WHERE false`),
    );
    expect(() => toEnvScope({ scopeKind: 'list', envScope: aggregated.rows[0]?.envScope })).toThrow(StoredAccessError);
  });

  it('loaders give exactly what was stored', async () => {
    const member = await createAccount(db);
    for (const scope of [null, [], [a.envId], [a.envId, a.otherEnvId]]) {
      await db.tenant(a.orgId, { userId: member.userId }, async ({ models, transaction }) => {
        await models.Membership.destroy({ where: { userId: member.userId }, transaction });
        await models.Membership.create({ orgId: a.orgId, userId: member.userId, role: 'engineer', ...fromEnvScope(scope) }, { transaction });
      });
      for (const lock of ['none', 'share', 'update'] as const) {
        const loaded = await db.tenant(a.orgId, (s) => loadMember(s, member.userId, lock));
        expect(loaded).toEqual({ userId: member.userId, role: 'engineer', envScope: scope, teams: [] });
      }
    }
    expect(await db.tenant(b.orgId, (s) => loadMember(s, member.userId, 'none'))).toBeNull();
  });

  it('service environments are always a list, disabled ones included', async () => {
    expect(await db.tenant(a.orgId, (s) => loadServiceEnvIds(s, a.serviceId, 'share'))).toEqual([a.envId, a.otherEnvId].sort());
    expect(await db.tenant(a.orgId, (s) => loadServiceEnvIds(s, a.otherServiceId, 'none'))).toEqual([]);
    expect(await db.tenant(a.orgId, (s) => loadServiceEnvIds(s, uuidv7(), 'none'))).toEqual([]);
    expect(await db.tenant(b.orgId, (s) => loadServiceEnvIds(s, a.serviceId, 'none'))).toEqual([]);
  });

  it('a right that was read with a lock cannot be taken away before the write commits', async () => {
    const order: string[] = [];
    let demoted: Promise<unknown> = Promise.resolve();
    await db.tenant(a.orgId, async (scope) => {
      expect((await loadMember(scope, a.owner.userId, 'share'))?.role).toBe('owner');
      demoted = db
        .tenant(a.orgId, ({ models, transaction }) =>
          models.Membership.update({ role: 'viewer' }, { where: { userId: a.owner.userId }, transaction }),
        )
        .then(() => order.push('demoted'));
      await raw(scope, 'SELECT pg_sleep(0.3)');
      order.push('written');
    });
    await demoted;
    expect(order).toEqual(['written', 'demoted']);
  });
});

describe('checks', () => {
  const runFrom = (list: string[]): Promise<string> => tried('UPDATE checks SET run_from = $1 WHERE id = $2', [list, a.checkId]);

  it('run_from names cloud locations and agents of the own company, each once', async () => {
    expect(await runFrom(['fra'])).toBe('ok');
    expect(await runFrom(['fra', 'hel', 'msk', `agent:${a.agentId}`])).toBe('ok');
    expect(await runFrom([`agent:${b.agentId}`])).toBe('23503 checks_agent_refs');
    expect(await runFrom([`agent:${uuidv7()}`])).toBe('23503 checks_agent_refs');
    for (const bad of ['lon', 'FRA', '', 'agent:', 'agent:x', `agent:${a.agentId.toUpperCase()}`, ` agent:${a.agentId}`, `agent:${a.agentId}\n`]) {
      expect(await runFrom([bad]), bad).toBe('23503 checks_location_refs');
    }
    expect(await runFrom(['fra', 'fra'])).toBe('23503 checks_location_refs');
    expect(await runFrom([])).toBe('23514 checks_locations_check');
  });

  it('env_ids are environments of the service, not only of the company, and never an empty list', async () => {
    const set = (ids: string[] | null): Promise<string> => tried('UPDATE checks SET env_ids = $1 WHERE id = $2', [ids, a.checkId]);
    expect(await set(null)).toBe('ok');
    expect(await set([])).toBe('23514 checks_env_ids_check');
    expect(
      await asContext(app, { 'app.org_id': a.orgId }, async () => {
        await app.query('DELETE FROM service_envs WHERE env_id = $1', [a.otherEnvId]);
        return stateOf(() => app.query('UPDATE checks SET env_ids = $1 WHERE id = $2', [[a.otherEnvId], a.checkId]));
      }),
    ).toBe('23503');
  });

  it('env_ids of another service of the same company are refused', async () => {
    const third = uuidv7();
    await db.tenant(a.orgId, async ({ models, transaction }) => {
      await models.Environment.create({ orgId: a.orgId, id: third, name: 'Third', key: 'third', oncallEnabled: false }, { transaction });
      await models.ServiceEnv.create({ orgId: a.orgId, serviceId: a.otherServiceId, envId: third, baseUrl: null }, { transaction });
    });
    expect(await tried('UPDATE checks SET env_ids = $1 WHERE id = $2', [[third], a.checkId])).toBe('23503 checks_env_refs');
    expect(await tried('UPDATE checks SET env_ids = $1 WHERE id = $2', [[a.envId, third], a.checkId])).toBe('23503 checks_env_refs');
    expect(await tried('UPDATE checks SET env_ids = $1, service_id = $3 WHERE id = $2', [[third], a.checkId, a.otherServiceId])).toBe('ok');
  });

  it('a check cannot move to a service of another company', async () => {
    expect(await tried('UPDATE checks SET service_id = $1 WHERE id = $2', [b.serviceId, a.checkId])).toMatch(/^23503/);
  });

  it('the bounds of the numbers hold exactly', async () => {
    const set = (sql: string): Promise<string> => tried(`UPDATE checks SET ${sql} WHERE id = $1`, [a.checkId]);
    for (const ok of ['interval_s = 30', 'interval_s = 86400', 'timeout_ms = 1', 'timeout_ms = 600000', 'flap_n = 20, flap_m = 20', 'min_locations = 10']) {
      expect(await set(ok), ok).toBe('ok');
    }
    for (const bad of ['interval_s = 29', 'interval_s = 86401', 'timeout_ms = 0', 'timeout_ms = 600001', 'flap_n = 4', 'flap_n = 0', 'flap_m = 21', 'min_locations = 0', 'min_locations = 11']) {
      expect(await set(bad), bad).toMatch(/^23514/);
    }
  });

  it('the largest config the contract allows fits', async () => {
    // 50 headers of 4096 letters outside ASCII: 400 KB, more than 256 KiB.
    const headers = Array.from({ length: 50 }, (_, i) => ({ k: `X-${i}`, v: 'ж'.repeat(4096) }));
    expect(await tried('UPDATE checks SET config = $1 WHERE id = $2', [JSON.stringify({ headers }), a.checkId])).toBe('ok');
  });

  it('kind, org_id and id never change', async () => {
    for (const column of ['kind', 'org_id', 'id', 'created_at']) expect(await tried(`UPDATE checks SET ${column} = ${column}`)).toBe('42501');
  });
});

describe('heartbeat tokens (Q-42)', () => {
  const insert = (kind: string, tokenHash: Buffer | null, tokenEnc: Buffer | null, config = '{}'): Promise<string> =>
    tried(
      `INSERT INTO checks (org_id, id, service_id, kind, config, run_from, heartbeat_token_hash, heartbeat_token_enc)
       VALUES ($1, gen_random_uuid(), $2, $3, $4, $5, $6, $7)`,
      [a.orgId, a.serviceId, kind, config, kind === 'heartbeat' ? [] : ['fra'], tokenHash, tokenEnc],
    );

  it('a heartbeat check has the hash and the envelope, no other check has any', async () => {
    expect(await insert('heartbeat', randomHash(), envelope())).toBe('ok');
    expect(await insert('heartbeat', null, envelope())).toMatch(/^23514 checks_heartbeat_token_check/);
    expect(await insert('heartbeat', randomHash(), null)).toMatch(/^23514 checks_heartbeat_token_check/);
    expect(await insert('http', randomHash(), envelope())).toMatch(/^23514 checks_heartbeat_token_check/);
    expect(await insert('http', null, null)).toBe('ok');
  });

  it('the token is never in config and never plain', async () => {
    expect(await insert('heartbeat', randomHash(), envelope(), '{"token": "dz_hb_x"}')).toBe('23514 checks_config_check');
    expect(await insert('http', null, null, '{"token": null}')).toBe('23514 checks_config_check');
    expect(await insert('heartbeat', Buffer.from('dz_hb_plain'), envelope())).toBe('23514 checks_heartbeat_token_hash_check');
    expect(await insert('heartbeat', randomHash(), Buffer.from(`dz_hb_${'x'.repeat(49)}`))).toBe('23514 checks_heartbeat_token_enc_check');
    expect(await insert('http', null, null, '[]')).toBe('23514 checks_config_check');
    expect(await insert('http', null, null, JSON.stringify({ x: 'x'.repeat(1_048_576) }))).toBe('23514 checks_config_check');
  });

  it('the ping finds its check and its company by the hash', async () => {
    expect(await findHeartbeatCheckByHash(db, a.heartbeatHash)).toEqual({ checkId: a.heartbeatId, orgId: a.orgId });
    expect(await findHeartbeatCheckByHash(db, randomHash())).toBeNull();
  });
});

describe('secrets only as envelopes', () => {
  it('a frame that is not an envelope is refused', async () => {
    const good = envelope();
    const set = (bytes: Buffer): Promise<string> => tried('UPDATE secret_values SET value_enc = $1', [bytes]);
    const patched = (index: number, byte: number): Buffer => {
      const copy = Buffer.from(good);
      copy[index] = byte;
      return copy;
    };
    expect(await set(good)).toBe('ok');
    const bad = [Buffer.alloc(0), Buffer.from('password'), Buffer.from('x'.repeat(200)), patched(0, 0), patched(0, 2), patched(1, 0), patched(1, 33), patched(1, 32)];
    for (const bytes of bad) expect(await set(bytes)).toBe('23514 secret_values_value_check');
    expect(await set(Buffer.concat([Buffer.from([1, 32]), Buffer.alloc(32 + 12 + 65_536 + 16)]))).toBe('ok');
    expect(await set(Buffer.concat([Buffer.from([1, 32]), Buffer.alloc(32 + 12 + 65_536 + 17)]))).toBe('23514 secret_values_value_check');
    expect(await set(Buffer.concat([Buffer.from([1, 1]), Buffer.alloc(29)]))).toBe('ok');
    expect(await set(Buffer.concat([Buffer.from([1, 1]), Buffer.alloc(28)]))).toBe('23514 secret_values_value_check');
  });

  it('one value per environment and one common value', async () => {
    const add = (envId: string | null): Promise<string> =>
      tried('INSERT INTO secret_values (org_id, id, secret_id, env_id, value_enc) VALUES ($1, gen_random_uuid(), $2, $3, $4)', [a.orgId, a.secretId, envId, envelope()]);
    expect(await add(a.envId)).toBe('ok');
    expect(await add(null)).toBe('23505 secret_values_secret_env_key');
    expect(await add(b.envId)).toBe('23503 secret_values_env_fkey');
    const foreign = `INSERT INTO secret_values (org_id, id, secret_id, value_enc) VALUES ($1, gen_random_uuid(), $2, $3)`;
    expect(await tried(foreign, [a.orgId, b.secretId, envelope()])).toBe('23503 secret_values_secret_fkey');
  });

  it('used_by names checks of the own company', async () => {
    const set = (ids: string[]): Promise<string> => tried('UPDATE secrets SET used_by = $1', [ids]);
    expect(await set([a.checkId, a.heartbeatId])).toBe('ok');
    expect(await set([])).toBe('ok');
    expect(await set([b.checkId])).toBe('23503 secrets_used_by_refs');
    expect(await set([a.checkId, a.checkId])).toBe('23503 secrets_used_by_refs');
  });

  it('passwords, codes, TOTP and backup codes have only their stored form', async () => {
    const asUser = (sql: string, values: unknown[]): Promise<string | null> =>
      asContext(app, { 'app.user_id': a.owner.userId }, () => stateOf(() => app.query(sql, values)));
    expect(await asUser('UPDATE user_credentials SET password_hash = $1', ['correct horse battery'])).toBe('23514');
    expect(await asUser('UPDATE user_credentials SET password_hash = $1', ['$argon2i$v=19$x'])).toBe('23514');
    expect(await asUser('UPDATE user_credentials SET totp_secret_enc = $1', [Buffer.from('JBSWY3DPEHPK3PXP')])).toBe('23514');
    expect(await asUser('UPDATE user_credentials SET totp_secret_enc = NULL', [])).toBe('23514');
    const code = `INSERT INTO email_codes (id, user_id, purpose, email, code_mac, expires_at) VALUES (gen_random_uuid(), $1, 'login', 'a@b.c', $2, now())`;
    expect(await asUser(code, [a.owner.userId, '123456'])).toBe('23514');
    expect(await asUser(code, [a.owner.userId, `v1.k1.${'A'.repeat(43)}`])).toBeNull();
    const backup = `INSERT INTO backup_codes (id, user_id, code_hash) VALUES (gen_random_uuid(), $1, $2)`;
    expect(await asUser(backup, [a.owner.userId, '7KQ2-91XA'])).toBe('23514');
    const second = `INSERT INTO email_codes (id, user_id, purpose, email, code_mac, expires_at) VALUES (gen_random_uuid(), $1, 'verify-email', 'a@b.c', $2, now())`;
    expect(await asUser(second, [a.owner.userId, `v1.k1.${'B'.repeat(43)}`])).toBe('23505');
  });
});

describe('addresses (Q-39)', () => {
  const set = (baseUrl: string | null, via: string): Promise<string> =>
    tried('UPDATE service_envs SET base_url = $1, address_via = $2 WHERE service_id = $3 AND env_id = $4', [baseUrl, via, a.serviceId, a.otherEnvId]);
  const CHECK = '23514 service_envs_address_check';

  it.each([
    'https://api.example.com',
    'https://api.example.com:8443/prefix',
    'HTTPS://API.EXAMPLE.COM',
    'https://1.example.com/10.0.0.1',
    'https://example.com/a?next=http://10.0.0.1',
    'https://example.com/a@b/[x]%20y',
    'https://example.com#x',
    'db.example.com:5432',
    'db1.example.com:9092,db2.example.com:9092',
    'cache',
    '0xabc.example.com',
  ])('any check may use %s', async (url) => {
    expect(await set(url, 'cloud')).toBe('ok');
    expect(await set(url, 'agent')).toBe('ok');
  });

  it.each([
    'http://api.example.com',
    'HTTP://api.example.com',
    'https://10.0.0.1',
    'https://127.0.0.1:8080/x',
    'https://127.1',
    'https://2130706433',
    'https://0x7f000001/',
    'https://0x7f.1',
    'https://1.2.3.4.',
    'https://[::1]/',
    'https://[2001:db8::1]:8443',
    '10.0.0.5:5432',
    '10.0.0.5',
    '[::1]:5432',
    '::1',
    'fe80::1',
    'db.example.com:9092,10.0.0.5:9092',
    '10.0.0.5:9092,db.example.com:9092',
    'https://a_b.example.com',
    'https://example.com_/',
    'my_db:5432',
    'https://[::ffff:10.0.0.1]/',
    'https://0x7f.0.0.1:1',
    'https://1.2.3.0x4',
  ])('only a check through an agent may use %s', async (url) => {
    expect(await set(url, 'cloud')).toBe(CHECK);
    expect(await set(url, 'agent')).toBe('ok');
  });

  it.each([
    'ftp://example.com',
    'postgres://user:pw@db:5432/x',
    'https://user:pw@example.com',
    'https://user@example.com',
    'user:pw@db.example.com',
    'http://user:pw@10.0.0.1',
    'https://exa mple.com',
    'https://ex%61mple.com',
    'https://example.com\\@10.0.0.1',
    'https://example.com\n',
    'https://ｅxample.com',
    'https://10。0。0。1',
    '',
    `https://example.com/${'a'.repeat(2048)}`,
    'https:///10.0.0.1/',
    'https:///%31%30.0.0.1',
    'https:///user:pw@example.com/x',
    'http:10.0.0.1',
    'http:/10.0.0.1',
    'HTTP:/10.0.0.1',
    'https:10.0.0.1',
    'https:example.com',
    'http:0',
    'https:443',
    'HTTP:80',
    'db.example.com:5432,http:80',
    'db.example.com:5432,https:443',
    'https:/169.254.169.254/latest',
    'https:/u:p@h.example',
    'https://',
    'https://?x',
    'https://:8080',
    'https://example.com:99999999',
    'https://example.com:x',
    'https://example.com\\x',
    'https://example.com/\\x',
    'javascript:alert(1)',
    'data:text/html,x',
    'file:///etc/passwd',
    'db.example.com:5432/name',
    'db.example.com,',
    ',db.example.com',
    'db.example.com:5432:1',
    '//example.com',
    '/example.com',
    'example.com?x',
    'https://example.com/ж',
  ])('nobody may use %j', async (url) => {
    expect(await set(url, 'cloud')).toBe(CHECK);
    expect(await set(url, 'agent')).toBe(CHECK);
  });

  it('no address is allowed, another kind of access is not', async () => {
    expect(await set(null, 'cloud')).toBe('ok');
    expect(await set('https://example.com', 'nobody')).toMatch(/^23514/);
    expect(await set('https://example.com', '')).toMatch(/^23514/);
  });

  it('a cloud check and an address only for agents exclude each other, whichever comes first', async () => {
    // The check of the fixture runs from the cloud in the first environment.
    const first = 'UPDATE service_envs SET address_via = $1 WHERE service_id = $2 AND env_id = $3';
    expect(await tried(first, ['agent', a.serviceId, a.envId])).toBe('23503 service_envs_agent_address');
    expect(await tried(first, ['agent', a.serviceId, a.otherEnvId])).toBe('ok');
    const other = async (sql: string, values: unknown[]): Promise<string | null> =>
      asContext(app, { 'app.org_id': a.orgId }, async () => {
        await app.query(first, ['agent', a.serviceId, a.otherEnvId]);
        return stateOf(() => app.query(sql, values));
      });
    expect(await other('UPDATE checks SET env_ids = $1 WHERE id = $2', [[a.otherEnvId], a.checkId])).toBe('23503');
    expect(await other('UPDATE checks SET env_ids = NULL WHERE id = $1', [a.checkId])).toBe('23503');
    expect(await other('UPDATE checks SET env_ids = $1, run_from = $2 WHERE id = $3', [[a.otherEnvId], [`agent:${a.agentId}`], a.checkId])).toBeNull();
    expect(await other('UPDATE checks SET run_from = $1 WHERE id = $2', [['fra'], a.checkId])).toBeNull();
  });

  it.each(['address first', 'check first'])('the two rules hold against each other at the same time, %s', async (order) => {
    const [x, y] = await Promise.all([connect('dozor_app'), connect('dozor_app')]);
    try {
      for (const client of [x, y]) {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.org_id', $1, true)`, [a.orgId]);
      }
      const address = (client: pg.Client) =>
        client.query(`UPDATE service_envs SET address_via = 'agent' WHERE service_id = $1 AND env_id = $2`, [a.serviceId, a.otherEnvId]);
      const check = (client: pg.Client) => client.query('UPDATE checks SET env_ids = NULL WHERE id = $1', [a.checkId]);
      const [first, then] = order === 'address first' ? [address, check] : [check, address];
      await first(x);
      const second = stateOf(() => then(y));
      await x.query('SELECT pg_sleep(0.2)');
      await x.query('COMMIT');
      expect(await second).toBe('23503');
    } finally {
      await y.query('ROLLBACK');
      await Promise.all([x.end(), y.end()]);
    }
  });
});

describe('dependencies', () => {
  it('an edge found by traffic waits for a confirmation, a manual one is confirmed', async () => {
    const add = (source: string, confirmed: string): Promise<string> =>
      tried(`INSERT INTO service_deps (org_id, service_id, depends_on_id, source, confirmed_at) VALUES ($1, $2, $3, $4, ${confirmed})`, [a.orgId, a.otherServiceId, a.serviceId, source]);
    expect(await add('traffic', 'NULL')).toBe('ok');
    expect(await add('traffic', 'now()')).toBe('ok');
    expect(await add('manual', 'now()')).toBe('ok');
    expect(await add('manual', 'NULL')).toBe('23514 service_deps_confirmed_check');
    expect(await add('guess', 'now()')).toBe('23514 service_deps_source_check');
  });

  it('never to itself and never to another company', async () => {
    const add = (from: string, to: string): Promise<string> =>
      tried(`INSERT INTO service_deps (org_id, service_id, depends_on_id, source) VALUES ($1, $2, $3, 'traffic')`, [a.orgId, from, to]);
    expect(await add(a.serviceId, a.serviceId)).toBe('23514 service_deps_self_check');
    expect(await add(a.serviceId, b.serviceId)).toBe('23503 service_deps_depends_on_fkey');
    expect(await add(b.serviceId, a.serviceId)).toBe('23503 service_deps_service_fkey');
  });
});

describe('environments', () => {
  it('names are compared as core/config does: NFC, spaces and case', async () => {
    const add = (name: string, key: string): Promise<string> =>
      tried('INSERT INTO environments (org_id, id, name, key, oncall_enabled) VALUES ($1, gen_random_uuid(), $2, $3, false)', [a.orgId, name, key]);
    expect(await add('Development', 'dev')).toBe('ok');
    for (const name of ['production', ' PRODUCTION ', 'Production']) expect(await add(name, 'dev')).toBe('23505 environments_name_key');
    expect(await add('Development', 'production')).toBe('23505 environments_key_key');
    expect(await add('   ', 'dev')).toBe('23514 environments_name_check');
    for (const key of ['', 'Dev', '-dev', 'dev-', 'd--v', 'd_v', 'a'.repeat(41)]) expect(await add('Development', key), key).toMatch(/^23514 environments_key_check/);
    expect(await tried(`INSERT INTO environments (org_id, id, name, key) VALUES ($1, gen_random_uuid(), 'Development', 'dev')`, [a.orgId])).toBe('23502');
  });

  it('names outside ASCII and joiners of an emoji are compared as well', async () => {
    const add = (name: string, key: string) =>
      db.tenant(a.orgId, ({ models, transaction }) => models.Environment.create({ orgId: a.orgId, name, key, oncallEnabled: false }, { transaction }));
    await add('Прод', 'prod-ru');
    for (const same of ['прод', 'ПРОД', ' Прод ']) expect(await failure(() => add(same, 'other'))).toMatchObject({ constraint: 'environments_name_key' });
    await add('Café', 'cafe');
    expect(await failure(() => add('CAFE\u0301', 'other'))).toMatchObject({ constraint: 'environments_name_key' });
    await add('Team \u2764\ufe0f', 'heart');
    expect(await failure(() => add('team \u2764', 'other'))).toMatchObject({ constraint: 'environments_name_key' });
    await add('Прод 2', 'other');
  });

  it('a copy names a source of the own company', async () => {
    const add = (from: string): Promise<string> =>
      tried(`INSERT INTO environments (org_id, id, name, key, oncall_enabled, copied_from) VALUES ($1, gen_random_uuid(), 'D', 'd1', false, $2)`, [a.orgId, from]);
    expect(await add(a.envId)).toBe('ok');
    expect(await add(b.envId)).toBe('23503 environments_copied_from_fkey');
  });
});

describe('what a deletion does', () => {
  it('a check can still be edited after one of its environments was deleted', async () => {
    const edit = async (sql: string, values: unknown[]): Promise<string | null> =>
      asContext(app, { 'app.org_id': a.orgId }, async () => {
        await app.query('UPDATE checks SET env_ids = $1, run_from = $2 WHERE id = $3', [[a.envId, a.otherEnvId], ['fra', `agent:${a.agentId}`], a.checkId]);
        await app.query('DELETE FROM environments WHERE id = $1', [a.otherEnvId]);
        return stateOf(() => app.query(`UPDATE checks SET ${sql} WHERE id = $1`, [a.checkId, ...values]));
      });
    expect(await edit('run_from = $2', [['hel']])).toBeNull();
    expect(await edit('env_ids = $2', [[a.envId, a.otherEnvId]])).toBeNull();
    expect(await edit('env_ids = $2', [[a.otherEnvId]])).toBeNull();
    expect(await edit('env_ids = $2', [[a.envId]])).toBeNull();
    expect(await edit('env_ids = NULL', [])).toBeNull();
    // Nothing new gets in through the old element, and nothing is repeated.
    expect(await edit('env_ids = $2', [[a.envId, a.otherEnvId, b.envId]])).toBe('23503');
    expect(await edit('env_ids = $2', [[a.envId, a.otherEnvId, uuidv7()]])).toBe('23503');
    expect(await edit('env_ids = $2', [[a.otherEnvId, a.otherEnvId]])).toBe('23503');
    expect(await edit('env_ids = $2', [[]])).toBe('23514');
  });

  it('an element that was removed cannot come back when its environment is gone', async () => {
    const state = await asContext(app, { 'app.org_id': a.orgId }, async () => {
      await app.query('UPDATE checks SET env_ids = $1 WHERE id = $2', [[a.envId, a.otherEnvId], a.checkId]);
      await app.query('DELETE FROM environments WHERE id = $1', [a.otherEnvId]);
      await app.query('UPDATE checks SET env_ids = $1 WHERE id = $2', [[a.envId], a.checkId]);
      return stateOf(() => app.query('UPDATE checks SET env_ids = $1 WHERE id = $2', [[a.envId, a.otherEnvId], a.checkId]));
    });
    expect(state).toBe('23503');
  });

  it('a check can move to another service with a deleted environment, not with one the other service does not have', async () => {
    const move = async (deleted: boolean): Promise<string | null> =>
      asContext(app, { 'app.org_id': a.orgId }, async () => {
        await app.query('INSERT INTO service_envs (org_id, service_id, env_id) VALUES ($1, $2, $3)', [a.orgId, a.otherServiceId, a.envId]);
        await app.query('UPDATE checks SET env_ids = $1 WHERE id = $2', [[a.envId, a.otherEnvId], a.checkId]);
        if (deleted) await app.query('DELETE FROM environments WHERE id = $1', [a.otherEnvId]);
        return stateOf(() => app.query('UPDATE checks SET service_id = $1 WHERE id = $2', [a.otherServiceId, a.checkId]));
      });
    expect(await move(false)).toBe('23503');
    expect(await move(true)).toBeNull();
  });

  it('a check can still be edited after one of its agents was deleted', async () => {
    const edit = async (list: string[]): Promise<string | null> =>
      asContext(app, { 'app.org_id': a.orgId }, async () => {
        await app.query('UPDATE checks SET run_from = $1 WHERE id = $2', [['fra', `agent:${a.agentId}`], a.checkId]);
        await app.query('DELETE FROM agents WHERE id = $1', [a.agentId]);
        await app.query('UPDATE checks SET env_ids = NULL WHERE id = $1', [a.checkId]);
        return stateOf(() => app.query('UPDATE checks SET run_from = $1 WHERE id = $2', [list, a.checkId]));
      });
    expect(await edit(['fra', 'hel', `agent:${a.agentId}`])).toBeNull();
    expect(await edit(['fra'])).toBeNull();
    expect(await edit(['fra', `agent:${a.agentId}`, `agent:${b.agentId}`])).toBe('23503');
    expect(await edit([`agent:${a.agentId}`, `agent:${a.agentId}`])).toBe('23503');
  });

  it('members, agents and secrets can still be edited after a deletion', async () => {
    await asContext(app, { 'app.org_id': a.orgId }, async () => {
      await app.query(`UPDATE memberships SET role = 'admin', scope_kind = 'list', env_scope = $1`, [[a.envId, a.otherEnvId]]);
      await app.query('UPDATE agents SET env_ids = $1', [[a.envId, a.otherEnvId]]);
      await app.query('UPDATE secrets SET used_by = $1', [[a.checkId, a.heartbeatId]]);
      await app.query('DELETE FROM environments WHERE id = $1', [a.otherEnvId]);
      await app.query('DELETE FROM checks WHERE id = $1', [a.heartbeatId]);
      await app.query('UPDATE memberships SET env_scope = $1', [[a.otherEnvId, a.envId]]);
      await app.query('UPDATE agents SET env_ids = $1', [[a.otherEnvId]]);
      await app.query('UPDATE secrets SET used_by = $1', [[a.heartbeatId, a.checkId]]);
    });
    for (const [sql, constraint] of [
      [`UPDATE memberships SET role = 'admin', scope_kind = 'list', env_scope = env_scope || $1::uuid`, 'memberships_env_refs'],
      ['UPDATE agents SET env_ids = env_ids || $1::uuid', 'agents_env_refs'],
      ['UPDATE secrets SET used_by = used_by || $1::uuid', 'secrets_used_by_refs'],
    ] as const) {
      expect(await tried(sql, [b.envId])).toBe(`23503 ${constraint}`);
    }
  });

  it('an invite whose environment was deleted can be read narrower, never wider (what happens then is Q-62)', async () => {
    await db.tenant(a.orgId, async (scope) => {
      const { models, transaction } = scope;
      const stored = toEnvScope((await models.Invite.findOne({ transaction })) ?? { scopeKind: null, envScope: null });
      expect(await intersectEnvScope(scope, stored, 'share')).toEqual([a.otherEnvId]);
      await models.Environment.destroy({ where: { id: a.otherEnvId }, transaction });
      const left = await intersectEnvScope(scope, stored, 'share');
      expect(left).toEqual([]);
      // What is left can be stored as a membership: nothing, not everything.
      await models.Membership.update({ role: 'admin', ...fromEnvScope(left) }, { where: {}, transaction });
      expect((await loadMember(scope, a.owner.userId, 'none'))?.envScope).toEqual([]);
      expect(await intersectEnvScope(scope, null, 'none')).toBeNull();
      expect(await intersectEnvScope(scope, [b.envId, a.envId], 'none')).toEqual([a.envId]);
      expect(await intersectEnvScope(scope, [], 'none')).toEqual([]);
    });
  });

  it('an archived environment (0003-95, T-177): read away from an invite, so accepting it stores no archived id; never added anew', async () => {
    const stored = await db.tenant(a.orgId, async ({ models, transaction }) => {
      const scope = toEnvScope((await models.Invite.findOne({ transaction })) ?? { scopeKind: null, envScope: null });
      await models.Environment.update({ archivedAt: new Date() }, { where: { id: a.otherEnvId }, transaction });
      return scope;
    });
    expect(stored).toEqual([a.otherEnvId]);
    await db.tenant(a.orgId, async (scope) => {
      const { models, transaction } = scope;
      // The invite still names it (a restore brings it back), but it grants nothing: what is left is nothing, not everything.
      expect(await intersectEnvScope(scope, stored, 'share')).toEqual([]);
      expect(await intersectEnvScope(scope, [a.envId, a.otherEnvId], 'share')).toEqual([a.envId]);
      // What intersectEnvScope leaves passes the trigger, as the acceptance of an invite stores it.
      await models.Membership.update({ role: 'admin', ...fromEnvScope(await intersectEnvScope(scope, [a.envId, a.otherEnvId], 'none')) }, { where: {}, transaction });
      expect((await loadMember(scope, a.owner.userId, 'none'))?.envScope).toEqual([a.envId]);
    });
    // The archived id itself is refused as a new element of a scope or an agent (invites and tokens: apps/worker janitor/scopes.integration.ts).
    for (const [sql, constraint] of [
      [`UPDATE memberships SET role = 'admin', scope_kind = 'list', env_scope = ARRAY[$1::uuid]`, 'memberships_env_refs'],
      ['UPDATE agents SET env_ids = env_ids || $1::uuid', 'agents_env_refs'],
    ] as const) {
      expect(await tried(sql, [a.otherEnvId])).toBe(`23503 ${constraint}`);
    }
    // Restored, it can be named again.
    await db.tenant(a.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt: null }, { where: { id: a.otherEnvId }, transaction }));
    expect(await tried(`UPDATE memberships SET role = 'admin', scope_kind = 'list', env_scope = ARRAY[$1::uuid]`, [a.otherEnvId])).toBe('ok');
  });

  it('an environment takes its addresses and secret values along, copies keep living, lists keep a harmless id', async () => {
    await asContext(app, { 'app.org_id': a.orgId }, async () => {
      await app.query('DELETE FROM environments WHERE id = $1', [a.envId]);
      expect((await app.query('SELECT 1 FROM service_envs WHERE env_id = $1', [a.envId])).rowCount).toBe(0);
      expect((await app.query('SELECT copied_from FROM environments WHERE id = $1', [a.otherEnvId])).rows).toEqual([{ copied_from: null }]);
      expect((await app.query('SELECT env_ids FROM checks WHERE id = $1', [a.checkId])).rows).toEqual([{ env_ids: [a.envId] }]);
    });
  });

  it('a member who leaves leaves no rights: invites without an inviter, tokens without a creator', async () => {
    await db.tenant(a.orgId, async ({ models, transaction }) => {
      await models.Membership.destroy({ where: { userId: a.owner.userId }, transaction });
      expect((await models.Invite.findOne({ transaction }))?.invitedBy).toBeNull();
      expect((await models.ApiToken.findOne({ transaction }))?.createdBy).toBeNull();
    });
    // Coming back does not give the token its rights again.
    await db.tenant(a.orgId, { userId: a.owner.userId }, async ({ models, transaction }) => {
      await models.Membership.create({ orgId: a.orgId, userId: a.owner.userId, role: 'admin', ...fromEnvScope(null) }, { transaction });
      expect((await models.ApiToken.findOne({ transaction }))?.createdBy).toBeNull();
    });
  });

  it('an invite or a token of a person outside the company is refused', async () => {
    const invite = `INSERT INTO invites (org_id, id, email, role, scope_kind, env_scope, token_hash, expires_at, invited_by) VALUES ($1, gen_random_uuid(), 'a@b.c', 'viewer', 'all', '{}', $2, now(), $3)`;
    expect(await tried(invite, [a.orgId, randomHash(), b.owner.userId])).toBe('23503 invites_invited_by_fkey');
    const token = `INSERT INTO api_tokens (org_id, id, name, token_hash, mask, scopes, scope_kind, env_scope, created_by) VALUES ($1, gen_random_uuid(), 'x', $2, 'm', '{deploys:write}', 'all', '{}', $3)`;
    expect(await tried(token, [a.orgId, randomHash(), b.owner.userId])).toBe('23503 api_tokens_created_by_fkey');
    const scopes = (list: string): Promise<string> =>
      tried(token.replace(`'{deploys:write}'`, `'${list}'`), [a.orgId, randomHash(), a.owner.userId]);
    expect(await scopes('{deploys:write,checks:write}')).toBe('ok');
    expect(await scopes('{}')).toBe('23514 api_tokens_scopes_check');
    expect(await scopes('{everything}')).toBe('23514 api_tokens_scopes_check');
  });

  it('a service takes its checks and edges along', async () => {
    await asContext(app, { 'app.org_id': a.orgId }, async () => {
      await app.query('DELETE FROM services WHERE id = $1', [a.serviceId]);
      for (const table of ['checks', 'service_envs', 'service_deps']) expect((await app.query(`SELECT 1 FROM ${table}`)).rowCount, table).toBe(0);
    });
  });

  it('region, slug and the company itself cannot be changed or deleted by the app', async () => {
    for (const sql of [`UPDATE orgs SET region = 'ru'`, `UPDATE orgs SET slug = 'other'`, 'UPDATE orgs SET id = id', 'DELETE FROM orgs']) {
      expect(await tried(sql)).toBe('42501');
    }
    expect(await tried('UPDATE orgs SET deletion_requested_at = now()')).toBe('ok');
  });
});

describe('sign-in lookups', () => {
  it('each finds its row and gives ids only', async () => {
    const { owner } = a;
    expect(await findUserIdByEmail(db, owner.email)).toBe(owner.userId);
    expect(await findUserIdByEmail(db, owner.email.toUpperCase())).toBe(owner.userId);
    expect(await findUserIdByIdentity(db, { provider: 'github', subject: owner.subject })).toBe(owner.userId);
    expect(await findSessionByTokenHash(db, owner.sessionHash)).toMatchObject({ userId: owner.userId });
    expect(await findRefreshTokenByHash(db, owner.refreshHash)).toMatchObject({ userId: owner.userId });
    expect(await findPasswordResetByHash(db, owner.resetHash)).toMatchObject({ userId: owner.userId });
    expect(await findPairingCodeByHash(db, owner.pairingHash)).toMatchObject({ userId: owner.userId });
    expect(await findInviteByHash(db, a.inviteHash)).toMatchObject({ orgId: a.orgId });
    expect(await findApiTokenByHash(db, b.apiTokenHash)).toMatchObject({ orgId: b.orgId });
    expect(await findAgentByHash(db, a.agentHash)).toEqual({ agentId: a.agentId, orgId: a.orgId });
  });

  it('none finds anything for an unknown value or for a token of another kind', async () => {
    expect(await findUserIdByEmail(db, 'nobody@example.invalid')).toBeNull();
    expect(await findUserIdByEmail(db, '%')).toBeNull();
    expect(await findUserIdByIdentity(db, { provider: 'google', subject: a.owner.subject })).toBeNull();
    for (const find of [findSessionByTokenHash, findRefreshTokenByHash, findPasswordResetByHash, findPairingCodeByHash, findInviteByHash, findApiTokenByHash, findAgentByHash, findHeartbeatCheckByHash]) {
      expect(await find(db, randomHash())).toBeNull();
    }
    expect(await findSessionByTokenHash(db, a.owner.refreshHash)).toBeNull();
    expect(await findAgentByHash(db, a.apiTokenHash)).toBeNull();
  });
});

describe('flows that need both a company and an account', () => {
  it('an invite is accepted in one transaction: account, membership, invite', async () => {
    const found = await findInviteByHash(db, a.inviteHash);
    if (found === null) throw new Error('no invite');
    const userId = uuidv7();
    await db.tenant(found.orgId, { userId }, async (scope) => {
      const { models, transaction } = scope;
      const invite = await models.Invite.findOne({ where: { id: found.inviteId }, transaction, lock: transaction.LOCK.UPDATE });
      if (invite?.invitedBy == null) throw new Error('unusable');
      expect((await loadMember(scope, invite.invitedBy, 'share'))?.role).toBe('owner');
      await models.User.create({ id: userId, email: `${userId}@example.invalid`, locale: 'en', timezone: 'UTC' }, { transaction });
      await models.Membership.create(
        { orgId: found.orgId, userId, role: invite.role, scopeKind: invite.scopeKind, envScope: invite.envScope },
        { transaction },
      );
      await invite.update({ acceptedAt: new Date() }, { transaction });
    });
    expect((await db.tenant(a.orgId, (s) => loadMember(s, userId, 'none')))?.envScope).toEqual([a.otherEnvId]);
  });

  it('a failure in the middle leaves neither the account nor the membership', async () => {
    const userId = uuidv7();
    const email = `${userId}@example.invalid`;
    await failure(() =>
      db.tenant(a.orgId, { userId }, async ({ models, transaction, query }) => {
        await models.User.create({ id: userId, email, locale: 'en', timezone: 'UTC' }, { transaction });
        await models.Membership.create({ orgId: a.orgId, userId, role: 'viewer', ...fromEnvScope(null) }, { transaction });
        await query('SELECT 1 / 0');
      }),
    );
    expect(await findUserIdByEmail(db, email)).toBeNull();
  });

  it('a taken email is a unique violation without the address', async () => {
    const userId = uuidv7();
    const error = await failure(() =>
      db.user(userId, ({ models, transaction }) =>
        models.User.create({ id: userId, email: a.owner.email.toUpperCase(), locale: 'en', timezone: 'UTC' }, { transaction }),
      ),
    );
    expect(error).toBeInstanceOf(DbError);
    expect(error).toMatchObject({ code: 'unique_violation', constraint: 'users_email_key' });
    expect(String(error).toLowerCase()).not.toContain(a.owner.email);
  });

  it('a session and a refresh token belong to the same account', async () => {
    const other = await createAccount(db);
    const session = await findSessionByTokenHash(db, other.sessionHash);
    const error = await failure(() =>
      db.user(a.owner.userId, ({ models, transaction }) =>
        models.RefreshToken.create(
          { userId: a.owner.userId, sessionId: session?.sessionId ?? '', tokenHash: randomHash(), expiresAt: inAnHour() },
          { transaction },
        ),
      ),
    );
    expect(error).toMatchObject({ code: 'foreign_key_violation', constraint: 'refresh_tokens_session_fkey' });
  });
});

describe('names and lists', () => {
  it('a name or key that could be read as an id is refused', async () => {
    const id = '0190a000-0000-7000-8000-000000000001';
    expect(await tried('UPDATE services SET name = $1 WHERE id = $2', [id, a.serviceId])).toBe('23514 services_name_check');
    expect(await tried('UPDATE services SET name = $1 WHERE id = $2', [id.toUpperCase(), a.serviceId])).toBe('23514 services_name_check');
    const env = `INSERT INTO environments (org_id, id, name, key, oncall_enabled) VALUES ($1, gen_random_uuid(), 'X', $2, false)`;
    expect(await tried(env, [a.orgId, id])).toBe('23514 environments_key_check');
    const org = uuidv7();
    const create = (slug: string): Promise<string | null> =>
      asContext(app, { 'app.org_id': org }, () =>
        stateOf(() => app.query(`INSERT INTO orgs (id, name, slug, region, timezone) VALUES ($1, 'x', $2, 'eu', 'UTC')`, [org, slug])),
      );
    expect(await create(id)).toBe('23514');
    expect(await create('0190a000-0000-7000-8000')).toBeNull();
  });

  it.each([
    ['services', 'name', 120],
    ['environments', 'name', 120],
    ['orgs', 'name', 120],
    ['agents', 'name', 120],
    ['api_tokens', 'name', 120],
    ['services', 'owner_team', 80],
  ])('%s.%s is bounded as it is stored, and not blank', async (table, column, max) => {
    const set = (v: string): Promise<string> => tried(`UPDATE ${table} SET ${column} = $1 || substr(id::text, 1, 0) WHERE id = (SELECT id FROM ${table} LIMIT 1)`, [v]);
    expect(await set('x'.repeat(max))).toBe('ok');
    expect(await set('x'.repeat(max + 1))).toMatch(/^23514/);
    expect(await set(`${' '.repeat(max)}x`)).toMatch(/^23514/);
    for (const blank of ['', ' ', '   ']) expect(await set(blank)).toMatch(/^23514/);
  });

  it('a team has 1 to 80 characters and is not blank', async () => {
    const set = (teams: string[]): Promise<string> => tried('UPDATE memberships SET teams = $1', [teams]);
    expect(await set(['Backend', 'x'.repeat(80), 'Ж'.repeat(80), 'a\nb'])).toBe('ok');
    for (const bad of ['', ' ', '\t', 'x'.repeat(81), 'x'.repeat(100_000)]) expect(await set(['ok', bad])).toBe('23514 memberships_teams_check');
  });

  it('a scope of a token is named once', async () => {
    const add = (scopes: string[]): Promise<string> =>
      tried(
        `INSERT INTO api_tokens (org_id, id, name, token_hash, mask, scopes, scope_kind, env_scope) VALUES ($1, gen_random_uuid(), 'x', $2, 'm', $3, 'all', '{}')`,
        [a.orgId, randomHash(), scopes],
      );
    expect(await add(['checks:write', 'deploys:write'])).toBe('ok');
    expect(await add(['checks:write', 'checks:write'])).toBe('23514 api_tokens_scopes_check');
  });

  it('times of the database are not written by the application', async () => {
    for (const [table, columns] of Object.entries({
      services: ['created_at'],
      checks: ['created_at', 'updated_at'],
      secrets: ['created_at', 'updated_at'],
      environments: ['created_at'],
      memberships: ['created_at'],
      idempotency_keys: ['created_at'],
    })) {
      for (const column of columns) {
        expect(await tried(`INSERT INTO ${table} (org_id, ${column}) VALUES ($1, '2000-01-01')`, [a.orgId]), `${table}.${column}`).toBe('42501');
        expect(await tried(`UPDATE ${table} SET ${column} = '2000-01-01'`), `${table}.${column}`).toBe('42501');
      }
    }
  });

  it('an open question has a column nobody can write (Q-14) and no upper bound that was not decided (Q-62)', async () => {
    expect(await tried(`UPDATE org_settings SET sign_in_only = 'google'`)).toBe('42501');
    expect(await tried('UPDATE org_settings SET raw_retention_days = 100000, aggregate_retention_days = 1')).toBe('ok');
    expect(await tried('UPDATE org_settings SET raw_retention_days = 0')).toBe('23514 org_settings_raw_retention_check');
  });
});
