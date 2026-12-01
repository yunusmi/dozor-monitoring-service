// Real failures of the database and of Sequelize: no value of a row, of a parameter or of the connection leaves the client, also inside
// the callback, also as `cause`.
import { inspect } from 'node:util';
import { BaseError } from 'sequelize';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DbError, uuidv7 } from '../index.ts';
import { type App, appDatabase, type Company, createCompany, envelope, failure, randomHash, raw, withClient } from './support.ts';

const SECRET = 'S3cr3t-Value-7731';

let db: App;
let a: Company;
beforeAll(async () => {
  db = appDatabase();
  a = await createCompany(db);
});
afterAll(async () => {
  await db.close();
});

/** Everything a logger could print of an error: message, stack, own and inherited properties, causes, JSON. */
function printed(error: unknown): string {
  const deep = inspect(error, { depth: 12, showHidden: true, getters: true });
  const json = JSON.stringify(error, (_key, value: unknown) =>
    value instanceof Error ? Object.fromEntries(Object.getOwnPropertyNames(value).map((key) => [key, Reflect.get(value, key)])) : value,
  );
  return `${deep}\n${String(error)}\n${json}\n${error instanceof Error ? (error.stack ?? '') : ''}`;
}
function expectClean(error: unknown, ...forbidden: string[]): void {
  const text = printed(error);
  for (const value of [SECRET, ...forbidden]) expect(text).not.toContain(value);
  // Neither the SQL nor anything a driver error holds.
  expect(text).not.toMatch(/INSERT INTO|SELECT |UPDATE |Failing row|Key \(/);
}

const service = (name: string, type: 'http' = 'http') => ({ orgId: a.orgId, name, type });

describe('errors of the database', () => {
  const cases: [string, string, (app: App) => Promise<unknown>][] = [
    [
      'unique_violation',
      'services_name_key',
      (app) =>
        app.tenant(a.orgId, async ({ models, transaction }) => {
          await models.Service.create(service(SECRET), { transaction });
          await models.Service.create(service(SECRET), { transaction });
        }),
    ],
    [
      'unique_violation',
      'services_name_key',
      (app) =>
        app.tenant(a.orgId, async ({ models, transaction }) => {
          await models.Service.bulkCreate([service(SECRET), service(SECRET)], { transaction });
        }),
    ],
    [
      'unique_violation',
      'services_name_key',
      (app) =>
        app.tenant(a.orgId, async ({ models, transaction }) => {
          await models.Service.bulkCreate([service(SECRET), service(SECRET)], { transaction, individualHooks: true });
        }),
    ],
    [
      'check_violation',
      'orgs_name_check',
      (app) => app.tenant(a.orgId, ({ models, transaction }) => models.Org.update({ name: SECRET.repeat(20) }, { where: {}, transaction })),
    ],
    [
      'foreign_key_violation',
      'service_deps_depends_on_fkey',
      (app) =>
        app.tenant(a.orgId, ({ query }) =>
          query(`INSERT INTO service_deps (org_id, service_id, depends_on_id, source) VALUES ($1, $2, $3, 'traffic')`, [
            a.orgId,
            a.serviceId,
            uuidv7(),
          ]),
        ),
    ],
    [
      'foreign_key_violation',
      'memberships_env_refs',
      (app) => app.tenant(a.orgId, ({ query }) => query(`UPDATE memberships SET scope_kind = 'list', env_scope = ARRAY[$1]::uuid[], role = 'admin'`, [uuidv7()])),
    ],
    [
      'not_null_violation',
      '',
      (app) => app.tenant(a.orgId, ({ query }) => query(`INSERT INTO services (org_id, id, name) VALUES ($1, $2, $3)`, [a.orgId, uuidv7(), SECRET])),
    ],
    ['invalid_value', '', (app) => app.tenant(a.orgId, ({ query }) => query('SELECT $1::uuid', [SECRET]))],
    ['invalid_value', '', (app) => app.tenant(a.orgId, ({ query }) => query(`SELECT '${SECRET}'::int`))],
    [
      'permission_denied',
      '',
      (app) =>
        app.tenant(a.orgId, ({ models, transaction }) => models.Service.create({ ...service(SECRET), orgId: uuidv7() }, { transaction })),
    ],
    ['timeout', '', (app) => app.tenant(a.orgId, { timeoutMs: 150 }, ({ query }) => query('SELECT count(*), $1::text FROM generate_series(1, 2000000000)', [SECRET]))],
  ];

  it.each(cases)('%s (%s) has a code, names and no values', async (code, constraint, work) => {
    const error = await failure(() => work(db));
    expect(error).toBeInstanceOf(DbError);
    expect(error).toMatchObject({ name: 'DbError', code, constraint: constraint === '' ? null : constraint });
    expect(error).not.toHaveProperty('cause');
    for (const key of ['sql', 'parameters', 'parent', 'original', 'errors', 'instance', 'fields', 'detail']) expect(error).not.toHaveProperty(key);
    expectClean(error);
  });

  it('inside the callback the errors of Sequelize have no values either', async () => {
    await db
      .tenant(a.orgId, async ({ models, transaction, query }) => {
        const t = { transaction };
        await models.Service.create(service(SECRET), t);
        const unique = await failure(() => models.Service.create(service(SECRET), t));
        expect(unique).toBeInstanceOf(BaseError);
        expectClean(unique);
        // The transaction is aborted now, every further statement fails the same clean way.
        expectClean(await failure(() => models.Service.findAll({ where: { name: SECRET }, ...t })));
        expectClean(await failure(() => query('SELECT $1::text', [SECRET])));
      })
      .catch((error: unknown) => expect(error).toMatchObject({ code: 'aborted_transaction' }));
  });

  it('a validation error of Sequelize does not carry the instance', async () => {
    await db.tenant(a.orgId, async ({ models, transaction }) => {
      const build = models.Service.build(service(SECRET));
      build.setDataValue('type', null as never);
      const error = await failure(() => build.save({ transaction }));
      expect(error).toMatchObject({ name: 'DbError', code: 'validation' });
      expectClean(error);
    });
  });

  it('a wrong value Sequelize refuses before the query does not carry it out of the scope', async () => {
    const error = await failure(() =>
      db.tenant(a.orgId, ({ models, transaction }) => models.Service.findAll({ where: { id: SECRET }, transaction })),
    );
    expect(error).toBeInstanceOf(DbError);
    expectClean(error);
  });

  it('an application error that wraps a database error is replaced, also deep in its causes', async () => {
    for (const wrap of [
      (inner: unknown) => new Error(`failed: ${SECRET}`, { cause: inner }),
      (inner: unknown) => new Error('outer', { cause: new Error(SECRET, { cause: inner }) }),
      (inner: unknown) => new AggregateError([new Error(SECRET), inner], SECRET),
    ]) {
      const error = await failure(() =>
        db.tenant(a.orgId, async ({ models, transaction }) => {
          try {
            await models.Service.findAll({ where: { id: SECRET }, transaction });
          } catch (inner) {
            throw wrap(inner);
          }
        }),
      );
      expect(error).toBeInstanceOf(DbError);
      expectClean(error);
    }
  });

  it('an own error of the application passes unchanged', async () => {
    class ConflictError extends Error {}
    const own = new ConflictError('taken');
    expect(await failure(() => db.tenant(a.orgId, () => Promise.reject(own)))).toBe(own);
  });

  it('secret values and hashes never appear in a violation', async () => {
    const valueEnc = envelope();
    const error = await failure(() =>
      db.tenant(a.orgId, ({ models, transaction }) =>
        models.SecretValue.create({ orgId: a.orgId, secretId: a.secretId, envId: null, valueEnc }, { transaction }),
      ),
    );
    expect(error).toMatchObject({ code: 'unique_violation', constraint: 'secret_values_secret_env_key' });
    expectClean(error, valueEnc.toString('hex'), valueEnc.toString('base64'), a.secretId, a.orgId);
    const tokenHash = randomHash();
    const twice = await failure(() =>
      db.tenant(a.orgId, async ({ models, transaction }) => {
        await models.Agent.create({ orgId: a.orgId, name: 'x', tokenHash, envIds: [a.envId] }, { transaction });
        await models.Agent.create({ orgId: a.orgId, name: 'y', tokenHash, envIds: [a.envId] }, { transaction });
      }),
    );
    expect(twice).toMatchObject({ constraint: 'agents_token_hash_key' });
    expectClean(twice, tokenHash.toString('hex'));
  });

  it('a violation in another company reveals nothing: the answer does not depend on it', async () => {
    const b = await createCompany(db);
    const attempt = (serviceId: string) =>
      failure(() =>
        db.tenant(a.orgId, ({ models, transaction }) =>
          models.ServiceEnv.create({ orgId: a.orgId, serviceId, envId: a.envId, baseUrl: null }, { transaction }),
        ),
      );
    const foreign = await attempt(b.serviceId);
    const unknown = await attempt(uuidv7());
    const plain = (error: unknown): object => ({ ...(error as DbError), message: String(error) });
    expect(plain(foreign)).toEqual(plain(unknown));
  });
});

describe('errors of the connection', () => {
  const broken: [string, Parameters<typeof appDatabase>[0]][] = [
    ['a closed port', { port: 1 }],
    ['an unknown host', { host: 'no-such-host.invalid' }],
    ['a wrong password', { password: SECRET }],
    ['an unknown database', { database: 'dozor_t022_missing' }],
  ];
  it.each(broken)('%s: no address, user, password or database in the error', async (_name, change) => {
    const app = appDatabase({ connectTimeoutMs: 5_000, acquireTimeoutMs: 8_000, ...change });
    try {
      const error = await failure(() => app.tenant(a.orgId, () => Promise.resolve(1)));
      expect(error).toBeInstanceOf(DbError);
      expect(['connection', 'timeout', 'unknown']).toContain((error as DbError).code);
      expectClean(error, 'dozor_app', 'dev-only', '127.0.0.1', 'no-such-host', 'dozor_t022');
    } finally {
      await app.close();
    }
  });

  it('a connection lost in the middle of a scope is an error without values and nothing is committed', async () => {
    const name = `lost-${Date.now()}`;
    const print = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = await failure(() =>
      db.tenant(a.orgId, async ({ models, transaction, query }) => {
        await models.Service.create(service(name), { transaction });
        const pid = (await raw({ transaction }, 'SELECT pg_backend_pid() AS pid'))[0]?.pid;
        await withClient('dozor_app', (client) => client.query('SELECT pg_terminate_backend($1)', [pid]));
        return query('SELECT $1::text', [SECRET]);
      }),
    );
    expect(error).toBeInstanceOf(DbError);
    expectClean(error, name);
    expect(print).not.toHaveBeenCalled();
    print.mockRestore();
    await db.tenant(a.orgId, async ({ models, transaction }) => expect(await models.Service.count({ where: { name }, transaction })).toBe(0));
  });
});

describe('a row that is printed', () => {
  it('has no hash, MAC or envelope in JSON, toJSON, inspect and a template, over every model', async () => {
    const b = await createCompany(db);
    const hidden = [b.agentHash, b.apiTokenHash, b.inviteHash, b.heartbeatHash, b.owner.sessionHash, b.owner.refreshHash, b.owner.resetHash, b.owner.pairingHash];
    const rows: object[] = [];
    await db.tenant(b.orgId, async ({ models, transaction }) => {
      rows.push(...(await models.Agent.findAll({ transaction })));
      rows.push(...(await models.ApiToken.findAll({ transaction })));
      rows.push(...(await models.Invite.findAll({ transaction })));
      rows.push(...(await models.SecretValue.findAll({ transaction })));
      rows.push(...(await models.IdempotencyKey.findAll({ transaction })));
      const checks = await models.Check.findAll({ transaction });
      rows.push(...checks);
      expect(checks.some((check) => check.heartbeatTokenHash?.equals(b.heartbeatHash) === true)).toBe(true);
    });
    await db.user(b.owner.userId, async ({ models, transaction }) => {
      rows.push(...(await models.Session.findAll({ transaction })));
      rows.push(...(await models.RefreshToken.findAll({ transaction })));
      rows.push(...(await models.PasswordResetToken.findAll({ transaction })));
      rows.push(...(await models.PairingCode.findAll({ transaction })));
      rows.push(...(await models.UserCredential.findAll({ transaction })));
      rows.push(...(await models.EmailCode.findAll({ transaction })));
      rows.push(...(await models.BackupCode.findAll({ transaction })));
    });
    expect(rows.length).toBeGreaterThanOrEqual(14);
    for (const row of rows) {
      const text = `${JSON.stringify(row)} ${inspect(row, { depth: 9, showHidden: false })} ${JSON.stringify({ before: row })}`;
      expect(text).not.toMatch(/argon2id|"type":"Buffer"|<Buffer|v1\.k1\./);
      for (const value of hidden) {
        expect(text).not.toContain(value.toString('hex'));
        expect(text).not.toContain(value.toString('base64'));
      }
    }
  });
});
