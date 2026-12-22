// Shared helper of the HTTP tests of the modules (moved from src/modules/slo/test-support.ts, T-284): the real foundation (Nest, Express,
// pipeline) with a database stand-in that knows memberships and records audit rows, stub authenticators (a person in `x-test-user`, a
// token as JSON in `x-test-api-token`), and the stores of the modules replaced by in-memory ones. Test code only.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Injectable, type INestApplication, Module, type Type } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
// createApi and createLogger are not part of app/index.ts (modules never start an API); tests take them from their files.
import { createApi } from '../src/app/bootstrap.ts';
import type { ApiDatabase, ApiModuleDefinition, AuthRequest, Authenticator, Clock, Principal } from '../src/app/index.ts';
import { createLogger } from '../src/app/logger.ts';

export const ORG = '0190a5b0-0000-7000-8000-0000000000aa';

export interface TestMember {
  readonly role: 'owner' | 'admin' | 'engineer' | 'viewer';
  /** null: every environment. */
  readonly envScope: readonly string[] | null;
}

@Injectable()
class SessionStub implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    return Promise.resolve(typeof user === 'string' ? { kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' } : null);
  }
}

@Injectable()
class TokenStub implements Authenticator {
  readonly kind = 'api_token' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const raw = request.headers['x-test-api-token'];
    return Promise.resolve(typeof raw === 'string' ? (JSON.parse(raw) as Principal) : null);
  }
}

@Module({ providers: [SessionStub, TokenStub], exports: [SessionStub, TokenStub] })
class AuthStubModule {}

const authStubs: ApiModuleDefinition = { name: 'auth-stubs', module: AuthStubModule, authenticators: [SessionStub, TokenStub] };

/** Tenant scopes of ORG only; `query` is never reached (the stores are replaced). */
/** `envIds`: the environments of the company (the pipeline reads them for a limited member on a viewing route). */
export function fakeDatabase(members: Readonly<Record<string, TestMember>>, audits: unknown[], envIds: readonly string[] = []): ApiDatabase {
  const scope = (orgId: string) => ({
    orgId,
    transaction: { LOCK: { SHARE: 'share', UPDATE: 'update' } },
    query: () => Promise.reject(new Error('no raw statements in HTTP tests')),
    savepoint: <T>(fn: () => Promise<T>) => fn(),
    models: {
      Membership: {
        findOne: ({ where }: { where: { userId: string } }) => {
          const m = members[where.userId];
          if (m === undefined) return Promise.resolve(null);
          const stored = m.envScope === null ? { scopeKind: 'all', envScope: [] } : { scopeKind: 'list', envScope: [...m.envScope] };
          return Promise.resolve({ userId: where.userId, role: m.role, teams: [], ...stored });
        },
      },
      Org: { findOne: ({ where }: { where: { id?: string } }) => Promise.resolve(where.id === ORG ? { id: ORG, slug: 'acme' } : null) },
      Environment: { findAll: () => Promise.resolve(envIds.map((id) => ({ id }))) },
      // No settings row: the company does not require a second factor (T-382), so the pipeline reads no credentials.
      OrgSettings: { findOne: () => Promise.resolve(null) },
      AuditLog: { create: (row: unknown) => Promise.resolve(audits.push(row)) },
    },
  });
  return {
    models: {},
    tenant: (orgId: string, second: unknown, third?: unknown) => {
      const fn = (typeof second === 'function' ? second : third) as (s: unknown) => Promise<unknown>;
      return fn(scope(orgId));
    },
    user: () => Promise.reject(new Error('no user scopes here')),
    lookup: () => Promise.reject(new Error('no lookups here')),
    close: () => Promise.resolve(),
  } as unknown as ApiDatabase;
}

export async function startApi(module: Type<unknown>, name: string, database: ApiDatabase, clock: Clock): Promise<{ app: INestApplication; base: string }> {
  const app = await createApi({
    database,
    keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
    logger: createLogger(() => undefined),
    clock,
    modules: [authStubs, { name, module }],
    limits: { address: { limit: 10_000, windowMs: 60_000 }, caller: { limit: 10_000, windowMs: 60_000 } },
  });
  await app.listen(0, '127.0.0.1');
  return { app, base: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

export interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export interface CallOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly user?: string;
  readonly token?: Principal;
}

export async function call(base: string, path: string, init: CallOptions = {}): Promise<Answer> {
  const headers: Record<string, string> = { 'x-dozor-org': ORG };
  if (init.user !== undefined) headers['x-test-user'] = init.user;
  if (init.token !== undefined) headers['x-test-api-token'] = JSON.stringify(init.token);
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method: init.method ?? 'GET', headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

export const errorCode = (answer: Answer): unknown => (answer.body['error'] as Record<string, unknown> | undefined)?.['code'];
