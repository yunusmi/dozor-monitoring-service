// The secrets endpoints over HTTP against the real database of a slot (the shared test/vitest.integration.config.ts collects it).
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { Secret } from '@dozor/contracts/secrets';
import { decrypt, encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret as Hidden } from '@dozor/crypto/redact';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuthority } from '../../../../../packages/checkers/src/data-shared/testing/pki.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import type { JsonObject } from '@dozor/database/models/core';
import { createApi } from '../../app/bootstrap.ts';
import type { TenantScope } from '@dozor/database/client';
import type { ApiDatabase, ApiModels, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { shownValueEnvIds } from './access.ts';
import { apiModule as secrets } from './module.ts';
import { caExpiries } from './store.ts';
import { channelUses } from './usage.ts';

const USER_HEADER = 'x-test-user';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers[USER_HEADER];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

@Module({ providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class AuthModule {}

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string; message?: string } };
}

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;
let admin: Person;
let engineer: Person;
let limitedAdmin: Person;
let stranger: Person;
let a: Company;
let b: Company;
let devEnv: string;
let serviceId: string;
const keyring = parseKeyring(KEY);
/** Every log line of the API during the run. */
const logged: string[] = [];
const authority = createAuthority('T-033 integration CA');
const CA_PEM = authority.issue({ name: 'db', notAfter: new Date(Date.UTC(2028, 1, 1)) }).certPem;

interface CallOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly key?: string;
  readonly user?: Person;
  readonly company?: Company | null;
}

async function call(path: string, options: CallOptions = {}): Promise<Answer> {
  const headers: Record<string, string> = {};
  const company = options.company === undefined ? a : options.company;
  if (company !== null) headers['x-dozor-org'] = company.slug;
  headers[USER_HEADER] = (options.user ?? admin).userId;
  if (options.key !== undefined) headers['idempotency-key'] = options.key;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  return { status: response.status, text, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

const create = (body: unknown, options: CallOptions = {}): Promise<Answer> => call('/secrets', { method: 'POST', key: randomUUID(), body, ...options });
const patch = (id: string, body: unknown, options: CallOptions = {}): Promise<Answer> => call(`/secrets/${id}`, { method: 'PATCH', body, ...options });

async function addCheck(company: Company, kind: string, config: JsonObject): Promise<string> {
  return db.tenant(company.orgId, async ({ models, transaction, orgId }) => {
    const row = await models.Check.create({ orgId, serviceId, kind: kind as 'http', config, runFrom: ['fra'] }, { transaction });
    return row.id;
  });
}

async function storedValues(company: Company, secretId: string): Promise<Map<string | null, string>> {
  return db.tenant(company.orgId, async ({ models, transaction, orgId }) => {
    const rows = await models.SecretValue.findAll({ where: { secretId }, transaction });
    return new Map(rows.map((row) => [row.envId, decrypt(keyring, { purpose: 'secret-value', orgId, secretId, environmentId: row.envId }, row.valueEnc).expose()]));
  });
}

async function auditOf(company: Company, objectId: string): Promise<{ action: string; diff: unknown; envId: string | null }[]> {
  return db.tenant(company.orgId, async ({ models, transaction }) => {
    const rows = await models.AuditLog.findAll({ where: { objectId }, order: [['at', 'ASC']], transaction });
    return rows.map((row) => ({ action: row.action, diff: row.diff, envId: row.envId }));
  });
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  admin = await createPerson(db);
  engineer = await createPerson(db);
  limitedAdmin = await createPerson(db);
  stranger = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, stranger);
  await addMember(db, a, admin, 'admin');
  await addMember(db, a, engineer, 'engineer');
  await addMember(db, a, limitedAdmin, 'admin', [a.envId]);
  ({ devEnv, serviceId } = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
    const env = await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction });
    const service = await models.Service.create({ orgId, name: 'gateway', type: 'http' }, { transaction });
    await models.ServiceEnv.create({ orgId, serviceId: service.id, envId: a.envId, baseUrl: 'https://gw.example.com' }, { transaction });
    return { devEnv: env.id, serviceId: service.id };
  }));
  app = await createApi({
    database: db,
    keyring,
    logger: createLogger((_level, line) => {
      logged.push(line);
      if (process.env['T033_DEBUG'] === '1') process.stderr.write(`${line}
`);
    }),
    modules: [secrets, { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('values are write-only and per environment', () => {
  it('create encrypts each value for its place; the answer, a replay and the audit hold no value', async () => {
    const key = randomUUID();
    const body = { name: 'pg-password', type: 'password', values: [{ env_id: null, value: 'default-pass-1' }, { env_id: devEnv.toUpperCase(), value: 'dev-pass-1' }] };
    const created = await create(body, { key });
    expect(created.status).toBe(201);
    const secret = Secret.parse(created.body);
    expect(secret).toMatchObject({ name: 'pg-password', type: 'password', used_by: [], value_env_ids: [null, devEnv] });
    expect(created.text).not.toMatch(/pass-1/);

    const values = await storedValues(a, secret.id);
    expect(values.get(null)).toBe('default-pass-1');
    expect(values.get(devEnv)).toBe('dev-pass-1');

    const replay = await create(body, { key });
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(created.body);
    expect(replay.text).not.toMatch(/pass-1/);

    const audit = await auditOf(a, secret.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.action).toBe('secrets.create');
    const diff = JSON.stringify(audit[0]?.diff);
    expect(diff).toContain('pg-password');
    expect(diff).toContain(devEnv);
    expect(diff).not.toMatch(/pass-1|value_enc/);
  });

  it('a rotation replaces one value, keeps the others, moves updated_at and audits the environment', async () => {
    const created = Secret.parse((await create({ name: 'rotated', type: 'token', values: [{ env_id: null, value: 'tok-default' }, { env_id: a.envId, value: 'tok-prod-1' }] })).body);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const rotated = await patch(created.id, { values: [{ env_id: a.envId, value: 'tok-prod-2' }] });
    expect(rotated.status).toBe(200);
    const after = Secret.parse(rotated.body);
    expect(after.value_env_ids).toEqual([null, a.envId]);
    expect(Date.parse(after.updated_at)).toBeGreaterThan(Date.parse(created.updated_at));
    expect(rotated.text).not.toContain('tok-');
    const values = await storedValues(a, created.id);
    expect(values.get(a.envId)).toBe('tok-prod-2');
    expect(values.get(null)).toBe('tok-default');
    const audit = await auditOf(a, created.id);
    expect(audit[1]).toMatchObject({ action: 'secrets.update', envId: a.envId, diff: { before: {}, after: { rotated: [a.envId] } } });
    expect(JSON.stringify(audit)).not.toContain('tok-');
  });

  it('a new environment value is added; environments of another company or named twice are refused', async () => {
    const created = Secret.parse((await create({ name: 'per-env', type: 'password', values: [{ env_id: a.envId, value: 'p1' }] })).body);
    const added = await patch(created.id, { values: [{ env_id: devEnv, value: 'p2' }] });
    expect(Secret.parse(added.body).value_env_ids).toEqual([a.envId, devEnv].sort());
    const foreign = await patch(created.id, { values: [{ env_id: b.envId, value: 'p3' }] });
    expect(foreign.status).toBe(400);
    expect(foreign.body.error).toMatchObject({ code: 'validation_failed', field: 'body.values.0.env_id' });
    const twice = await create({ name: 'twice', type: 'password', values: [{ env_id: null, value: 'x' }, { env_id: null, value: 'y' }] });
    expect(twice.body.error).toMatchObject({ code: 'validation_failed', field: 'body.values.1.env_id' });
  });

  it('a name is unique in the company, not across companies', async () => {
    const first = await create({ name: 'shared-name', type: 'token', values: [{ env_id: null, value: 'v' }] });
    expect(first.status).toBe(201);
    const again = await create({ name: 'shared-name', type: 'token', values: [{ env_id: null, value: 'v' }] });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'conflict', field: 'body.name' });
    const other = await create({ name: 'shared-name', type: 'token', values: [{ env_id: null, value: 'v' }] }, { user: stranger, company: b });
    expect(other.status).toBe(201);
  });
});

describe('types', () => {
  it('PATCH judges values by the STORED type when the body does not repeat it', async () => {
    const login = Secret.parse((await create({ name: 'rmq-login', type: 'login', values: [{ env_id: null, value: 'monitor:secret' }] })).body);
    const bad = await patch(login.id, { values: [{ env_id: null, value: 'no-colon' }] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({ code: 'validation_failed', field: 'body.values.0.value' });
    expect(bad.text).not.toContain('no-colon');
    expect((await patch(login.id, { values: [{ env_id: null, value: 'monitor:other' }] })).status).toBe(200);
  });

  it('a type change re-reads the values that stay', async () => {
    const plain = Secret.parse((await create({ name: 'to-login', type: 'password', values: [{ env_id: null, value: 'no-colon' }] })).body);
    const refused = await patch(plain.id, { type: 'login' });
    expect(refused.body.error).toMatchObject({ code: 'validation_failed', field: 'body.type' });
    const withValue = await patch(plain.id, { type: 'login', values: [{ env_id: null, value: 'user:pw' }] });
    expect(Secret.parse(withValue.body).type).toBe('login');
  });

  it('a CA is read as certificates once when it is saved', async () => {
    const broken = await create({ name: 'broken-ca', type: 'ca_cert', values: [{ env_id: null, value: `# comment\n${CA_PEM}` }] });
    expect(broken.status).toBe(400);
    expect(broken.body.error).toMatchObject({ code: 'validation_failed', field: 'body.values.0.value' });
    const good = await create({ name: 'db-ca', type: 'ca_cert', values: [{ env_id: null, value: CA_PEM }] });
    expect(good.status).toBe(201);
    const listed = await call('/secrets');
    expect(listed.status).toBe(200);
    expect(listed.text).not.toContain('BEGIN');
  });
});

describe('used_by and the uses of a secret', () => {
  let tokenId: string;
  let headerCheck: string;
  let pgCheck: string;

  beforeAll(async () => {
    tokenId = Secret.parse((await create({ name: 'gw-token', type: 'token', values: [{ env_id: null, value: 'abc' }] })).body).id;
    headerCheck = await addCheck(a, 'http', { method: 'GET', path: '/health', headers: [{ k: 'Authorization', secret: 'gw-token', prefix: 'Bearer ' }], expect: { status: 200 } });
    pgCheck = await addCheck(a, 'postgres', { host: 'db.example.com', port: 5432, db: 'app', user: 'monitor', password: { secret: 'pg-password' }, ssl: true, reject_unauthorized: true, ca: { secret: 'db-ca' } });
  });

  it('used_by lists the checks that reference each secret, at any depth of the config', async () => {
    const rows = Secret.array().parse((await call('/secrets')).body);
    const byName = new Map(rows.map((row) => [row.name, row]));
    expect(byName.get('gw-token')?.used_by).toEqual([headerCheck]);
    expect(byName.get('pg-password')?.used_by).toEqual([pgCheck]);
    expect(byName.get('db-ca')?.used_by).toEqual([pgCheck]);
    expect(byName.get('rotated')?.used_by).toEqual([]);
    expect(rows.map((row) => row.name)).toEqual([...rows.map((row) => row.name)].sort());
  });

  it('a rotation that a header could not carry is refused (secretHeaderIssues), a fitting one passes', async () => {
    const refused = await patch(tokenId, { values: [{ env_id: null, value: 'pasted\n' }] });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({ code: 'validation_failed', field: 'body.values.0.value' });
    expect((await storedValues(a, tokenId)).get(null)).toBe('abc');
    expect((await patch(tokenId, { values: [{ env_id: null, value: 'def.ghi' }] })).status).toBe(200);
  });

  it('a secret created under a name a header already uses is checked the same way', async () => {
    await addCheck(a, 'http', { method: 'GET', path: '/ready', headers: [{ k: 'X-Api-Key', secret: 'later-key' }], expect: { status: 200 } });
    const refused = await create({ name: 'later-key', type: 'token', values: [{ env_id: null, value: 'two\nlines' }] });
    expect(refused.body.error).toMatchObject({ code: 'validation_failed', field: 'body.values.0.value' });
  });

  it('a used secret keeps its name and type; deleting it is allowed', async () => {
    const renamed = await patch(tokenId, { name: 'gw-token-2' });
    expect(renamed.status).toBe(409);
    expect(renamed.body.error).toMatchObject({ code: 'conflict', field: 'body.name' });
    const retyped = await patch(tokenId, { type: 'password' });
    expect(retyped.body.error).toMatchObject({ code: 'conflict', field: 'body.type' });
    const unused = Secret.parse((await create({ name: 'free', type: 'token', values: [{ env_id: null, value: 'v' }] })).body);
    expect(Secret.parse((await patch(unused.id, { name: 'free-2' })).body).name).toBe('free-2');

    const removed = await call(`/secrets/${tokenId}`, { method: 'DELETE' });
    expect(removed.status).toBe(204);
    expect((await storedValues(a, tokenId)).size).toBe(0);
    const audit = await auditOf(a, tokenId);
    expect(audit.at(-1)).toMatchObject({ action: 'secrets.delete' });
    expect((await call(`/secrets/${tokenId}`, { method: 'DELETE' })).status).toBe(404);
  });
});

describe('who', () => {
  it('admin only (Q-54 provisional); a limited admin is refused by the central check until T-147', async () => {
    expect((await call('/secrets', { user: owner })).status).toBe(200);
    const engineerList = await call('/secrets', { user: engineer });
    expect(engineerList.status).toBe(403);
    expect(engineerList.body.error?.code).toBe('forbidden');
    const limited = await call('/secrets', { user: limitedAdmin });
    expect(limited.status).toBe(403);
    expect(limited.body.error?.code).toBe('env_scope_denied');
  });

  it('another company never sees or changes them', async () => {
    const mine = Secret.parse((await create({ name: 'private', type: 'token', values: [{ env_id: null, value: 'v' }] })).body);
    const theirs = Secret.array().parse((await call('/secrets', { user: stranger, company: b })).body);
    expect(theirs.map((row) => row.id)).not.toContain(mine.id);
    expect((await patch(mine.id, { values: [{ env_id: null, value: 'w' }] }, { user: stranger, company: b })).status).toBe(404);
    expect((await call(`/secrets/${mine.id}`, { method: 'DELETE', user: stranger, company: b })).status).toBe(404);
    // Not a member: the foundation does not even tell that the company exists.
    expect((await call('/secrets', { user: stranger, company: a })).status).toBe(404);
  });

  it('the company is named by X-Dozor-Org (Q-46)', async () => {
    const answer = await call('/secrets', { company: null });
    expect(answer.status).toBe(400);
    expect(answer.body.error?.field).toBe('header.x-dozor-org');
  });
});

describe('concurrency and logs', () => {
  it('a type change and a rotation at once never store a value that does not fit the type (FOR NO KEY UPDATE)', async () => {
    // Without the row lock both requests can read the old state and both succeed: a login secret holding "nocolon".
    for (let round = 0; round < 5; round += 1) {
      const id = Secret.parse((await create({ name: `race-${String(round)}`, type: 'password', values: [{ env_id: null, value: 'user:pw' }] })).body).id;
      const [retype, rotate] = await Promise.all([patch(id, { type: 'login' }), patch(id, { values: [{ env_id: null, value: 'nocolon' }] })]);
      const statuses = [retype.status, rotate.status].sort();
      expect(statuses).toEqual([200, 400]);
      const refused = retype.status === 400 ? retype : rotate;
      expect(refused.body.error?.code).toBe('validation_failed');
      const stored = (await storedValues(a, id)).get(null);
      const type = Secret.array().parse((await call('/secrets')).body).find((row) => row.id === id)?.type;
      expect(type === 'login' ? stored === 'user:pw' : stored === 'nocolon').toBe(true);
    }
  });

  it('no value sent in this run reached a log line', () => {
    const text = logged.join('\n');
    for (const value of ['pass-1', 'tok-prod', 'monitor:', 'nocolon', 'pasted', 'BEGIN']) expect(text).not.toContain(value);
  });
});

/** Holds a row lock in a transaction of its own until `release`; resolves once the lock is taken. */
async function holding(orgId: string, lock: (scope: TenantScope<ApiModels>) => Promise<unknown>): Promise<{ release: () => void; done: Promise<void> }> {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let taken: () => void = () => undefined;
  const isTaken = new Promise<void>((resolve) => {
    taken = resolve;
  });
  const done = db.tenant(orgId, async (scope) => {
    await lock(scope);
    taken();
    await gate;
  });
  await isTaken;
  return { release, done };
}

const pause = (ms: number): Promise<'waiting'> => new Promise((resolve) => setTimeout(() => resolve('waiting'), ms));

describe('review round 1', () => {
  it('the cap of 1000 secrets holds for two creations at once (lock on the company row)', async () => {
    const boss = await createPerson(db);
    const c = await createCompany(db, boss);
    await db.tenant(c.orgId, ({ models, transaction, orgId }) =>
      models.Secret.bulkCreate(Array.from({ length: 999 }, (_, i) => ({ orgId, name: `seed-${String(i)}`, type: 'token' as const })), { transaction }),
    );
    // The company row is held while both requests queue on it: without the lock both would count 999 and both would be created.
    const held = await holding(c.orgId, ({ models, transaction, orgId }) => models.Org.findOne({ where: { id: orgId }, transaction, lock: transaction.LOCK.NO_KEY_UPDATE }));
    const both = Promise.all([
      create({ name: 'last-1', type: 'token', values: [{ env_id: null, value: 'v' }] }, { user: boss, company: c }),
      create({ name: 'last-2', type: 'token', values: [{ env_id: null, value: 'v' }] }, { user: boss, company: c }),
    ]);
    expect(await Promise.race([both.then(() => 'done' as const), pause(500)])).toBe('waiting');
    held.release();
    await held.done;
    const answers = await both;
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
    expect(answers.find((answer) => answer.status === 409)?.body.error?.code).toBe('limit_reached');
    expect(await db.tenant(c.orgId, ({ models, transaction }) => models.Secret.count({ transaction }))).toBe(1000);
  });

  it('a PATCH waits for another writer of the secret (FOR NO KEY UPDATE) and then applies', async () => {
    const id = Secret.parse((await create({ name: 'waits', type: 'token', values: [{ env_id: null, value: 'one' }] })).body).id;
    const held = await holding(a.orgId, ({ models, transaction }) => models.Secret.findOne({ where: { id }, transaction, lock: transaction.LOCK.NO_KEY_UPDATE }));
    const rotation = patch(id, { values: [{ env_id: null, value: 'two' }] });
    expect(await Promise.race([rotation.then(() => 'done' as const), pause(500)])).toBe('waiting');
    held.release();
    await held.done;
    expect((await rotation).status).toBe(200);
    expect((await storedValues(a, id)).get(null)).toBe('two');
  });

  it('a rename checks the values that stay against the header uses of the new name', async () => {
    const id = Secret.parse((await create({ name: 'renamable', type: 'token', values: [{ env_id: null, value: 'two\nlines' }] })).body).id;
    await addCheck(a, 'http', { method: 'GET', path: '/live', headers: [{ k: 'X-Auth-Token', secret: 'renamed-target' }], expect: { status: 200 } });
    const refused = await patch(id, { name: 'renamed-target' });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({ code: 'validation_failed', field: 'body.name' });
    expect((await patch(id, { name: 'renamed-target', values: [{ env_id: null, value: 'one-line' }] })).status).toBe(200);
  });

  it('a value that no longer decrypts is logged by its place and reason, never with a value', async () => {
    const ca = Secret.parse((await create({ name: 'lost-key-ca', type: 'ca_cert', values: [{ env_id: null, value: CA_PEM }] })).body).id;
    const token = Secret.parse((await create({ name: 'lost-key-token', type: 'token', values: [{ env_id: null, value: 'kept-token' }] })).body).id;
    const other = parseKeyring(`k9:active:${randomBytes(32).toString('base64')}`);
    await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
      for (const secretId of [ca, token]) {
        const valueEnc = encrypt(other, { purpose: 'secret-value', orgId, secretId, environmentId: null }, new Hidden('replaced'));
        // not_after NULL as for a value saved before the column (T-169): only then does a list decrypt the CA value.
        await models.SecretValue.update({ valueEnc, notAfter: null }, { where: { secretId }, transaction });
      }
    });
    const before = logged.length;
    expect((await call('/secrets')).status).toBe(200);
    const retype = await patch(token, { type: 'password' });
    expect(retype.body.error).toMatchObject({ code: 'validation_failed', field: 'body.type' });
    const lines = logged.slice(before).filter((line) => line.includes('secrets.value_unreadable'));
    expect(lines.some((line) => line.includes(ca) && line.includes('decrypt_failed'))).toBe(true);
    expect(lines.some((line) => line.includes(token) && line.includes('decrypt_failed'))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/replaced|kept-token|BEGIN/);
  });
});

interface StoredRow {
  readonly envId: string | null;
  readonly notAfter: Date | null;
  readonly updatedAt: Date;
}

async function storedRows(company: Company, secretId: string): Promise<Map<string | null, StoredRow>> {
  return db.tenant(company.orgId, async ({ models, transaction }) => {
    const rows = await models.SecretValue.findAll({ attributes: ['envId', 'notAfter', 'updatedAt'], where: { secretId }, transaction });
    return new Map(rows.map((row) => [row.envId, { envId: row.envId, notAfter: row.notAfter, updatedAt: row.updatedAt }]));
  });
}

/** Takes the stored expiry away, as for a CA value saved before migration 0003-03. */
async function forgetExpiry(company: Company, secretId: string): Promise<void> {
  await db.tenant(company.orgId, ({ models, transaction }) => models.SecretValue.update({ notAfter: null }, { where: { secretId }, transaction }));
}

const expiryOf = async (id: string): Promise<string | null | undefined> =>
  Secret.array().parse((await call('/secrets')).body).find((row) => row.id === id)?.ca_expires_at;

describe('secret_values.not_after (T-169)', () => {
  const SOON = new Date(Date.UTC(2027, 2, 1));
  const LATER = new Date(Date.UTC(2029, 2, 1));
  const soonPem = authority.issue({ name: 'soon', notAfter: SOON }).certPem;
  const laterPem = authority.issue({ name: 'later', notAfter: LATER }).certPem;

  it('a write stores the earliest expiry of each CA bundle, null for the other types', async () => {
    const ca = Secret.parse((await create({ name: 'na-ca', type: 'ca_cert', values: [{ env_id: null, value: `${laterPem}${soonPem}` }, { env_id: devEnv, value: laterPem }] })).body);
    expect(ca.ca_expires_at).toBe(SOON.toISOString());
    const rows = await storedRows(a, ca.id);
    expect(rows.get(null)?.notAfter).toEqual(SOON);
    expect(rows.get(devEnv)?.notAfter).toEqual(LATER);
    const token = Secret.parse((await create({ name: 'na-token', type: 'token', values: [{ env_id: null, value: 'tok' }] })).body);
    expect((await storedRows(a, token.id)).get(null)?.notAfter).toBeNull();

    // A rotation replaces the expiry with that of the new bundle.
    const rotated = Secret.parse((await patch(ca.id, { values: [{ env_id: null, value: laterPem }] })).body);
    expect(rotated.ca_expires_at).toBe(LATER.toISOString());
    expect((await storedRows(a, ca.id)).get(null)?.notAfter).toEqual(LATER);
  });

  it('a type change sets the expiry of the values that stay: null away from ca_cert, the reading into it', async () => {
    const id = Secret.parse((await create({ name: 'na-retype', type: 'ca_cert', values: [{ env_id: null, value: soonPem }] })).body).id;
    const asPassword = await patch(id, { type: 'password' });
    expect(asPassword.status).toBe(200);
    expect(Secret.parse(asPassword.body).ca_expires_at).toBeNull();
    expect((await storedRows(a, id)).get(null)?.notAfter).toBeNull();
    const back = await patch(id, { type: 'ca_cert' });
    expect(Secret.parse(back.body).ca_expires_at).toBe(SOON.toISOString());
    expect((await storedRows(a, id)).get(null)?.notAfter).toEqual(SOON);
  });

  it('a CA value without a stored expiry is read once by a list and written back, without moving updated_at', async () => {
    const id = Secret.parse((await create({ name: 'na-legacy', type: 'ca_cert', values: [{ env_id: null, value: soonPem }, { env_id: devEnv, value: laterPem }] })).body).id;
    await forgetExpiry(a, id);
    const before = await storedRows(a, id);
    const audits = (await auditOf(a, id)).length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await expiryOf(id)).toBe(SOON.toISOString());
    const after = await storedRows(a, id);
    expect(after.get(null)).toEqual({ ...before.get(null), notAfter: SOON });
    expect(after.get(devEnv)).toEqual({ ...before.get(devEnv), notAfter: LATER });
    expect((await auditOf(a, id)).length).toBe(audits);

    // From now on the list reads the column: an envelope that no longer decrypts is not even opened.
    const other = parseKeyring(`k8:active:${randomBytes(32).toString('base64')}`);
    await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
      const valueEnc = encrypt(other, { purpose: 'secret-value', orgId, secretId: id, environmentId: null }, new Hidden('replaced'));
      await models.SecretValue.update({ valueEnc }, { where: { secretId: id, envId: null }, transaction });
    });
    const lines = logged.length;
    expect(await expiryOf(id)).toBe(SOON.toISOString());
    expect(logged.slice(lines).filter((line) => line.includes(id))).toEqual([]);
  });

  it('the envelope moves updated_at, not_after alone does not (trigger of 0003-03)', async () => {
    const id = Secret.parse((await create({ name: 'na-touch', type: 'ca_cert', values: [{ env_id: null, value: soonPem }] })).body).id;
    const first = (await storedRows(a, id)).get(null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await db.tenant(a.orgId, ({ models, transaction }) => models.SecretValue.update({ notAfter: LATER }, { where: { secretId: id }, transaction }));
    expect((await storedRows(a, id)).get(null)?.updatedAt).toEqual(first?.updatedAt);
    await patch(id, { values: [{ env_id: null, value: laterPem }] });
    expect((await storedRows(a, id)).get(null)?.updatedAt.getTime()).toBeGreaterThan(first?.updatedAt.getTime() ?? Infinity);
  });

  it('a list never waits for a writer of the secret: it answers the date and leaves the write to a later list', async () => {
    const id = Secret.parse((await create({ name: 'na-busy', type: 'ca_cert', values: [{ env_id: null, value: soonPem }] })).body).id;
    await forgetExpiry(a, id);
    // A PATCH in flight holds the secret row (FOR NO KEY UPDATE); a FOR SHARE without SKIP LOCKED would wait for it.
    const held = await holding(a.orgId, ({ models, transaction }) => models.Secret.findOne({ where: { id }, transaction, lock: transaction.LOCK.NO_KEY_UPDATE }));
    try {
      const listed = call('/secrets').then((answer) => Secret.array().parse(answer.body).find((row) => row.id === id)?.ca_expires_at);
      expect(await Promise.race([listed, pause(5000)])).toBe(SOON.toISOString());
    } finally {
      held.release();
      await held.done;
    }
    expect((await storedRows(a, id)).get(null)?.notAfter).toBeNull();
    expect(await expiryOf(id)).toBe(SOON.toISOString());
    expect((await storedRows(a, id)).get(null)?.notAfter).toEqual(SOON);
  });

  it('a list never waits for a writer of the value row either', async () => {
    const id = Secret.parse((await create({ name: 'na-busy-row', type: 'ca_cert', values: [{ env_id: null, value: soonPem }] })).body).id;
    await forgetExpiry(a, id);
    const held = await holding(a.orgId, ({ models, transaction }) => models.SecretValue.findAll({ where: { secretId: id }, transaction, lock: transaction.LOCK.NO_KEY_UPDATE }));
    try {
      expect(await Promise.race([expiryOf(id), pause(5000)])).toBe(SOON.toISOString());
    } finally {
      held.release();
      await held.done;
    }
    expect((await storedRows(a, id)).get(null)?.notAfter).toBeNull();
  });
});

/**
 * The tenant scope with `hook` run once, right after the first read of secret_values: the first read of caExpiries, before the lazy
 * fill re-reads the rows. What the hook commits there is what another request did in between.
 */
function afterFirstRead(scope: TenantScope<ApiModels>, hook: () => Promise<void>): TenantScope<ApiModels> {
  let fired = false;
  const SecretValue = new Proxy(scope.models.SecretValue, {
    get(target, prop, receiver) {
      const original: unknown = Reflect.get(target, prop, receiver);
      if (prop !== 'findAll' || typeof original !== 'function') return original;
      return async (...args: unknown[]): Promise<unknown> => {
        const rows: unknown = await Reflect.apply(original, target, args);
        if (!fired) {
          fired = true;
          await hook();
        }
        return rows;
      };
    },
  });
  return { ...scope, models: { ...scope.models, SecretValue } };
}

describe('lazy fill of not_after (T-182)', () => {
  const SOON = new Date(Date.UTC(2027, 4, 1));
  const LATER = new Date(Date.UTC(2030, 4, 1));
  const soonPem = authority.issue({ name: 'fill-soon', notAfter: SOON }).certPem;
  const laterPem = authority.issue({ name: 'fill-later', notAfter: LATER }).certPem;
  /** Log lines of the direct calls of caExpiries below (the API has its own logger). */
  const lines: string[] = [];
  const logger = createLogger((_level, line) => {
    lines.push(line);
  });

  const legacyCa = async (name: string, values: { env_id: string | null; value: string }[]): Promise<string> => {
    const id = Secret.parse((await create({ name, type: 'ca_cert', values })).body).id;
    await forgetExpiry(a, id);
    return id;
  };
  const writeDate = (id: string, notAfter: Date): Promise<unknown> =>
    db.tenant(a.orgId, ({ models, transaction }) => models.SecretValue.update({ notAfter }, { where: { secretId: id, envId: null }, transaction }));

  it('a date written by another request since the first read is answered as stored, not read again (locked re-read)', async () => {
    // The bundle says SOON; the other request wrote LATER. LATER in the answer: the row was neither decrypted nor written over.
    const id = await legacyCa('fill-raced', [{ env_id: null, value: soonPem }]);
    const before = lines.length;
    const answer = await db.tenant(a.orgId, (scope) =>
      caExpiries(
        afterFirstRead(scope, async () => {
          await writeDate(id, LATER);
        }),
        keyring,
        logger,
        [{ id, envIds: [null] }],
      ),
    );
    expect(answer.get(id)).toEqual(LATER);
    expect((await storedRows(a, id)).get(null)?.notAfter).toEqual(LATER);
    expect(lines.slice(before)).toEqual([]);
  });

  it('the same on the unlocked re-read: the row is held by a writer, the date it already committed is answered', async () => {
    const id = await legacyCa('fill-raced-held', [{ env_id: null, value: soonPem }]);
    const box: { held?: { release: () => void; done: Promise<void> } } = {};
    try {
      const answer = await db.tenant(a.orgId, (scope) =>
        caExpiries(
          afterFirstRead(scope, async () => {
            await writeDate(id, LATER);
            box.held = await holding(a.orgId, ({ models, transaction }) => models.SecretValue.findAll({ where: { secretId: id }, transaction, lock: transaction.LOCK.NO_KEY_UPDATE }));
          }),
          keyring,
          logger,
          [{ id, envIds: [null] }],
        ),
      );
      expect(answer.get(id)).toEqual(LATER);
      expect(box.held).toBeDefined();
    } finally {
      box.held?.release();
      await box.held?.done;
    }
    expect((await storedRows(a, id)).get(null)?.notAfter).toEqual(LATER);
  });

  it('a secret retyped since the first read is not read as a CA: no date and no false not_a_ca_bundle line', async () => {
    const id = await legacyCa('fill-retyped', [{ env_id: null, value: soonPem }]);
    const before = lines.length;
    const answer = await db.tenant(a.orgId, (scope) =>
      caExpiries(
        afterFirstRead(scope, async () => {
          // A PATCH that commits between the first read and the fill: the value is a password now.
          expect((await patch(id, { type: 'password', values: [{ env_id: null, value: 'plain-password' }] })).status).toBe(200);
        }),
        keyring,
        logger,
        [{ id, envIds: [null] }],
      ),
    );
    expect(answer.get(id)).toBeNull();
    expect(lines.slice(before)).toEqual([]);
    expect((await storedRows(a, id)).get(null)?.notAfter).toBeNull();
  });

  it('a reader limited to some environments fills only the rows it sees', async () => {
    // Default and dev expire SOON, the limited environment LATER: LATER in the answer means the hidden rows were not counted.
    const id = await legacyCa('fill-limited', [
      { env_id: null, value: soonPem },
      { env_id: a.envId, value: laterPem },
      { env_id: devEnv, value: soonPem },
    ]);
    const envIds = shownValueEnvIds([a.envId], [null, a.envId, devEnv]);
    expect(envIds).toEqual([a.envId]);
    const answer = await db.tenant(a.orgId, (scope) => caExpiries(scope, keyring, logger, [{ id, envIds }]));
    expect(answer.get(id)).toEqual(LATER);
    const rows = await storedRows(a, id);
    expect(rows.get(a.envId)?.notAfter).toEqual(LATER);
    expect(rows.get(null)?.notAfter).toBeNull();
    expect(rows.get(devEnv)?.notAfter).toBeNull();
  });

  it('many legacy rows are filled in one pass, each with its own date', async () => {
    const ids = [await legacyCa('fill-many-1', [{ env_id: null, value: soonPem }, { env_id: devEnv, value: laterPem }]), await legacyCa('fill-many-2', [{ env_id: null, value: laterPem }])];
    const answer = await db.tenant(a.orgId, (scope) => caExpiries(scope, keyring, logger, ids.map((id) => ({ id, envIds: [null, devEnv] }))));
    expect(ids.map((id) => answer.get(id))).toEqual([SOON, LATER]);
    const [first, second] = await Promise.all(ids.map((id) => storedRows(a, id)));
    expect([first?.get(null)?.notAfter, first?.get(devEnv)?.notAfter, second?.get(null)?.notAfter]).toEqual([SOON, LATER, LATER]);
  });
});

describe('archived environments (T-177)', () => {
  it('values of an archived environment are kept, not shown (INTERIM hidden) and not written; a restore shows them again', async () => {
    const archivedEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
      const env = await models.Environment.create({ orgId, name: 'Soon archived', key: 'soon-archived', oncallEnabled: false }, { transaction });
      return env.id;
    });
    const setArchived = (at: Date | null): Promise<unknown> =>
      db.tenant(a.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt: at }, { where: { id: archivedEnv }, transaction }));
    const created = Secret.parse((await create({ name: 'archived-env', type: 'password', values: [{ env_id: null, value: 'd' }, { env_id: archivedEnv, value: 'x1' }] })).body);
    expect(created.value_env_ids).toEqual([null, archivedEnv]);
    await setArchived(new Date());
    try {
      const listed = Secret.array().parse((await call('/secrets')).body).find((s) => s.id === created.id);
      expect(listed?.value_env_ids).toEqual([null]);
      for (const answer of [
        await patch(created.id, { values: [{ env_id: archivedEnv, value: 'x2' }] }),
        await create({ name: 'archived-env-2', type: 'password', values: [{ env_id: archivedEnv, value: 'y' }] }),
      ]) {
        expect(answer.status).toBe(400);
        expect(answer.body.error).toMatchObject({ code: 'validation_failed', field: 'body.values.0.env_id' });
      }
      expect((await storedValues(a, created.id)).get(archivedEnv)).toBe('x1');
      // A rename answers without the archived place; the value stays stored.
      const renamed = await patch(created.id, { name: 'archived-env-renamed' });
      expect(Secret.parse(renamed.body).value_env_ids).toEqual([null]);
      expect((await storedValues(a, created.id)).get(archivedEnv)).toBe('x1');
    } finally {
      await setArchived(null);
    }
    expect(Secret.array().parse((await call('/secrets')).body).find((s) => s.id === created.id)?.value_env_ids).toEqual([null, archivedEnv]);
  });
});

/** A channel row as the channels API stores it (alerting store.ts); the secret is a reference by name. */
async function addChannel(company: Company, type: 'webhook' | 'email' | 'telegram', config: JsonObject, name?: string, enabled = true): Promise<string> {
  const id = randomUUID();
  await db.tenant(company.orgId, (scope) =>
    scope.query('INSERT INTO notification_channels (org_id, id, type, name, config, enabled) VALUES ($1, $2, $3, $4, $5::jsonb, $6)', [
      scope.orgId,
      id,
      type,
      name ?? `channel-${id.slice(0, 8)}`,
      JSON.stringify(config),
      enabled,
    ]),
  );
  return id;
}

const dropChannel = (company: Company, id: string): Promise<unknown> =>
  db.tenant(company.orgId, (scope) => scope.query('DELETE FROM notification_channels WHERE org_id = $1 AND id = $2', [scope.orgId, id]));

const LONG_KEY = 'a-signing-key-of-32-bytes-length';

describe('webhook channels that sign with a secret (T-177, found during T-339)', () => {
  it('a value a channel could not sign with is refused on rotation and on create under the name; a fitting one passes', async () => {
    const id = Secret.parse((await create({ name: 'hook-sign', type: 'token', values: [{ env_id: null, value: LONG_KEY }] })).body).id;
    await addChannel(a, 'webhook', { url: 'https://hooks.example.com/a', hmac_secret: { secret: 'hook-sign' } });
    const short = await patch(id, { values: [{ env_id: null, value: 'too-short' }] });
    expect(short.status).toBe(400);
    expect(short.body.error).toMatchObject({ code: 'validation_failed', field: 'body.values.0.value' });
    expect(short.text).not.toContain('too-short');
    expect((await storedValues(a, id)).get(null)).toBe(LONG_KEY);
    // Every environment value is checked, not only the default.
    expect((await patch(id, { values: [{ env_id: devEnv, value: 'short-dev' }] })).body.error).toMatchObject({ field: 'body.values.0.value' });
    expect((await patch(id, { values: [{ env_id: devEnv, value: `${LONG_KEY}-dev` }] })).status).toBe(200);

    // A channel that names a secret not created yet (or deleted before this rule): the creation is checked the same way.
    await addChannel(a, 'webhook', { url: 'https://hooks.example.com/b', hmac_secret: { secret: 'hook-later' } });
    const early = await create({ name: 'hook-later', type: 'token', values: [{ env_id: null, value: 'tiny' }] });
    expect(early.body.error).toMatchObject({ code: 'validation_failed', field: 'body.values.0.value' });
    expect((await create({ name: 'hook-later', type: 'token', values: [{ env_id: null, value: LONG_KEY }] })).status).toBe(201);
  });

  it('a secret a channel signs with keeps its name and type and is not deleted; free again once the channel is gone', async () => {
    const id = Secret.parse((await create({ name: 'hook-kept', type: 'password', values: [{ env_id: null, value: LONG_KEY }] })).body).id;
    const channel = await addChannel(a, 'webhook', { url: 'https://hooks.example.com/c', hmac_secret: { secret: 'hook-kept' } }, 'Kept hook');
    const renamed = await patch(id, { name: 'hook-kept-2' });
    expect(renamed.status).toBe(409);
    expect(renamed.body.error).toMatchObject({ code: 'conflict', field: 'body.name' });
    // Named since T-370; the URL of the channel and the key it signs with are not.
    expect(renamed.body.error?.message).toBe('notification channels use this secret: "Kept hook" (webhook); change them first');
    expect(renamed.text).not.toContain('hooks.example.com');
    expect(renamed.text).not.toContain(LONG_KEY);
    const retyped = await patch(id, { type: 'token' });
    expect(retyped.status).toBe(409);
    expect(retyped.body.error).toMatchObject({ code: 'conflict', field: 'body.type' });
    const removed = await call(`/secrets/${id}`, { method: 'DELETE' });
    expect(removed.status).toBe(409);
    expect(removed.body.error?.code).toBe('conflict');
    expect((await storedValues(a, id)).get(null)).toBe(LONG_KEY);
    expect((await auditOf(a, id)).map((row) => row.action)).toEqual(['secrets.create']);

    await dropChannel(a, channel);
    expect(Secret.parse((await patch(id, { name: 'hook-kept-2' })).body).name).toBe('hook-kept-2');
    expect((await call(`/secrets/${id}`, { method: 'DELETE' })).status).toBe(204);
  });

  it('only webhook channels of the same company count', async () => {
    // Another company signs with a secret of the same name; a non-webhook channel names it in the same place.
    await addChannel(b, 'webhook', { url: 'https://hooks.example.com/d', hmac_secret: { secret: 'hook-free' } });
    await addChannel(a, 'email', { addresses: ['ops@example.com'], hmac_secret: { secret: 'hook-free' } });
    const id = Secret.parse((await create({ name: 'hook-free', type: 'token', values: [{ env_id: null, value: 'short' }] })).body).id;
    expect((await patch(id, { values: [{ env_id: null, value: 'still-short' }] })).status).toBe(200);
    expect((await call(`/secrets/${id}`, { method: 'DELETE' })).status).toBe(204);
  });

  it('a delete waits for a channel save that holds the secret (FOR SHARE), then sees the channel', async () => {
    const id = Secret.parse((await create({ name: 'hook-race', type: 'token', values: [{ env_id: null, value: LONG_KEY }] })).body).id;
    let channelId = '';
    const held = await holding(a.orgId, async (scope) => {
      await scope.models.Secret.findOne({ where: { id }, transaction: scope.transaction, lock: scope.transaction.LOCK.SHARE });
      channelId = randomUUID();
      await scope.query("INSERT INTO notification_channels (org_id, id, type, name, config, enabled) VALUES ($1, $2, 'webhook', 'raced', $3::jsonb, true)", [
        scope.orgId,
        channelId,
        JSON.stringify({ url: 'https://hooks.example.com/e', hmac_secret: { secret: 'hook-race' } }),
      ]);
    });
    const removal = call(`/secrets/${id}`, { method: 'DELETE' });
    expect(await Promise.race([removal.then(() => 'done' as const), pause(500)])).toBe('waiting');
    held.release();
    await held.done;
    expect((await removal).status).toBe(409);
    await dropChannel(a, channelId);
    expect((await call(`/secrets/${id}`, { method: 'DELETE' })).status).toBe(204);
  });
});

/** Of the BotFather form (not a real token): the only value the channels API accepts for `bot_token`. */
const BOT_TOKEN_VALUE = '123456:ABCdefGhIJKlmnoPQRstuVWXyz0123456';
const OTHER_BOT_TOKEN = '654321:ZYXwvuTSRqponMLKjihGFEdcba9876543';

describe('telegram channels whose company bot is a secret (T-370, owner answer to T-177 of 2026-12-20)', () => {
  it('the uses list holds the telegram channels with the webhook ones, by name, with the counts of each kind', async () => {
    const tg = await addChannel(a, 'telegram', { chat_id: '-100123', bot_token: { secret: 'bot-listed' } }, 'Ops bot');
    const off = await addChannel(a, 'telegram', { chat_id: '-100124', bot_token: { secret: 'bot-listed' } }, 'Night bot', false);
    const hook = await addChannel(a, 'webhook', { url: 'https://hooks.example.com/l', hmac_secret: { secret: 'bot-listed' } }, 'Alpha hook');
    const uses = await db.tenant(a.orgId, (scope) => channelUses(scope, 'bot-listed'));
    expect(uses).toEqual({
      named: [
        { id: hook, name: 'Alpha hook', type: 'webhook' },
        { id: off, name: 'Night bot', type: 'telegram' },
        { id: tg, name: 'Ops bot', type: 'telegram' },
      ],
      webhooks: 1,
      telegrams: 2,
    });
    // Another company sees none of them.
    expect(await db.tenant(b.orgId, (scope) => channelUses(scope, 'bot-listed'))).toEqual({ named: [], webhooks: 0, telegrams: 0 });
    for (const id of [tg, off, hook]) await dropChannel(a, id);
    expect(await db.tenant(a.orgId, (scope) => channelUses(scope, 'bot-listed'))).toEqual({ named: [], webhooks: 0, telegrams: 0 });
  });

  it('a secret a telegram channel sends with keeps its name and type and is not deleted (409 naming the channel); free once it is gone', async () => {
    const id = Secret.parse((await create({ name: 'bot-kept', type: 'token', values: [{ env_id: null, value: BOT_TOKEN_VALUE }] })).body).id;
    const channel = await addChannel(a, 'telegram', { chat_id: '-100555', bot_token: { secret: 'bot-kept' } }, 'Kept bot');
    const expected = 'notification channels use this secret: "Kept bot" (telegram); change them first';
    const renamed = await patch(id, { name: 'bot-kept-2' });
    expect(renamed.status).toBe(409);
    expect(renamed.body.error).toMatchObject({ code: 'conflict', field: 'body.name', message: expected });
    const retyped = await patch(id, { type: 'password' });
    expect(retyped.status).toBe(409);
    expect(retyped.body.error).toMatchObject({ code: 'conflict', field: 'body.type', message: expected });
    const removed = await call(`/secrets/${id}`, { method: 'DELETE' });
    expect(removed.status).toBe(409);
    expect(removed.body.error).toEqual({ code: 'conflict', message: expected });
    for (const answer of [renamed, retyped, removed]) {
      expect(answer.text).not.toContain(BOT_TOKEN_VALUE);
      expect(answer.text).not.toContain('-100555');
    }
    // Nothing changed or was audited by the refusals; a rotation within the rule still passes.
    expect(Secret.array().parse((await call('/secrets')).body).find((s) => s.id === id)).toMatchObject({ name: 'bot-kept', type: 'token' });
    expect((await storedValues(a, id)).get(null)).toBe(BOT_TOKEN_VALUE);
    expect((await auditOf(a, id)).map((row) => row.action)).toEqual(['secrets.create']);

    await dropChannel(a, channel);
    expect(Secret.parse((await patch(id, { name: 'bot-kept-2' })).body).name).toBe('bot-kept-2');
    expect(Secret.parse((await patch(id, { type: 'password' })).body).type).toBe('password');
    expect((await call(`/secrets/${id}`, { method: 'DELETE' })).status).toBe(204);
  });

  it('a disabled telegram channel counts too: it can be switched on again', async () => {
    const id = Secret.parse((await create({ name: 'bot-off', type: 'token', values: [{ env_id: null, value: BOT_TOKEN_VALUE }] })).body).id;
    const channel = await addChannel(a, 'telegram', { chat_id: '-100556', bot_token: { secret: 'bot-off' } }, 'Off bot', false);
    expect((await call(`/secrets/${id}`, { method: 'DELETE' })).body.error).toMatchObject({ code: 'conflict', message: expect.stringContaining('"Off bot" (telegram)') as unknown });
    await dropChannel(a, channel);
    expect((await call(`/secrets/${id}`, { method: 'DELETE' })).status).toBe(204);
  });

  it('a value written under the name must be a bot token: rotation, every environment, a create under the name', async () => {
    const id = Secret.parse((await create({ name: 'bot-sign', type: 'token', values: [{ env_id: null, value: BOT_TOKEN_VALUE }] })).body).id;
    const channel = await addChannel(a, 'telegram', { chat_id: '-100557', bot_token: { secret: 'bot-sign' } });
    const bad = await patch(id, { values: [{ env_id: null, value: 'not-a-bot-token' }] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({ code: 'validation_failed', field: 'body.values.0.value' });
    expect(bad.text).not.toContain('not-a-bot-token');
    expect((await storedValues(a, id)).get(null)).toBe(BOT_TOKEN_VALUE);
    expect((await patch(id, { values: [{ env_id: devEnv, value: 'dev:short' }] })).body.error).toMatchObject({ field: 'body.values.0.value' });
    expect((await patch(id, { values: [{ env_id: devEnv, value: OTHER_BOT_TOKEN }] })).status).toBe(200);
    expect((await storedValues(a, id)).get(devEnv)).toBe(OTHER_BOT_TOKEN);

    // A channel that names a secret not created yet: the creation is checked the same way.
    const early = await addChannel(a, 'telegram', { chat_id: '-100558', bot_token: { secret: 'bot-later' } });
    const tiny = await create({ name: 'bot-later', type: 'token', values: [{ env_id: null, value: 'tiny' }] });
    expect(tiny.body.error).toMatchObject({ code: 'validation_failed', field: 'body.values.0.value' });
    expect((await create({ name: 'bot-later', type: 'token', values: [{ env_id: null, value: BOT_TOKEN_VALUE }] })).status).toBe(201);
    for (const ch of [channel, early]) await dropChannel(a, ch);
    expect(logged.join('\n')).not.toContain(BOT_TOKEN_VALUE);
    expect(logged.join('\n')).not.toContain(OTHER_BOT_TOKEN);
  });

  it('only telegram channels of the same company that name it as their bot count', async () => {
    // Another company's bot of the same name; a webhook with a `bot_token` member and a telegram channel with an `hmac_secret` member
    // (neither is a place the contract or the worker reads); a telegram channel of the shared bot.
    const others = [
      await addChannel(a, 'webhook', { url: 'https://hooks.example.com/t', bot_token: { secret: 'bot-free' } }),
      await addChannel(a, 'telegram', { chat_id: '-100559', hmac_secret: { secret: 'bot-free' } }),
      await addChannel(a, 'telegram', { chat_id: '-100560' }),
    ];
    await addChannel(b, 'telegram', { chat_id: '-100561', bot_token: { secret: 'bot-free' } });
    const id = Secret.parse((await create({ name: 'bot-free', type: 'token', values: [{ env_id: null, value: 'short' }] })).body).id;
    expect((await patch(id, { values: [{ env_id: null, value: 'still-short' }] })).status).toBe(200);
    expect((await patch(id, { name: 'bot-free-2' })).status).toBe(200);
    expect((await call(`/secrets/${id}`, { method: 'DELETE' })).status).toBe(204);
    for (const ch of others) await dropChannel(a, ch);
  });

  it('a refusal names the first channels by name over both kinds and says how many more', async () => {
    const id = Secret.parse((await create({ name: 'bot-many', type: 'token', values: [{ env_id: null, value: BOT_TOKEN_VALUE }] })).body).id;
    const channels = [
      ...(await Promise.all(['b-bot', 'd-bot', 'f-bot', 'g-bot'].map((name, i) => addChannel(a, 'telegram', { chat_id: `-10070${String(i)}`, bot_token: { secret: 'bot-many' } }, name)))),
      ...(await Promise.all(['a-hook', 'c-hook', 'e-hook'].map((name, i) => addChannel(a, 'webhook', { url: `https://hooks.example.com/m${String(i)}`, hmac_secret: { secret: 'bot-many' } }, name)))),
    ];
    const removed = await call(`/secrets/${id}`, { method: 'DELETE' });
    expect(removed.status).toBe(409);
    expect(removed.body.error?.message).toBe(
      'notification channels use this secret: "a-hook" (webhook), "b-bot" (telegram), "c-hook" (webhook), "d-bot" (telegram), "e-hook" (webhook) and 2 more; change them first',
    );
    for (const ch of channels) await dropChannel(a, ch);
    expect((await call(`/secrets/${id}`, { method: 'DELETE' })).status).toBe(204);
  });

  it('a delete waits for a telegram channel save that holds the secret (FOR SHARE), then sees the channel and names it', async () => {
    const id = Secret.parse((await create({ name: 'bot-race', type: 'token', values: [{ env_id: null, value: BOT_TOKEN_VALUE }] })).body).id;
    let channelId = '';
    const held = await holding(a.orgId, async (scope) => {
      await scope.models.Secret.findOne({ where: { id }, transaction: scope.transaction, lock: scope.transaction.LOCK.SHARE });
      channelId = randomUUID();
      await scope.query("INSERT INTO notification_channels (org_id, id, type, name, config, enabled) VALUES ($1, $2, 'telegram', 'Raced bot', $3::jsonb, true)", [
        scope.orgId,
        channelId,
        JSON.stringify({ chat_id: '-100600', bot_token: { secret: 'bot-race' } }),
      ]);
    });
    const removal = call(`/secrets/${id}`, { method: 'DELETE' });
    expect(await Promise.race([removal.then(() => 'done' as const), pause(500)])).toBe('waiting');
    held.release();
    await held.done;
    const answer = await removal;
    expect(answer.status).toBe(409);
    expect(answer.body.error).toEqual({ code: 'conflict', message: 'notification channels use this secret: "Raced bot" (telegram); change them first' });
    await dropChannel(a, channelId);
    expect((await call(`/secrets/${id}`, { method: 'DELETE' })).status).toBe(204);
  });

  it('a rename waits for a telegram channel save that holds the secret (FOR SHARE), then sees the channel', async () => {
    const id = Secret.parse((await create({ name: 'bot-race-2', type: 'token', values: [{ env_id: null, value: BOT_TOKEN_VALUE }] })).body).id;
    let channelId = '';
    const held = await holding(a.orgId, async (scope) => {
      await scope.models.Secret.findOne({ where: { id }, transaction: scope.transaction, lock: scope.transaction.LOCK.SHARE });
      channelId = randomUUID();
      await scope.query("INSERT INTO notification_channels (org_id, id, type, name, config, enabled) VALUES ($1, $2, 'telegram', 'Raced bot 2', $3::jsonb, true)", [
        scope.orgId,
        channelId,
        JSON.stringify({ chat_id: '-100601', bot_token: { secret: 'bot-race-2' } }),
      ]);
    });
    const renaming = patch(id, { name: 'bot-race-3' });
    expect(await Promise.race([renaming.then(() => 'done' as const), pause(500)])).toBe('waiting');
    held.release();
    await held.done;
    const answer = await renaming;
    expect(answer.status).toBe(409);
    expect(answer.body.error).toMatchObject({ code: 'conflict', field: 'body.name', message: expect.stringContaining('"Raced bot 2" (telegram)') as unknown });
    await dropChannel(a, channelId);
    expect((await call(`/secrets/${id}`, { method: 'DELETE' })).status).toBe(204);
  });
});
