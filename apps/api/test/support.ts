// A test module on top of the foundation and the real database of a slot: endpoints of the tests (descriptors made with
// defineEndpoint of @dozor/contracts), a header authenticator, and fixtures written as dozor_app through the scopes.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Controller, Injectable, type INestApplication, Module } from '@nestjs/common';
import { defineEndpoint, NONE, OrgRef, PageQuery, Page, PUBLIC, text, USER, Uuid } from '@dozor/contracts/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createAppDatabase, parseDatabaseUrl, uuidv7 } from '@dozor/database/client';
import { z } from 'zod';
import type { AuthRequest, Authenticator, Principal } from '../src/app/auth.ts';
import { auditSnapshot } from '../src/app/audit.ts';
import { createApi, defineApiModels } from '../src/app/bootstrap.ts';
import { Ctx, Reply, type RequestContext } from '../src/app/context.ts';
import { ApiError } from '../src/app/errors.ts';
import { createLogger } from '../src/app/logger.ts';
import { findMemberByEmail } from '../src/app/members.ts';
import type { ApiModuleDefinition } from '../src/app/modules.ts';
import { decodeCursor, keysetQuery, toPage } from '../src/app/pagination.ts';
import { Route } from '../src/app/route.ts';
import type { ApiDatabase } from '../src/app/tokens.ts';
import { url } from './slots.ts';

export const KEY = `k1:active:${randomBytes(32).toString('base64')}`;

export const listEnvs = defineEndpoint({
  ...NONE,
  id: 'it.envs',
  action: 'view',
  method: 'GET',
  path: '/api/v1/it/environments',
  auth: USER,
  response: z.object({ org: Uuid, envs: z.array(Uuid) }),
  summary: 'environments of the company of the request',
});
export const createEnv = defineEndpoint({
  ...NONE,
  id: 'it.envs.create',
  action: 'environments.create',
  method: 'POST',
  path: '/api/v1/it/environments',
  auth: USER,
  minRole: 'admin',
  body: z.strictObject({ name: text(40, 1), key: z.string().regex(/^[a-z0-9-]{1,40}$/), fail: z.boolean().optional(), skipAudit: z.boolean().optional() }),
  response: z.object({ id: Uuid, name: z.string(), run: z.number() }),
  summary: 'create an environment',
});
export const pageAudit = defineEndpoint({
  ...NONE,
  id: 'it.audit',
  action: 'audit.view',
  method: 'GET',
  path: '/api/v1/orgs/{org}/it-audit',
  auth: USER,
  minRole: 'admin',
  params: z.strictObject({ org: OrgRef }),
  query: PageQuery,
  response: Page(z.object({ id: Uuid, action: z.string() })),
  summary: 'audit page',
});
export const lookupMember = defineEndpoint({
  ...NONE,
  id: 'it.member',
  action: 'members.manage',
  method: 'POST',
  path: '/api/v1/it/member-lookup',
  auth: USER,
  minRole: 'admin',
  idempotent: false,
  audited: false,
  body: z.strictObject({ email: z.email() }),
  response: z.object({ found: z.boolean(), role: z.string().nullable() }),
  summary: 'is this address a member here',
});
export const accountNote = defineEndpoint({
  ...NONE,
  id: 'it.note',
  method: 'POST',
  path: '/api/v1/it/note',
  auth: USER,
  minRole: 'user',
  body: z.strictObject({ text: text(40, 1) }),
  response: z.object({ run: z.number() }),
  summary: 'an account-level mutation',
});

export const upsertEnv = defineEndpoint({
  ...NONE,
  id: 'it.envs.upsert',
  action: 'environments.create',
  method: 'POST',
  path: '/api/v1/it/environments-upsert',
  auth: USER,
  minRole: 'admin',
  body: z.strictObject({ name: text(40, 1), key: z.string().regex(/^[a-z0-9-]{1,40}$/) }),
  response: z.object({ id: Uuid, run: z.number() }),
  alsoResponds: [{ status: 200, contentType: 'application/json', schema: z.object({ id: Uuid, run: z.number(), existing: z.literal(true) }), binary: false }],
  summary: 'create an environment, or answer 200 with the one that has this key',
});
export const createEnvByPath = defineEndpoint({
  ...NONE,
  id: 'it.orgs.envs.create',
  action: 'environments.create',
  method: 'POST',
  path: '/api/v1/orgs/{org}/it-environments',
  auth: USER,
  minRole: 'admin',
  params: z.strictObject({ org: OrgRef }),
  body: z.strictObject({ name: text(40, 1), key: z.string().regex(/^[a-z0-9-]{1,40}$/) }),
  response: z.object({ id: Uuid, run: z.number() }),
  summary: 'create an environment, the company named by the path',
});
export const accountSecret = defineEndpoint({
  ...NONE,
  id: 'it.secret',
  method: 'POST',
  path: '/api/v1/it/secret',
  auth: USER,
  minRole: 'user',
  storeResponse: false,
  body: z.strictObject({ label: text(40, 1) }),
  response: z.object({ secret: z.string() }),
  summary: 'a one-time secret: the answer is never stored',
});
export const createOrg = defineEndpoint({
  ...NONE,
  id: 'it.orgs.create',
  method: 'POST',
  path: '/api/v1/it/orgs',
  auth: USER,
  minRole: 'user',
  body: z.strictObject({ name: text(40, 1) }),
  response: z.object({ id: Uuid, slug: z.string(), run: z.number() }),
  summary: 'create a company',
});
export const signUp = defineEndpoint({
  ...NONE,
  id: 'it.signup',
  method: 'POST',
  path: '/api/v1/it/signup',
  auth: PUBLIC,
  idempotent: false,
  body: z.strictObject({ userId: Uuid, email: z.email(), skipAudit: z.boolean().optional(), offContract: z.boolean().optional() }),
  response: z.object({ id: Uuid }),
  summary: 'a public route that writes through a request-owned scope',
});

/** How often each handler really ran (a replay of an Idempotency-Key does not run it). */
export const runs = { createEnv: 0, note: 0, secret: 0, org: 0 };

/**
 * One entry per `ctx.afterCommit` callback that ran, pushed by the callback itself: the object and what another connection reads of it
 * at that moment (1: the change is committed; READ COMMITTED would show 0 before the COMMIT).
 */
export const committed: Promise<{ kind: string; id: string; visible: number }>[] = [];

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

/** The database of the running test API, for callbacks that look from another connection. */
let current: ApiDatabase | null = null;

function afterCommitRecord(ctx: RequestContext, kind: string, id: string, read: (db: ApiDatabase) => Promise<number>): void {
  ctx.afterCommit(() => {
    const db = current;
    if (db === null) throw new Error('no database');
    committed.push(read(db).then((visible) => ({ kind, id, visible })));
  });
}

@Controller()
class ItController {
  @Route(listEnvs)
  async envs(@Ctx() ctx: RequestContext<typeof listEnvs>): Promise<unknown> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new Error('no tenant');
    const rows = await tenant.models.Environment.findAll({ attributes: ['id'], order: [['id', 'ASC']], transaction: tenant.transaction });
    return { org: tenant.orgId, envs: rows.map((row) => row.id) };
  }

  @Route(createEnv)
  async create(@Ctx() ctx: RequestContext<typeof createEnv>): Promise<unknown> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new Error('no tenant');
    runs.createEnv += 1;
    const row = await tenant.models.Environment.create(
      { orgId: tenant.orgId, name: ctx.body.name, key: ctx.body.key, oncallEnabled: false },
      { transaction: tenant.transaction },
    );
    if (ctx.body.skipAudit !== true) {
      await ctx.audit.record({ objectType: 'environment', objectId: row.id, envId: row.id, after: auditSnapshot(row, ['id', 'name', 'key']) });
    }
    afterCommitRecord(ctx, 'env', row.id, (db) => db.tenant(tenant.orgId, ({ models, transaction }) => models.Environment.count({ where: { id: row.id }, transaction })));
    // After the callback is registered: a rollback must drop it.
    if (ctx.body.fail === true) throw new ApiError('invalid_state', 'asked to fail after writing');
    return { id: row.id, name: row.name, run: runs.createEnv };
  }

  @Route(pageAudit)
  async audit(@Ctx() ctx: RequestContext<typeof pageAudit>): Promise<unknown> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new Error('no tenant');
    const page = keysetQuery(decodeCursor(ctx.query.cursor), ctx.query.limit);
    const rows = await tenant.models.AuditLog.findAll({
      // A filter with its own Op.or beside the page condition (they are combined with Op.and, never spread).
      where: page.where({ [Symbol.for('or')]: [{ action: 'later' }, { action: { [Symbol.for('startsWith')]: 'same.' } }] }),
      order: page.order,
      limit: page.limit,
      attributes: ['id', 'action', 'at'],
      transaction: tenant.transaction,
    });
    return toPage(rows, ctx.query.limit, (row) => ({ at: row.at, id: row.id }), (row) => ({ id: row.id, action: row.action }));
  }

  @Route(upsertEnv)
  async upsert(@Ctx() ctx: RequestContext<typeof upsertEnv>): Promise<unknown> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new Error('no tenant');
    runs.createEnv += 1;
    const found = await tenant.models.Environment.findOne({ where: { key: ctx.body.key }, attributes: ['id'], transaction: tenant.transaction });
    if (found !== null) {
      await ctx.audit.record({ objectType: 'environment', objectId: found.id, envId: found.id, after: { seen: true } });
      return new Reply(200, { id: found.id, run: runs.createEnv, existing: true });
    }
    const row = await tenant.models.Environment.create(
      { orgId: tenant.orgId, name: ctx.body.name, key: ctx.body.key, oncallEnabled: false },
      { transaction: tenant.transaction },
    );
    await ctx.audit.record({ objectType: 'environment', objectId: row.id, envId: row.id, after: auditSnapshot(row, ['id', 'name', 'key']) });
    return { id: row.id, run: runs.createEnv };
  }

  @Route(createEnvByPath)
  async createByPath(@Ctx() ctx: RequestContext<typeof createEnvByPath>): Promise<unknown> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new Error('no tenant');
    runs.createEnv += 1;
    const row = await tenant.models.Environment.create(
      { orgId: tenant.orgId, name: ctx.body.name, key: ctx.body.key, oncallEnabled: false },
      { transaction: tenant.transaction },
    );
    await ctx.audit.record({ objectType: 'environment', objectId: row.id, envId: row.id, after: auditSnapshot(row, ['id', 'name', 'key']) });
    return { id: row.id, run: runs.createEnv };
  }

  @Route(accountSecret)
  async secret(@Ctx() ctx: RequestContext<typeof accountSecret>): Promise<unknown> {
    runs.secret += 1;
    await ctx.audit.record({ objectType: 'secret', after: { label: ctx.body.label } });
    return { secret: randomBytes(16).toString('hex') };
  }

  @Route(createOrg, { newOrg: true })
  async createOrg(@Ctx() ctx: RequestContext<typeof createOrg>): Promise<unknown> {
    const tenant = ctx.tenant;
    if (tenant === null || ctx.principal.kind !== 'user') throw new Error('no tenant');
    runs.org += 1;
    const slug = `new-${randomUUID().slice(0, 8)}`;
    const { models, transaction, orgId } = tenant;
    await models.Org.create({ id: orgId, name: ctx.body.name, slug, region: 'eu', timezone: 'Europe/Berlin' }, { transaction });
    await models.Membership.create({ orgId, userId: ctx.principal.userId, role: 'owner', scopeKind: 'all', envScope: [] }, { transaction });
    await ctx.audit.record({ objectType: 'org', objectId: orgId, after: { name: ctx.body.name, slug } });
    const founder = ctx.principal.userId;
    afterCommitRecord(ctx, 'org', orgId, (db) => db.user(founder, ({ models, transaction }) => models.Org.count({ where: { id: orgId }, transaction })));
    return { id: orgId, slug, run: runs.org };
  }

  @Route(signUp)
  async signUp(@Ctx() ctx: RequestContext<typeof signUp>): Promise<unknown> {
    const scopes = ctx.scopes;
    if (scopes === null) throw new Error('a public route has request-owned scopes');
    const { userId, email } = ctx.body;
    await scopes.user(userId, async (scope) => {
      await scope.models.User.create({ id: userId, email, locale: 'ru', timezone: 'Europe/Moscow', name: 'Signed Up' }, { transaction: scope.transaction });
      if (ctx.body.skipAudit !== true) await ctx.audit.recordIn(scope, { objectType: 'user', objectId: userId, after: { email: 'redacted' } });
    });
    afterCommitRecord(ctx, 'user', userId, (db) => db.user(userId, ({ models, transaction }) => models.User.count({ where: { id: userId }, transaction })));
    return ctx.body.offContract === true ? { id: 'not-a-uuid' } : { id: userId };
  }

  @Route(lookupMember)
  async member(@Ctx() ctx: RequestContext<typeof lookupMember>): Promise<unknown> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new Error('no tenant');
    const member = await findMemberByEmail(tenant, ctx.body.email);
    return { found: member !== null, role: member?.role ?? null };
  }

  @Route(accountNote)
  async note(@Ctx() ctx: RequestContext<typeof accountNote>): Promise<unknown> {
    runs.note += 1;
    await ctx.audit.record({ objectType: 'note', after: { text: ctx.body.text } });
    return { run: runs.note };
  }
}

@Module({ controllers: [ItController], providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class ItModule {}

/** The test module with its header authenticator (`x-test-user`); test/api.integration.ts also starts it through a modules directory. */
export const itModule: ApiModuleDefinition = { name: 'it', module: ItModule, authenticators: [HeaderAuthenticator] };

export function appDatabase(): ApiDatabase {
  return createAppDatabase(
    { ...parseDatabaseUrl(url('dozor_app')), tls: false, poolMax: 8, acquireTimeoutMs: 15_000, connectTimeoutMs: 15_000, scopeTimeoutMs: 30_000, applicationName: 'dozor-api-it' },
    defineApiModels,
  );
}

export async function startTestApi(database: ApiDatabase): Promise<{ app: INestApplication; base: string }> {
  current = database;
  const app = await createApi({
    database,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [itModule],
  });
  await app.listen(0, '127.0.0.1');
  return { app, base: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

export interface Person {
  readonly userId: string;
  readonly email: string;
}

export async function createPerson(db: ApiDatabase): Promise<Person> {
  const userId = uuidv7();
  const email = `${randomUUID().slice(0, 8)}@example.invalid`;
  await db.user(userId, ({ models, transaction }) =>
    models.User.create({ id: userId, email, locale: 'ru', timezone: 'Europe/Moscow', name: 'Hidden Name' }, { transaction }),
  );
  return { userId, email };
}

export interface Company {
  readonly orgId: string;
  readonly slug: string;
  readonly envId: string;
}

export async function createCompany(db: ApiDatabase, owner: Person): Promise<Company> {
  const orgId = uuidv7();
  const envId = uuidv7();
  const slug = `it-${randomUUID().slice(0, 8)}`;
  await db.tenant(orgId, { userId: owner.userId }, async ({ models, transaction }) => {
    await models.Org.create({ id: orgId, name: 'IT', slug, region: 'eu', timezone: 'Europe/Berlin' }, { transaction });
    await models.Environment.create({ orgId, id: envId, name: 'Production', key: 'production', oncallEnabled: true }, { transaction });
    await models.Membership.create({ orgId, userId: owner.userId, role: 'owner', scopeKind: 'all', envScope: [] }, { transaction });
  });
  return { orgId, slug, envId };
}

export async function addMember(db: ApiDatabase, company: Company, person: Person, role: 'admin' | 'engineer' | 'viewer', envScope: string[] | null = null): Promise<void> {
  await db.tenant(company.orgId, { userId: person.userId }, ({ models, transaction }) =>
    models.Membership.create(
      { orgId: company.orgId, userId: person.userId, role, scopeKind: envScope === null ? 'all' : 'list', envScope: envScope ?? [] },
      { transaction },
    ),
  );
}
