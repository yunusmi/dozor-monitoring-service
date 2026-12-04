// The services module over HTTP against the real database of a slot (the shared test/vitest.integration.config.ts collects it).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { Service } from '@dozor/contracts/services';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as services } from './module.ts';

const USER_HEADER = 'x-test-user';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers[USER_HEADER];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

@Module({ providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class AuthModule {}

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string } };
}

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;
let engineer: Person;
let devOnly: Person;
let orphan: Person;
let a: Company;
let devEnv: string;

async function call(path: string, options: { method?: string; body?: unknown; user?: Person } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { 'x-dozor-org': a.slug, [USER_HEADER]: (options.user ?? owner).userId };
  if (method === 'POST') headers['idempotency-key'] = randomUUID();
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

async function newService(name: string, envs: { env_id: string; base_url: string | null; enabled: boolean }[], user: Person = owner): Promise<string> {
  const answer = await call('/services', { method: 'POST', user, body: { name, type: 'http', envs } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body['id'] as string;
}

const inProd = (host: string) => ({ env_id: a.envId, base_url: `https://${host}`, enabled: true });
const inDev = (host: string) => ({ env_id: devEnv, base_url: `https://${host}`, enabled: true });

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  engineer = await createPerson(db);
  devOnly = await createPerson(db);
  orphan = await createPerson(db);
  a = await createCompany(db, owner);
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction })).id);
  await addMember(db, a, engineer, 'engineer');
  await addMember(db, a, devOnly, 'engineer', [devEnv]);
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [services, { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('environments', () => {
  it('create, a taken key, rename, list; a limited member is refused', async () => {
    const created = await call('/environments', { method: 'POST', body: { name: 'Staging', key: 'staging' } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Staging', key: 'staging', oncall_enabled: false, copied_from: null });
    expect((await call('/environments', { method: 'POST', body: { name: 'Other', key: 'staging' } })).body.error).toMatchObject({ code: 'conflict', field: 'body.key' });
    expect((await call('/environments', { method: 'POST', body: { name: 'Prod2', key: 'prod' } })).body.error).toMatchObject({ code: 'conflict', field: 'body.key' });
    const renamed = await call(`/environments/${String(created.body['id'])}`, { method: 'PATCH', body: { name: 'Stage', oncall_enabled: true } });
    expect(renamed.body).toMatchObject({ name: 'Stage', oncall_enabled: true, key: 'staging' });
    expect((await call(`/environments/${String(created.body['id'])}`, { method: 'PATCH', body: { name: 'dev' } })).body.error).toMatchObject({ code: 'conflict', field: 'body.name' });
    const list = await call('/environments');
    expect((list.body as unknown as { key: string }[]).map((e) => e.key)).toEqual(['production', 'dev', 'staging']);
    expect((await call('/environments', { user: devOnly })).body.error?.code).toBe('env_scope_denied');
    expect((await call('/environments', { method: 'POST', user: engineer, body: { name: 'X', key: 'xx' } })).body.error?.code).toBe('forbidden');
  });

  it('copy: the dry run writes nothing, the copy rewrites matched hosts and switches off the rest', async () => {
    const api = await newService('copy-api', [{ env_id: a.envId, base_url: 'https://api.padelapp.club', enabled: true }]);
    const db1 = await newService('copy-db', [{ env_id: a.envId, base_url: 'db.internal:5432', enabled: true }]);
    const checkId = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Check.create({ orgId, serviceId: api, kind: 'http', config: {}, runFrom: ['fra'], envIds: [a.envId] }, { transaction })).id);
    const body = { name: 'Copy', key: 'copy', rewrite: { from: '{service}.padelapp.club', to: 'copy-{service}.padelapp.club' }, copy: {} };
    const preview = await call(`/environments/${a.envId}/copy?dry_run=true`, { method: 'POST', body });
    expect(preview.status).toBe(200);
    const items = preview.body['items'] as { service_id: string; to_url: string; matched: boolean }[];
    expect(items.find((i) => i.service_id === api)).toMatchObject({ to_url: 'https://copy-api.padelapp.club', matched: true });
    expect(items.find((i) => i.service_id === db1)).toMatchObject({ matched: false });
    expect(((await call('/environments')).body as unknown as { key: string }[]).some((e) => e.key === 'copy')).toBe(false);

    const copied = await call(`/environments/${a.envId}/copy`, { method: 'POST', body });
    expect(copied.status).toBe(201);
    expect(copied.body).toMatchObject({ key: 'copy', copied_from: a.envId, oncall_enabled: false });
    const copyId = copied.body['id'] as string;
    const apiEnvs = Service.parse((await call(`/services/${api}`)).body).envs;
    expect(apiEnvs.find((e) => e.env_id === copyId)).toEqual({ env_id: copyId, base_url: 'https://copy-api.padelapp.club', enabled: true });
    const dbEnvs = Service.parse((await call(`/services/${db1}`)).body).envs;
    expect(dbEnvs.find((e) => e.env_id === copyId)).toEqual({ env_id: copyId, base_url: 'db.internal:5432', enabled: false });
    const envIds = await db.tenant(a.orgId, async ({ models, transaction }) => (await models.Check.findOne({ where: { id: checkId }, transaction }))?.envIds);
    expect(envIds).toEqual([a.envId, copyId]);
    expect((await call(`/environments/${a.envId}/copy`, { method: 'POST', body })).body.error).toMatchObject({ code: 'conflict', field: 'body.name' });
  });
});

describe('services', () => {
  it('the service and its environments are written in one transaction', async () => {
    const answer = await call('/services', { method: 'POST', body: { name: 'half', type: 'http', envs: [inProd('half.example.com'), { env_id: devEnv, base_url: '10.0.0.1:5432', enabled: true }] } });
    expect(answer.status).toBe(400);
    const found = await db.tenant(a.orgId, ({ models, transaction }) => models.Service.count({ where: { name: 'half' }, transaction }));
    expect(found).toBe(0);
    expect((await call('/services', { method: 'POST', body: { name: 'bad', type: 'http', envs: [{ env_id: randomUUID(), base_url: null, enabled: true }] } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.envs.0.env_id' });
  });

  it('a limited member sees only its environments and changes only what lies in them (Q-51)', async () => {
    const prodOnly = await newService('prod-only', [inProd('p.example.com')]);
    const both = await newService('both', [inProd('b.example.com'), inDev('dev-b.example.com')]);
    const devOnlySvc = await newService('dev-svc', [inDev('d.example.com')], devOnly);

    const list = await call('/services?limit=100', { user: devOnly });
    expect(list.status).toBe(200);
    const items = (list.body['items'] as unknown[]).map((item) => Service.parse(item));
    const ids = items.map((s) => s.id);
    expect(ids).toContain(both);
    expect(ids).toContain(devOnlySvc);
    expect(ids).not.toContain(prodOnly);
    for (const item of items) expect(item.envs.every((e) => e.env_id === devEnv)).toBe(true);

    expect((await call(`/services/${prodOnly}`, { user: devOnly })).body.error?.code).toBe('not_found');
    const partly = Service.parse((await call(`/services/${both}`, { user: devOnly })).body);
    expect(partly.envs.map((e) => e.env_id)).toEqual([devEnv]);
    // Changing needs every environment of the service.
    expect((await call(`/services/${both}`, { method: 'PATCH', user: devOnly, body: { owner_team: 'x' } })).body.error?.code).toBe('env_scope_denied');
    expect((await call(`/services/${prodOnly}`, { method: 'PATCH', user: devOnly, body: { owner_team: 'x' } })).body.error?.code).toBe('not_found');
    expect((await call(`/services/${devOnlySvc}/envs/${a.envId}`, { method: 'PUT', user: devOnly, body: { base_url: null, enabled: true } })).body.error?.code).toBe('env_scope_denied');
    expect((await call('/services', { method: 'POST', user: devOnly, body: { name: 'sneaky', type: 'http', envs: [inProd('s.example.com')] } })).body.error?.code).toBe('env_scope_denied');
    expect((await call(`/services/${devOnlySvc}`, { method: 'PATCH', user: devOnly, body: { owner_team: 'team' } })).status).toBe(200);

    const overview = await call('/overview', { user: devOnly });
    expect(overview.status).toBe(200);
    const shown = overview.body['services'] as { id: string; env_ids: string[]; state: string }[];
    expect(shown.map((s) => s.id)).not.toContain(prodOnly);
    expect(shown.every((s) => s.env_ids.every((id) => id === devEnv))).toBe(true);
    expect((await call(`/overview?env=${a.envId}`, { user: devOnly })).body.error?.code).toBe('not_found');
    expect((await call('/services/graph', { user: devOnly })).body.error?.code).toBe('env_scope_denied');

    // An engineer of every environment sets an address and deletes.
    const set = await call(`/services/${prodOnly}/envs/${devEnv}`, { method: 'PUT', user: engineer, body: { base_url: 'https://dev-p.example.com', enabled: false } });
    expect(set.body).toEqual({ env_id: devEnv, base_url: 'https://dev-p.example.com', enabled: false });
    expect((await call(`/services/${prodOnly}`, { method: 'DELETE', user: engineer })).status).toBe(204);
    expect((await call(`/services/${prodOnly}`)).body.error?.code).toBe('not_found');
  });

  it('a member whose environments were all deleted gets env_scope_denied', async () => {
    const qa = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'QA', key: 'qa', oncallEnabled: false }, { transaction })).id);
    await addMember(db, a, orphan, 'viewer', [qa]);
    expect((await call('/services', { user: orphan })).status).toBe(200);
    await db.tenant(a.orgId, ({ models, transaction }) => models.Environment.destroy({ where: { id: qa }, transaction }));
    expect((await call('/services', { user: orphan })).body.error?.code).toBe('env_scope_denied');
    expect((await call('/overview', { user: orphan })).body.error?.code).toBe('env_scope_denied');
  });
});

describe('dependencies', () => {
  it('replace, refuse a cycle, show every edge to a limited reader (Q-58), confirm one edge', async () => {
    const x = await newService('dep-x', [inDev('x.example.com')]);
    const y = await newService('dep-y', [inProd('y.example.com')]);
    const z = await newService('dep-z', [inProd('z.example.com')]);
    expect((await call(`/services/${x}/deps`, { method: 'PUT', body: [{ depends_on_id: y }] })).body).toEqual([{ depends_on_id: y, source: 'manual', confirmed: true }]);
    expect((await call(`/services/${y}/deps`, { method: 'PUT', body: [{ depends_on_id: x }] })).body.error?.code).toBe('dependency_cycle');
    expect((await call(`/services/${x}/deps`, { method: 'PUT', body: [{ depends_on_id: x }] })).body.error?.code).toBe('dependency_cycle');
    // The limited reader sees the edge to a service outside its scope.
    expect(Service.parse((await call(`/services/${x}`, { user: devOnly })).body).deps).toEqual([{ depends_on_id: y, source: 'manual', confirmed: true }]);

    // An edge found by traffic: not counted until confirmed; confirming it may not close a cycle.
    await db.tenant(a.orgId, ({ models, transaction, orgId }) => models.ServiceDep.create({ orgId, serviceId: y, dependsOnId: x, source: 'traffic', confirmedAt: null }, { transaction }));
    expect((await call(`/services/${y}/deps/${x}`, { method: 'PATCH', body: { confirmed: true } })).body.error?.code).toBe('dependency_cycle');
    await db.tenant(a.orgId, ({ models, transaction, orgId }) => models.ServiceDep.create({ orgId, serviceId: z, dependsOnId: y, source: 'traffic', confirmedAt: null }, { transaction }));
    expect((await call(`/services/${z}/deps/${y}`, { method: 'PATCH', body: { confirmed: true } })).body).toEqual({ depends_on_id: y, source: 'traffic', confirmed: true });
    expect((await call(`/services/${z}/deps/${x}`, { method: 'PATCH', body: { confirmed: true } })).body.error?.code).toBe('not_found');

    const graph = await call('/services/graph');
    expect(graph.status).toBe(200);
    const edges = graph.body['edges'] as { from: string; to: string; confirmed: boolean }[];
    expect(edges).toContainEqual({ from: z, to: y, source: 'traffic', confirmed: true });
    expect(edges).toContainEqual({ from: y, to: x, source: 'traffic', confirmed: false });
    const devGraph = await call(`/services/graph?env=${devEnv}`);
    expect((devGraph.body['nodes'] as { id: string }[]).map((n) => n.id)).toContain(x);
    expect((devGraph.body['nodes'] as { id: string }[]).map((n) => n.id)).not.toContain(y);
  });

  it('two writers that would close a cycle together: one of them gets dependency_cycle (the company row serialises them)', async () => {
    for (let round = 0; round < 3; round += 1) {
      const p = await newService(`race-p-${String(round)}`, [inProd(`rp${String(round)}.example.com`)]);
      const q = await newService(`race-q-${String(round)}`, [inProd(`rq${String(round)}.example.com`)]);
      const answers = await Promise.all([
        call(`/services/${p}/deps`, { method: 'PUT', body: [{ depends_on_id: q }] }),
        call(`/services/${q}/deps`, { method: 'PUT', body: [{ depends_on_id: p }] }),
      ]);
      expect(answers.map((x) => x.status).sort()).toEqual([200, 409]);
      expect(answers.find((x) => x.status === 409)?.body.error?.code).toBe('dependency_cycle');
    }
  });
});
