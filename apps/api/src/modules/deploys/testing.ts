// Test support of the deploys and maintenance modules (not product code): an in-memory stand-in of the database with row-level
// isolation by company and rollback of a failed scope, stub authenticators (session and API token from a header), and an API on top.
// The real database is test of *.integration.ts.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Global, Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase, ApiModuleDefinition, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { type CommitHook, type EventScope, REALTIME, type Realtime } from '../ws/publisher.ts';

export type Row = Record<string, unknown>;
type Where = Readonly<Record<string | symbol, unknown>>;

const OP = {
  and: Symbol.for('and'),
  or: Symbol.for('or'),
  gte: Symbol.for('gte'),
  gt: Symbol.for('gt'),
  lte: Symbol.for('lte'),
  lt: Symbol.for('lt'),
  ne: Symbol.for('ne'),
  in: Symbol.for('in'),
  overlap: Symbol.for('overlap'),
};

// A column a seeded row does not carry is NULL, as in the database: `{ archivedAt: null }` matches a row without it (T-296).
const plain = (value: unknown): unknown => (value instanceof Date ? value.getTime() : value === undefined ? null : value);
const same = (a: unknown, b: unknown): boolean => plain(a) === plain(b);

function less(a: unknown, b: unknown): boolean {
  const [x, y] = [plain(a), plain(b)];
  return (typeof x === 'number' && typeof y === 'number') || (typeof x === 'string' && typeof y === 'string') ? x < y : false;
}

function matchValue(value: unknown, condition: unknown): boolean {
  if (Array.isArray(condition)) return condition.some((item) => same(value, item));
  if (condition instanceof Date || condition === null || typeof condition !== 'object') return same(value, condition);
  const ops = condition as Where;
  for (const key of Object.getOwnPropertySymbols(ops)) {
    const arg = ops[key];
    const ok =
      key === OP.gte ? !less(value, arg)
      : key === OP.gt ? less(arg, value)
      : key === OP.lte ? !less(arg, value)
      : key === OP.lt ? less(value, arg)
      : key === OP.ne ? !same(value, arg)
      : key === OP.in ? (arg as unknown[]).some((item) => same(value, item))
      : key === OP.overlap ? Array.isArray(value) && (arg as unknown[]).some((item) => value.includes(item))
      : (() => { throw new Error(`stand-in: unknown operator ${String(key)}`); })();
    if (!ok) return false;
  }
  return true;
}

export function matches(row: Row, where: Where | undefined): boolean {
  if (where === undefined) return true;
  for (const key of Object.getOwnPropertySymbols(where)) {
    const parts = where[key] as Where[];
    if (key === OP.and && !parts.every((part) => matches(row, part))) return false;
    if (key === OP.or && !parts.some((part) => matches(row, part))) return false;
    if (key !== OP.and && key !== OP.or) throw new Error(`stand-in: unknown operator ${String(key)}`);
  }
  return Object.keys(where).every((key) => matchValue(row[key], where[key]));
}

interface FindOptions {
  readonly where?: Where;
  readonly order?: readonly (readonly [string, string])[];
  readonly limit?: number;
}

/** Tables by model name. A row of a company table carries `orgId`; `users` are seen in a company where they are members. */
export class MemoryDb {
  tables: Record<string, Row[]> = {};
  readonly audits: Row[] = [];
  readonly queries: string[] = [];
  /** The answer of raw statements (`scope.query`): none by default. */
  onQuery: ((sql: string, values: readonly unknown[]) => Row[]) | null = null;
  now = new Date('2026-12-04T12:00:00.000Z');

  constructor(private readonly loaded: readonly string[]) {}

  insert(model: string, row: Row): Row {
    (this.tables[model] ??= []).push(row);
    return row;
  }

  rows(model: string): Row[] {
    return this.tables[model] ?? [];
  }

  #visible(model: string, orgId: string): Row[] {
    if (model === 'User') {
      const members = new Set(this.rows('Membership').filter((m) => m.orgId === orgId).map((m) => m.userId));
      return this.rows('User').filter((user) => members.has(user.id));
    }
    return this.rows(model).filter((row) => row.orgId === orgId);
  }

  #model(model: string, orgId: string) {
    const findAll = (options: FindOptions = {}): Promise<Row[]> => {
      this.queries.push(`${model}.findAll`);
      const found = this.#visible(model, orgId).filter((row) => matches(row, options.where));
      for (const [attribute, direction] of [...(options.order ?? [])].reverse()) {
        found.sort((a, b) => (less(a[attribute], b[attribute]) ? -1 : less(b[attribute], a[attribute]) ? 1 : 0) * (direction === 'DESC' ? -1 : 1));
      }
      return Promise.resolve(found.slice(0, options.limit ?? found.length).map((row) => ({ ...row })));
    };
    return {
      findAll,
      findOne: async (options: FindOptions = {}) => (await findAll({ ...options, limit: 1 }))[0] ?? null,
      create: (values: Row) => {
        if (values.orgId !== orgId) throw new Error('stand-in: a row of another company (RLS)');
        const row: Row = { id: randomUUID(), ...values };
        if (model === 'Deploy' || model === 'IncidentEvent' || model === 'AuditLog') row.at ??= this.now;
        if (model === 'AuditLog') this.audits.push(row);
        return Promise.resolve({ ...this.insert(model, row) });
      },
    };
  }

  /** The database of the API: every scope is a copy of the tables, kept on success and dropped on a failure. */
  database(): ApiDatabase {
    const scopeOf = (orgId: string) => {
      const models: Record<string, unknown> = {};
      for (const name of ['Membership', 'Environment', 'Service', 'ServiceEnv', 'ServiceDep', 'User', 'AuditLog', 'IdempotencyKey', 'ApiToken', ...this.loaded]) {
        models[name] = this.#model(name, orgId);
      }
      return { orgId, transaction: { LOCK: { SHARE: 'share', UPDATE: 'update' } }, models, query: (sql: string, values: readonly unknown[] = []) => {
          this.queries.push(`query ${sql.replace(/\s+/g, ' ').slice(0, 60)}`);
          return Promise.resolve(this.onQuery?.(sql, values) ?? []);
        }, savepoint: <T>(fn: () => Promise<T>) => fn() };
    };
    const tenant = async (orgId: string, second: unknown, third?: unknown): Promise<unknown> => {
      const fn = (typeof second === 'function' ? second : third) as (scope: unknown) => Promise<unknown>;
      const saved = structuredClone(this.tables);
      const audits = this.audits.length;
      try {
        return await fn(scopeOf(orgId));
      } catch (error) {
        this.tables = saved;
        this.audits.splice(audits);
        throw error;
      }
    };
    return {
      models: {},
      tenant,
      user: () => Promise.reject(new Error('stand-in: no user scopes here')),
      lookup: () => Promise.reject(new Error('stand-in: no lookups here')),
      close: () => Promise.resolve(),
    } as unknown as ApiDatabase;
  }
}

function headerAuthenticator(kind: 'session' | 'api_token', header: string) {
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

/** Session login (T-030) and API tokens (T-031) do not exist yet: `x-test-user: <user id>`, `x-test-token: <principal JSON>`. */
export const SessionStub = headerAuthenticator('session', 'x-test-user');
export const TokenStub = headerAuthenticator('api_token', 'x-test-token');

/** Events published after a commit (the realtime of the ws module, stubbed). */
export const published: unknown[] = [];
const realtimeStub: Pick<Realtime, 'publish'> = {
  publish(hook: CommitHook, _scope: EventScope, event: unknown) {
    hook.afterCommit(() => published.push(event));
  },
};

@Global()
@Module({ providers: [SessionStub, TokenStub, { provide: REALTIME, useValue: realtimeStub }], exports: [SessionStub, TokenStub, REALTIME] })
class StubAuthModule {}

export const stubAuth: ApiModuleDefinition = { name: 'stubauth', module: StubAuthModule, authenticators: [SessionStub, TokenStub] };

export async function startApi(database: ApiDatabase, modules: readonly ApiModuleDefinition[], clock?: () => Date): Promise<{ app: INestApplication; base: string }> {
  const app = await createApi({
    database,
    keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
    logger: createLogger(() => undefined),
    modules: [...modules, stubAuth],
    ...(clock === undefined ? {} : { clock }),
    limits: { address: { limit: 10_000, windowMs: 60_000 }, caller: { limit: 10_000, windowMs: 60_000 } },
  });
  await app.listen(0, '127.0.0.1');
  return { app, base: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

export interface Caller {
  readonly user?: string;
  readonly token?: Principal;
  readonly org?: string;
}

export async function call(base: string, path: string, as: Caller, init: { method?: string; body?: unknown; key?: string } = {}): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {};
  if (as.user !== undefined) headers['x-test-user'] = as.user;
  if (as.token !== undefined) headers['x-test-token'] = JSON.stringify(as.token);
  if (as.org !== undefined) headers['x-dozor-org'] = as.org;
  if (init.key !== undefined) headers['idempotency-key'] = init.key;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method: init.method ?? 'GET', headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : (JSON.parse(text) as unknown) };
}
