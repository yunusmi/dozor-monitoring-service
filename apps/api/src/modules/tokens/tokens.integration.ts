// API tokens and the token authenticator against the real database of a slot (test/vitest.integration.config.ts).
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { ApiToken, CreatedApiToken } from '@dozor/contracts/orgs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, type Person } from '../../../test/support.ts';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { call, probe, startModulesApi, type TestApi } from './integration-support.ts';

let db: ApiDatabase;
let api: TestApi;
let owner: Person;
let admin: Person;
let engineer: Person;
let viewer: Person;
let limitedAdmin: Person;
let stranger: Person;
let a: Company;
let b: Company;
let devEnv: string;

const ALL = ['checks:write', 'deploys:write', 'heartbeat:write', 'incidents:read', 'incidents:write', 'metrics:read', 'services:write'];
const tokensPath = (company: Company): string => `/api/v1/orgs/${company.orgId}/api-tokens`;
const probePath = (company: Company): string => probe.path.replace('{org}', company.slug);

async function createToken(by: Person, company: Company, body: Record<string, unknown>): Promise<{ id: string; token: string; status: number }> {
  const answer = await call(api, tokensPath(company), { method: 'POST', user: by.userId, key: randomUUID(), body: { name: 'CI', scopes: ALL, env_scope: null, expires_at: null, ...body } });
  return { id: String(answer.body['id']), token: String(answer.body['token']), status: answer.status };
}

const bearer = (token: string): string => `Bearer ${token}`;

async function setMembership(company: Company, person: Person, role: string, envScope: string[] | null): Promise<void> {
  await db.tenant(company.orgId, ({ models, transaction }) =>
    models.Membership.update(
      { role: role as 'admin', scopeKind: envScope === null ? 'all' : 'list', envScope: envScope ?? [] },
      { where: { userId: person.userId }, transaction },
    ),
  );
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  admin = await createPerson(db);
  engineer = await createPerson(db);
  viewer = await createPerson(db);
  limitedAdmin = await createPerson(db);
  stranger = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, stranger);
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
    const env = await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction });
    return env.id;
  });
  await addMember(db, a, admin, 'admin');
  await addMember(db, a, engineer, 'engineer');
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, limitedAdmin, 'admin', [a.envId]);
  api = await startModulesApi(db);
});

afterAll(async () => {
  await api.app.close();
  await db.close();
});

describe('creating, listing and revoking tokens', () => {
  it('the value is answered once; only its SHA-256 is stored; the audit has no value, hash or mask', async () => {
    const key = randomUUID();
    const body = { name: 'Deploys', scopes: ['incidents:read', 'deploys:write', 'deploys:write'], env_scope: [a.envId.toUpperCase()], expires_at: null };
    const created = await call(api, tokensPath(a), { method: 'POST', user: owner.userId, key, body });
    expect(created.status).toBe(201);
    const token = CreatedApiToken.parse(created.body);
    expect(token.token).toMatch(/^dz_ci_[0-9A-Za-z]{49}$/);
    expect(token.prefix).toBe(`dz_ci_${'•'.repeat(8)}${token.token.slice(-4)}`);
    expect(token).toMatchObject({ name: 'Deploys', scopes: ['deploys:write', 'incidents:read'], env_scope: [a.envId], created_by: owner.userId, last_used_at: null });
    expect(created.type).toContain('application/json');

    const stored = await db.tenant(a.orgId, ({ models, transaction }) => models.ApiToken.findOne({ where: { id: token.id }, transaction }));
    expect(stored?.tokenHash.equals(createHash('sha256').update(token.token).digest())).toBe(true);
    expect(JSON.stringify(stored?.get({ plain: true }))).not.toContain(token.token);

    const entries = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { objectId: token.id }, transaction }));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: 'orgs.apiTokens.create', objectType: 'api_token', actorType: 'user', actorId: owner.userId, source: 'web' });
    const diff = JSON.stringify(entries[0]?.diff);
    expect(diff).toContain('Deploys');
    expect(diff).not.toContain(token.token);
    expect(diff).not.toContain(token.token.slice(-4));
    expect(diff).not.toMatch(/hash|mask|prefix|dz_/i);

    // The answer is never stored for the key: a repeat shows nothing again.
    const repeat = await call(api, tokensPath(a), { method: 'POST', user: owner.userId, key, body });
    expect(repeat.status).toBe(409);
    expect(repeat.text).not.toContain(token.token);
  });

  it('read-only scopes give a dz_rd_ token, service scopes a dz_tf_ token', async () => {
    expect((await createToken(admin, a, { scopes: ['metrics:read'] })).token).toMatch(/^dz_rd_/);
    expect((await createToken(admin, a, { scopes: ['services:write'] })).token).toMatch(/^dz_tf_/);
  });

  it('the list shows no value and only this company', async () => {
    const mine = await createToken(admin, a, { name: 'Listed' });
    const other = await createToken(stranger, b, { name: 'Other company' });
    const listed = await call(api, tokensPath(a), { user: admin.userId });
    expect(listed.status).toBe(200);
    const rows = ApiToken.array().parse(listed.body);
    expect(rows.map((r) => r.id)).toContain(mine.id);
    expect(rows.map((r) => r.id)).not.toContain(other.id);
    expect(listed.text).not.toContain(mine.token);
    expect(listed.text).not.toMatch(/"token"|hash/);
  });

  it('refuses bad environments and expiry with the field', async () => {
    const unknownEnv = await call(api, tokensPath(a), { method: 'POST', user: admin.userId, key: randomUUID(), body: { name: 'x', scopes: ['deploys:write'], env_scope: [b.envId], expires_at: null } });
    expect(unknownEnv.status).toBe(400);
    expect(unknownEnv.body.error).toMatchObject({ code: 'validation_failed', field: 'body.env_scope' });
    const empty = await call(api, tokensPath(a), { method: 'POST', user: admin.userId, key: randomUUID(), body: { name: 'x', scopes: ['deploys:write'], env_scope: [], expires_at: null } });
    expect(empty.body.error).toMatchObject({ field: 'body.env_scope' });
    const past = await call(api, tokensPath(a), { method: 'POST', user: admin.userId, key: randomUUID(), body: { name: 'x', scopes: ['deploys:write'], env_scope: null, expires_at: '2020-01-01T00:00:00Z' } });
    expect(past.body.error).toMatchObject({ code: 'validation_failed', field: 'body.expires_at' });
    const noScope = await call(api, tokensPath(a), { method: 'POST', user: admin.userId, key: randomUUID(), body: { name: 'x', scopes: [], env_scope: null, expires_at: null } });
    expect(noScope.status).toBe(400);
  });

  it('role matrix: owner and admin; engineer and viewer forbidden; a limited admin refused; a stranger sees no company', async () => {
    expect((await call(api, tokensPath(a), { user: engineer.userId })).body.error?.code).toBe('forbidden');
    expect((await call(api, tokensPath(a), { user: viewer.userId })).body.error?.code).toBe('forbidden');
    expect((await call(api, tokensPath(a), { user: limitedAdmin.userId })).body.error?.code).toBe('env_scope_denied');
    expect((await createToken(limitedAdmin, a, {})).status).toBe(403);
    expect((await createToken(engineer, a, {})).status).toBe(403);
    expect((await call(api, tokensPath(a), { user: stranger.userId })).status).toBe(404);
    expect((await call(api, tokensPath(a), { user: owner.userId })).status).toBe(200);
  });

  it('revoking deletes the row, audits it, and the token stops working at once', async () => {
    const made = await createToken(admin, a, {});
    expect((await call(api, probePath(a), { method: 'POST', authorization: bearer(made.token) })).status).toBe(201);
    // Another company cannot revoke it, even by id.
    expect((await call(api, `${tokensPath(b)}/${made.id}`, { method: 'DELETE', user: stranger.userId })).status).toBe(404);
    const revoked = await call(api, `${tokensPath(a)}/${made.id}`, { method: 'DELETE', user: admin.userId });
    expect(revoked.status).toBe(204);
    expect((await call(api, `${tokensPath(a)}/${made.id}`, { method: 'DELETE', user: admin.userId })).status).toBe(404);
    const after = await call(api, probePath(a), { method: 'POST', authorization: bearer(made.token) });
    expect(after.status).toBe(401);
    expect(after.body.error?.code).toBe('token_invalid');
    const entry = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findOne({ where: { objectId: made.id, action: 'orgs.apiTokens.revoke' }, transaction }));
    expect(entry?.diff).toMatchObject({ before: { id: made.id, name: 'CI' } });
  });

  it('tokens cannot manage tokens (the endpoints are for people)', async () => {
    const made = await createToken(admin, a, {});
    expect((await call(api, tokensPath(a), { authorization: bearer(made.token) })).status).toBe(401);
  });
});

describe('at most 500 tokens per company', () => {
  it('the 501st is refused with limit_reached, also when two requests race for the last place', async () => {
    const boss = await createPerson(db);
    const company = await createCompany(db, boss);
    await db.tenant(company.orgId, ({ models, transaction, orgId }) =>
      models.ApiToken.bulkCreate(
        Array.from({ length: 499 }, (_, i) => ({
          orgId,
          name: `bulk ${i}`,
          tokenHash: createHash('sha256').update(`bulk-${orgId}-${i}`).digest(),
          mask: 'dz_ci_••••••••0000',
          scopes: ['deploys:write' as const],
          scopeKind: 'all' as const,
          envScope: [],
          createdBy: boss.userId,
        })),
        { transaction },
      ),
    );
    const race = (name: string) =>
      call(api, tokensPath(company), { method: 'POST', user: boss.userId, key: randomUUID(), body: { name, scopes: ['deploys:write'], env_scope: null, expires_at: null } });
    const answers = await Promise.all([race('race 1'), race('race 2')]);
    expect(answers.map((x) => x.status).sort()).toEqual([201, 409]);
    // A deadlock is mapped to 409 conflict as well: the loser must say limit_reached.
    expect(answers.find((x) => x.status === 409)?.body.error?.code).toBe('limit_reached');
    const third = await call(api, tokensPath(company), { method: 'POST', user: boss.userId, key: randomUUID(), body: { name: 'x', scopes: ['deploys:write'], env_scope: null, expires_at: null } });
    expect(third.status).toBe(409);
    expect(third.body.error?.code).toBe('limit_reached');
    const count = await db.tenant(company.orgId, ({ models, transaction }) => models.ApiToken.count({ transaction }));
    expect(count).toBe(500);
    expect(ApiToken.array().parse((await call(api, tokensPath(company), { user: boss.userId })).body)).toHaveLength(500);
  });
});

describe('locks of a token creation', () => {
  it('two creates at once both succeed, without a deadlock', async () => {
    const answers = await Promise.all([createToken(admin, a, { name: 'parallel 1' }), createToken(admin, a, { name: 'parallel 2' })]);
    expect(answers.map((x) => x.status)).toEqual([201, 201]);
  });

  it('a create while another transaction holds the company key share and changes the creator: both finish (no 40P01)', async () => {
    const creator = await createPerson(db);
    await addMember(db, a, creator, 'admin');
    let pending: Promise<{ status: number }> | undefined;
    // Like a PATCH of the member: an audit_log insert (FOR KEY SHARE on the company row by its foreign key), then the membership.
    await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
      await models.AuditLog.create({ orgId, actorType: 'system', action: 'it150.member.update', objectType: 'member', source: 'web' }, { transaction });
      pending = createToken(creator, a, { name: 'during a change' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await models.Membership.update({ teams: ['ops'] }, { where: { userId: creator.userId }, transaction });
    });
    const created = await pending;
    expect(created?.status).toBe(201);
  });
});

// The sql guard of the database client refuses pg_* relations, so a plain connection of the same role (pg of the database package;
// the app role sees the wait events of its own backends) polls pg_stat_activity.
interface PgClient {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: { n: number }[] }>;
  end(): Promise<void>;
}

async function waitForLockWait(): Promise<void> {
  const { Client } = createRequire(`${DATABASE_PACKAGE}package.json`)('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: url('dozor_app') });
  await client.connect();
  try {
    const until = Date.now() + 15_000;
    for (;;) {
      const { rows } = await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'");
      if ((rows[0]?.n ?? 0) > 0) return;
      if (Date.now() > until) throw new Error('the token request never waited for a lock');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await client.end();
  }
}

describe('lock order of a token request and the removal of its creator', () => {
  it('the creator removed while the token request waits for the membership: no 40P01, the token loses every right (403)', async () => {
    const creator = await createPerson(db);
    await addMember(db, a, creator, 'admin');
    const { token } = await createToken(creator, a, { name: 'creator removed' });
    let pending: Promise<{ status: number; code: string | undefined }> | undefined;
    // Like the removal of a member: the membership is locked FOR UPDATE first; the delete then sets api_tokens.created_by to null.
    await db.tenant(a.orgId, async ({ models, transaction }) => {
      await models.Membership.findOne({ where: { userId: creator.userId }, transaction, lock: transaction.LOCK.UPDATE });
      pending = call(api, probePath(a), { method: 'POST', authorization: bearer(token) }).then((answer) => ({ status: answer.status, code: answer.body.error?.code }));
      // Go on only when a backend really waits for a lock (the request, for the membership), so the test cannot pass vacuously.
      await waitForLockWait();
      await models.Membership.destroy({ where: { userId: creator.userId }, transaction });
    });
    expect(await pending).toEqual({ status: 403, code: 'insufficient_scope' });
  });
});

describe('the token authenticator (Q-39)', () => {
  it('a fresh token has its scopes; the call is audited as the token from the api source; last_used_at is set', async () => {
    const made = await createToken(admin, a, { scopes: ['deploys:write', 'incidents:read'] });
    const answer = await call(api, probePath(a), { method: 'POST', authorization: bearer(made.token) });
    expect(answer.status).toBe(201);
    expect(answer.body).toEqual({ kind: 'token', scopes: ['deploys:write', 'incidents:read'], env_scope: null, in_transaction: ['deploys:write', 'incidents:read'] });
    const { entry, row } = await db.tenant(a.orgId, async ({ models, transaction }) => ({
      entry: await models.AuditLog.findOne({ where: { action: 'it150.probe', actorId: made.id }, transaction }),
      row: await models.ApiToken.findOne({ where: { id: made.id }, transaction }),
    }));
    expect(entry).toMatchObject({ actorType: 'token', source: 'api' });
    expect(row?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('the path must name the company of the token', async () => {
    const made = await createToken(admin, a, {});
    expect((await call(api, probe.path.replace('{org}', b.orgId), { method: 'POST', authorization: bearer(made.token) })).status).toBe(404);
  });

  it('a demoted creator takes the rights from the token at the next call', async () => {
    const creator = await createPerson(db);
    await addMember(db, a, creator, 'admin');
    const made = await createToken(creator, a, {});
    expect((await call(api, probePath(a), { method: 'POST', authorization: bearer(made.token) })).body['scopes']).toEqual(ALL);

    await setMembership(a, creator, 'viewer', null);
    const asViewer = await call(api, probePath(a), { method: 'POST', authorization: bearer(made.token) });
    expect(asViewer.body).toMatchObject({ scopes: ['incidents:read', 'metrics:read'], env_scope: null, in_transaction: ['incidents:read', 'metrics:read'] });

    await setMembership(a, creator, 'engineer', [devEnv]);
    const limited = await call(api, probePath(a), { method: 'POST', authorization: bearer(made.token) });
    expect(limited.body).toMatchObject({ env_scope: [devEnv] });
    expect(limited.body['scopes']).toEqual(ALL);

    await setMembership(a, creator, 'admin', null);
    expect((await call(api, probePath(a), { method: 'POST', authorization: bearer(made.token) })).body['env_scope']).toBeNull();
  });

  it('a token limited to environments keeps the intersection with its creator', async () => {
    const creator = await createPerson(db);
    await addMember(db, a, creator, 'admin');
    const made = await createToken(creator, a, { env_scope: [a.envId, devEnv] });
    await setMembership(a, creator, 'engineer', [devEnv]);
    expect((await call(api, probePath(a), { method: 'POST', authorization: bearer(made.token) })).body['env_scope']).toEqual([devEnv]);
  });

  it('archived environments grant nothing: refused at creation, hidden in the list, gone from the rights; back after a restore (T-177)', async () => {
    const archivedEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
      const env = await models.Environment.create({ orgId, name: 'Archived', key: 'archived', oncallEnabled: false }, { transaction });
      return env.id;
    });
    const setArchived = (at: Date | null): Promise<unknown> =>
      db.tenant(a.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt: at }, { where: { id: archivedEnv }, transaction }));
    const both = await createToken(admin, a, { env_scope: [devEnv, archivedEnv] });
    const only = await createToken(admin, a, { env_scope: [archivedEnv] });
    await setArchived(api.now());
    try {
      for (const envScope of [[archivedEnv], [devEnv, archivedEnv]]) {
        const refused = await call(api, tokensPath(a), { method: 'POST', user: admin.userId, key: randomUUID(), body: { name: 'x', scopes: ['deploys:write'], env_scope: envScope, expires_at: null } });
        expect(refused.status).toBe(400);
        expect(refused.body.error).toMatchObject({ code: 'validation_failed', field: 'body.env_scope' });
      }
      const rows = ApiToken.array().parse((await call(api, tokensPath(a), { user: admin.userId })).body);
      expect(rows.find((r) => r.id === both.id)?.env_scope).toEqual([devEnv]);
      expect(rows.find((r) => r.id === only.id)?.env_scope).toEqual([]);
      // The rows keep the ids for a restore.
      const stored = await db.tenant(a.orgId, ({ models, transaction }) => models.ApiToken.findOne({ where: { id: only.id }, transaction }));
      expect(stored?.envScope).toEqual([archivedEnv]);
      expect((await call(api, probePath(a), { method: 'POST', authorization: bearer(both.token) })).body['env_scope']).toEqual([devEnv]);
      // A token of only an archived environment never becomes a token of every environment.
      const lone = await call(api, probePath(a), { method: 'POST', authorization: bearer(only.token) });
      if (lone.status === 201) expect(lone.body['env_scope']).toEqual([]);
      else expect(lone.status).toBe(403);
    } finally {
      await setArchived(null);
    }
    expect((await call(api, probePath(a), { method: 'POST', authorization: bearer(both.token) })).body['env_scope']).toEqual([devEnv, archivedEnv]);
  });

  it('a creator who leaves the company leaves the token without any right', async () => {
    const creator = await createPerson(db);
    await addMember(db, a, creator, 'admin');
    const made = await createToken(creator, a, {});
    await db.tenant(a.orgId, ({ models, transaction }) => models.Membership.destroy({ where: { userId: creator.userId }, transaction }));
    const row = await db.tenant(a.orgId, ({ models, transaction }) => models.ApiToken.findOne({ where: { id: made.id }, transaction }));
    expect(row?.createdBy).toBeNull();
    const answer = await call(api, probePath(a), { method: 'POST', authorization: bearer(made.token) });
    expect(answer.status).toBe(403);
    expect(answer.body.error?.code).toBe('insufficient_scope');
  });

  it('an expired token is refused', async () => {
    const made = await createToken(admin, a, { expires_at: new Date(api.now().getTime() + 3_600_000).toISOString() });
    expect((await call(api, probePath(a), { method: 'POST', authorization: bearer(made.token) })).status).toBe(201);
    api.advance(2 * 3_600_000);
    try {
      const answer = await call(api, probePath(a), { method: 'POST', authorization: bearer(made.token) });
      expect(answer.status).toBe(401);
      expect(answer.body.error?.code).toBe('token_expired');
    } finally {
      api.advance(-2 * 3_600_000);
    }
  });

  it('a malformed or unknown value with our prefix is refused, never passed to another way', async () => {
    for (const value of ['dz_ci_nonsense', `dz_ci_${'a'.repeat(49)}`, `dz_tf_${'B'.repeat(49)}`]) {
      const answer = await call(api, probePath(a), { method: 'POST', authorization: bearer(value) });
      expect(answer.status).toBe(401);
      expect(answer.body.error?.code).toBe('token_invalid');
    }
  });
});
