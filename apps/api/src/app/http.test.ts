// The whole HTTP way of a request through Nest and Express, with a database stand-in (the real one: test/*.integration.ts).
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, request as httpRequest, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller, Get, Inject, Injectable, type INestApplication, Module, type Type } from '@nestjs/common';
import { type OnGatewayConnection, WebSocketGateway } from '@nestjs/websockets';
import {
  ACTION_TOKEN,
  AGENT,
  defineEndpoint,
  ErrorResponse,
  NONE,
  NoContent,
  OrgRef,
  PATH_TOKEN,
  PUBLIC,
  text,
  USER,
  userOrToken,
  Uuid,
} from '@dozor/contracts/common';
import { orgsGet } from '@dozor/contracts/orgs';
import { parseKeyring } from '@dozor/crypto/keyring';
import type { RowLock } from '@dozor/database/models/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { tokenViewScope, viewScope } from './access.ts';
import type { AuthRequest, Authenticator, Principal, RequestLimiters } from './auth.ts';
import { createApi, collectRoutes } from './bootstrap.ts';
import { ConfigError, loadConfig } from './config.ts';
import { CommitCallbacks, Ctx, Reply, type RequestContext } from './context.ts';
import { ApiError, clientErrorBeforeRouting, FoundationError } from './errors.ts';
import { createLogger } from './logger.ts';
import type { ApiModuleDefinition } from './modules.ts';
import { ORG_HEADER } from './pipeline.ts';
import { Route } from './route.ts';
import { type ApiDatabase, AUTHENTICATORS, CLOCK, type Clock, LIMITERS } from './tokens.ts';

const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const OTHER_ORG = '0190a5b0-0000-7000-8000-0000000000cc';
const ITEM = '0190a5b0-0000-7000-8000-0000000000bb';
const ORGS: Readonly<Record<string, string>> = { [ORG]: 'acme', [OTHER_ORG]: 'other' };
const ENV_A = '0190a5b0-0000-7000-8000-00000000e001';
const ENV_B = '0190a5b0-0000-7000-8000-00000000e002';
const ENV_GONE = '0190a5b0-0000-7000-8000-00000000e009';
/** The existing environments of the company, as the stand-in of the database and the handlers read them. */
const COMPANY_ENVS: readonly string[] = [ENV_A, ENV_B];
/** How often each test handler ran (a refused request does not run it). */
const handled = { objects: 0, shown: 0 };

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
/** Throws what an upstream call would: an error with a 4xx status (plain, as statusCode, or http-errors made for the client). */
const upstream = defineEndpoint({
  ...NONE,
  id: 't.upstream',
  method: 'GET',
  path: '/api/v1/t/upstream',
  auth: PUBLIC,
  query: z.strictObject({ kind: z.enum(['status', 'statusCode', 'exposed']) }),
  response: z.object({}),
  summary: 'upstream',
});
const whoami = defineEndpoint({ ...NONE, id: 't.whoami', minRole: 'user', method: 'GET', path: '/api/v1/t/whoami', auth: USER, response: z.object({ user: Uuid }), summary: 'me' });
const update = defineEndpoint({
  ...NONE,
  id: 't.update',
  action: 'services.manage',
  method: 'PATCH',
  path: '/api/v1/t/items/{id}',
  auth: USER,
  minRole: 'engineer',
  fieldRoles: { custom_domain: 'admin' },
  params: z.strictObject({ id: Uuid }),
  body: z.strictObject({ name: text(20, 1).optional(), custom_domain: text(50).nullable().optional() }),
  response: z.object({ id: Uuid, org: Uuid, role: z.string(), scopes: z.boolean() }),
  summary: 'update',
});
const created = defineEndpoint({
  ...NONE,
  id: 't.created',
  method: 'POST',
  path: '/api/v1/t/created',
  auth: PUBLIC,
  idempotent: false,
  audited: false,
  body: z.strictObject({ mode: z.enum(['primary', 'other', 'none']) }),
  response: z.object({ id: z.string() }),
  alsoResponds: [
    { status: 200, contentType: 'application/json', schema: z.object({ id: z.string(), existing: z.literal(true) }), binary: false },
    { status: 204, contentType: 'application/json', schema: null, binary: false },
  ],
  summary: 'create or find',
});
const scopes = defineEndpoint({ ...NONE, id: 't.scopes', method: 'GET', path: '/api/v1/t/scopes', auth: PUBLIC, response: z.object({ scopes: z.boolean() }), summary: 's' });
const signup = defineEndpoint({
  ...NONE,
  id: 't.signup',
  method: 'POST',
  path: '/api/v1/t/signup',
  auth: PUBLIC,
  idempotent: false,
  body: z.strictObject({ audit: z.boolean(), swallow: z.boolean().optional() }),
  response: z.object({ ok: z.literal(true) }),
  summary: 'sign up',
});
const hooked = defineEndpoint({
  ...NONE,
  id: 't.hooked',
  action: 'services.manage',
  method: 'POST',
  path: '/api/v1/t/hooked',
  auth: USER,
  minRole: 'engineer',
  idempotent: false,
  body: z.strictObject({ outcome: z.enum(['ok', 'fail', 'off_contract', 'throws', 'rejects', 'savepoint']) }),
  response: z.object({ ok: z.literal(true) }),
  summary: 'a change with afterCommit callbacks',
});
const orgPath = { params: z.strictObject({ org: OrgRef }), query: NONE.query, body: NONE.body };
const things = defineEndpoint({
  ...orgPath,
  id: 't.things',
  action: 'services.manage',
  method: 'POST',
  path: '/api/v1/orgs/{org}/t/things',
  auth: userOrToken('checks:write'),
  minRole: 'engineer',
  idempotent: false,
  response: z.object({ org: Uuid, kind: z.string() }),
  summary: 'env-wide change',
});
const schedules = defineEndpoint({
  ...orgPath,
  id: 't.schedules',
  action: 'schedules.manage',
  method: 'POST',
  path: '/api/v1/orgs/{org}/t/schedules',
  auth: userOrToken('checks:write'),
  minRole: 'engineer',
  idempotent: false,
  response: z.object({ org: Uuid }),
  summary: 'company-wide change',
});
const agentPing = defineEndpoint({ ...orgPath, id: 't.agent', method: 'GET', path: '/api/v1/orgs/{org}/t/agent', auth: AGENT, response: z.object({ org: Uuid }), summary: 'agent' });
const beat = defineEndpoint({ ...orgPath, id: 't.beat', method: 'GET', path: '/api/v1/orgs/{org}/t/beat', auth: PATH_TOKEN, response: z.object({ org: Uuid }), summary: 'beat' });
const ack = defineEndpoint({
  ...orgPath,
  id: 't.ack',
  action: 'incidents.ack',
  method: 'POST',
  path: '/api/v1/orgs/{org}/t/ack',
  auth: [...userOrToken('checks:write'), ...ACTION_TOKEN],
  minRole: 'engineer',
  idempotent: false,
  response: z.object({ role: z.string() }),
  summary: 'ack',
});
const newOrg = defineEndpoint({
  ...NONE,
  id: 't.newOrg',
  method: 'POST',
  path: '/api/v1/t/orgs',
  auth: USER,
  minRole: 'user',
  response: z.object({ org: Uuid }),
  summary: 'create a company',
});
const forgets = defineEndpoint({ ...NONE, id: 't.forgets', action: 'services.manage', method: 'DELETE', path: '/api/v1/t/items/{id}', auth: USER, minRole: 'engineer', params: z.strictObject({ id: Uuid }), status: 204, response: NoContent, summary: 'delete' });
const accountHooked = defineEndpoint({
  ...NONE,
  id: 't.accountHooked',
  method: 'POST',
  path: '/api/v1/t/account-hooked',
  auth: USER,
  minRole: 'user',
  idempotent: false,
  response: z.object({ ok: z.literal(true) }),
  summary: 'an account change with an afterCommit callback',
});
const viewQuery = z.strictObject({ filter: z.enum(['yes', 'no']) });
const viewAnswer = z.object({ envs: z.array(z.string()).nullable() });
/** A list of services: object-scoped (a limited member or token gets it, filtered per environment). */
const objects = defineEndpoint({
  ...NONE,
  id: 't.objects',
  action: 'services.view',
  method: 'GET',
  path: '/api/v1/t/objects',
  auth: userOrToken('services:write'),
  query: viewQuery,
  response: viewAnswer,
  summary: 'objects',
});
/** A company-wide object a limited member may look at. */
const shown = defineEndpoint({ ...NONE, id: 't.shown', action: 'policies.view', method: 'GET', path: '/api/v1/t/shown', auth: USER, query: viewQuery, response: viewAnswer, summary: 'shown' });

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

/** The locks `reread` of the API token stand-in was called with, and what it answers (null: the token as authenticated). */
const rereads: RowLock[] = [];
let rereadAs: ((principal: Principal) => Principal) | null = null;

/**
 * Stand-ins of the other ways of signing in: the principal comes as JSON in `x-test-<kind>`, unchecked (so it may be wrong). The API
 * token one reads the token again as `rereadAs` says (the pipeline calls `reread` of the api_token authenticator only).
 */
function stubAuthenticator(kind: 'api_token' | 'agent' | 'path_token' | 'action_token'): Type<Authenticator> {
  const header = `x-test-${kind.replace('_', '-')}`;
  @Injectable()
  class Stub implements Authenticator {
    readonly kind = kind;
    authenticate(request: AuthRequest): Promise<Principal | null> {
      const raw = request.headers[header];
      return Promise.resolve(typeof raw === 'string' ? (JSON.parse(raw) as Principal) : null);
    }
    reread(_tenant: unknown, principal: Principal, lock: RowLock): Promise<Principal> {
      rereads.push(lock);
      const as = rereadAs;
      return Promise.resolve().then(() => (as === null ? principal : as(principal)));
    }
  }
  return Stub;
}
const STUBS = [stubAuthenticator('api_token'), stubAuthenticator('agent'), stubAuthenticator('path_token'), stubAuthenticator('action_token')];

@Controller()
class TestController {
  constructor(@Inject(CLOCK) private readonly clock: Clock) {}

  @Route(echo)
  echo(@Ctx() ctx: RequestContext<typeof echo>): unknown {
    return { name: ctx.body.name, extra: 'stripped by the response schema' };
  }

  @Route(broken)
  broken(): unknown {
    return { ok: false };
  }

  @Route(throws)
  throws(): unknown {
    throw new Error(`database password=hunter2 at ${this.clock().toISOString()}`);
  }

  @Route(upstream)
  upstream(@Ctx() ctx: RequestContext<typeof upstream>): unknown {
    const { kind } = ctx.query;
    if (kind === 'exposed') throw Object.assign(new Error('made for the client'), { status: 401, statusCode: 401, expose: true });
    if (kind === 'statusCode') throw Object.assign(new Error('upstream refused, token=hunter2'), { statusCode: 403 });
    throw Object.assign(new Error('upstream answered 401, token=hunter2'), { status: 401 });
  }

  @Route(whoami, { action: null })
  whoami(@Ctx() ctx: RequestContext<typeof whoami>): unknown {
    return { user: ctx.account?.userId };
  }

  @Route(update)
  async update(@Ctx() ctx: RequestContext<typeof update>): Promise<unknown> {
    await ctx.audit.record({ objectType: 'item', objectId: ctx.params.id, before: { name: 'old' }, after: { name: ctx.body.name ?? 'old' } });
    return { id: ctx.params.id, org: ctx.tenant?.orgId, role: ctx.member?.role, scopes: ctx.scopes !== null };
  }

  @Route(created)
  created(@Ctx() ctx: RequestContext<typeof created>): unknown {
    if (ctx.body.mode === 'other') return new Reply(200, { id: 'x', existing: true });
    if (ctx.body.mode === 'none') return new Reply(204, undefined);
    return { id: 'x' };
  }

  @Route(scopes)
  scopes(@Ctx() ctx: RequestContext<typeof scopes>): unknown {
    return { scopes: ctx.scopes !== null };
  }

  @Route(signup)
  async signup(@Ctx() ctx: RequestContext<typeof signup>): Promise<unknown> {
    ctx.afterCommit(() => {
      scopeLog.push('after commit');
    });
    const write = ctx.scopes?.tenant(ORG, {}, async (scope) => {
      if (ctx.body.audit) await ctx.audit.recordIn(scope, { objectType: 'org', objectId: ORG, before: null, after: { name: 'n' } });
      if (ctx.body.swallow === true) throw new Error('the write failed');
    });
    // A handler that swallows the failure of its writing scope: the scope rolled back, so nothing may follow it.
    if (ctx.body.swallow === true) await write?.catch(() => undefined);
    else await write;
    return { ok: true };
  }

  @Route(hooked)
  async hooked(@Ctx() ctx: RequestContext<typeof hooked>): Promise<unknown> {
    await ctx.audit.record({ objectType: 'thing', objectId: ITEM, before: null, after: { name: 'h' } });
    const { outcome } = ctx.body;
    if (outcome === 'throws') {
      ctx.afterCommit(() => {
        throw new Error('callback failed, password=hunter2');
      });
    }
    if (outcome === 'rejects') ctx.afterCommit(() => Promise.reject(new Error('callback rejected, password=hunter2')));
    if (outcome === 'savepoint') {
      // A savepoint that rolls back takes the callbacks registered inside it along; the request goes on and commits.
      await ctx.tenant
        ?.savepoint(() => {
          ctx.afterCommit(() => {
            scopeLog.push('after commit of a savepoint that rolled back');
          });
          return Promise.reject(new Error('unique violation'));
        })
        .catch(() => undefined);
      await ctx.tenant?.savepoint(() => {
        ctx.afterCommit(() => {
          scopeLog.push('after commit of a kept savepoint');
        });
        return Promise.resolve();
      });
    }
    ctx.afterCommit(() => {
      scopeLog.push('after commit');
    });
    if (outcome === 'fail') throw new ApiError('invalid_state', 'asked to fail');
    return outcome === 'off_contract' ? { ok: false } : { ok: true };
  }

  // A route of a module written before T-144 still names the action of its descriptor: allowed.
  @Route(things, { action: 'services.manage' })
  async things(@Ctx() ctx: RequestContext<typeof things>): Promise<unknown> {
    await ctx.audit.record({ objectType: 'thing', objectId: ITEM, before: null, after: { name: 't' } });
    return { org: ctx.tenant?.orgId, kind: ctx.principal.kind };
  }

  @Route(schedules)
  async schedules(@Ctx() ctx: RequestContext<typeof schedules>): Promise<unknown> {
    await ctx.audit.record({ objectType: 'schedule', objectId: ITEM, before: null, after: { name: 's' } });
    return { org: ctx.tenant?.orgId };
  }

  @Route(agentPing)
  agent(@Ctx() ctx: RequestContext<typeof agentPing>): unknown {
    return { org: ctx.tenant?.orgId };
  }

  @Route(beat)
  beat(@Ctx() ctx: RequestContext<typeof beat>): unknown {
    return { org: ctx.tenant?.orgId };
  }

  @Route(ack)
  async ack(@Ctx() ctx: RequestContext<typeof ack>): Promise<unknown> {
    await ctx.audit.record({ objectType: 'incident', objectId: ITEM, before: null, after: { state: 'ack' } });
    return { role: ctx.member?.role };
  }

  @Route(newOrg, { newOrg: true })
  async newOrg(@Ctx() ctx: RequestContext<typeof newOrg>): Promise<unknown> {
    const org = ctx.tenant?.orgId ?? '';
    await ctx.audit.record({ objectType: 'org', objectId: org, before: null, after: { name: 'n' } });
    ctx.afterCommit(() => {
      scopeLog.push('after commit');
    });
    return { org };
  }

  @Route(forgets)
  forgets(): undefined {
    return undefined;
  }

  @Route(accountHooked)
  async accountHooked(@Ctx() ctx: RequestContext<typeof accountHooked>): Promise<unknown> {
    await ctx.audit.record({ objectType: 'note', objectId: ITEM, before: null, after: { text: 'n' } });
    ctx.afterCommit(() => {
      scopeLog.push('after commit');
    });
    return { ok: true };
  }

  /** `filter=no` forgets to ask viewScope / tokenViewScope. */
  @Route(objects)
  objects(@Ctx() ctx: RequestContext<typeof objects>): unknown {
    handled.objects += 1;
    if (ctx.query.filter === 'no' || ctx.action === null) return { envs: null };
    if (ctx.member !== null) return { envs: viewScope(ctx.member, ctx.action, COMPANY_ENVS) };
    return { envs: tokenViewScope(ctx.principal, ctx.action, COMPANY_ENVS) };
  }

  @Route(shown)
  shown(@Ctx() ctx: RequestContext<typeof shown>): unknown {
    handled.shown += 1;
    if (ctx.query.filter === 'no' || ctx.action === null || ctx.member === null) return { envs: null };
    return { envs: viewScope(ctx.member, ctx.action, COMPANY_ENVS) };
  }
}

@Module({ controllers: [TestController], providers: [HeaderAuthenticator, ...STUBS], exports: [HeaderAuthenticator, ...STUBS] })
class TestModule {}

const testModule: ApiModuleDefinition = { name: 'test', module: TestModule, authenticators: [HeaderAuthenticator, ...STUBS] };

/** What the stand-in did: every scope opened, and how it ended. */
const scopeLog: string[] = [];

/** How many times the environments of the company were read. */
const envReads: string[] = [];

/** A member: its role, or its role and the environments it is limited to. */
type StoredRole = string | { readonly role: string; readonly envScope: readonly string[] };

/** A stand-in of the database: tenant and user scopes with the few model calls the pipeline makes. */
function fakeDatabase(roles: Record<string, StoredRole>, audits: unknown[]): ApiDatabase {
  const scope = (extra: { orgId?: string; userId?: string }) => ({
    transaction: { LOCK: { SHARE: 'share', UPDATE: 'update' } },
    query: () => Promise.resolve([]),
    savepoint: <T>(fn: () => Promise<T>) => fn(),
    models: {
      Membership: {
        findOne: ({ where }: { where: { userId: string } }) => {
          const stored = roles[where.userId];
          if (stored === undefined) return Promise.resolve(null);
          const { role, envScope } = typeof stored === 'string' ? { role: stored, envScope: null } : stored;
          return Promise.resolve({ userId: where.userId, role, scopeKind: envScope === null ? 'all' : 'list', envScope: envScope === null ? [] : [...envScope], teams: [] });
        },
      },
      Environment: {
        findAll: () => {
          envReads.push(extra.orgId ?? 'none');
          return Promise.resolve(COMPANY_ENVS.map((id) => ({ id })));
        },
      },
      Org: {
        findOne: ({ where }: { where: { id?: string; slug?: string } }) => {
          const id = where.id ?? Object.keys(ORGS).find((key) => ORGS[key] === where.slug);
          if (id === undefined || ORGS[id] === undefined || (extra.orgId !== undefined && id !== extra.orgId)) return Promise.resolve(null);
          return Promise.resolve({ id, slug: ORGS[id] });
        },
      },
      // No settings row: the company does not require a second factor (T-382), so the pipeline reads no credentials.
      OrgSettings: { findOne: () => Promise.resolve(null) },
      AuditLog: { create: (row: unknown) => Promise.resolve(audits.push(row)) },
      AccountAuditLog: { create: (row: unknown) => Promise.resolve(audits.push(row)) },
    },
    ...extra,
  });
  const run = async (name: string, fn: (s: unknown) => Promise<unknown>, extra: { orgId?: string; userId?: string }) => {
    scopeLog.push(`open ${name}`);
    try {
      const value = await fn(scope(extra));
      scopeLog.push(`commit ${name}`);
      return value;
    } catch (error) {
      scopeLog.push(`rollback ${name}`);
      throw error;
    }
  };
  const tenant = (orgId: string, second: unknown, third?: unknown) => {
    const fn = (typeof second === 'function' ? second : third) as (s: unknown) => Promise<unknown>;
    const options = (typeof second === 'function' ? {} : second) as { userId?: string };
    return run(options.userId === undefined ? 'tenant' : 'tenant+user', fn, { orgId, ...options });
  };
  return {
    models: {},
    tenant,
    user: (userId: string, fn: (s: unknown) => Promise<unknown>) => run('user', fn, { userId }),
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
/** A viewer limited to ENV_A; one limited to an environment that no longer exists; an engineer limited to ENV_A. */
const LIMITED = '0190a5b0-0000-7000-8000-000000000004';
const LIMITED_GONE = '0190a5b0-0000-7000-8000-000000000005';
const LIMITED_ENGINEER = '0190a5b0-0000-7000-8000-000000000006';
const audits: unknown[] = [];
let app: INestApplication;
let base = '';

beforeAll(async () => {
  const database = fakeDatabase(
    {
      [USER_ID]: 'engineer',
      [VIEWER]: 'viewer',
      [ADMIN]: 'admin',
      [LIMITED]: { role: 'viewer', envScope: [ENV_A] },
      [LIMITED_GONE]: { role: 'viewer', envScope: [ENV_GONE] },
      [LIMITED_ENGINEER]: { role: 'engineer', envScope: [ENV_A] },
    },
    audits,
  );
  app = await createApi({ database, keyring, logger, modules: [testModule], limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } } });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});
afterAll(async () => {
  await app.close();
});

type As = { readonly header: string; readonly principal: unknown };
const asToken = (orgId: string, scopes: readonly string[], envScope: readonly string[] | null = null): As => ({
  header: 'x-test-api-token',
  principal: { kind: 'token', tokenId: '0190a5b0-0000-7000-8000-00000000a0a0', orgId, scopes, envScope },
});

async function call(path: string, init: RequestInit & { user?: string; as?: As } = {}): Promise<{ status: number; body: unknown; headers: Headers }> {
  const headers = new Headers(init.headers);
  if (init.user !== undefined) headers.set('x-test-user', init.user);
  if (init.as !== undefined) headers.set(init.as.header, JSON.stringify(init.as.principal));
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const response = await fetch(`${base}${path}`, { ...init, headers });
  const textBody = await response.text();
  return { status: response.status, body: textBody === '' ? undefined : (JSON.parse(textBody) as unknown), headers: response.headers };
}

const errorOf = (body: unknown) => ErrorResponse.parse(body).error;

/** Waits until `ready` holds (true), or 2 s pass (false). */
async function until(ready: () => boolean): Promise<boolean> {
  for (let waited = 0; waited < 2_000; waited += 5) {
    if (ready()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return ready();
}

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

  it('a 4xx status thrown inside a handler (an upstream 401, also http-errors with expose) is a logged 500, not unauthenticated (F1)', async () => {
    for (const kind of ['status', 'statusCode', 'exposed']) {
      logged.length = 0;
      const answer = await call(`/api/v1/t/upstream?kind=${kind}`);
      expect(answer.status, kind).toBe(500);
      expect(errorOf(answer.body), kind).toEqual({ code: 'internal', message: 'internal error' });
      expect(logged.join('\n'), kind).toContain('request.failed');
      expect(logged.join('\n'), kind).not.toContain('hunter2');
    }
  });

  it('before routing (Express itself), a 4xx status is the client error it says', () => {
    expect(clientErrorBeforeRouting(Object.assign(new Error('x'), { status: 401 }))).toMatchObject({ code: 'unauthenticated', status: 401 });
    expect(clientErrorBeforeRouting({ statusCode: 400 })).toMatchObject({ code: 'validation_failed', status: 400 });
    expect(clientErrorBeforeRouting(new Error('no status'))).toBeNull();
    expect(clientErrorBeforeRouting({ status: 503 })).toBeNull();
    expect(clientErrorBeforeRouting(Object.assign(new URIError('bad path'), { status: 400 }))).toBeNull();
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
    expect(ok).toMatchObject({ status: 200, body: { id: ITEM, org: ORG, role: 'engineer', scopes: false } });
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

describe('answers: status, headers, broken input', () => {
  it('a Reply with another status of the descriptor is sent with that status (201 primary, 200 and 204 others)', async () => {
    const primary = await call('/api/v1/t/created', { method: 'POST', body: JSON.stringify({ mode: 'primary' }) });
    expect(primary).toMatchObject({ status: 201, body: { id: 'x' } });
    const other = await call('/api/v1/t/created', { method: 'POST', body: JSON.stringify({ mode: 'other' }) });
    expect(other).toMatchObject({ status: 200, body: { id: 'x', existing: true } });
    expect(other.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const none = await call('/api/v1/t/created', { method: 'POST', body: JSON.stringify({ mode: 'none' }) });
    expect(none).toMatchObject({ status: 204, body: undefined });
    const forgets204 = await call(`/api/v1/t/items/${ITEM}`, { method: 'DELETE', user: ADMIN, headers: { [ORG_HEADER]: ORG } });
    expect(forgets204.status).toBe(500);
  });

  it('every answer, also an error and an unknown path, has nosniff and same-origin', async () => {
    for (const answer of [await call('/api/v1/t/scopes'), await call('/api/v1/nowhere'), await call('/api/v1/t/whoami')]) {
      expect(answer.headers.get('x-content-type-options')).toBe('nosniff');
      expect(answer.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    }
  });

  it('a malformed percent-encoded path is 400 validation_failed, and the raw path is never logged', async () => {
    logged.length = 0;
    for (const path of ['/api/v1/t/items/%E0%A4%A', '/api/v1/checks/%E0%A4%A']) {
      const bad = await call(path, { method: 'PATCH', user: USER_ID, body: '{}', headers: { [ORG_HEADER]: ORG } });
      expect(bad.status, path).toBeLessThan(500);
      expect([400, 404]).toContain(bad.status);
    }
    const matched = await call('/api/v1/t/items/%E0%A4%A', { method: 'PATCH', user: USER_ID, body: '{}', headers: { [ORG_HEADER]: ORG } });
    expect(matched.status).toBe(400);
    expect(errorOf(matched.body).code).toBe('validation_failed');
    expect(logged.join('\n')).not.toContain('%E0');
    expect(logged.filter((line) => line.includes('request.failed'))).toEqual([]);
  });

  it('a non-JSON body is refused before it is read (the size limit is checked first, also before reading)', async () => {
    const plain = await call('/api/v1/t/echo', { method: 'POST', body: 'x'.repeat(500_000), headers: { 'content-type': 'text/plain' } });
    expect(plain.status).toBe(415);
    expect(errorOf(plain.body).code).toBe('unsupported');
  });

  it('a client that goes away mid-body leaves no 500 and no error log', async () => {
    logged.length = 0;
    // The request on the server side: the abort must come while readJsonBody reads it (bodyParser is off, nothing else reads a body).
    let seen: IncomingMessage | undefined;
    const server = app.getHttpServer() as Server;
    const capture = (request: IncomingMessage): void => {
      if (request.headers['x-test-abort'] === '1') seen = request;
    };
    server.prependListener('request', capture);
    let readBeforeAbort = false;
    try {
      await new Promise<void>((resolve) => {
        const url = new URL(`${base}/api/v1/t/echo`);
        const headers = { 'content-type': 'application/json', 'content-length': '1000', 'x-test-abort': '1' };
        const request = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers });
        request.on('error', () => resolve());
        request.write('{"name":');
        void until(() => seen?.readableDidRead === true).then((read) => {
          readBeforeAbort = read;
          request.destroy();
          resolve();
        });
      });
    } finally {
      server.removeListener('request', capture);
    }
    expect(readBeforeAbort).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(seen?.readableAborted).toBe(true);
    expect(logged.filter((line) => line.includes('request.failed'))).toEqual([]);
  });
});

describe('a route without a body reads a few bytes at most (T-211)', () => {
  interface Sent {
    readonly status: number;
    readonly body: unknown;
    readonly connection: string | undefined;
    /** The server had read a byte of the body when it answered (at `prefinish`, before Node drains an unread rest). */
    readonly readWhenAnswered: boolean | undefined;
  }

  /**
   * One request whose body is written in `chunks` and, unless `end`, never finished: a server that waited for the whole body would
   * never answer. Resolves with the first answer; the request is destroyed then.
   */
  async function send(path: string, init: { method: string; headers: Record<string, string>; chunks: readonly string[]; end: boolean }): Promise<Sent> {
    const server = app.getHttpServer() as Server;
    const mark = randomBytes(8).toString('hex');
    let readWhenAnswered: boolean | undefined;
    const capture = (request: IncomingMessage, response: ServerResponse): void => {
      if (request.headers['x-test-capture'] !== mark) return;
      response.once('prefinish', () => {
        readWhenAnswered = request.readableDidRead;
      });
    };
    server.prependListener('request', capture);
    try {
      const target = new URL(`${base}${path}`);
      return await new Promise<Sent>((resolve, reject) => {
        const headers = { ...init.headers, 'x-test-capture': mark };
        const request = httpRequest({ host: target.hostname, port: target.port, path: target.pathname, method: init.method, headers }, (response) => {
          const parts: Buffer[] = [];
          response.on('data', (chunk: Buffer) => parts.push(chunk));
          response.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8');
            resolve({
              status: response.statusCode ?? 0,
              body: text === '' ? undefined : (JSON.parse(text) as unknown),
              connection: response.headers.connection,
              readWhenAnswered,
            });
            request.destroy();
          });
        });
        // The server may close while the client still sends: that is the point, not a failure of the test.
        request.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') reject(error);
        });
        for (const chunk of init.chunks) request.write(chunk);
        if (init.end) request.end();
      });
    } finally {
      server.removeListener('request', capture);
    }
  }

  const pingAs = { 'x-test-path-token': JSON.stringify({ kind: 'path_token', orgId: ORG, objectId: ITEM }) };

  it('a declared body above the few bytes is refused with 413 before a byte is read, the connection closed (public GET, path token)', async () => {
    for (const [path, extra] of [['/api/v1/t/scopes', {}], ['/api/v1/orgs/acme/t/beat', pingAs]] as const) {
      const headers = { ...extra, 'content-type': 'application/json', 'content-length': String(10 * 1024 * 1024) };
      const answer = await send(path, { method: 'GET', headers, chunks: ['{"pad":"'], end: false });
      expect(answer.status, path).toBe(413);
      expect(errorOf(answer.body), path).toEqual({ code: 'payload_too_large', message: 'this endpoint takes no request body' });
      expect(answer.connection, path).toBe('close');
      expect(answer.readWhenAnswered, path).toBe(false);
    }
  });

  it('a chunked body without a length is answered 413 (not a reset) once past the few bytes, while the client still sends', async () => {
    for (const [path, extra] of [['/api/v1/t/scopes', {}], ['/api/v1/orgs/acme/t/beat', pingAs]] as const) {
      const headers = { ...extra, 'content-type': 'application/json', 'transfer-encoding': 'chunked' };
      const answer = await send(path, { method: 'GET', headers, chunks: ['x'.repeat(40), 'x'.repeat(40)], end: false });
      expect(answer.status, path).toBe(413);
      expect(errorOf(answer.body).code, path).toBe('payload_too_large');
      expect(answer.connection, path).toBe('close');
    }
  });

  it('nothing or `{}` passes; any other JSON is the contract error; a non-JSON body is unsupported', async () => {
    expect(await call('/api/v1/t/scopes')).toMatchObject({ status: 200, body: { scopes: true } });
    const empty = await send('/api/v1/t/scopes', { method: 'GET', headers: { 'content-type': 'application/json', 'content-length': '2' }, chunks: ['{}'], end: true });
    expect(empty).toMatchObject({ status: 200, body: { scopes: true } });
    const extra = await send('/api/v1/t/scopes', { method: 'GET', headers: { 'content-type': 'application/json', 'content-length': '7' }, chunks: ['{"a":1}'], end: true });
    expect(extra.status).toBe(400);
    expect(errorOf(extra.body)).toMatchObject({ code: 'validation_failed', field: 'body.a' });
    const form = await send('/api/v1/t/scopes', { method: 'GET', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '2' }, chunks: ['ok'], end: true });
    expect(form.status).toBe(415);
    expect(errorOf(form.body).code).toBe('unsupported');
  });

  it('a heartbeat URL takes what `curl -d` sends (form-urlencoded, no type, chunked) and drops it; JSON is checked; a larger one is 413', async () => {
    const curl = { ...pingAs, 'content-type': 'application/x-www-form-urlencoded', 'content-length': '9' };
    expect(await send('/api/v1/orgs/acme/t/beat', { method: 'GET', headers: curl, chunks: ['status=ok'], end: true })).toMatchObject({ status: 200, body: { org: ORG } });
    const untyped = await send('/api/v1/orgs/acme/t/beat', { method: 'GET', headers: { ...pingAs, 'content-length': '64' }, chunks: ['x'.repeat(64)], end: true });
    expect(untyped).toMatchObject({ status: 200, body: { org: ORG } });
    const chunked = await send('/api/v1/orgs/acme/t/beat', { method: 'GET', headers: { ...pingAs, 'transfer-encoding': 'chunked' }, chunks: ['{"a":1}'], end: true });
    expect(chunked).toMatchObject({ status: 200, body: { org: ORG } });
    // A body declared JSON is not dropped: the contract (no fields) refuses one with content.
    const json = await send('/api/v1/orgs/acme/t/beat', { method: 'GET', headers: { ...pingAs, 'content-type': 'application/json', 'content-length': '7' }, chunks: ['{"a":1}'], end: true });
    expect(json.status).toBe(400);
    expect(errorOf(json.body)).toMatchObject({ code: 'validation_failed', field: 'body.a' });
    const log = await send('/api/v1/orgs/acme/t/beat', { method: 'GET', headers: { ...pingAs, 'content-type': 'text/plain', 'content-length': '65' }, chunks: ['x'.repeat(65)], end: true });
    expect(log.status).toBe(413);
    expect(errorOf(log.body).code).toBe('payload_too_large');
  });

  it('a route with a body keeps the 1 MiB of JSON', async () => {
    const padded = `{"name":"dozor"${' '.repeat(200_000)}}`;
    expect(await call('/api/v1/t/echo', { method: 'POST', body: padded })).toMatchObject({ status: 201, body: { name: 'dozor' } });
  });
});

describe('callers bound to a company (token, agent, path token, action token)', () => {
  it('a token, an agent and a path token naming another company by {org} get not_found', async () => {
    const token = asToken(ORG, ['checks:write']);
    expect(await call(`/api/v1/orgs/${ORG}/t/things`, { method: 'POST', as: token })).toMatchObject({ status: 201, body: { org: ORG, kind: 'token' } });
    expect(await call('/api/v1/orgs/acme/t/things', { method: 'POST', as: token })).toMatchObject({ status: 201, body: { org: ORG } });
    for (const ref of [OTHER_ORG, 'other', 'nobody']) {
      expect((await call(`/api/v1/orgs/${ref}/t/things`, { method: 'POST', as: token })).status, ref).toBe(404);
    }
    const agent: As = { header: 'x-test-agent', principal: { kind: 'agent', agentId: ITEM, orgId: ORG } };
    expect(await call(`/api/v1/orgs/${ORG}/t/agent`, { as: agent })).toMatchObject({ status: 200, body: { org: ORG } });
    expect((await call(`/api/v1/orgs/${OTHER_ORG}/t/agent`, { as: agent })).status).toBe(404);
    const pathToken: As = { header: 'x-test-path-token', principal: { kind: 'path_token', orgId: ORG, objectId: ITEM } };
    expect(await call(`/api/v1/orgs/acme/t/beat`, { as: pathToken })).toMatchObject({ status: 200, body: { org: ORG } });
    expect((await call(`/api/v1/orgs/other/t/beat`, { as: pathToken })).status).toBe(404);
  });

  it('a token without the scope is insufficient_scope; a token limited to environments never does a company-wide action', async () => {
    const wrongScope = await call(`/api/v1/orgs/${ORG}/t/things`, { method: 'POST', as: asToken(ORG, ['deploys:write']) });
    expect(wrongScope.status).toBe(403);
    expect(errorOf(wrongScope.body).code).toBe('insufficient_scope');
    const limited = asToken(ORG, ['checks:write'], ['0190a5b0-0000-7000-8000-00000000e001']);
    expect((await call(`/api/v1/orgs/${ORG}/t/things`, { method: 'POST', as: limited })).status).toBe(201);
    const companyWide = await call(`/api/v1/orgs/${ORG}/t/schedules`, { method: 'POST', as: limited });
    expect(companyWide.status).toBe(403);
    expect(errorOf(companyWide.body).code).toBe('env_scope_denied');
    expect((await call(`/api/v1/orgs/${ORG}/t/schedules`, { method: 'POST', as: asToken(ORG, ['checks:write']) })).status).toBe(201);
  });

  it('an authenticator that returns another kind of principal is an internal error', async () => {
    logged.length = 0;
    const wrong: As = { header: 'x-test-api-token', principal: { kind: 'user', userId: USER_ID, via: 'session', sessionId: null, source: 'web' } };
    const answer = await call(`/api/v1/orgs/${ORG}/t/things`, { method: 'POST', as: wrong });
    expect(answer.status).toBe(500);
    expect(errorOf(answer.body).code).toBe('internal');
  });

  it('the person of an action token goes through the member and role check', async () => {
    const asPerson = (userId: string): As => ({ header: 'x-test-action-token', principal: { kind: 'action_token', orgId: ORG, userId, source: 'push' } });
    expect(await call(`/api/v1/orgs/${ORG}/t/ack`, { method: 'POST', as: asPerson(USER_ID) })).toMatchObject({ status: 201, body: { role: 'engineer' } });
    const viewer = await call(`/api/v1/orgs/${ORG}/t/ack`, { method: 'POST', as: asPerson(VIEWER) });
    expect(errorOf(viewer.body).code).toBe('forbidden');
    expect((await call(`/api/v1/orgs/${ORG}/t/ack`, { method: 'POST', as: asPerson('0190a5b0-0000-7000-8000-0000000000ff') })).status).toBe(404);
    expect((await call(`/api/v1/orgs/${OTHER_ORG}/t/ack`, { method: 'POST', as: asPerson(USER_ID) })).status).toBe(404);
  });

  it.each(['push', 'telegram'] as const)('an action of a %s token is audited as the person with that source (T-152)', async (source) => {
    audits.length = 0;
    const as: As = { header: 'x-test-action-token', principal: { kind: 'action_token', orgId: ORG, userId: USER_ID, source } };
    expect((await call(`/api/v1/orgs/${ORG}/t/ack`, { method: 'POST', as })).status).toBe(201);
    expect(audits).toEqual([expect.objectContaining({ orgId: ORG, actorType: 'user', actorId: USER_ID, action: 't.ack', source })]);
  });

  it.each([undefined, 'api', 'web', 'system', ''])('an action token whose authenticator gives the source %j is an internal error, nothing audited', async (source) => {
    audits.length = 0;
    logged.length = 0;
    const as: As = { header: 'x-test-action-token', principal: { kind: 'action_token', orgId: ORG, userId: USER_ID, ...(source === undefined ? {} : { source }) } };
    const answer = await call(`/api/v1/orgs/${ORG}/t/ack`, { method: 'POST', as });
    expect(answer.status).toBe(500);
    expect(errorOf(answer.body).code).toBe('internal');
    expect(audits).toEqual([]);
  });
});

describe('scopes of the request', () => {
  it('ctx.scopes is there only on a route without a scope of its own', async () => {
    expect(await call('/api/v1/t/scopes')).toMatchObject({ status: 200, body: { scopes: true } });
  });

  it('a public route commits its scope only after the audit check; a forgotten audit entry rolls it back', async () => {
    scopeLog.length = 0;
    expect((await call('/api/v1/t/signup', { method: 'POST', body: JSON.stringify({ audit: true }) })).status).toBe(201);
    expect(scopeLog).toEqual(['open tenant', 'commit tenant', 'after commit']);
    scopeLog.length = 0;
    expect((await call('/api/v1/t/signup', { method: 'POST', body: JSON.stringify({ audit: false }) })).status).toBe(500);
    expect(scopeLog).toEqual(['open tenant', 'rollback tenant']);
  });

  it('a public route whose writing scope rolled back cannot answer success, even when the handler swallowed the error (m3)', async () => {
    scopeLog.length = 0;
    logged.length = 0;
    const answer = await call('/api/v1/t/signup', { method: 'POST', body: JSON.stringify({ audit: true, swallow: true }) });
    expect(answer.status).toBe(500);
    expect(errorOf(answer.body).code).toBe('internal');
    // Rolled back, no afterCommit callback, and the fault is logged.
    expect(scopeLog).toEqual(['open tenant', 'rollback tenant']);
    expect(logged.join('\n')).toContain('request.failed');
  });

  it('afterCommit runs after the COMMIT of the tenant scope; a rollback (error, answer off the contract) runs nothing', async () => {
    const send = (outcome: string) => call('/api/v1/t/hooked', { method: 'POST', user: USER_ID, body: JSON.stringify({ outcome }), headers: { [ORG_HEADER]: ORG } });
    scopeLog.length = 0;
    expect((await send('ok')).status).toBe(201);
    expect(scopeLog).toEqual(['open tenant', 'commit tenant', 'after commit']);
    for (const outcome of ['fail', 'off_contract']) {
      scopeLog.length = 0;
      expect((await send(outcome)).status, outcome).toBeGreaterThanOrEqual(400);
      expect(scopeLog, outcome).toEqual(['open tenant', 'rollback tenant']);
    }
  });

  it('a callback that throws or rejects is logged without secrets; the answer stays the committed one and the others still run', async () => {
    for (const outcome of ['throws', 'rejects']) {
      scopeLog.length = 0;
      logged.length = 0;
      const answer = await call('/api/v1/t/hooked', { method: 'POST', user: USER_ID, body: JSON.stringify({ outcome }), headers: { [ORG_HEADER]: ORG } });
      expect(answer, outcome).toMatchObject({ status: 201, body: { ok: true } });
      expect(scopeLog, outcome).toEqual(['open tenant', 'commit tenant', 'after commit']);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const lines = logged.filter((line) => line.includes('request.after_commit_failed'));
      expect(lines, outcome).toHaveLength(1);
      expect(lines.join('\n'), outcome).toContain('t.hooked');
      expect(logged.join('\n'), outcome).not.toContain('hunter2');
    }
  });

  it('a newOrg route runs in ONE tenant scope of a fresh company id with app.user_id, its audit entry in that company', async () => {
    scopeLog.length = 0;
    audits.length = 0;
    const answer = await call('/api/v1/t/orgs', { method: 'POST', user: USER_ID });
    expect(answer.status).toBe(201);
    const org = (answer.body as { org: string }).org;
    expect(org).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(scopeLog).toEqual(['open tenant+user', 'commit tenant+user', 'after commit']);
    expect(audits).toEqual([expect.objectContaining({ orgId: org, actorId: USER_ID, action: 't.newOrg' })]);
    expect((await call('/api/v1/t/orgs', { method: 'POST', user: USER_ID })).body).not.toEqual(answer.body);
  });
});

describe('afterCommit: account scope, savepoints and the callbacks themselves', () => {
  it('a minRole user route runs its callbacks after the COMMIT of the account scope', async () => {
    scopeLog.length = 0;
    expect((await call('/api/v1/t/account-hooked', { method: 'POST', user: USER_ID })).status).toBe(201);
    expect(scopeLog).toEqual(['open user', 'commit user', 'after commit']);
  });

  it('a savepoint that rolled back drops the callbacks registered inside it; a kept one keeps them', async () => {
    scopeLog.length = 0;
    const answer = await call('/api/v1/t/hooked', { method: 'POST', user: USER_ID, body: JSON.stringify({ outcome: 'savepoint' }), headers: { [ORG_HEADER]: ORG } });
    expect(answer.status).toBe(201);
    expect(scopeLog).toEqual(['open tenant', 'commit tenant', 'after commit of a kept savepoint', 'after commit']);
  });

  it('runs the callbacks once, in the order they were registered', () => {
    const commits = new CommitCallbacks();
    const order: number[] = [];
    for (const n of [1, 2, 3]) commits.add(() => void order.push(n));
    const errors: unknown[] = [];
    commits.committed((error) => errors.push(error));
    commits.committed((error) => errors.push(error));
    expect(order).toEqual([1, 2, 3]);
    expect(errors).toEqual([]);
  });

  it('refuses a callback after the scope ended, committed or rolled back', () => {
    const committed = new CommitCallbacks();
    committed.committed(() => undefined);
    expect(() => committed.add(() => undefined)).toThrow(FoundationError);
    const dropped = new CommitCallbacks();
    let ran = false;
    dropped.add(() => {
      ran = true;
    });
    dropped.discard();
    expect(() => dropped.add(() => undefined)).toThrow(/after the scope of the request ended/);
    dropped.committed(() => undefined);
    expect(ran).toBe(false);
  });

  it('a throw, a rejected promise and a rejecting thenable that is no Promise all go to onError; the others still run', async () => {
    const commits = new CommitCallbacks();
    const ran: string[] = [];
    const thenable = { then: (_ok: unknown, fail: (reason: unknown) => void) => fail(new Error('thenable')) };
    commits.add(() => {
      throw new Error('thrown');
    });
    commits.add(() => Promise.reject(new Error('rejected')));
    commits.add(() => thenable as unknown as Promise<void>);
    commits.add(() => {
      ran.push('last');
    });
    const errors: string[] = [];
    commits.committed((error) => errors.push(error instanceof Error ? error.message : String(error)));
    expect(ran).toEqual(['last']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(errors.sort()).toEqual(['rejected', 'thenable', 'thrown']);
  });

  it('an onError that throws itself stops neither the other callbacks nor the request', async () => {
    const commits = new CommitCallbacks();
    const ran: string[] = [];
    commits.add(() => {
      throw new Error('first');
    });
    commits.add(() => Promise.reject(new Error('second')));
    commits.add(() => {
      ran.push('third');
    });
    expect(() =>
      commits.committed(() => {
        throw new Error('the logger is broken');
      }),
    ).not.toThrow();
    expect(ran).toEqual(['third']);
    // The rejection reaches the throwing onError too; it must not become an unhandled rejection (vitest fails the run on one).
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it('trim drops what was registered after the mark, nothing after the scope ended', () => {
    const commits = new CommitCallbacks();
    const ran: number[] = [];
    commits.add(() => void ran.push(1));
    const mark = commits.mark();
    commits.add(() => void ran.push(2));
    commits.trim(mark);
    commits.add(() => void ran.push(3));
    commits.committed(() => undefined);
    commits.trim(0);
    expect(ran).toEqual([1, 3]);
  });
});

describe('limited members and tokens on viewing routes (T-147, T-144)', () => {
  const get = (path: string, init: { user?: string; as?: As } = {}) => call(path, { ...init, headers: { [ORG_HEADER]: ORG } });

  it('a limited member gets an object-scoped list filtered by viewScope; the environments of the company are read for it', async () => {
    envReads.length = 0;
    expect(await get('/api/v1/t/objects?filter=yes', { user: LIMITED })).toMatchObject({ status: 200, body: { envs: [ENV_A] } });
    expect(envReads).toEqual([ORG]);
    envReads.length = 0;
    expect(await get('/api/v1/t/objects?filter=yes', { user: VIEWER })).toMatchObject({ status: 200, body: { envs: null } });
    expect(await get('/api/v1/t/shown?filter=yes', { user: LIMITED })).toMatchObject({ status: 200, body: { envs: [ENV_A] } });
    // Only a limited member on a viewing route needs them.
    expect(envReads).toEqual([ORG]);
  });

  it('a limited member none of whose environments exists is refused by the central check, before the handler', async () => {
    for (const path of ['/api/v1/t/objects?filter=yes', '/api/v1/t/shown?filter=yes']) {
      const before = { ...handled };
      const answer = await get(path, { user: LIMITED_GONE });
      expect(answer.status, path).toBe(403);
      expect(errorOf(answer.body).code, path).toBe('env_scope_denied');
      expect(handled, path).toEqual(before);
    }
  });

  it('a handler that does not ask viewScope for a limited member fails and rolls back; an unlimited member needs no filter', async () => {
    for (const path of ['/api/v1/t/objects?filter=no', '/api/v1/t/shown?filter=no']) {
      scopeLog.length = 0;
      logged.length = 0;
      const answer = await get(path, { user: LIMITED });
      expect(answer.status, path).toBe(500);
      expect(errorOf(answer.body).code, path).toBe('internal');
      expect(scopeLog, path).toEqual(['open tenant', 'rollback tenant']);
      expect(logged.join('\n'), path).toContain('without viewScope');
      expect((await get(path, { user: VIEWER })).status, path).toBe(200);
      expect((await get(path, { user: USER_ID })).status, path).toBe(200);
    }
  });

  it('a limited token gets the list filtered by tokenViewScope; without it the answer is refused; none of its environments: denied', async () => {
    expect(await get('/api/v1/t/objects?filter=yes', { as: asToken(ORG, ['services:write'], [ENV_A, ENV_GONE]) })).toMatchObject({
      status: 200,
      body: { envs: [ENV_A] },
    });
    expect(await get('/api/v1/t/objects?filter=yes', { as: asToken(ORG, ['services:write']) })).toMatchObject({ status: 200, body: { envs: null } });
    expect((await get('/api/v1/t/objects?filter=no', { as: asToken(ORG, ['services:write']) })).status).toBe(200);
    expect((await get('/api/v1/t/objects?filter=no', { as: asToken(ORG, ['services:write'], [ENV_A]) })).status).toBe(500);
    const gone = await get('/api/v1/t/objects?filter=yes', { as: asToken(ORG, ['services:write'], [ENV_GONE]) });
    expect(gone.status).toBe(403);
    expect(errorOf(gone.body).code).toBe('env_scope_denied');
  });

  it('the helpers refuse a route that is not a viewing one, a caller of another kind and a malformed token scope', () => {
    expect(() => viewScope({ role: 'engineer', envScope: [ENV_A] }, 'services.manage', COMPANY_ENVS)).toThrow(FoundationError);
    expect(() => tokenViewScope({ kind: 'agent', agentId: ITEM, orgId: ORG }, 'services.view', COMPANY_ENVS)).toThrow(/for API tokens/);
    const token: Principal = { kind: 'token', tokenId: ITEM, orgId: ORG, scopes: ['services:write'], envScope: ['', ENV_A] };
    expect(() => tokenViewScope(token, 'services.view', COMPANY_ENVS)).toThrow(/limited to some environments/);
  });

  it('an action of the environments of a limited engineer passes the central check', async () => {
    const answer = await call(`/api/v1/t/items/${ITEM}`, { method: 'PATCH', user: LIMITED_ENGINEER, body: JSON.stringify({ name: 'x' }), headers: { [ORG_HEADER]: ORG } });
    expect(answer.status).toBe(200);
    const companyWide = await call(`/api/v1/orgs/${ORG}/t/schedules`, { method: 'POST', user: LIMITED_ENGINEER });
    expect(errorOf(companyWide.body).code).toBe('env_scope_denied');
  });
});

describe('an API token read again in the transaction of the request (Authenticator.reread)', () => {
  const token = asToken(ORG, ['checks:write']);
  const send = (path: string, as: As = token) => call(`/api/v1/orgs/${ORG}/t/${path}`, { method: 'POST', as });

  it('is called with a share lock for a change and none for reading', async () => {
    rereads.length = 0;
    expect((await send('things')).status).toBe(201);
    expect((await call('/api/v1/t/objects?filter=yes', { as: asToken(ORG, ['services:write']), headers: { [ORG_HEADER]: ORG } })).status).toBe(200);
    expect(rereads).toEqual(['share', 'none']);
  });

  it('repeats the scope and environment checks on the token as read now, and hands that one to the handler', async () => {
    try {
      rereadAs = (principal) => ({ ...principal, scopes: ['deploys:write'] }) as Principal;
      const scope = await send('things');
      expect(scope.status).toBe(403);
      expect(errorOf(scope.body).code).toBe('insufficient_scope');
      rereadAs = (principal) => ({ ...principal, envScope: [ENV_A] }) as Principal;
      const companyWide = await send('schedules');
      expect(companyWide.status).toBe(403);
      expect(errorOf(companyWide.body).code).toBe('env_scope_denied');
      expect((await send('things')).status).toBe(201);
      rereadAs = (principal) => ({ ...principal, envScope: [ENV_B] }) as Principal;
      const listed = await call('/api/v1/t/objects?filter=yes', { as: asToken(ORG, ['services:write'], [ENV_A]), headers: { [ORG_HEADER]: ORG } });
      expect(listed).toMatchObject({ status: 200, body: { envs: [ENV_B] } });
    } finally {
      rereadAs = null;
    }
  });

  it('a token revoked meanwhile is refused; another principal from reread is an internal error', async () => {
    try {
      rereadAs = () => {
        throw new ApiError('token_invalid', 'the API token is not valid');
      };
      const revoked = await send('things');
      expect(revoked.status).toBe(401);
      expect(errorOf(revoked.body).code).toBe('token_invalid');
      rereadAs = (principal) => ({ ...principal, tokenId: '0190a5b0-0000-7000-8000-00000000a0a1' }) as Principal;
      expect((await send('things')).status).toBe(500);
      rereadAs = () => ({ kind: 'agent', agentId: ITEM, orgId: ORG });
      expect((await send('things')).status).toBe(500);
    } finally {
      rereadAs = null;
    }
  });
});

describe('start-up checks', () => {
  /** The routes of a module with one controller that binds `endpoint` with `options`. */
  const bind = (endpoint: Parameters<typeof Route>[0], options?: Parameters<typeof Route>[1]) => {
    @Controller()
    class One {
      @Route(endpoint, options)
      get(): unknown {
        return {};
      }
    }
    @Module({ controllers: [One] })
    class OneModule {}
    return () => collectRoutes([{ name: 'one', module: OneModule }]);
  };

  it('takes the action from the descriptor; a route may name the same one, never another', () => {
    const declared = defineEndpoint({ ...NONE, id: 't.declared', action: 'services.manage', method: 'POST', path: '/api/v1/t/declared', auth: USER, minRole: 'engineer', response: z.object({}), summary: 'd' });
    expect(bind(declared)().map((route) => route.action)).toEqual(['services.manage']);
    expect(bind(declared, { action: 'services.manage' })().map((route) => route.action)).toEqual(['services.manage']);
    // Same role (engineer), another action: refused all the same.
    expect(bind(declared, { action: 'checks.manage' })).toThrow(/the route names the action checks.manage, the descriptor services.manage/);
    expect(bind(declared, { action: null })).toThrow(/the route names the action null/);
    const open = defineEndpoint({ ...NONE, id: 't.open', method: 'GET', path: '/api/v1/t/open', auth: PUBLIC, response: z.object({}), summary: 'o' });
    expect(bind(open, { action: 'view' })).toThrow(/the route names the action view, the descriptor null/);
    expect(bind(open)().map((route) => route.action)).toEqual([null]);
  });

  it('a descriptor of @dozor/contracts carries its action', () => {
    expect(bind(orgsGet)().map((route) => route.action)).toEqual(['view']);
    expect(bind(orgsGet, { action: 'view' })).not.toThrow();
    expect(bind(orgsGet, { action: 'audit.view' })).toThrow(/the route names the action audit.view/);
  });

  it('refuses a descriptor whose action gives another role than its minRole, and a role descriptor without any action', () => {
    const wrong = defineEndpoint({ ...NONE, id: 't.wrong', action: 'services.manage', method: 'GET', path: '/api/v1/t/wrong', auth: USER, minRole: 'admin', response: z.object({}), summary: 'w' });
    expect(bind(wrong)).toThrow(/gives role engineer, the descriptor says admin/);
    const none = defineEndpoint({ ...NONE, id: 't.none', method: 'GET', path: '/api/v1/t/none', auth: USER, minRole: 'admin', response: z.object({}), summary: 'n' });
    expect(bind(none)).toThrow(/needs an action/);
    expect(bind(none, { action: 'audit.view' })().map((route) => route.action)).toEqual(['audit.view']);
  });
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

  it('checks an inherited @Route handler like an own one', () => {
    const adminOnly = defineEndpoint({ ...NONE, id: 't.admin2', method: 'GET', path: '/api/v1/t/admin2', auth: USER, minRole: 'admin', response: z.object({}), summary: 'a' });
    class Base {
      @Route(adminOnly, { action: 'services.manage' })
      get(): unknown {
        return {};
      }
    }
    @Controller()
    class Derived extends Base {}
    @Module({ controllers: [Derived] })
    class DerivedModule {}
    expect(() => collectRoutes([{ name: 'derived', module: DerivedModule }])).toThrow(/gives role engineer/);
    class PlainBase {
      @Get('/api/v1/plain-base')
      get(): unknown {
        return {};
      }
    }
    @Controller()
    class PlainDerived extends PlainBase {}
    @Module({ controllers: [PlainDerived] })
    class PlainDerivedModule {}
    expect(() => collectRoutes([{ name: 'plain-derived', module: PlainDerivedModule }])).toThrow(/@Route/);
  });

  it('reads handlers by their property descriptors through the prototype chain; a getter never runs at start (m4)', () => {
    let calls = 0;
    const getterRoute = defineEndpoint({ ...NONE, id: 't.getter', method: 'GET', path: '/api/v1/t/getter', auth: PUBLIC, response: z.object({}), summary: 'g' });
    class Base {
      get inherited(): unknown {
        calls += 1;
        throw new Error('a getter ran at start');
      }
    }
    @Controller()
    class WithGetters extends Base {
      get own(): unknown {
        calls += 1;
        throw new Error('a getter ran at start');
      }

      @Route(getterRoute)
      get(): unknown {
        return {};
      }
    }
    @Module({ controllers: [WithGetters] })
    class WithGettersModule {}
    expect(collectRoutes([{ name: 'getters', module: WithGettersModule }]).map((route) => route.endpoint.id)).toEqual(['t.getter']);
    expect(calls).toBe(0);
  });

  it('refuses newOrg on a company route', () => {
    const company = defineEndpoint({ ...NONE, id: 't.co', method: 'POST', path: '/api/v1/t/co', auth: USER, minRole: 'admin', response: z.object({}), summary: 'c' });
    @Controller()
    class Co {
      @Route(company, { action: 'org.settings', newOrg: true })
      post(): unknown {
        return {};
      }
    }
    @Module({ controllers: [Co] })
    class CoModule {}
    expect(() => collectRoutes([{ name: 'co', module: CoModule }])).toThrow(/newOrg is for minRole user/);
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

describe('WebSocket gateways of modules', () => {
  it('the API starts with a module that has a gateway, on the ws adapter, and the foundation tokens reach it', async () => {
    @WebSocketGateway({ path: '/t/ws' })
    class EchoGateway implements OnGatewayConnection {
      constructor(
        @Inject(AUTHENTICATORS) private readonly authenticators: readonly Authenticator[],
        @Inject(LIMITERS) private readonly limiters: RequestLimiters,
      ) {}

      handleConnection(client: { send(data: string): void }): void {
        const kinds = this.authenticators.map((a) => a.kind).sort();
        client.send(JSON.stringify({ kinds, limiters: typeof this.limiters.address.hit === 'function' }));
      }
    }
    // A module without authenticators of its own: AUTHENTICATORS and LIMITERS come from the global foundation module.
    @Module({ providers: [EchoGateway] })
    class RealtimeModule {}
    // An authenticator that itself injects foundation tokens (like the API token one injects DATABASE and CLOCK).
    @Injectable()
    class BearerAuthenticator implements Authenticator {
      readonly kind = 'bearer' as const;
      constructor(@Inject(CLOCK) private readonly clock: Clock) {}
      authenticate(): Promise<Principal | null> {
        // Injected: reading the clock throws when the token did not reach this provider.
        this.clock();
        return Promise.resolve(null);
      }
    }
    @Module({ providers: [BearerAuthenticator], exports: [BearerAuthenticator] })
    class BearerModule {}
    const withGateway = await createApi({
      database: fakeDatabase({}, []),
      keyring,
      logger,
      modules: [testModule, { name: 'realtime', module: RealtimeModule }, { name: 'bearer', module: BearerModule, authenticators: [BearerAuthenticator] }],
    });
    await withGateway.listen(0, '127.0.0.1');
    const url = (await withGateway.getUrl()).replace('[::1]', '127.0.0.1').replace(/^http/, 'ws');
    try {
      const message = await new Promise<string>((resolve, reject) => {
        const socket = new WebSocket(`${url}/t/ws`);
        socket.addEventListener('message', (event) => {
          resolve(String(event.data));
          socket.close();
        });
        socket.addEventListener('error', () => reject(new Error('no WebSocket connection')));
      });
      expect(JSON.parse(message)).toEqual({ kinds: ['action_token', 'agent', 'api_token', 'bearer', 'path_token', 'session'], limiters: true });
      // HTTP still works beside it.
      expect((await fetch(`${url.replace(/^ws/, 'http')}/api/v1/t/scopes`)).status).toBe(200);
    } finally {
      await withGateway.close();
    }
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

/** A route of an account that waits until the test opens `slowGate`. */
const slow = defineEndpoint({ ...NONE, id: 't.slow', minRole: 'user', method: 'GET', path: '/api/v1/t/slow', auth: USER, response: z.object({ ok: z.literal(true) }), summary: 'slow' });
let slowEntered = 0;
let openSlow: () => void = () => undefined;
let slowGate: Promise<void> = Promise.resolve();

const slowPublic = defineEndpoint({ ...NONE, id: 't.slowPublic', method: 'GET', path: '/api/v1/t/slow-public', auth: PUBLIC, response: z.object({ ok: z.literal(true) }), summary: 'slow' });
const slowBeat = defineEndpoint({ ...orgPath, id: 't.slowBeat', method: 'GET', path: '/api/v1/orgs/{org}/t/slow-beat', auth: PATH_TOKEN, response: z.object({ ok: z.literal(true) }), summary: 'slow' });
/** When the handler of a slow route ended (its promise settled). */
let slowEnded = 0;

@Controller()
class SlowController {
  async #wait(): Promise<unknown> {
    slowEntered += 1;
    try {
      await slowGate;
    } finally {
      slowEnded += 1;
    }
    return { ok: true };
  }

  @Route(slow)
  slow(): Promise<unknown> {
    return this.#wait();
  }

  @Route(slowPublic)
  slowPublic(): Promise<unknown> {
    return this.#wait();
  }

  @Route(slowBeat)
  slowBeat(): Promise<unknown> {
    return this.#wait();
  }
}
@Module({ controllers: [SlowController] })
class SlowModule {}

describe('requests of one caller at once (T-146, Q-72)', () => {
  it('a caller at its cap gets 429 before a scope is opened; another caller passes; the slots come back when requests end', async () => {
    const capped = await createApi({
      database: fakeDatabase({}, []),
      keyring,
      logger,
      modules: [testModule, { name: 'slow', module: SlowModule }],
      limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 }, inFlight: 2 },
    });
    await capped.listen(0, '127.0.0.1');
    const url = (await capped.getUrl()).replace('[::1]', '127.0.0.1');
    slowEntered = 0;
    slowGate = new Promise<void>((resolve) => {
      openSlow = resolve;
    });
    const get = (user: string): Promise<Response> => fetch(`${url}/api/v1/t/slow`, { headers: { 'x-test-user': user } });
    try {
      scopeLog.length = 0;
      const running = [get(USER_ID), get(USER_ID)];
      expect(await until(() => slowEntered === 2)).toBe(true);
      const third = await get(USER_ID);
      expect(third.status).toBe(429);
      expect(third.headers.get('retry-after')).toBe('1');
      expect(ErrorResponse.parse(await third.json()).error.code).toBe('rate_limited');
      // The refused request never took a connection: two scopes were opened, not three.
      expect(scopeLog.filter((line) => line === 'open user')).toHaveLength(2);
      const other = get(VIEWER);
      expect(await until(() => slowEntered === 3)).toBe(true);
      openSlow();
      expect((await Promise.all([...running, other])).map((answer) => answer.status)).toEqual([200, 200, 200]);
      // Released, also after an error: the same caller may run two at once again.
      expect((await fetch(`${url}/api/v1/t/items/not-a-uuid`, { method: 'PATCH', headers: { 'x-test-user': USER_ID } })).status).toBe(400);
      expect((await Promise.all([get(USER_ID), get(USER_ID)])).map((answer) => answer.status)).toEqual([200, 200]);
    } finally {
      openSlow();
      await capped.close();
    }
  });
});

describe('TRUSTED_PROXIES: X-Forwarded-For only from the listed proxies (T-146)', () => {
  /** Statuses of three requests, each from the forwarded address given, to an API with an address limit of 2. */
  const threeFrom = async (trustedProxies: readonly string[] | undefined, forwarded: readonly string[]): Promise<number[]> => {
    const api = await createApi({
      database: fakeDatabase({}, []),
      keyring,
      logger,
      modules: [testModule],
      limits: { address: { limit: 2, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } },
      ...(trustedProxies === undefined ? {} : { trustedProxies }),
    });
    await api.listen(0, '127.0.0.1');
    const url = (await api.getUrl()).replace('[::1]', '127.0.0.1');
    try {
      const statuses: number[] = [];
      for (const address of forwarded) statuses.push((await fetch(`${url}/api/v1/nowhere`, { headers: { 'x-forwarded-for': address } })).status);
      return statuses;
    } finally {
      await api.close();
    }
  };
  const distinct = ['198.51.100.1', '198.51.100.2', '198.51.100.3'];

  it('from a listed proxy, each forwarded client has its own address bucket', async () => {
    expect(await threeFrom(['127.0.0.1'], distinct)).toEqual([404, 404, 404]);
    expect(await threeFrom(['127.0.0.0/8', '10.0.0.1'], ['198.51.100.9', '198.51.100.9', '198.51.100.9'])).toEqual([404, 404, 429]);
    // A client cannot pick its bucket by adding addresses on the left: the nearest address not of a proxy counts.
    expect(await threeFrom(['127.0.0.1'], ['203.0.113.1, 198.51.100.9', '203.0.113.2, 198.51.100.9', '203.0.113.3, 198.51.100.9'])).toEqual([404, 404, 429]);
  });

  it('without the setting, or from an address that is not listed, X-Forwarded-For is ignored', async () => {
    expect(await threeFrom(undefined, distinct)).toEqual([404, 404, 429]);
    expect(await threeFrom([], distinct)).toEqual([404, 404, 429]);
    expect(await threeFrom(['10.0.0.0/8'], distinct)).toEqual([404, 404, 429]);
  });
});

describe('optional settings of the process (T-146)', () => {
  const KEY = `k1:active:${randomBytes(32).toString('base64')}`;
  const REMOTE = 'postgresql://dozor_app:s3cret-pw@db.internal:5432/dozor';
  const LOCAL = 'postgresql://dozor_app:s3cret-pw@127.0.0.1:54329/dozor_t251';
  const messageOf = (env: Record<string, string>): string => {
    try {
      loadConfig(env);
    } catch (error) {
      return error instanceof ConfigError ? error.message : 'not a ConfigError';
    }
    return '';
  };

  it('DATABASE_CA_FILE: the authority of a remote database, the certificate still verified; refused for a local one or a wrong file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dozor-ca-'));
    try {
      const pem = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ2E=\n-----END CERTIFICATE-----\n';
      const caFile = join(dir, 'ca.pem');
      writeFileSync(caFile, pem);
      const notPem = join(dir, 'secret.txt');
      writeFileSync(notPem, 'password=hunter2');
      expect(loadConfig({ DATABASE_URL: REMOTE, ENCRYPTION_KEY: KEY, DATABASE_CA_FILE: caFile }).database.tls).toEqual({ ca: pem });
      // Unset or empty: the authorities of Node for a remote database, no TLS for a local one (as before).
      expect(loadConfig({ DATABASE_URL: REMOTE, ENCRYPTION_KEY: KEY, DATABASE_CA_FILE: '' }).database.tls).toEqual({});
      expect(loadConfig({ DATABASE_URL: LOCAL, ENCRYPTION_KEY: KEY }).database.tls).toBe(false);
      expect(messageOf({ DATABASE_URL: LOCAL, ENCRYPTION_KEY: KEY, DATABASE_CA_FILE: caFile })).toMatch(/^DATABASE_CA_FILE: only for a remote database/);
      // Checked before reading: not a regular file, or larger than a certificate bundle.
      expect(messageOf({ DATABASE_URL: REMOTE, ENCRYPTION_KEY: KEY, DATABASE_CA_FILE: dir })).toBe('DATABASE_CA_FILE: not a regular file');
      const huge = join(dir, 'huge.pem');
      writeFileSync(huge, `${pem}${'A'.repeat(300 * 1024)}`);
      expect(messageOf({ DATABASE_URL: REMOTE, ENCRYPTION_KEY: KEY, DATABASE_CA_FILE: huge })).toMatch(/^DATABASE_CA_FILE: the file is too large/);
      for (const file of [notPem, join(dir, 'missing.pem'), dir]) {
        const message = messageOf({ DATABASE_URL: REMOTE, ENCRYPTION_KEY: KEY, DATABASE_CA_FILE: file });
        expect(message, file).toMatch(/^DATABASE_CA_FILE: /);
        expect(message).not.toContain('hunter2');
        expect(message).not.toContain(dir);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('TRUSTED_PROXIES and the limits: optional, validated, the message names the variable and never the value', () => {
    const base = { DATABASE_URL: LOCAL, ENCRYPTION_KEY: KEY };
    expect(loadConfig(base)).toMatchObject({
      trustedProxies: [],
      limits: { address: { limit: 1200, windowMs: 60_000 }, caller: { limit: 600, windowMs: 60_000 }, inFlight: 16, machineInFlight: 32 },
    });
    expect(loadConfig({ ...base, TRUSTED_PROXIES: ' 10.0.0.1, 192.168.0.0/16 ,::1, 10.0.0.0/8, 2001:db8::/32,loopback' }).trustedProxies).toEqual([
      '10.0.0.1',
      '192.168.0.0/16',
      '::1',
      '10.0.0.0/8',
      '2001:db8::/32',
      'loopback',
    ]);
    const limits = loadConfig({
      ...base,
      RATE_LIMIT_ADDRESS_PER_MINUTE: '3000',
      RATE_LIMIT_CALLER_PER_MINUTE: '100',
      CALLER_MAX_IN_FLIGHT: '3',
      MACHINE_MAX_IN_FLIGHT: '40',
    }).limits;
    expect(limits).toEqual({ address: { limit: 3000, windowMs: 60_000 }, caller: { limit: 100, windowMs: 60_000 }, inFlight: 3, machineInFlight: 40 });
    for (const [name, value] of [
      ['TRUSTED_PROXIES', 'proxy.s3cret.example'],
      ['TRUSTED_PROXIES', '10.0.0.1/33'],
      ['TRUSTED_PROXIES', '10.0.0.1,'],
      // Nearly everybody: no prefix 0, nothing wider than /8 (IPv4) or /32 (IPv6).
      ['TRUSTED_PROXIES', '0.0.0.0/0'],
      ['TRUSTED_PROXIES', '::/0'],
      ['TRUSTED_PROXIES', '10.0.0.1, 8.0.0.0/7'],
      ['TRUSTED_PROXIES', 'fd00::/31'],
      ['MACHINE_MAX_IN_FLIGHT', '0'],
      ['CALLER_MAX_IN_FLIGHT', '0'],
      ['CALLER_MAX_IN_FLIGHT', 's3cret'],
      ['RATE_LIMIT_CALLER_PER_MINUTE', '-1'],
    ] as const) {
      const message = messageOf({ ...base, [name]: value });
      expect(message, `${name}=${value}`).toMatch(new RegExp(`^${name}: `));
      expect(message).not.toContain('s3cret');
    }
  });
});

describe('requests at once: anonymous callers, machines, aborts, bodies (T-146 review)', () => {
  /** An API with the given in-flight caps (and proxies); the slow routes wait until `release()`. */
  const capped = async (limits: { inFlight: number; machineInFlight?: number }, trustedProxies?: readonly string[]) => {
    const api = await createApi({
      database: fakeDatabase({}, []),
      keyring,
      logger,
      modules: [testModule, { name: 'slow', module: SlowModule }],
      limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 }, ...limits },
      ...(trustedProxies === undefined ? {} : { trustedProxies }),
    });
    await api.listen(0, '127.0.0.1');
    slowEntered = 0;
    slowEnded = 0;
    slowGate = new Promise<void>((resolve) => {
      openSlow = resolve;
    });
    return { api, url: (await api.getUrl()).replace('[::1]', '127.0.0.1') };
  };
  const beatAs = (objectId: string): Record<string, string> => ({ 'x-test-path-token': JSON.stringify({ kind: 'path_token', orgId: ORG, objectId }) });

  it('anonymous callers are capped by their address (with TRUSTED_PROXIES the forwarded one)', async () => {
    const { api, url } = await capped({ inFlight: 1 }, ['127.0.0.1']);
    const from = (address: string): Promise<Response> => fetch(`${url}/api/v1/t/slow-public`, { headers: { 'x-forwarded-for': address } });
    try {
      const first = from('198.51.100.1');
      expect(await until(() => slowEntered === 1)).toBe(true);
      const again = await from('198.51.100.1');
      expect(again.status).toBe(429);
      expect(ErrorResponse.parse(await again.json()).error.code).toBe('rate_limited');
      const other = from('198.51.100.2');
      expect(await until(() => slowEntered === 2)).toBe(true);
      openSlow();
      expect((await Promise.all([first, other])).map((answer) => answer.status)).toEqual([200, 200]);
    } finally {
      openSlow();
      await api.close();
    }
  });

  it('heartbeat pings of one URL share a larger bucket of their own, apart from the cap of people', async () => {
    const { api, url } = await capped({ inFlight: 1, machineInFlight: 3 });
    const ping = (): Promise<Response> => fetch(`${url}/api/v1/orgs/${ORG}/t/slow-beat`, { headers: beatAs(ITEM) });
    try {
      // Three workers ping the same check at once: all pass, though a person may run only one request at once here.
      const pings = [ping(), ping(), ping()];
      expect(await until(() => slowEntered === 3)).toBe(true);
      expect((await ping()).status).toBe(429);
      // The bucket of machines does not take the slot of a person.
      const person = fetch(`${url}/api/v1/t/slow`, { headers: { 'x-test-user': USER_ID } });
      expect(await until(() => slowEntered === 4)).toBe(true);
      openSlow();
      expect((await Promise.all([...pings, person])).map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
    } finally {
      openSlow();
      await api.close();
    }
  });

  it('a client that goes away during a slow handler keeps its slot until the handler ends', async () => {
    const { api, url } = await capped({ inFlight: 1 });
    const get = (signal?: AbortSignal): Promise<Response> => fetch(`${url}/api/v1/t/slow`, { headers: { 'x-test-user': USER_ID }, ...(signal === undefined ? {} : { signal }) });
    try {
      const abort = new AbortController();
      const gone = get(abort.signal).catch(() => 'aborted');
      expect(await until(() => slowEntered === 1)).toBe(true);
      abort.abort();
      expect(await gone).toBe('aborted');
      await new Promise((resolve) => setTimeout(resolve, 50));
      // The handler still runs: the slot is held.
      expect(slowEnded).toBe(0);
      expect((await get()).status).toBe(429);
      openSlow();
      expect(await until(() => slowEnded === 1)).toBe(true);
      // Freed once the pipeline finished (the answer to a client that is gone).
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect((await get()).status).toBe(200);
    } finally {
      openSlow();
      await api.close();
    }
  });

  it('a POST refused by the cap never reads its body', async () => {
    const { api, url } = await capped({ inFlight: 1 });
    const server = api.getHttpServer() as Server;
    let readWhenAnswered: boolean | undefined;
    const capture = (request: IncomingMessage, response: ServerResponse): void => {
      if (request.headers['x-test-capture'] !== '1') return;
      // At `prefinish` the answer is complete, before Node drains an unread body (that happens on `finish`).
      response.once('prefinish', () => {
        readWhenAnswered = request.readableDidRead;
      });
    };
    server.prependListener('request', capture);
    try {
      const holding = fetch(`${url}/api/v1/t/slow`, { headers: { 'x-test-user': USER_ID } });
      expect(await until(() => slowEntered === 1)).toBe(true);
      const target = new URL(`${url}/api/v1/t/account-hooked`);
      // Only part of the announced body is sent: a request that reached readJsonBody would wait for the rest and never be answered.
      const status = await new Promise<number>((resolve, reject) => {
        const headers = { 'content-type': 'application/json', 'content-length': '1000', 'x-test-user': USER_ID, 'x-test-capture': '1' };
        const request = httpRequest({ host: target.hostname, port: target.port, path: target.pathname, method: 'POST', headers }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
          request.destroy();
        });
        request.on('error', reject);
        request.write('{"pad":"');
      });
      expect(status).toBe(429);
      expect(readWhenAnswered).toBe(false);
      openSlow();
      expect((await holding).status).toBe(200);
    } finally {
      server.removeListener('request', capture);
      openSlow();
      await api.close();
    }
  });
});
