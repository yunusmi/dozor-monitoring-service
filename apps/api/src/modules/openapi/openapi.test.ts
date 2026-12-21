// The OpenAPI module (T-324): who reads which document, that the served document is the generated one, and that every operation the
// public document describes is a route of the real module tree (the Terraform provider and integrators are written against it).
import 'reflect-metadata';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { buildOpenApiDocument, DEFAULT_ORIGIN } from '@dozor/openapi/build';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Answer, call, errorCode, fakeDatabase, startApi } from '../../../test/http.ts';
import { collectRoutes } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { discoverModules } from '../../app/modules.ts';
import { openapiFull, openapiGet } from './descriptors.ts';
import { buildDocuments, documentOrigin, type OpenApiDocuments } from './documents.ts';
import { openapiModule } from './module.ts';

const ORIGIN = 'https://eu.dozor.example';
/** Operations of the public document no module routes yet, with the task that builds them. */
const NOT_BUILT_YET: ReadonlyMap<string, string> = new Map([['incidents.postmortem.draft', 'T-235']]);
const TOKEN = { kind: 'token', tokenId: '0190a5b0-0000-7000-8000-0000000000f1', orgId: '0190a5b0-0000-7000-8000-0000000000aa', scopes: ['services:write'], envScope: null } as const;

let app: INestApplication;
let base: string;
let documents: OpenApiDocuments;

/** Account scopes opened (the full document is a `minRole: 'user'` route: the pipeline runs it in the scope of the person). */
const accountScopes: string[] = [];

function database(): ApiDatabase {
  const fake = fakeDatabase({}, []);
  const user = (userId: string, fn: (scope: unknown) => Promise<unknown>): Promise<unknown> => {
    accountScopes.push(userId);
    return fn({
      userId,
      transaction: { LOCK: { SHARE: 'share', UPDATE: 'update' } },
      models: {},
      query: () => Promise.reject(new Error('the documents read nothing')),
      savepoint: <T>(body: () => Promise<T>) => body(),
    });
  };
  return { ...fake, user } as unknown as ApiDatabase;
}

beforeAll(async () => {
  documents = buildDocuments(ORIGIN);
  ({ app, base } = await startApi(openapiModule(documents), 'openapi', database(), () => new Date('2026-12-20T12:00:00Z')));
}, 60_000);

afterAll(async () => {
  await app.close();
});

const operationsOf = (doc: Record<string, unknown>): { path: string; method: string; id: string }[] => {
  const out: { path: string; method: string; id: string }[] = [];
  for (const [path, item] of Object.entries(doc['paths'] as Record<string, Record<string, unknown>>)) {
    for (const [method, op] of Object.entries(item)) {
      if (method === 'servers') continue;
      out.push({ path, method: method.toUpperCase(), id: String((op as Record<string, unknown>)['operationId']) });
    }
  }
  return out;
};

describe('GET /api/v1/openapi.json', () => {
  it('answers the public document to anyone, exactly as @dozor/openapi builds it for the origin', async () => {
    const answer = await fetch(`${base}${openapiGet.path}`);
    expect(answer.status).toBe(200);
    expect(answer.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const body = (await answer.json()) as Record<string, unknown>;
    expect(body).toEqual(JSON.parse(JSON.stringify(buildOpenApiDocument({ audience: 'public', origin: ORIGIN }))));
    expect(body['servers']).toEqual([{ url: `${ORIGIN}/api/v1` }]);
    expect((body['info'] as Record<string, unknown>)['title']).toBe('Dozor public API');
  });

  it('describes only what an API token can call, and the Terraform map with managed_by', async () => {
    const answer = await call(base, openapiGet.path);
    const ops = operationsOf(answer.body);
    expect(ops.length).toBeGreaterThan(0);
    for (const op of Object.values(answer.body['paths'] as Record<string, Record<string, Record<string, unknown>>>).flatMap((item) => Object.values(item))) {
      expect(op['x-dozor-auth']).toEqual(['api_token']);
    }
    expect(Object.keys((answer.body['components'] as Record<string, Record<string, unknown>>)['securitySchemes'] ?? {})).toEqual(['apiToken']);
    const tf = answer.body['x-dozor-terraform'] as Record<string, unknown>;
    expect(tf['audience']).toBe('public');
    expect((tf['managed_by'] as Record<string, unknown>)['field']).toBe('managed_by');
    const names = (tf['resources'] as { name: string }[]).map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(['dozor_service', 'dozor_check']));
    // The document itself is not one of its operations: it is not an API-token endpoint.
    expect(ops.map((o) => o.id)).not.toContain('openapi.get');
  });

  it('the same answer with credentials of any kind (they are not read) and no cookie set', async () => {
    const anonymous = await call(base, openapiGet.path);
    const withUser = await call(base, openapiGet.path, { user: '0190a5b0-0000-7000-8000-0000000000c2' });
    const withToken = await call(base, openapiGet.path, { token: TOKEN });
    expect(withUser).toEqual(anonymous);
    expect(withToken).toEqual(anonymous);
  });

  it('only GET: another method is not a route', async () => {
    const answer = await fetch(`${base}${openapiGet.path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(answer.status).toBe(404);
  });

  it('a query parameter is refused like on every route without one', async () => {
    const answer = await call(base, `${openapiGet.path}?audience=all`);
    expect(answer.status).toBe(400);
    expect(errorCode(answer)).toBe('validation_failed');
  });
});

describe('GET /api/v1/openapi/full.json', () => {
  it('a signed-in person (no company needed) gets the whole API', async () => {
    const person = '0190a5b0-0000-7000-8000-0000000000c1';
    const answer = await call(base, openapiFull.path, { user: person });
    expect(answer.status).toBe(200);
    expect(accountScopes).toContain(person);
    expect(answer.body).toEqual(JSON.parse(JSON.stringify(buildOpenApiDocument({ audience: 'all', origin: ORIGIN }))));
    const kinds = new Set(Object.values(answer.body['paths'] as Record<string, Record<string, Record<string, unknown>>>).flatMap((item) => Object.values(item).flatMap((op) => (op['x-dozor-auth'] as string[] | undefined) ?? [])));
    expect(kinds).toContain('session');
    expect(kinds).toContain('public');
  });

  it('nobody signed in: 401; an API token is not enough: 401 (the route does not take tokens)', async () => {
    const anonymous: Answer = await call(base, openapiFull.path);
    expect(anonymous.status).toBe(401);
    expect(errorCode(anonymous)).toBe('unauthenticated');
    expect(JSON.stringify(anonymous.body)).not.toContain('openapi');
    const token = await call(base, openapiFull.path, { token: TOKEN });
    expect(token.status).toBe(401);
    expect(errorCode(token)).toBe('unauthenticated');
  });

  it('the full document is never part of the public one', async () => {
    const pub = await call(base, openapiGet.path);
    const full = await call(base, openapiFull.path, { user: '0190a5b0-0000-7000-8000-0000000000c2' });
    const publicIds = new Set(operationsOf(pub.body).map((o) => o.id));
    const onlyFull = operationsOf(full.body).filter((o) => !publicIds.has(o.id));
    expect(onlyFull.map((o) => o.id)).toEqual(expect.arrayContaining(['auth.login', 'me.get', 'environments.create', 'channels.create']));
  });
});

describe('the origin of the documents', () => {
  it('PUBLIC_URL when set (its origin, checked by the auth settings), else the production origin', () => {
    expect(documentOrigin({})).toBe(DEFAULT_ORIGIN);
    expect(documentOrigin({ PUBLIC_URL: '' })).toBe(DEFAULT_ORIGIN);
    expect(documentOrigin({ PUBLIC_URL: 'https://eu.dozor.example' })).toBe('https://eu.dozor.example');
    expect(documentOrigin({ PUBLIC_URL: 'https://eu.dozor.example/' })).toBe('https://eu.dozor.example');
    expect(documentOrigin({ PUBLIC_URL: 'http://127.0.0.1:3000' })).toBe('http://127.0.0.1:3000');
  });

  it('a PUBLIC_URL the auth settings refuse fails the start; other variables of the auth settings are not judged here', () => {
    expect(() => documentOrigin({ PUBLIC_URL: 'http://dozor.example' })).toThrow(/PUBLIC_URL/);
    expect(() => documentOrigin({ PUBLIC_URL: 'https://dozor.example/api' })).toThrow(/PUBLIC_URL/);
    expect(() => documentOrigin({ PUBLIC_URL: 'not a url' })).toThrow(/PUBLIC_URL/);
    expect(documentOrigin({ PUBLIC_URL: 'https://dozor.example', SMTP_URL: 'ftp://x', OAUTH_GITHUB_CLIENT_ID: 'only-the-id' })).toBe('https://dozor.example');
  });

  it('the servers of both documents carry the origin', () => {
    expect(documents.public['servers']).toEqual([{ url: `${ORIGIN}/api/v1` }]);
    expect(documents.all['servers']).toEqual([{ url: `${ORIGIN}/api/v1` }]);
  });
});

describe('the public document describes real routes', () => {
  it(
    'every operation of it is bound by a module of src/modules with the same method, path and an api_token auth entry',
    async () => {
      const found = await discoverModules(join(import.meta.dirname, '..'));
      expect(found.map((m) => m.name)).toContain('openapi');
      const routes = collectRoutes(found);
      const byId = new Map(routes.map((r) => [r.endpoint.id, r.endpoint] as const));
      // The documents of the module are routes too, and public / session only.
      expect(byId.get('openapi.get')?.auth).toEqual([{ kind: 'public' }]);
      expect(byId.get('openapi.full')?.auth.map((a) => a.kind)).toEqual(['session', 'bearer']);
      const ops = operationsOf(documents.public);
      expect(ops.length).toBeGreaterThan(10);
      // Described by the contracts, not built yet: the served document still lists it and the API answers 404 (README "Not done").
      // Exact: a newly unbound operation fails here, and so does building this one (then drop it from the list).
      const unbound = ops.filter((op) => !byId.has(op.id)).map((op) => op.id);
      expect(unbound).toEqual([...NOT_BUILT_YET.keys()]);
      for (const op of ops) {
        if (NOT_BUILT_YET.has(op.id)) continue;
        const endpoint = byId.get(op.id);
        expect(endpoint, op.id).toBeDefined();
        expect(`${endpoint?.method} ${endpoint?.path}`).toBe(`${op.method} /api/v1${op.path}`);
        expect(endpoint?.auth.some((a) => a.kind === 'api_token'), op.id).toBe(true);
      }
    },
    180_000,
  );
});
