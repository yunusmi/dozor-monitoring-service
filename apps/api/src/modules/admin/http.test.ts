// The operator API through Nest and Express (T-198) with stand-ins of both databases: the separate request target both ways, the
// operator credential, `unavailable` without an operator database, the audit entry of every call, and the start-up rules. The real
// databases: admin.integration.ts.
import 'reflect-metadata';
import { createHash, randomBytes } from 'node:crypto';
import { Controller, Injectable, type INestApplication, Module } from '@nestjs/common';
import { adminEndpoints, adminHealth } from '@dozor/contracts/admin';
import { defineEndpoint, ErrorResponse, NONE, PUBLIC, USER, userOrToken } from '@dozor/contracts/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AuthRequest, Authenticator, Principal } from '../../app/auth.ts';
import { collectRoutes, createApi } from '../../app/bootstrap.ts';
import { type OperatorContext, OperatorCtx } from '../../app/context.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiModuleDefinition } from '../../app/modules.ts';
import type { OperatorApiDatabase } from '../../app/operator.ts';
import { Route } from '../../app/route.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { apiModule } from './module.ts';

const OP = '0190a5b0-0000-7000-8000-0000000000f1';
const OFF = '0190a5b0-0000-7000-8000-0000000000f2';
const FLICKER = '0190a5b0-0000-7000-8000-0000000000f3';
const USER_ID = '0190a5b0-0000-7000-8000-000000000001';
const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const credential = (): string => `dz_op_${randomBytes(32).toString('base64url')}`;
const sha = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();
const GOOD = credential();
const DISABLED = credential();
/** Enabled at the guard, disabled when the transaction of the request reads it again. */
const DISABLED_LATER = credential();

// ---- stand-ins ---------------------------------------------------------------------------------------------------------------
interface StoredOperator {
  readonly id: string;
  readonly digest: Buffer;
  readonly disabledAt: Date | null;
  readonly disabledInScope?: boolean;
}
const OPERATORS: readonly StoredOperator[] = [
  { id: OP, digest: sha(GOOD), disabledAt: null },
  { id: OFF, digest: sha(DISABLED), disabledAt: new Date('2026-12-01T00:00:00Z') },
  { id: FLICKER, digest: sha(DISABLED_LATER), disabledAt: null, disabledInScope: true },
];

interface AuditRow {
  readonly operatorId: string;
  readonly action: string;
  readonly objectType: string;
}
/** Committed operator audit rows (a scope that throws commits none), and every lookup and scope of the operator database. */
const audit: AuditRow[] = [];
const operatorLog: string[] = [];

function fakeOperatorDatabase(): OperatorApiDatabase {
  const lookupScope = {
    transaction: {},
    models: {
      Operator: {
        findAll: ({ where }: { where: { credentialHash: Buffer } }) =>
          Promise.resolve(OPERATORS.filter((o) => o.digest.equals(where.credentialHash)).map((o) => ({ id: o.id, disabledAt: o.disabledAt }))),
      },
    },
  };
  const operatorScope = (operatorId: string, pending: AuditRow[]) => ({
    operatorId,
    transaction: {},
    savepoint: <T>(fn: () => Promise<T>) => fn(),
    query: (sql: string) => {
      if (sql.includes('FROM public.operator_audit_log')) {
        const entry = {
          id: OP, operator_id: OP, operator_name: 'Support', at: new Date(0),
          action: 'admin.flags.set', object_type: 'abuse_flag', object_id: 'check_burst', org_id: OP, diff: { hidden: true },
        };
        return Promise.resolve([entry, { ...entry, id: ORG }]);
      }
      if (sql.includes('stats_companies')) return Promise.resolve([{
        org_id: OP, name: 'Example', slug: 'example', region: 'eu', created_at: new Date(0), deleting: false,
        checks: 42, members: 1, alerts: 0, incidents: 0, last_seen_at: null, last_audit_at: null,
      }]);
      if (sql.includes('stats_check_load')) return Promise.resolve([{ region: 'eu', checks: '9', runs_per_minute: 3.5 }]);
      if (sql.includes('stats_health')) return Promise.resolve([{ agents: '3', agents_online: '2', checks_due_late: 0 }]);
      if (sql.includes('stats_outbox')) return Promise.resolve([{ kind: 'notify', pending: '4', late: '0' }]);
      return Promise.reject(new Error(`unexpected statement ${sql}`));
    },
    models: {
      Operator: {
        findOne: ({ where }: { where: { id: string } }) => {
          const found = OPERATORS.find((o) => o.id === where.id);
          if (found === undefined) return Promise.resolve(null);
          return Promise.resolve({ id: found.id, disabledAt: found.disabledInScope === true ? new Date() : found.disabledAt });
        },
      },
      OperatorAuditLog: { create: (row: AuditRow) => Promise.resolve(pending.push(row)) },
    },
  });
  const database = {
    models: {},
    lookup: async (digest: Uint8Array, fn: (scope: unknown) => Promise<unknown>) => {
      operatorLog.push(`lookup ${Buffer.from(digest).toString('hex').slice(0, 8)}`);
      return fn(lookupScope);
    },
    operator: async (operatorId: string, fn: (scope: unknown) => Promise<unknown>) => {
      operatorLog.push(`operator ${operatorId}`);
      const pending: AuditRow[] = [];
      const value = await fn(operatorScope(operatorId, pending));
      audit.push(...pending);
      return value;
    },
    close: () => Promise.resolve(),
  };
  // A stand-in: only the calls the foundation and the health route make.
  return database as unknown as OperatorApiDatabase;
}

/** The company database: the tenant routes of this test need nothing of it but a scope that commits. */
const tenantScopes: string[] = [];
function fakeDatabase(): ApiDatabase {
  const scope = {
    transaction: {},
    query: () => Promise.resolve([]),
    savepoint: <T>(fn: () => Promise<T>) => fn(),
    models: {
      Membership: { findOne: () => Promise.resolve({ userId: USER_ID, role: 'owner', scopeKind: 'all', envScope: [], teams: [] }) },
      OrgSettings: { findOne: () => Promise.resolve(null) },
      Org: { findOne: () => Promise.resolve({ id: ORG, slug: 'acme' }) },
    },
  };
  return {
    models: {},
    tenant: (orgId: string, second: unknown, third?: unknown) => {
      tenantScopes.push(orgId);
      const fn = (typeof second === 'function' ? second : third) as (s: unknown) => Promise<unknown>;
      return fn({ ...scope, orgId });
    },
    user: (userId: string, fn: (s: unknown) => Promise<unknown>) => fn({ ...scope, userId }),
    lookup: () => Promise.reject(new Error('no lookups here')),
    close: () => Promise.resolve(),
  } as unknown as ApiDatabase;
}

/** The ways of a company: each answers what a real one would, and counts how often it was asked. */
const asked: string[] = [];
@Injectable()
class BearerStub implements Authenticator {
  readonly kind = 'bearer' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    asked.push('bearer');
    const header = request.headers.authorization;
    if (header !== 'Bearer dz_at_owner') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: USER_ID, via: 'bearer', sessionId: null, source: 'ios' });
  }
}
@Injectable()
class SessionStub implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    asked.push('session');
    if (request.headers.authorization !== undefined || request.cookie('dz_session') !== 'owner') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: USER_ID, via: 'session', sessionId: null, source: 'web' });
  }
}
@Injectable()
class TokenStub implements Authenticator {
  readonly kind = 'api_token' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    asked.push('api_token');
    if (request.headers.authorization !== 'Bearer dz_ci_token') return Promise.resolve(null);
    return Promise.resolve({ kind: 'token', tokenId: USER_ID, orgId: ORG, scopes: ['incidents:read'], envScope: null });
  }
}

const tenantRead = defineEndpoint({ ...NONE, id: 't.read', action: 'view', method: 'GET', path: '/api/v1/t/read', auth: userOrToken('incidents:read'), response: z.object({ ok: z.literal(true) }), summary: 'r' });
const tenantPublic = defineEndpoint({ ...NONE, id: 't.public', method: 'GET', path: '/api/v1/t/public', auth: PUBLIC, response: z.object({ ok: z.literal(true) }), summary: 'p' });
/** An operator route that forgets its audit entry, and one that answers off its contract. */
const forgetful = { ...adminHealth, id: 't.admin.forgets', path: '/api/admin/v1/t/forgets' } as const;
const offContract = { ...adminHealth, id: 't.admin.off', path: '/api/admin/v1/t/off' } as const;

@Controller()
class TestController {
  @Route(tenantRead)
  read() {
    return { ok: true };
  }
  @Route(tenantPublic)
  open() {
    return { ok: true };
  }
  @Route(forgetful)
  forgets(@OperatorCtx() ctx: OperatorContext<typeof forgetful>) {
    return { state: 'ok', components: [], unmonitored: [], checked_at: ctx.now.toISOString() };
  }
  @Route(offContract)
  async off(@OperatorCtx() ctx: OperatorContext<typeof offContract>) {
    await ctx.audit.record({ objectType: 'health' });
    return { state: 'fine' };
  }
}
@Module({ controllers: [TestController], providers: [BearerStub, SessionStub, TokenStub], exports: [BearerStub, SessionStub, TokenStub] })
class TestModule {}
const testModule: ApiModuleDefinition = { name: 'test', module: TestModule, authenticators: [BearerStub, SessionStub, TokenStub] };

// ---- the servers -------------------------------------------------------------------------------------------------------------
const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const logged: string[] = [];
const logger = createLogger((_level, line) => logged.push(line));
const limits = { address: { limit: 10_000, windowMs: 60_000 }, caller: { limit: 10_000, windowMs: 60_000 } };
let withOperators: INestApplication;
let without: INestApplication;
let base = '';
let baseWithout = '';

beforeAll(async () => {
  withOperators = await createApi({ database: fakeDatabase(), operatorDatabase: fakeOperatorDatabase(), keyring, logger, modules: [apiModule, testModule], limits });
  await withOperators.listen(0, '127.0.0.1');
  base = (await withOperators.getUrl()).replace('[::1]', '127.0.0.1');
  without = await createApi({ database: fakeDatabase(), keyring, logger, modules: [apiModule, testModule], limits });
  await without.listen(0, '127.0.0.1');
  baseWithout = (await without.getUrl()).replace('[::1]', '127.0.0.1');
});
afterAll(async () => {
  await withOperators.close();
  await without.close();
});
afterEach(() => {
  asked.length = 0;
  operatorLog.length = 0;
  tenantScopes.length = 0;
});

async function call(path: string, init: RequestInit = {}, at = base): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${at}${path}`, init);
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : (JSON.parse(text) as unknown) };
}
const errorOf = (body: unknown) => ErrorResponse.parse(body).error;
const bearer = (value: string): RequestInit => ({ headers: { authorization: value } });

/** Every operator route with its path filled in and its method. */
const ADMIN_CALLS = adminEndpoints.map((e) => ({
  id: e.id,
  method: e.method,
  path: e.path.replace('{org}', ORG).replace('{flag}', 'port_scan'),
}));

/** The callers of a company, each recognised by its way on a route of a company. */
const COMPANY_CALLERS: readonly { readonly who: string; readonly init: RequestInit }[] = [
  { who: 'nobody', init: {} },
  { who: 'owner by session cookie', init: { headers: { cookie: 'dz_session=owner' } } },
  { who: 'owner by app token', init: bearer('Bearer dz_at_owner') },
  { who: 'API token', init: bearer('Bearer dz_ci_token') },
  { who: 'agent token', init: bearer('Bearer dz_agent_x') },
];

describe('a person of any role, an API token, an agent or nobody: every operator route does not exist', () => {
  it('the callers are real on a route of a company (the stand-ins work)', async () => {
    expect((await call('/api/v1/t/read', { headers: { cookie: 'dz_session=owner', 'x-dozor-org': ORG } })).status).toBe(200);
    expect((await call('/api/v1/t/read', { headers: { authorization: 'Bearer dz_at_owner', 'x-dozor-org': ORG } })).status).toBe(200);
    expect((await call('/api/v1/t/read', bearer('Bearer dz_ci_token'))).status).toBe(200);
  });

  for (const caller of COMPANY_CALLERS) {
    it(`${caller.who}: not_found on all ${String(ADMIN_CALLS.length)} routes, the same answer as a path that does not exist; no way of a company is asked`, async () => {
      const missing = await call('/api/admin/v1/no-such-route', caller.init);
      expect(missing.status).toBe(404);
      for (const route of ADMIN_CALLS) {
        for (const at of [base, baseWithout]) {
          const answer = await call(route.path, { ...caller.init, method: route.method }, at);
          expect(answer.status, `${route.id} ${at}`).toBe(404);
          expect(answer.body, route.id).toEqual(missing.body);
        }
      }
      expect(asked).toEqual([]);
      expect(operatorLog).toEqual([]);
      expect(tenantScopes).toEqual([]);
    });
  }
});

describe('the operator credential', () => {
  it('pages operator activity with labels, without snapshots, and audits the read', async () => {
    const answer = await call('/api/admin/v1/audit?limit=1', bearer('Bearer ' + GOOD));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ items: [{
      id: OP, operator_id: OP, operator_name: 'Support', at: new Date(0).toISOString(),
      action: 'admin.flags.set', object_type: 'abuse_flag', object_id: 'check_burst', org_id: OP, name: 'Example', slug: 'example',
    }], next_cursor: OP });
    expect(audit.at(-1)).toMatchObject({ operatorId: OP, action: 'admin.audit', objectType: 'operator_audit_log' });
    expect((await call('/api/admin/v1/audit?cursor=bad', bearer('Bearer ' + GOOD))).status).toBe(400);
  });

  it('reads company limits, audits the company and refuses a different company returned by a cursor', async () => {
    const path = '/api/admin/v1/companies/';
    const answer = await call(path + OP + '/limits', bearer('Bearer ' + GOOD));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ org_id: OP, checks_total: 42, unverified_checks: null, max_unverified_checks: 20, min_interval_seconds: 300 });
    expect(audit.at(-1)).toMatchObject({ operatorId: OP, action: 'admin.companies.limits', objectType: 'company_limits', orgId: OP });
    expect((await call(path + OP.slice(0, -1) + '0/limits', bearer('Bearer ' + GOOD))).status).toBe(404);
  });

  it('loads aggregate regions and audits the operator without asserting probe health', async () => {
    const before = audit.length;
    const answer = await call('/api/admin/v1/regions', bearer(`Bearer ${GOOD}`));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ items: [{ region: 'eu', checks: 9, runs_per_minute: 3.5, probes: null }] });
    expect(audit.slice(before)).toEqual([expect.objectContaining({ operatorId: OP, action: 'admin.regions', objectType: 'regions' })]);
  });

  it('refuses a valid operator key from a different proxy before any lookup, even with trusted-looking headers', async () => {
    vi.stubEnv('OPERATOR_PROXY_IP', '172.29.73.12');
    try {
      const result = await call('/api/admin/v1/health', {
        headers: { authorization: `Bearer ${GOOD}`, 'x-forwarded-for': '172.29.73.12', 'x-real-ip': '172.29.73.12' },
      });
      expect(result.status).toBe(404);
      expect(errorOf(result.body).code).toBe('not_found');
      expect(operatorLog).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('an enabled operator reads the health in its own transaction; the call is audited in its name', async () => {
    const before = audit.length;
    const answer = await call('/api/admin/v1/health', bearer(`Bearer ${GOOD}`));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      state: 'degraded',
      components: expect.arrayContaining([{ name: 'agents', state: 'degraded', code: 'agents_offline' }, { name: 'queue_notify', state: 'ok', code: null }]) as unknown,
      unmonitored: expect.arrayContaining(['workers', 'redis', 'backups']) as unknown,
    });
    expect(audit.slice(before)).toEqual([expect.objectContaining({ operatorId: OP, action: 'admin.health', objectType: 'health' })]);
    expect(operatorLog).toEqual([`lookup ${sha(GOOD).toString('hex').slice(0, 8)}`, `operator ${OP}`]);
    // Never offered to a way of a company, never a scope of a company.
    expect(asked).toEqual([]);
    expect(tenantScopes).toEqual([]);
  });

  it('the scheme in any case and spaces around are accepted; the credential itself is exact', async () => {
    expect((await call('/api/admin/v1/health', bearer(`bearer   ${GOOD} `))).status).toBe(200);
    expect((await call('/api/admin/v1/health', bearer(`Bearer ${GOOD.toUpperCase()}`))).status).toBe(401);
  });

  it('malformed, unknown or disabled: unauthenticated, nothing audited; disabled since the guard: refused in the transaction', async () => {
    const before = audit.length;
    for (const header of [
      'Bearer dz_op_short',
      `Bearer ${GOOD}x`,
      `Bearer ${GOOD} ${GOOD}`,
      `Basic ${GOOD}`,
      GOOD,
      `Bearer ${credential()}`,
      `Bearer ${DISABLED}`,
      `Bearer ${DISABLED_LATER}`,
    ]) {
      const answer = await call('/api/admin/v1/health', bearer(header));
      expect(answer.status, header.slice(0, 12)).toBe(401);
      expect(errorOf(answer.body).code).toBe('unauthenticated');
    }
    expect(audit.length).toBe(before);
    expect(operatorLog).toContain(`operator ${FLICKER}`);
    // A credential disabled before the request is refused at the guard: no operator scope is ever opened for it.
    expect(operatorLog).not.toContain(`operator ${OFF}`);
    expect(asked).toEqual([]);
  });

  it('a route that forgets its audit entry fails and commits nothing; an answer off the contract too', async () => {
    const before = audit.length;
    expect((await call('/api/admin/v1/t/forgets', bearer(`Bearer ${GOOD}`))).status).toBe(500);
    expect((await call('/api/admin/v1/t/off', bearer(`Bearer ${GOOD}`))).status).toBe(500);
    expect(audit.length).toBe(before);
  });

  it('without an operator database: unavailable for an operator, still not_found for everybody else', async () => {
    const answer = await call('/api/admin/v1/health', bearer(`Bearer ${GOOD}`), baseWithout);
    expect(answer.status).toBe(503);
    expect(errorOf(answer.body).code).toBe('unavailable');
    expect((await call('/api/admin/v1/health', bearer('Bearer dz_at_owner'), baseWithout)).status).toBe(404);
    // The routes of companies keep working.
    expect((await call('/api/v1/t/read', bearer('Bearer dz_ci_token'), baseWithout)).status).toBe(200);
    expect((await call('/api/v1/t/public', {}, baseWithout)).status).toBe(200);
  });
});

describe('an operator credential on a route of a company', () => {
  const forms = [`Bearer ${GOOD}`, `bearer ${GOOD}`, `Token ${GOOD}`, GOOD, `Bearer ${DISABLED}`, 'Bearer dz_op_short', `  Bearer DZ_OP_${GOOD.slice(6)}`];
  for (const [server, at] of [
    ['with', () => base],
    ['without', () => baseWithout],
  ] as const) {
    it(`is not_found on a signed-in route and on a public one, before any way of a company is asked (${server} an operator database)`, async () => {
      for (const header of forms) {
        for (const path of ['/api/v1/t/read', '/api/v1/t/public']) {
          const answer = await call(path, { headers: { authorization: header, cookie: 'dz_session=owner', 'x-dozor-org': ORG } }, at());
          expect(answer.status, `${path} ${header.slice(0, 10)}`).toBe(404);
          expect(errorOf(answer.body).code).toBe('not_found');
        }
      }
      expect(asked).toEqual([]);
      expect(operatorLog).toEqual([]);
      expect(tenantScopes).toEqual([]);
    });
  }

  it('another token whose random part holds the letters dz_op_ is not mistaken for one', async () => {
    expect((await call('/api/v1/t/public', bearer('Bearer dz_ci_abcdz_op_xyz'))).status).toBe(200);
  });
});

describe('the start-up rules of the two targets', () => {
  const body = { ...NONE, method: 'GET' as const, response: z.object({}), summary: 's' };
  const route = (endpoint: Parameters<typeof Route>[0]): ApiModuleDefinition => {
    @Controller()
    class C {
      @Route(endpoint)
      handle(): undefined {
        return undefined;
      }
    }
    @Module({ controllers: [C] })
    class M {}
    return { name: `m${String(Math.random()).slice(2)}`, module: M };
  };

  it('the admin module passes; a route of a company under /api/admin/ and an operator route elsewhere stop the start', () => {
    expect(() => collectRoutes([apiModule])).not.toThrow();
    expect(() => collectRoutes([route(defineEndpoint({ ...body, id: 'x.a', path: '/api/admin/v1/x', auth: USER, action: 'view' }))])).toThrow(/a route of a company under/);
    expect(() => collectRoutes([route(defineEndpoint({ ...body, id: 'x.b', path: '/api/admin/x', auth: PUBLIC }))])).toThrow(/a route of a company under/);
    expect(() => collectRoutes([route({ ...adminHealth, id: 'x.c', path: '/api/v1/x' })])).toThrow(/an operator route outside/);
  });

  it('an operator route with a way of a company, without audit or with an Idempotency-Key stops the start', () => {
    expect(() => collectRoutes([route({ ...adminHealth, id: 'x.d', path: '/api/admin/v1/d', auth: PUBLIC })])).toThrow(/accepts no way of a company/);
    expect(() => collectRoutes([route({ ...adminHealth, id: 'x.e', path: '/api/admin/v1/e', audited: false })])).toThrow(/is audited/);
    expect(() => collectRoutes([route({ ...adminHealth, id: 'x.f', path: '/api/admin/v1/f', idempotent: true })])).toThrow(/Idempotency-Key/);
  });
});
