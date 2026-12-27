// The OpenAPI module with the real token authenticator on the database of a slot (test/vitest.integration.config.ts), and the wire
// format of the Terraform provider (terraform/internal/client) against the real services and checks modules: the bodies below are
// exactly what the Go client sends, each call is an operation of the served public document, and a real API token is enough.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as checks } from '../checks/module.ts';
import { apiModule as secrets } from '../secrets/module.ts';
import { apiModule as services } from '../services/module.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { apiModule as ws } from '../ws/module.ts';
import { openapiFull, openapiGet } from './descriptors.ts';
import { apiModule as openapi } from './module.ts';

const USER_HEADER = 'x-test-user';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers[USER_HEADER];
    return Promise.resolve(typeof user === 'string' ? { kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' } : null);
  }
}

@Module({ providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class SessionModule {}

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string } };
}

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;
let company: Company;
let token: string;
let publicDocument: Record<string, unknown>;

async function call(path: string, options: { method?: string; body?: unknown; user?: Person; authorization?: string } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (options.user !== undefined) {
    headers[USER_HEADER] = options.user.userId;
    headers['x-dozor-org'] = company.slug;
  }
  if (options.authorization !== undefined) headers['authorization'] = options.authorization;
  // Like the Go client: a POST carries an Idempotency-Key, nothing else does.
  if (method === 'POST') headers['idempotency-key'] = `tf-${randomUUID().replaceAll('-', '')}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

/**
 * A call of the provider (terraform/internal/client/operations.go): with the API token, and only to an operation the served public
 * document lists for API tokens. `template` is the path under /api/v1 as the document writes it.
 */
async function provider(method: string, template: string, params: Readonly<Record<string, string>> = {}, body?: unknown): Promise<Answer> {
  const item = (publicDocument['paths'] as Record<string, Record<string, Record<string, unknown>> | undefined>)[template];
  const operation = item?.[method.toLowerCase()];
  expect(operation, `${method} ${template} in the public document`).toBeDefined();
  expect(operation?.['x-dozor-auth']).toEqual(['api_token']);
  const path = template.replace(/\{([a-z]+)\}/g, (_all, name: string) => encodeURIComponent(params[name] ?? ''));
  return call(`/api/v1${path}`, { method, authorization: `Bearer ${token}`, ...(body === undefined ? {} : { body }) });
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  company = await createCompany(db, owner);
  // The checks of the provider reach example.com: a confirmed domain, so the limits of unconfirmed domains (Q-06) stay out of the way.
  await db.tenant(company.orgId, ({ models, transaction, orgId }) =>
    models.DomainVerification.create({ orgId, domain: 'example.com', method: 'dns', challenge: 'c'.repeat(43), verifiedAt: new Date() }, { transaction }),
  );
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [tokens, services, secrets, ws, checks, openapi, { name: 'session', module: SessionModule, authenticators: [HeaderAuthenticator] }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const created = await call(`/api/v1/orgs/${company.orgId}/api-tokens`, {
    method: 'POST',
    user: owner,
    body: { name: 'Terraform', scopes: ['services:write', 'checks:write'], env_scope: null, expires_at: null },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  token = String(created.body['token']);
  publicDocument = (await call(openapiGet.path)).body;
}, 400_000);

afterAll(async () => {
  await app?.close();
  await db?.close();
});

describe('who reads which document, with the real authenticators', () => {
  it('the public document: anyone, with a real API token, or with a token that is no token', async () => {
    const anonymous = await call(openapiGet.path);
    expect(anonymous.status).toBe(200);
    expect(anonymous.body['servers']).toEqual([{ url: 'https://app.dozor.run/api/v1' }]);
    expect(await call(openapiGet.path, { authorization: `Bearer ${token}` })).toEqual(anonymous);
    expect(await call(openapiGet.path, { authorization: 'Bearer dz_ci_not-a-token' })).toEqual(anonymous);
  });

  it('the full document: a real API token is refused (401), a person gets it', async () => {
    const byToken = await call(openapiFull.path, { authorization: `Bearer ${token}` });
    expect(byToken.status).toBe(401);
    expect(byToken.body.error?.code).toBe('unauthenticated');
    const byPerson = await call(openapiFull.path, { user: owner });
    expect(byPerson.status).toBe(200);
    expect((byPerson.body['info'] as Record<string, unknown>)['title']).toBe('Dozor API');
  });
});

describe('the wire format of the Terraform provider against the real API', () => {
  it('dozor_service: create marked, change, environment switched off, dependencies, delete', async () => {
    const auth = await provider('POST', '/services', {}, { name: 'tf-auth', type: 'http', owner_team: null, managed_by: 'terraform', envs: [] });
    expect(auth.status, JSON.stringify(auth.body)).toBe(201);
    const created = await provider('POST', '/services', {}, {
      name: 'tf-gateway',
      type: 'http',
      owner_team: 'Backend',
      managed_by: 'terraform',
      envs: [{ env_id: company.envId, base_url: 'https://gateway.example.com', enabled: true }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ managed_by: 'terraform', owner_team: 'Backend', envs: [{ env_id: company.envId, base_url: 'https://gateway.example.com', enabled: true }] });
    const id = String(created.body['id']);

    const deps = await provider('PUT', '/services/{id}/deps', { id }, [{ depends_on_id: String(auth.body['id']) }]);
    expect(deps.status, JSON.stringify(deps.body)).toBe(200);
    expect(deps.body).toEqual([{ depends_on_id: auth.body['id'], source: 'manual', confirmed: true }]);

    const changed = await provider('PATCH', '/services/{id}', { id }, { name: 'tf-edge', owner_team: null, managed_by: 'terraform' });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body).toMatchObject({ name: 'tf-edge', owner_team: null, managed_by: 'terraform' });

    const off = await provider('PUT', '/services/{id}/envs/{env}', { id, env: company.envId }, { base_url: null, enabled: false });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body).toEqual({ env_id: company.envId, base_url: null, enabled: false });

    const read = await provider('GET', '/services/{id}', { id });
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ id, name: 'tf-edge', managed_by: 'terraform', deps: [{ depends_on_id: auth.body['id'], source: 'manual', confirmed: true }] });

    expect((await provider('PUT', '/services/{id}/deps', { id }, [])).body).toEqual([]);
    expect((await provider('DELETE', '/services/{id}', { id })).status).toBe(204);
    const gone = await provider('GET', '/services/{id}', { id });
    expect(gone.status).toBe(404);
    // The provider treats a 404 of a delete as done.
    expect((await provider('DELETE', '/services/{id}', { id })).status).toBe(404);
  });

  it('dozor_check: an http check with the defaults of the API, a change, a heartbeat without probe fields, delete', async () => {
    const svc = await provider('POST', '/services', {}, {
      name: 'tf-checks',
      type: 'http',
      owner_team: null,
      managed_by: 'terraform',
      envs: [{ env_id: company.envId, base_url: 'https://checks.example.com', enabled: true }],
    });
    expect(svc.status, JSON.stringify(svc.body)).toBe(201);
    const serviceId = String(svc.body['id']);

    // config is sent with sorted keys (Go encodes a map so); env_ids null = every environment; nothing else unless configured.
    const created = await provider('POST', '/services/{id}/checks', { id: serviceId }, {
      kind: 'http',
      config: { expect: { equals: 'ok', json_path: '$.status', status: 200 }, method: 'GET', path: '/push-api/health' },
      env_ids: null,
      run_from: ['fra', 'hel'],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ kind: 'http', service_id: serviceId, env_ids: null, interval_s: 30, timeout_ms: 5000, severity: 'critical', flap_n: 2, flap_m: 3, min_locations: 1 });
    const checkId = String(created.body['id']);
    expect((await provider('GET', '/checks/{id}', { id: checkId })).body).toEqual(created.body);

    const changed = await provider('PATCH', '/checks/{id}', { id: checkId }, {
      kind: 'http',
      config: { expect: { status: '2xx' }, method: 'HEAD', path: '/push-api/health' },
      interval_s: 60,
      timeout_ms: 5000,
      severity: 'warning',
      run_from: ['fra', 'hel'],
      env_ids: [company.envId],
      flap_n: 2,
      flap_m: 3,
      min_locations: 2,
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body).toMatchObject({ interval_s: 60, severity: 'warning', min_locations: 2, env_ids: [company.envId], config: { method: 'HEAD' } });

    const heartbeat = await provider('POST', '/services/{id}/checks', { id: serviceId }, { kind: 'heartbeat', config: { cron: '0 3 * * *', tz: 'Europe/Moscow' }, env_ids: null });
    expect(heartbeat.status, JSON.stringify(heartbeat.body)).toBe(201);
    expect(heartbeat.body['interval_s']).toBeUndefined();
    expect(heartbeat.body['run_from']).toBeUndefined();
    // The API fills in the defaults of a kind: the provider keeps the config as written and compares the stored one only.
    expect(heartbeat.body['config']).toEqual({ cron: '0 3 * * *', tz: 'Europe/Moscow', grace_min: 15 });
    const refused = await provider('POST', '/services/{id}/checks', { id: serviceId }, { kind: 'heartbeat', config: { cron: '0 3 * * *', tz: 'UTC' }, env_ids: null, interval_s: 60 });
    expect(refused.status).toBe(400);
    expect(refused.body.error?.code).toBe('validation_failed');

    expect((await provider('DELETE', '/checks/{id}', { id: checkId })).status).toBe(204);
    expect((await provider('GET', '/checks/{id}', { id: checkId })).status).toBe(404);
  });

  it('an API token without the scope is refused on the operations the provider calls', async () => {
    const created = await call(`/api/v1/orgs/${company.orgId}/api-tokens`, {
      method: 'POST',
      user: owner,
      body: { name: 'Deploys', scopes: ['deploys:write'], env_scope: null, expires_at: null },
    });
    expect(created.status).toBe(201);
    const answer = await call('/api/v1/services', { method: 'POST', authorization: `Bearer ${String(created.body['token'])}`, body: { name: 'tf-x', type: 'http', owner_team: null, managed_by: 'terraform', envs: [] } });
    expect(answer.status).toBe(403);
    expect(answer.body.error?.code).toBe('insufficient_scope');
  });
});
