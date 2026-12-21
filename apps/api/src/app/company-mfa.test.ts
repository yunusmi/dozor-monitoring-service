// T-382: the company-required second factor in the request pipeline, through Nest and Express with a database stand-in that knows the
// two rows the check reads: org_settings in the tenant scope, user_credentials in an account scope of the person (the tenant scope of a
// company request carries no app.user_id). The real policies and the real sign-in: company-mfa.integration.ts.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Controller, Injectable, type INestApplication, Module, type Type } from '@nestjs/common';
import { ACTION_TOKEN, defineEndpoint, NONE, OrgRef, USER, userOrToken, Uuid } from '@dozor/contracts/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AuthRequest, Authenticator, Principal } from './auth.ts';
import { createApi } from './bootstrap.ts';
import { Ctx, type RequestContext } from './context.ts';
import { createLogger } from './logger.ts';
import { Route } from './route.ts';
import type { ApiDatabase } from './tokens.ts';

const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const OWNER = '0190a5b0-0000-7000-8000-000000000001';
const MEMBER = '0190a5b0-0000-7000-8000-000000000002';
const STRANGER = '0190a5b0-0000-7000-8000-000000000003';
const TOKEN = '0190a5b0-0000-7000-8000-0000000000d1';
const INCIDENT = '0190a5b0-0000-7000-8000-0000000000e1';

/** What the stand-in holds and what the pipeline asked it. */
const state = {
  required: false as boolean | null,
  totp: new Set<string>(),
  roles: { [OWNER]: 'owner', [MEMBER]: 'engineer' } as Record<string, string>,
  /** app.user_id of every tenant scope opened (null: none). */
  scopes: [] as (string | null)[],
  /** app.user_id of every account scope opened. */
  userScopes: [] as string[],
  credentialReads: [] as string[],
  handled: 0,
};

function fakeDatabase(): ApiDatabase {
  // No UserCredential model here: a read of the credentials in the tenant scope would fail the request (500).
  const tenantScope = (orgId: string) => ({
    orgId,
    transaction: { LOCK: { SHARE: 'share', UPDATE: 'update', NO_KEY_UPDATE: 'no_key_update', KEY_SHARE: 'key_share' } },
    query: () => Promise.reject(new Error('no raw statements here')),
    savepoint: <T>(fn: () => Promise<T>) => fn(),
    models: {
      Membership: {
        findOne: ({ where }: { where: { userId: string } }) => {
          const role = state.roles[where.userId];
          return Promise.resolve(role === undefined ? null : { userId: where.userId, role, teams: [], scopeKind: 'all', envScope: [] });
        },
      },
      Org: { findOne: () => Promise.resolve({ id: ORG, slug: 'acme' }) },
      Environment: { findAll: () => Promise.resolve([]) },
      AuditLog: { create: () => Promise.resolve(undefined) },
      OrgSettings: { findOne: () => Promise.resolve(state.required === null ? null : { orgId: ORG, mfaRequired: state.required }) },
    },
  });
  const userScope = (userId: string) => ({
    userId,
    transaction: {},
    query: () => Promise.reject(new Error('no raw statements here')),
    models: {
      // The `self` policy: only the row of app.user_id is visible.
      UserCredential: {
        findOne: ({ where }: { where: { userId: string } }) => {
          state.credentialReads.push(where.userId);
          if (where.userId !== userId) return Promise.resolve(null);
          return Promise.resolve({ userId: where.userId, totpEnabledAt: state.totp.has(where.userId) ? new Date() : null });
        },
      },
    },
  });
  return {
    models: {},
    tenant: (orgId: string, second: unknown, third?: unknown) => {
      const options = typeof second === 'function' ? {} : (second as { userId?: string });
      const fn = (typeof second === 'function' ? second : third) as (scope: unknown) => Promise<unknown>;
      state.scopes.push(options.userId ?? null);
      return fn(tenantScope(orgId));
    },
    user: (userId: string, fn: (scope: unknown) => Promise<unknown>) => {
      state.userScopes.push(userId);
      return fn(userScope(userId));
    },
    lookup: () => Promise.reject(new Error('no lookups here')),
    close: () => Promise.resolve(),
  } as unknown as ApiDatabase;
}

const orgPath = { params: z.strictObject({ org: OrgRef }), query: NONE.query, body: NONE.body };
const companyRead = defineEndpoint({
  ...orgPath,
  id: 't.mfa.company',
  action: 'view',
  method: 'GET',
  path: '/api/v1/orgs/{org}/t/mfa',
  auth: [...userOrToken('checks:write'), ...ACTION_TOKEN],
  response: z.object({ ok: z.literal(true) }),
  summary: 'a company route',
});
const accountRead = defineEndpoint({ ...NONE, id: 't.mfa.account', minRole: 'user', method: 'GET', path: '/api/v1/t/mfa/me', auth: USER, response: z.object({ user: Uuid }), summary: 'an account route' });

@Controller()
class MfaTestController {
  @Route(companyRead)
  company(): { ok: true } {
    state.handled += 1;
    return { ok: true };
  }

  @Route(accountRead)
  account(@Ctx() ctx: RequestContext<typeof accountRead>): { user: string } {
    if (ctx.principal.kind !== 'user') throw new Error('a person');
    return { user: ctx.principal.userId };
  }
}

/** A person in `x-test-user`; an API token or an action token as JSON in `x-test-api-token` / `x-test-action-token`. */
function stub(kind: 'session' | 'api_token' | 'action_token', header: string): Type<Authenticator> {
  @Injectable()
  class Stub implements Authenticator {
    readonly kind = kind;
    authenticate(request: AuthRequest): Promise<Principal | null> {
      const raw = request.headers[header];
      if (typeof raw !== 'string') return Promise.resolve(null);
      if (kind === 'session') return Promise.resolve({ kind: 'user', userId: raw, via: 'session', sessionId: null, source: 'web' });
      return Promise.resolve(JSON.parse(raw) as Principal);
    }
  }
  return Stub;
}
const STUBS = [stub('session', 'x-test-user'), stub('api_token', 'x-test-api-token'), stub('action_token', 'x-test-action-token')];

@Module({ controllers: [MfaTestController], providers: STUBS, exports: STUBS })
class MfaTestModule {}

let app: INestApplication;
let base = '';

beforeAll(async () => {
  app = await createApi({
    database: fakeDatabase(),
    keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
    logger: createLogger(() => undefined),
    modules: [{ name: 'mfa-test', module: MfaTestModule, authenticators: STUBS }],
    limits: { address: { limit: 10_000, windowMs: 60_000 }, caller: { limit: 10_000, windowMs: 60_000 } },
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  state.required = false;
  state.totp = new Set();
  state.scopes = [];
  state.userScopes = [];
  state.credentialReads = [];
  state.handled = 0;
});

async function get(path: string, headers: Record<string, string>): Promise<{ status: number; code: unknown; field: unknown }> {
  const response = await fetch(`${base}/api/v1${path}`, { headers });
  const body = (await response.json()) as { error?: { code?: unknown; field?: unknown } };
  return { status: response.status, code: body.error?.code, field: body.error?.field };
}
const asPerson = (userId: string) => ({ 'x-test-user': userId });
const company = `/orgs/${ORG}/t/mfa`;

describe('company-required second factor in the pipeline (T-382)', () => {
  it('not required: a member without TOTP passes; one read of the settings, no account scope, no read of the credentials', async () => {
    expect(await get(company, asPerson(MEMBER))).toMatchObject({ status: 200 });
    state.required = null; // no settings row: the default of the column
    expect(await get(company, asPerson(MEMBER))).toMatchObject({ status: 200 });
    expect(state.credentialReads).toEqual([]);
    expect(state.userScopes).toEqual([]);
    expect(state.scopes).toEqual([null, null]);
    expect(state.handled).toBe(2);
  });

  it('required: a member without TOTP is refused 403 mfa_required (no field) before the handler; the credentials come from an account scope of the person, the tenant scope gets no person', async () => {
    state.required = true;
    expect(await get(company, asPerson(MEMBER))).toEqual({ status: 403, code: 'mfa_required', field: undefined });
    expect(state.handled).toBe(0);
    expect(state.scopes).toEqual([null]);
    expect(state.userScopes).toEqual([MEMBER]);
    expect(state.credentialReads).toEqual([MEMBER]);
  });

  it('required: a member with TOTP passes; switched off again, the member without passes again', async () => {
    state.required = true;
    state.totp.add(MEMBER);
    expect((await get(company, asPerson(MEMBER))).status).toBe(200);
    state.totp.clear();
    expect((await get(company, asPerson(MEMBER))).status).toBe(403);
    state.required = false;
    expect((await get(company, asPerson(MEMBER))).status).toBe(200);
  });

  it('the shipped policy binds owners too', async () => {
    state.required = true;
    expect(await get(company, asPerson(OWNER))).toMatchObject({ status: 403, code: 'mfa_required' });
    state.totp.add(OWNER);
    expect((await get(company, asPerson(OWNER))).status).toBe(200);
  });

  it('a stranger is not_found as before: the company is never confirmed by an mfa_required', async () => {
    state.required = true;
    expect(await get(company, asPerson(STRANGER))).toMatchObject({ status: 404, code: 'not_found' });
    expect(state.credentialReads).toEqual([]);
  });

  it('an account route is never checked: a refused person still reaches it', async () => {
    state.required = true;
    expect(await get('/t/mfa/me', asPerson(MEMBER))).toMatchObject({ status: 200 });
    expect(state.credentialReads).toEqual([]);
  });

  it('not bound (open owner questions): an API token and an action token pass, their tenant scope has no person added', async () => {
    state.required = true;
    const token: Principal = { kind: 'token', tokenId: TOKEN, orgId: ORG, scopes: ['checks:write'], envScope: null };
    expect((await get(company, { 'x-test-api-token': JSON.stringify(token) })).status).toBe(200);
    const action: Principal = { kind: 'action_token', orgId: ORG, userId: MEMBER, incidentId: INCIDENT, tokenId: TOKEN, source: 'push' };
    expect((await get(company, { 'x-test-action-token': JSON.stringify(action) })).status).toBe(200);
    expect(state.credentialReads).toEqual([]);
    expect(state.userScopes).toEqual([]);
    expect(state.scopes).toEqual([null, null]);
  });
});
