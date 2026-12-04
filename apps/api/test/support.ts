// A test module on top of the foundation and the real database of a slot: endpoints of the tests (descriptors made with
// defineEndpoint of @dozor/contracts), a header authenticator, and fixtures written as dozor_app through the scopes.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Controller, Injectable, type INestApplication, Module } from '@nestjs/common';
import { defineEndpoint, NONE, OrgRef, PageQuery, Page, text, USER, Uuid } from '@dozor/contracts/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createAppDatabase, parseDatabaseUrl, uuidv7 } from '@dozor/database/client';
import { defineCoreModels } from '@dozor/database/models/core';
import { z } from 'zod';
import type { AuthRequest, Authenticator, Principal } from '../src/app/auth.ts';
import { auditSnapshot } from '../src/app/audit.ts';
import { createApi } from '../src/app/bootstrap.ts';
import { Ctx, type RequestContext } from '../src/app/context.ts';
import { ApiError } from '../src/app/errors.ts';
import { createLogger } from '../src/app/logger.ts';
import { findMemberByEmail } from '../src/app/members.ts';
import { decodeCursor, keysetQuery, toPage } from '../src/app/pagination.ts';
import { Route } from '../src/app/route.ts';
import type { ApiDatabase } from '../src/app/tokens.ts';
import { url } from './slots.ts';

export const KEY = `k1:active:${randomBytes(32).toString('base64')}`;

export const listEnvs = defineEndpoint({
  ...NONE,
  id: 'it.envs',
  method: 'GET',
  path: '/api/v1/it/environments',
  auth: USER,
  response: z.object({ org: Uuid, envs: z.array(Uuid) }),
  summary: 'environments of the company of the request',
});
export const createEnv = defineEndpoint({
  ...NONE,
  id: 'it.envs.create',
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

/** How often each handler really ran (a replay of an Idempotency-Key does not run it). */
export const runs = { createEnv: 0, note: 0 };

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

@Controller()
class ItController {
  @Route(listEnvs, { action: 'view' })
  async envs(@Ctx() ctx: RequestContext<typeof listEnvs>): Promise<unknown> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new Error('no tenant');
    const rows = await tenant.models.Environment.findAll({ attributes: ['id'], order: [['id', 'ASC']], transaction: tenant.transaction });
    return { org: tenant.orgId, envs: rows.map((row) => row.id) };
  }

  @Route(createEnv, { action: 'environments.create' })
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
    if (ctx.body.fail === true) throw new ApiError('invalid_state', 'asked to fail after writing');
    return { id: row.id, name: row.name, run: runs.createEnv };
  }

  @Route(pageAudit, { action: 'audit.view' })
  async audit(@Ctx() ctx: RequestContext<typeof pageAudit>): Promise<unknown> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new Error('no tenant');
    const page = keysetQuery(decodeCursor(ctx.query.cursor), ctx.query.limit);
    const rows = await tenant.models.AuditLog.findAll({
      where: { ...page.where },
      order: page.order,
      limit: page.limit,
      attributes: ['id', 'action', 'at'],
      transaction: tenant.transaction,
    });
    return toPage(rows, ctx.query.limit, (row) => ({ at: row.at, id: row.id }), (row) => ({ id: row.id, action: row.action }));
  }

  @Route(lookupMember, { action: 'members.manage' })
  async member(@Ctx() ctx: RequestContext<typeof lookupMember>): Promise<unknown> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new Error('no tenant');
    const member = await findMemberByEmail(tenant, ctx.body.email);
    return { found: member !== null, role: member?.role ?? null };
  }

  @Route(accountNote, { action: null })
  async note(@Ctx() ctx: RequestContext<typeof accountNote>): Promise<unknown> {
    runs.note += 1;
    await ctx.audit.record({ objectType: 'note', after: { text: ctx.body.text } });
    return { run: runs.note };
  }
}

@Module({ controllers: [ItController], providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class ItModule {}

export function appDatabase(): ApiDatabase {
  return createAppDatabase(
    { ...parseDatabaseUrl(url('dozor_app')), tls: false, poolMax: 8, acquireTimeoutMs: 15_000, connectTimeoutMs: 15_000, scopeTimeoutMs: 30_000, applicationName: 'dozor-api-it' },
    defineCoreModels,
  );
}

export async function startTestApi(database: ApiDatabase): Promise<{ app: INestApplication; base: string }> {
  const app = await createApi({
    database,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [{ name: 'it', module: ItModule, authenticators: [HeaderAuthenticator] }],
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
