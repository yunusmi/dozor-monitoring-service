// The whole HTTP way of a request through Nest and Express, with a database stand-in (the real one: test/*.integration.ts).
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Controller, Get, Inject, Injectable, type INestApplication, Module } from '@nestjs/common';
import { defineEndpoint, ErrorResponse, NONE, NoContent, PUBLIC, text, USER, Uuid } from '@dozor/contracts/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AuthRequest, Authenticator, Principal } from './auth.ts';
import { createApi, collectRoutes } from './bootstrap.ts';
import { Ctx, type RequestContext } from './context.ts';
import { createLogger } from './logger.ts';
import type { ApiModuleDefinition } from './modules.ts';
import { ORG_HEADER } from './pipeline.ts';
import { Route } from './route.ts';
import { type ApiDatabase, CLOCK, type Clock } from './tokens.ts';

const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const ITEM = '0190a5b0-0000-7000-8000-0000000000bb';

const echo = defineEndpoint({
  ...NONE,
  id: 't.echo',
  method: 'POST',
  path: '/api/v1/t/echo',
  auth: PUBLIC,
  idempotent: false,
  audited: false,
  body: z.strictObject({ name: text(20, 1), n: z.number().optional() }),
  response: z.object({ name: z.string() }),
  summary: 'echo',
});
const broken = defineEndpoint({ ...NONE, id: 't.broken', method: 'GET', path: '/api/v1/t/broken', auth: PUBLIC, response: z.object({ ok: z.literal(true) }), summary: 'broken' });
const throws = defineEndpoint({ ...NONE, id: 't.throws', method: 'GET', path: '/api/v1/t/throws', auth: PUBLIC, response: z.object({}), summary: 'throws' });
const whoami = defineEndpoint({ ...NONE, id: 't.whoami', minRole: 'user', method: 'GET', path: '/api/v1/t/whoami', auth: USER, response: z.object({ user: Uuid }), summary: 'me' });
const update = defineEndpoint({
  ...NONE,
  id: 't.update',
  method: 'PATCH',
  path: '/api/v1/t/items/{id}',
  auth: USER,
  minRole: 'engineer',
  fieldRoles: { custom_domain: 'admin' },
  params: z.strictObject({ id: Uuid }),
  body: z.strictObject({ name: text(20, 1).optional(), custom_domain: text(50).nullable().optional() }),
  response: z.object({ id: Uuid, org: Uuid, role: z.string() }),
  summary: 'update',
});
const forgets = defineEndpoint({ ...NONE, id: 't.forgets', method: 'DELETE', path: '/api/v1/t/items/{id}', auth: USER, minRole: 'engineer', params: z.strictObject({ id: Uuid }), status: 204, response: NoContent, summary: 'delete' });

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
class TestController {
  constructor(@Inject(CLOCK) private readonly clock: Clock) {}

  @Route(echo, { action: null })
  echo(@Ctx() ctx: RequestContext<typeof echo>): unknown {
    return { name: ctx.body.name, extra: 'stripped by the response schema' };
  }

  @Route(broken, { action: null })
  broken(): unknown {
    return { ok: false };
  }

  @Route(throws, { action: null })
  throws(): unknown {
    throw new Error(`database password=hunter2 at ${this.clock().toISOString()}`);
  }

  @Route(whoami, { action: null })
  whoami(@Ctx() ctx: RequestContext<typeof whoami>): unknown {
    return { user: ctx.account?.userId };
  }

  @Route(update, { action: 'services.manage' })
  async update(@Ctx() ctx: RequestContext<typeof update>): Promise<unknown> {
    await ctx.audit.record({ objectType: 'item', objectId: ctx.params.id, before: { name: 'old' }, after: { name: ctx.body.name ?? 'old' } });
    return { id: ctx.params.id, org: ctx.tenant?.orgId, role: ctx.member?.role };
  }

  @Route(forgets, { action: 'services.manage' })
  forgets(): undefined {
    return undefined;
  }
}

@Module({ controllers: [TestController], providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class TestModule {}

const testModule: ApiModuleDefinition = { name: 'test', module: TestModule, authenticators: [HeaderAuthenticator] };

/** A stand-in of the database: tenant and user scopes with the few model calls the pipeline makes. */
function fakeDatabase(roles: Record<string, string>, audits: unknown[]): ApiDatabase {
  const scope = (extra: object) => ({
    transaction: { LOCK: { SHARE: 'share', UPDATE: 'update' } },
    query: () => Promise.resolve([]),
    savepoint: <T>(fn: () => Promise<T>) => fn(),
    models: {
      Membership: {
        findOne: ({ where }: { where: { userId: string } }) =>
          Promise.resolve(roles[where.userId] === undefined ? null : { userId: where.userId, role: roles[where.userId], scopeKind: 'all', envScope: [], teams: [] }),
      },
      AuditLog: { create: (row: unknown) => Promise.resolve(audits.push(row)) },
    },
    ...extra,
  });
  const tenant = (orgId: string, second: unknown, third?: unknown) => {
    const fn = (typeof second === 'function' ? second : third) as (s: unknown) => Promise<unknown>;
    return fn(scope({ orgId }));
  };
  return {
    models: {},
    tenant,
    user: (userId: string, fn: (s: unknown) => Promise<unknown>) => fn(scope({ userId })),
    lookup: () => Promise.reject(new Error('no lookups here')),
    close: () => Promise.resolve(),
  } as unknown as ApiDatabase;
}

const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const logged: string[] = [];
const logger = createLogger((_level, line) => logged.push(line));
const USER_ID = '0190a5b0-0000-7000-8000-000000000001';
const VIEWER = '0190a5b0-0000-7000-8000-000000000002';
const ADMIN = '0190a5b0-0000-7000-8000-000000000003';
const audits: unknown[] = [];
let app: INestApplication;
let base = '';

beforeAll(async () => {
  const database = fakeDatabase({ [USER_ID]: 'engineer', [VIEWER]: 'viewer', [ADMIN]: 'admin' }, audits);
  app = await createApi({ database, keyring, logger, modules: [testModule], limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } } });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});
afterAll(async () => {
  await app.close();
});

async function call(path: string, init: RequestInit & { user?: string } = {}): Promise<{ status: number; body: unknown; headers: Headers }> {
  const headers = new Headers(init.headers);
  if (init.user !== undefined) headers.set('x-test-user', init.user);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const response = await fetch(`${base}${path}`, { ...init, headers });
  const textBody = await response.text();
  return { status: response.status, body: textBody === '' ? undefined : (JSON.parse(textBody) as unknown), headers: response.headers };
}

const errorOf = (body: unknown) => ErrorResponse.parse(body).error;

describe('errors and validation', () => {
  it('validates the body by the contract and answers with the field', async () => {
    const ok = await call('/api/v1/t/echo', { method: 'POST', body: JSON.stringify({ name: 'dozor' }) });
    expect(ok).toMatchObject({ status: 201, body: { name: 'dozor' } });
    const unknown = await call('/api/v1/t/echo', { method: 'POST', body: JSON.stringify({ name: 'dozor', evil: 1 }) });
    expect(unknown.status).toBe(400);
    expect(errorOf(unknown.body)).toEqual({ code: 'validation_failed', message: 'unknown field', field: 'body.evil' });
    expect(errorOf((await call('/api/v1/t/echo', { method: 'POST', body: '{"name":' })).body).field).toBe('body');
    expect(errorOf((await call('/api/v1/t/echo?x=1', { method: 'POST', body: '{"name":"a"}' })).body).field).toBe('query.x');
  });

  it('bounds the body before parsing it', async () => {
    const big = await call('/api/v1/t/echo', { method: 'POST', body: JSON.stringify({ name: 'a', pad: 'x'.repeat(1_100_000) }) });
    expect(big.status).toBe(413);
    expect(errorOf(big.body).code).toBe('payload_too_large');
    const numeric = `[${Array.from({ length: 1_100 }, (_, i) => `"${i}"`).join(',')}]`;
    expect(errorOf((await call('/api/v1/t/echo', { method: 'POST', body: numeric })).body).code).toBe('payload_too_large');
    const plain = await call('/api/v1/t/echo', { method: 'POST', body: 'name=a', headers: { 'content-type': 'text/plain' } });
    expect(errorOf(plain.body).code).toBe('unsupported');
  });

  it('an unknown route, an answer off the contract and a thrown error keep the format; secrets never leave', async () => {
    const missing = await call('/api/v1/nowhere');
    expect(missing.status).toBe(404);
    expect(errorOf(missing.body).code).toBe('not_found');
    const off = await call('/api/v1/t/broken');
    expect(off.status).toBe(500);
    expect(errorOf(off.body)).toEqual({ code: 'internal', message: 'internal error' });
    logged.length = 0;
    const thrown = await call('/api/v1/t/throws');
    expect(thrown.status).toBe(500);
    expect(JSON.stringify(thrown.body)).not.toContain('hunter2');
    const line = logged.join('\n');
    expect(line).toContain('request.failed');
    expect(line).toContain('t.throws');
    expect(line).not.toContain('hunter2');
  });
});

describe('guard, roles and fieldRoles', () => {
  it('401 without a credential; a minRole user route runs in the account scope', async () => {
    expect(errorOf((await call('/api/v1/t/whoami')).body).code).toBe('unauthenticated');
    expect(await call('/api/v1/t/whoami', { user: USER_ID })).toMatchObject({ status: 200, body: { user: USER_ID } });
  });

  it('the company comes from the header; a non-member gets not_found, a viewer forbidden', async () => {
    const path = `/api/v1/t/items/${ITEM}`;
    const body = JSON.stringify({ name: 'new' });
    const ok = await call(path, { method: 'PATCH', user: USER_ID, body, headers: { [ORG_HEADER]: ORG } });
    expect(ok).toMatchObject({ status: 200, body: { id: ITEM, org: ORG, role: 'engineer' } });
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(errorOf((await call(path, { method: 'PATCH', user: USER_ID, body })).body).field).toBe(`header.${ORG_HEADER}`);
    const stranger = await call(path, { method: 'PATCH', user: '0190a5b0-0000-7000-8000-0000000000ff', body, headers: { [ORG_HEADER]: ORG } });
    expect(stranger.status).toBe(404);
    expect(errorOf((await call(path, { method: 'PATCH', user: VIEWER, body, headers: { [ORG_HEADER]: ORG } })).body).code).toBe('forbidden');
  });

  it('a field above the role of the caller is refused, also as null', async () => {
    const path = `/api/v1/t/items/${ITEM}`;
    const headers = { [ORG_HEADER]: ORG };
    const asNull = await call(path, { method: 'PATCH', user: USER_ID, body: JSON.stringify({ custom_domain: null }), headers });
    expect(asNull.status).toBe(403);
    expect(errorOf(asNull.body).field).toBe('body.custom_domain');
    expect((await call(path, { method: 'PATCH', user: ADMIN, body: JSON.stringify({ custom_domain: 'status.example.com' }), headers })).status).toBe(200);
  });

  it('an audited route writes audit_log; one that records nothing fails', async () => {
    audits.length = 0;
    await call(`/api/v1/t/items/${ITEM}`, { method: 'PATCH', user: USER_ID, body: JSON.stringify({ name: 'n2' }), headers: { [ORG_HEADER]: ORG } });
    expect(audits).toEqual([
      expect.objectContaining({ orgId: ORG, actorType: 'user', actorId: USER_ID, action: 't.update', objectType: 'item', source: 'web', diff: { before: { name: 'old' }, after: { name: 'n2' } } }),
    ]);
    const forgot = await call(`/api/v1/t/items/${ITEM}`, { method: 'DELETE', user: USER_ID, headers: { [ORG_HEADER]: ORG } });
    expect(forgot.status).toBe(500);
  });
});

describe('start-up checks', () => {
  it('refuses a route whose action gives another role than its descriptor', () => {
    const adminOnly = defineEndpoint({ ...NONE, id: 't.admin', method: 'GET', path: '/api/v1/t/admin', auth: USER, minRole: 'admin', response: z.object({}), summary: 'a' });
    @Controller()
    class Wrong {
      @Route(adminOnly, { action: 'services.manage' })
      get(): unknown {
        return {};
      }
    }
    @Module({ controllers: [Wrong] })
    class WrongModule {}
    expect(() => collectRoutes([{ name: 'wrong', module: WrongModule }])).toThrow(/gives role engineer/);
  });

  it('refuses a handler mapped without @Route and an endpoint bound twice', () => {
    @Controller()
    class Plain {
      @Get('/api/v1/plain')
      get(): unknown {
        return {};
      }
    }
    @Module({ controllers: [Plain] })
    class PlainModule {}
    expect(() => collectRoutes([{ name: 'plain', module: PlainModule }])).toThrow(/@Route/);
    expect(() => collectRoutes([testModule, { name: 'again', module: TestModule }])).toThrow(/bound twice/);
  });
});

describe('rate limit', () => {
  it('answers 429 rate_limited with Retry-After', async () => {
    const limited = await createApi({
      database: fakeDatabase({}, []),
      keyring,
      logger,
      modules: [testModule],
      limits: { address: { limit: 2, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } },
    });
    await limited.listen(0, '127.0.0.1');
    const url = (await limited.getUrl()).replace('[::1]', '127.0.0.1');
    try {
      const statuses: number[] = [];
      let last: Response | undefined;
      for (let i = 0; i < 3; i += 1) {
        last = await fetch(`${url}/api/v1/nowhere`);
        statuses.push(last.status);
      }
      expect(statuses).toEqual([404, 404, 429]);
      expect(last?.headers.get('retry-after')).toMatch(/^\d+$/);
      expect(ErrorResponse.parse(await last?.json()).error.code).toBe('rate_limited');
    } finally {
      await limited.close();
    }
  });
});
