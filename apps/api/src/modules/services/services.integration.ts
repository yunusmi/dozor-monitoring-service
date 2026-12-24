// The services module over HTTP against the real database of a slot (the shared test/vitest.integration.config.ts collects it).
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { Service } from '@dozor/contracts/services';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { insertResults } from '@dozor/database/models/ops';
import { uuidv7 } from '@dozor/database/client';
import { writeValue } from '../secrets/store.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { apiModule as checks } from '../checks/module.ts';
import { apiModule as ws } from '../ws/module.ts';
import { apiModule as overview } from '../overview/module.ts';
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
/** How far the clock of the API is from the real time (the database keeps the real one): T-296 moves it. */
let skewMs = 0;
const DAY_MS = 24 * 3600 * 1000;

async function call(path: string, options: { method?: string; body?: unknown; user?: Person; token?: string; org?: Company } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> =
    options.token === undefined ? { 'x-dozor-org': (options.org ?? a).slug, [USER_HEADER]: (options.user ?? owner).userId } : { authorization: `Bearer ${options.token}` };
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
    clock: () => new Date(Date.now() + skewMs),
    // The checks module for the routes that name a service (T-178: a checks:write token keeps them).
    modules: [services, overview, tokens, ws, checks, { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }],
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
    // padelapp.club is not confirmed: the check the copy moves onto copy-api.padelapp.club runs at the slowest the limits allow (Q-06, T-213).
    const checkId = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Check.create({ orgId, serviceId: api, kind: 'http', config: {}, intervalS: 300, runFrom: ['fra'], envIds: [a.envId] }, { transaction })).id);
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
    expect((await call(`/services/graph?env=${a.envId}`, { user: devOnly })).body.error?.code).toBe('not_found');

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
    expect(graph.body).not.toHaveProperty('hidden_edges');
    const limited = await call(`/services/graph?env=${devEnv}`, { user: devOnly });
    expect(limited.status).toBe(200);
    expect(limited.body['hidden_edges']).toEqual(expect.arrayContaining([
      { service_id: x, hidden_from: true, source: 'traffic', confirmed: false },
      { service_id: x, hidden_from: false, source: 'manual', confirmed: true },
    ]));
    for (const value of [y, z, 'dep-y', 'dep-z']) expect(JSON.stringify(limited.body)).not.toContain(value);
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

async function newEnv(key: string): Promise<string> {
  const answer = await call('/environments', { method: 'POST', body: { name: key.toUpperCase(), key } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body['id'] as string;
}

async function openIncident(envId: string, serviceId: string, checkId: string, number: number, severity: 'warning' | 'critical'): Promise<string> {
  const id = uuidv7();
  await db.tenant(a.orgId, ({ query, orgId }) =>
    query(
      `INSERT INTO public.incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, title, started_at, escalation_policy_snapshot)
       VALUES ($1, $2, $3, 'check', $4, $5, $6, $7, 'down', $8, '{}'::jsonb)`,
      [orgId, id, number, envId, checkId, serviceId, severity, new Date()],
    ),
  );
  return id;
}

describe('archiving an environment (Q-65)', () => {
  it('production is refused, a scope of only this environment blocks it, the archive hides it and resolves its incidents, restore brings it back', async () => {
    expect((await call(`/environments/${a.envId}`, { method: 'DELETE' })).body.error).toMatchObject({ code: 'invalid_state', field: 'key' });
    const arch = await newEnv('arch');
    const holder = await createPerson(db);
    await addMember(db, a, holder, 'viewer', [arch]);
    expect((await call(`/environments/${arch}`, { method: 'DELETE' })).body.error).toMatchObject({ code: 'conflict', field: 'env_scope' });
    await db.tenant(a.orgId, ({ models, transaction }) => models.Membership.update({ envScope: [arch, devEnv] }, { where: { userId: holder.userId }, transaction }));
    expect((await call(`/environments/${arch}`, { method: 'DELETE', user: engineer })).body.error?.code).toBe('forbidden');

    const svc = await newService('arch-svc', [{ env_id: arch, base_url: 'https://arch.example.com', enabled: true }, inProd('arch-prod.example.com')]);
    // example.com is not confirmed yet in this company: the restore brings the check back to arch.example.com, judged by the limits of
    // unconfirmed domains (Q-06, T-213), so it runs at the slowest they allow.
    const checkId = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Check.create({ orgId, serviceId: svc, kind: 'http', config: {}, intervalS: 300, runFrom: ['fra'] }, { transaction })).id);
    const incident = await openIncident(arch, svc, checkId, 900, 'critical');

    expect((await call(`/environments/${arch}`, { method: 'DELETE' })).status).toBe(204);
    expect(((await call('/environments')).body as unknown as { id: string }[]).map((e) => e.id)).not.toContain(arch);
    expect(Service.parse((await call(`/services/${svc}`)).body).envs.map((e) => e.env_id)).toEqual([a.envId]);
    expect((await call(`/services/${svc}/envs/${arch}`, { method: 'PUT', body: { base_url: null, enabled: true } })).body.error?.code).toBe('not_found');
    expect((await call(`/overview?env=${arch}`)).body.error?.code).toBe('not_found');
    expect((await call(`/environments/${arch}`, { method: 'PATCH', body: { name: 'X' } })).body.error?.code).toBe('not_found');
    // An archived environment keeps its key.
    expect((await call('/environments', { method: 'POST', body: { name: 'Arch again', key: 'arch' } })).body.error?.code).toBe('conflict');
    const state = await db.tenant(a.orgId, async ({ query }) => ({
      incident: await query('SELECT status, resolved_at, acked_at, escalate_at FROM public.incidents WHERE id = $1', [incident]),
      events: await query(`SELECT actor_id, data FROM public.incident_events WHERE incident_id = $1 AND type = 'resolved'`, [incident]),
    }));
    // Resolved by core: no acknowledgement made up, the timer cancelled, the reason and the MTTR in the event, the archiving person.
    expect(state.incident[0]).toMatchObject({ status: 'resolved', acked_at: null, escalate_at: null });
    expect(state.events[0]?.['actor_id']).toBe(owner.userId);
    expect(state.events[0]?.['data']).toMatchObject({ reason: 'environment_archived', mttrMs: expect.any(Number) as number });
    const archivedList = (await call('/environments/archived')).body as unknown as { id: string; restorable_until: string; archived_at: string }[];
    const listed = archivedList.find((e) => e.id === arch);
    expect(listed).toBeDefined();
    expect(Date.parse(listed?.restorable_until ?? '') - Date.parse(listed?.archived_at ?? '')).toBe(30 * 24 * 3600 * 1000);

    const restored = await call(`/environments/${arch}/restore`, { method: 'POST' });
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ id: arch, key: 'arch' });
    expect(Service.parse((await call(`/services/${svc}`)).body).envs.map((e) => e.env_id).sort()).toEqual([a.envId, arch].sort());
    expect((await call(`/environments/${arch}/restore`, { method: 'POST' })).body.error?.code).toBe('invalid_state');

    // After 30 days it cannot be restored any more.
    expect((await call(`/environments/${arch}`, { method: 'DELETE' })).status).toBe(204);
    await db.tenant(a.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt: new Date(Date.now() - 31 * 24 * 3600 * 1000) }, { where: { id: arch }, transaction }));
    expect((await call(`/environments/${arch}/restore`, { method: 'POST' })).body.error?.code).toBe('invalid_state');
    // ... and the list of what can be restored no longer shows it.
    expect(((await call('/environments/archived')).body as unknown as { id: string }[]).map((e) => e.id)).not.toContain(arch);
  });
});

describe('the restore window on the database clock (T-296)', () => {
  const archivedAt = async (env: string): Promise<number> =>
    db.tenant(a.orgId, async ({ query }) => {
      const at: unknown = (await query('SELECT archived_at FROM public.environments WHERE id = $1', [env]))[0]?.['archived_at'];
      return at instanceof Date ? at.getTime() : Number.NaN;
    });
  /** Moves archived_at to `secs` seconds before now() of the database. */
  const archivedAgo = (env: string, secs: number) =>
    db.tenant(a.orgId, ({ query }) => query('UPDATE public.environments SET archived_at = now() - make_interval(secs => $2) WHERE id = $1', [env, secs]));
  const listed = async (env: string): Promise<{ archived_at: string; restorable_until: string } | undefined> =>
    ((await call('/environments/archived')).body as unknown as { id: string; archived_at: string; restorable_until: string }[]).find((e) => e.id === env);

  it('an API clock 40 days ahead of the database neither stamps the archive nor ends the window', async () => {
    const env = await newEnv('skew-ahead');
    try {
      skewMs = 40 * DAY_MS;
      const before = Date.now();
      expect((await call(`/environments/${env}`, { method: 'DELETE' })).status).toBe(204);
      // archived_at is now() of the database (the real time here), never the time of the API.
      const at = await archivedAt(env);
      expect(at).toBeGreaterThanOrEqual(before - 60_000);
      expect(at).toBeLessThanOrEqual(Date.now() + 60_000);
      const shown = await listed(env);
      expect(shown?.archived_at).toBe(new Date(at).toISOString());
      expect(Date.parse(shown?.restorable_until ?? '')).toBe(at + 30 * DAY_MS);
      expect((await call(`/environments/${env}/restore`, { method: 'POST' })).status).toBe(200);
      // 30 days less a minute ago by the database: still restorable, although the API thinks it is 70 days.
      expect((await call(`/environments/${env}`, { method: 'DELETE' })).status).toBe(204);
      await archivedAgo(env, 30 * 86_400 - 60);
      expect(await listed(env)).toBeDefined();
      expect((await call(`/environments/${env}/restore`, { method: 'POST' })).status).toBe(200);
    } finally {
      skewMs = 0;
    }
  });

  it('an API clock 40 days behind the database does not stretch the window', async () => {
    const env = await newEnv('skew-behind');
    try {
      skewMs = -40 * DAY_MS;
      expect((await call(`/environments/${env}`, { method: 'DELETE' })).status).toBe(204);
      // 30 days and a minute ago by the database: gone, although the API thinks it was archived 10 days ahead.
      await archivedAgo(env, 30 * 86_400 + 60);
      expect(await listed(env)).toBeUndefined();
      expect((await call(`/environments/${env}/restore`, { method: 'POST' })).body.error).toMatchObject({ code: 'invalid_state' });
      expect(await archivedAt(env)).not.toBeNaN();
    } finally {
      skewMs = 0;
    }
  });
});

describe('overview with results and incidents', () => {
  it('state, uptime, p95 and open incidents of the environments shown only', async () => {
    const ov = await newEnv('ov');
    const svc = await newService('ov-svc', [{ env_id: ov, base_url: 'https://ov.example.com', enabled: true }]);
    const quiet = await newService('ov-quiet', [{ env_id: ov, base_url: 'https://ovq.example.com', enabled: true }]);
    const checkId = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Check.create({ orgId, serviceId: svc, kind: 'http', config: {}, runFrom: ['fra'] }, { transaction })).id);
    const now = Date.now();
    await db.tenant(a.orgId, ({ query, orgId }) =>
      insertResults(query, orgId, [100, 200, 300, 400].map((latencyMs, i) => ({
        time: new Date(now - (i + 1) * 60_000), checkId, envId: ov, location: 'fra', roundAt: null, outcome: i === 3 ? 'fail' as const : 'ok' as const, latencyMs, status: 200, error: null, payload: null,
      }))),
    );
    const incident = await openIncident(ov, svc, checkId, 901, 'warning');
    // Results only two days old: an uptime, but nothing known about now.
    const old = await newService('ov-old', [{ env_id: ov, base_url: 'https://ovo.example.com', enabled: true }]);
    const oldCheck = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Check.create({ orgId, serviceId: old, kind: 'http', config: {}, runFrom: ['fra'] }, { transaction })).id);
    await db.tenant(a.orgId, ({ query, orgId }) =>
      insertResults(query, orgId, [{ time: new Date(now - 2 * 24 * 3600 * 1000), checkId: oldCheck, envId: ov, location: 'fra', roundAt: null, outcome: 'ok', latencyMs: 50, status: 200, error: null, payload: null }]),
    );
    // Only no_data results in the last 24 hours (an agent offline): not ok.
    const dark = await newService('ov-dark', [{ env_id: ov, base_url: 'https://ovd.example.com', enabled: true }]);
    const darkCheck = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Check.create({ orgId, serviceId: dark, kind: 'http', config: {}, runFrom: ['fra'] }, { transaction })).id);
    await db.tenant(a.orgId, ({ query, orgId }) =>
      insertResults(query, orgId, [1, 2].map((i) => ({ time: new Date(now - i * 60_000), checkId: darkCheck, envId: ov, location: 'fra', roundAt: null, outcome: 'no_data' as const, latencyMs: null, status: null, error: null, payload: null }))),
    );
    const answer = await call(`/overview?env=${ov}`);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const rows = answer.body['services'] as { id: string; state: string; uptime: number | null; p95_ms: number | null }[];
    expect(rows.find((r) => r.id === svc)).toMatchObject({ state: 'warning', uptime: 75, p95_ms: 400 });
    expect(rows.find((r) => r.id === old)).toMatchObject({ state: 'no_data', uptime: 100 });
    expect(answer.body['truncated']).toBe(false);
    expect(rows.find((r) => r.id === dark)).toMatchObject({ state: 'no_data' });
    expect(rows.find((r) => r.id === quiet)).toMatchObject({ state: 'no_data', uptime: null, p95_ms: null });
    expect((answer.body['open_incidents'] as { id: string }[]).map((i) => i.id)).toEqual([incident]);
    expect(answer.body['kpis']).toMatchObject({ services_total: 4, services_ok: 0, services_failing: 1, open_incidents: 1, uptime: 80 });
    // The member limited to dev sees neither the incident nor the figures of ov.
    const limited = await call('/overview', { user: devOnly });
    expect((limited.body['open_incidents'] as unknown[]).length).toBe(0);
    expect((limited.body['services'] as { id: string }[]).map((s) => s.id)).not.toContain(svc);
  });
});

describe('API token with services:write', () => {
  it('a token limited to dev reads and writes only there', async () => {
    const made = await call(`/orgs/${a.orgId}/api-tokens`, { method: 'POST', body: { name: 'TF', scopes: ['services:write'], env_scope: [devEnv], expires_at: null } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const token = made.body['token'] as string;
    const prod = await newService('tok-prod', [inProd('tp.example.com')]);
    const created = await call('/services', { method: 'POST', token, body: { name: 'tok-dev', type: 'http', envs: [inDev('td.example.com')] } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await call('/services', { method: 'POST', token, body: { name: 'tok-bad', type: 'http', envs: [inProd('tb.example.com')] } })).body.error?.code).toBe('env_scope_denied');
    const list = await call('/services?limit=100', { token });
    const ids = (list.body['items'] as { id: string }[]).map((s) => s.id);
    expect(ids).toContain(created.body['id']);
    expect(ids).not.toContain(prod);
    expect((await call(`/services/${prod}`, { token })).body.error?.code).toBe('not_found');
    expect((await call(`/services/${String(created.body['id'])}`, { method: 'PATCH', token, body: { owner_team: 'infra' } })).body).toMatchObject({ owner_team: 'infra' });
  });
});

// T-178 (Q-58, owner 2026-12-24): services:write reads the services it may write, within the environments of the token, through core
// tokenObjectView over the token and the CURRENT membership of its creator; checks:write keeps the routes of the checks module only.
describe('API token reads of services (T-178)', () => {
  const issue = async (scopes: string[], envScope: string[] | null, by: Person = owner, expiresAt: string | null = null): Promise<string> => {
    const made = await call(`/orgs/${a.orgId}/api-tokens`, { method: 'POST', user: by, body: { name: `t178-${randomUUID().slice(0, 6)}`, scopes, env_scope: envScope, expires_at: expiresAt } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body['token'] as string;
  };
  const envsOf = (answer: Answer): string[] => (answer.body['envs'] as { env_id: string }[]).map((env) => env.env_id).sort();
  const setCreator = (person: Person, values: { role?: 'admin' | 'engineer' | 'viewer'; scopeKind?: 'all' | 'list'; envScope?: string[] }) =>
    db.tenant(a.orgId, ({ models, transaction }) => models.Membership.update(values, { where: { userId: person.userId }, transaction }));

  it('a services:write token reads a service only within its environment scope; an unlimited one reads every environment', async () => {
    const both = await newService('t178-both', [inDev('t178-b1.example.com'), inProd('t178-b2.example.com')]);
    const prodOnly = await newService('t178-prod', [inProd('t178-p.example.com')]);
    const devToken = await issue(['services:write'], [devEnv]);
    const seen = await call(`/services/${both}`, { token: devToken });
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(envsOf(seen)).toEqual([devEnv]);
    // A token gets no summary (T-413), whatever it may read.
    expect(seen.body['summary']).toBeUndefined();
    expect((await call(`/services/${prodOnly}`, { token: devToken })).body.error?.code).toBe('not_found');
    expect((await call(`/services/${prodOnly}`, { method: 'PATCH', token: devToken, body: { owner_team: 'x' } })).body.error?.code).toBe('not_found');
    // Reading does not widen writing: a service also in production is not changed by a dev token.
    expect((await call(`/services/${both}`, { method: 'PATCH', token: devToken, body: { owner_team: 'platform' } })).body.error?.code).toBe('env_scope_denied');
    const devOnlySvc = await newService('t178-dev', [inDev('t178-d.example.com')]);
    const patched = await call(`/services/${devOnlySvc}`, { method: 'PATCH', token: devToken, body: { owner_team: 'platform' } });
    expect(patched.body, JSON.stringify(patched.body)).toMatchObject({ owner_team: 'platform' });
    expect(envsOf(patched)).toEqual([devEnv]);
    const all = await issue(['services:write'], null);
    expect(envsOf(await call(`/services/${both}`, { token: all }))).toEqual([devEnv, a.envId].sort());
    expect((await call(`/services/${prodOnly}`, { token: all })).status).toBe(200);
  });

  it('an expired token is refused', async () => {
    const svc = await newService('t178-exp', [inDev('t178-e.example.com')]);
    const token = await issue(['services:write'], [devEnv], owner, new Date(Date.now() + DAY_MS).toISOString());
    expect((await call(`/services/${svc}`, { token })).status).toBe(200);
    try {
      skewMs = 2 * DAY_MS;
      const refused = await call(`/services/${svc}`, { token });
      expect([refused.status, refused.body.error?.code]).toEqual([401, 'token_expired']);
    } finally {
      skewMs = 0;
    }
  });

  it('a token whose creator lost the role or the environment is refused; it reads again when the creator has them back', async () => {
    const admin = await createPerson(db);
    await addMember(db, a, admin, 'admin');
    const svc = await newService('t178-creator', [inDev('t178-c.example.com')]);
    const token = await issue(['services:write'], [devEnv], admin);
    expect((await call(`/services/${svc}`, { token })).status).toBe(200);
    // The role: a viewer may not hold services:write.
    await setCreator(admin, { role: 'viewer' });
    const demoted = await call(`/services/${svc}`, { token });
    expect([demoted.status, demoted.body.error?.code]).toEqual([403, 'insufficient_scope']);
    // The environment: the creator is limited to production, the token to dev: together nothing.
    await setCreator(admin, { role: 'engineer', scopeKind: 'list', envScope: [a.envId] });
    const narrowed = await call(`/services/${svc}`, { token });
    expect([narrowed.status, narrowed.body.error?.code]).toEqual([403, 'env_scope_denied']);
    // A change route asks no list scope: the service itself is not seen (tokenObjectView), a 404 as if it did not exist.
    expect((await call(`/services/${svc}`, { method: 'PATCH', token, body: { owner_team: 'x' } })).body.error?.code).toBe('not_found');
    await setCreator(admin, { envScope: [a.envId, devEnv] });
    expect(envsOf(await call(`/services/${svc}`, { token }))).toEqual([devEnv]);
  });

  it('a checks:write-only token keeps the checks of a service but does not see services through the services routes', async () => {
    const svc = await newService('t178-checks', [inDev('t178-k.example.com')]);
    const prodOnly = await newService('t178-checks-prod', [inProd('t178-kp.example.com')]);
    const token = await issue(['checks:write'], [devEnv]);
    for (const path of [`/services/${svc}`, '/services?limit=10']) {
      const refused = await call(path, { token });
      expect([path, refused.status, refused.body.error?.code]).toEqual([path, 403, 'insufficient_scope']);
    }
    const created = await call(`/services/${svc}/checks`, { method: 'POST', token, body: { kind: 'heartbeat', config: { cron: '0 4 * * *', tz: 'UTC' } } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const listed = await call(`/services/${svc}/checks`, { token });
    expect(listed.status).toBe(200);
    expect((listed.body as unknown as { id: string }[]).map((c) => c.id)).toContain(created.body['id']);
    // Its environment scope still holds on the checks routes.
    expect((await call(`/services/${prodOnly}/checks`, { token })).body.error?.code).toBe('not_found');
  });
});

const hash = (): Buffer => randomBytes(32);

async function addAgent(envIds: string[]): Promise<string> {
  return db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Agent.create({ orgId, name: `agent-${randomUUID().slice(0, 6)}`, tokenHash: hash(), envIds }, { transaction })).id);
}

describe('what blocks an archive (Q-65 (3))', () => {
  it('an agent, a pending invite or a token of only this environment blocks it; expired invites and tokens do not', async () => {
    const env = await newEnv('hold');
    const agent = await addAgent([env]);
    expect((await call(`/environments/${env}`, { method: 'DELETE' })).body.error).toMatchObject({ code: 'conflict', field: 'agents' });
    await db.tenant(a.orgId, ({ models, transaction }) => models.Agent.update({ envIds: [env, devEnv] }, { where: { id: agent }, transaction }));

    const day = 24 * 3600 * 1000;
    const invite = (expiresAt: Date) =>
      db.tenant(a.orgId, async ({ models, transaction, orgId }) =>
        (await models.Invite.create({ orgId, email: `${randomUUID().slice(0, 8)}@example.invalid`, role: 'viewer', scopeKind: 'list', envScope: [env], invitedBy: owner.userId, tokenHash: hash(), expiresAt }, { transaction })).id,
      );
    const pending = await invite(new Date(Date.now() + day));
    await invite(new Date(Date.now() - day));
    expect((await call(`/environments/${env}`, { method: 'DELETE' })).body.error).toMatchObject({ code: 'conflict', field: 'env_scope' });
    await db.tenant(a.orgId, ({ models, transaction }) => models.Invite.destroy({ where: { id: pending }, transaction }));

    const made = await call(`/orgs/${a.orgId}/api-tokens`, { method: 'POST', body: { name: 'Only hold', scopes: ['services:write'], env_scope: [env], expires_at: null } });
    expect(made.status).toBe(201);
    expect((await call(`/environments/${env}`, { method: 'DELETE' })).body.error).toMatchObject({ code: 'conflict', field: 'env_scope' });
    await db.tenant(a.orgId, ({ models, transaction }) => models.ApiToken.destroy({ where: { id: made.body['id'] as string }, transaction }));
    await db.tenant(a.orgId, ({ models, transaction, orgId }) =>
      models.ApiToken.create({ orgId, name: 'expired', tokenHash: hash(), mask: 'dz_tf_old', scopes: ['services:write'], scopeKind: 'list', envScope: [env], createdBy: owner.userId, expiresAt: new Date(Date.now() - day) }, { transaction }),
    );
    // Only the expired invite and token are left.
    expect((await call(`/environments/${env}`, { method: 'DELETE' })).status).toBe(204);
  });

  it('a holder written while the archive runs: the company row serialises them, the archive answers conflict, never a deadlock', async () => {
    for (let round = 0; round < 3; round += 1) {
      const env = await newEnv(`race${String(round)}`);
      let archive: Promise<Answer> | null = null;
      // A writer that holds the company row (as token, invite and agent writers do) and adds an agent of only this environment.
      await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
        await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
        await models.Agent.create({ orgId, name: `race-${String(round)}`, tokenHash: hash(), envIds: [env] }, { transaction });
        archive = call(`/environments/${env}`, { method: 'DELETE' });
        await new Promise((done) => setTimeout(done, 400));
      });
      const answer = await (archive as unknown as Promise<Answer>);
      expect(answer.body.error).toMatchObject({ code: 'conflict', field: 'agents' });
    }
  });
});

describe('SSL checks that follow an address (T-200)', () => {
  // example.com is a confirmed domain of the company: its hosts are not under the limits of unconfirmed domains (Q-06).
  beforeAll(async () => {
    await db.tenant(a.orgId, ({ models, transaction, orgId }) => models.DomainVerification.create({ orgId, domain: 'example.com', method: 'dns', challenge: 'c'.repeat(43), verifiedAt: new Date() }, { transaction }));
  });
  const sslOf = (serviceId: string) =>
    db.tenant(a.orgId, async ({ models, transaction }) =>
      (await models.Check.findAll({ where: { serviceId, kind: 'ssl' }, order: [['createdAt', 'ASC'], ['id', 'ASC']], transaction })).map((c) => ({
        host: c.config['host'],
        port: c.config['port'],
        warn: c.config['warn_days'],
        crit: c.config['crit_days'],
        intervalS: c.intervalS,
        timeoutMs: c.timeoutMs,
        runFrom: c.runFrom,
        envIds: c.envIds,
        flapN: c.flapN,
        flapM: c.flapM,
        minLocations: c.minLocations,
        severity: c.severity,
        id: c.id,
      })),
    );
  const addHttp = (serviceId: string, intervalS = 120) =>
    db.tenant(a.orgId, async ({ models, transaction, orgId }) =>
      (await models.Check.create({ orgId, serviceId, kind: 'http', config: {}, intervalS, timeoutMs: 7000, runFrom: ['fra', 'hel'], envIds: null, flapN: 3, flapM: 5, minLocations: 2 }, { transaction })).id,
    );
  const put = (serviceId: string, env: string, baseUrl: string | null, options: { user?: Person; token?: string; enabled?: boolean } = {}) =>
    call(`/services/${serviceId}/envs/${env}`, { method: 'PUT', body: { base_url: baseUrl, enabled: options.enabled ?? true }, ...(options.user === undefined ? {} : { user: options.user }), ...(options.token === undefined ? {} : { token: options.token }) });

  it('a new https address gets one SSL check per host:port the service lacks, from its HTTP check, audited', async () => {
    const svc = await newService('ssl-auto', []);
    expect(await sslOf(svc)).toEqual([]);
    await addHttp(svc);
    // A change of address plans; the HTTP check follows every environment of its service.
    expect((await put(svc, devEnv, 'https://ssl-b.example.com:8443')).status).toBe(200);
    const [first, ...rest] = await sslOf(svc);
    expect(rest).toEqual([]);
    expect(first).toMatchObject({ host: 'ssl-b.example.com', port: 8443, warn: 14, crit: 3, intervalS: 120, timeoutMs: 7000, runFrom: ['fra', 'hel'], envIds: [devEnv], flapN: 3, flapM: 5, minLocations: 2, severity: 'critical' });
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { action: 'checks.sslAuto', objectId: first?.id }, transaction }));
    expect(audit).toHaveLength(1);
    // The same address again, and the same host:port in another environment: nothing new (never widened).
    expect((await put(svc, devEnv, 'https://ssl-b.example.com:8443')).status).toBe(200);
    expect((await put(svc, a.envId, 'https://SSL-B.example.com:8443')).status).toBe(200);
    expect(await sslOf(svc)).toHaveLength(1);
    // A different port is a different certificate; the prod address first set here also makes its own.
    expect((await put(svc, a.envId, 'https://ssl-b.example.com')).status).toBe(200);
    expect((await sslOf(svc)).map((c) => [c.host, c.port])).toEqual([['ssl-b.example.com', 8443], ['ssl-b.example.com', 443]]);
    // Removing, switching off or replacing an address deletes nothing.
    expect((await put(svc, devEnv, null)).status).toBe(200);
    expect((await put(svc, a.envId, 'https://ssl-b.example.com', { enabled: false })).status).toBe(200);
    expect((await put(svc, a.envId, 'https://ssl-c.example.com', { enabled: false })).status).toBe(200);
    expect(await sslOf(svc)).toHaveLength(2);
  });

  it('a service without an HTTP check gets no SSL check', async () => {
    const svc = await newService('ssl-none', [inProd('ssl-n.example.com')]);
    expect((await put(svc, devEnv, 'https://ssl-n2.example.com')).status).toBe(200);
    expect(await sslOf(svc)).toEqual([]);
  });

  it('an HTTP check with an own list that lacks the environment does not bring an SSL check there', async () => {
    const svc = await newService('ssl-own', [inProd('ssl-o.example.com')]);
    await db.tenant(a.orgId, ({ models, transaction, orgId }) => models.Check.create({ orgId, serviceId: svc, kind: 'http', config: {}, runFrom: ['fra'], envIds: [a.envId] }, { transaction }));
    expect((await put(svc, devEnv, 'https://ssl-o2.example.com')).status).toBe(200);
    expect((await sslOf(svc)).map((c) => [c.host, c.envIds])).toEqual([['ssl-o.example.com', [a.envId]]]);
  });

  it('a token without checks rights still sets the address and creates no SSL check; a failed change creates none', async () => {
    const made = await call(`/orgs/${a.orgId}/api-tokens`, { method: 'POST', body: { name: 'TF ssl', scopes: ['services:write'], env_scope: null, expires_at: null } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const token = made.body['token'] as string;
    const svc = await newService('ssl-token', [inProd('ssl-t.example.com')]);
    await addHttp(svc);
    expect((await put(svc, devEnv, 'https://ssl-t2.example.com', { token })).status).toBe(200);
    expect(await sslOf(svc)).toEqual([]);
    // An engineer (checks.manage) gets them.
    expect((await put(svc, devEnv, 'https://ssl-t3.example.com', { user: engineer })).status).toBe(200);
    expect(await sslOf(svc)).toHaveLength(2);
  });

  it('an agent deleted after the HTTP check was saved is left out of the copied locations; none left, no SSL check; the address is set (Q-62)', async () => {
    const agentId = await addAgent([a.envId]);
    const mixed = await newService('ssl-stale-mixed', [inProd('ssl-m.example.com')]);
    const only = await newService('ssl-stale-only', [inProd('ssl-s.example.com')]);
    await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
      await models.Check.create({ orgId, serviceId: mixed, kind: 'http', config: {}, runFrom: ['fra', `agent:${agentId}`], minLocations: 2 }, { transaction });
      await models.Check.create({ orgId, serviceId: only, kind: 'http', config: {}, runFrom: [`agent:${agentId}`] }, { transaction });
    });
    await db.tenant(a.orgId, ({ models, transaction }) => models.Agent.destroy({ where: { id: agentId }, transaction }));
    const answer = await put(mixed, devEnv, 'https://ssl-m2.example.com');
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body).toMatchObject({ env_id: devEnv, base_url: 'https://ssl-m2.example.com' });
    expect((await sslOf(mixed)).map((c) => [c.host, c.runFrom, c.minLocations])).toEqual([['ssl-m.example.com', ['fra'], 1], ['ssl-m2.example.com', ['fra'], 1]]);
    expect((await put(only, devEnv, 'https://ssl-s2.example.com')).status).toBe(200);
    expect(await sslOf(only)).toEqual([]);
    const envs = Service.parse((await call(`/services/${only}`)).body).envs;
    expect(envs.find((e) => e.env_id === devEnv)?.base_url).toBe('https://ssl-s2.example.com');
  });

  it('a service at the check limit: the change fails after one SSL check was written, and both the address and that check are gone; a token that may not manage checks is not told of the limit', async () => {
    const made = await call(`/orgs/${a.orgId}/api-tokens`, { method: 'POST', body: { name: 'TF full', scopes: ['services:write'], env_scope: null, expires_at: null } });
    const token = made.body['token'] as string;
    const svc = await newService('ssl-full', [inProd('ssl-f.example.com')]);
    // 998 fillers and one HTTP check: one slot left, two SSL checks wanted (prod's host and the new dev host).
    await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
      await models.Check.bulkCreate(
        Array.from({ length: 998 }, (_, i) => ({ orgId, serviceId: svc, kind: 'tcp' as const, config: { host: 'filler.example.com', port: 1000 + i }, runFrom: ['fra'] })),
        { transaction },
      );
      await models.Check.create({ orgId, serviceId: svc, kind: 'http', config: {}, runFrom: ['fra'] }, { transaction });
    });
    expect((await put(svc, devEnv, 'https://ssl-f2.example.com', { token })).status).toBe(200);
    expect(await sslOf(svc)).toEqual([]);
    const failed = await put(svc, devEnv, 'https://ssl-f3.example.com', { user: engineer });
    expect(failed.body.error?.code).toBe('limit_reached');
    expect(await sslOf(svc)).toEqual([]);
    const envs = Service.parse((await call(`/services/${svc}`)).body).envs;
    expect(envs.find((e) => e.env_id === devEnv)?.base_url).toBe('https://ssl-f2.example.com');
  });

  it('Q-06: with no SSL check planned, the moved HTTP check alone refuses an unconfirmed host (domain_not_verified)', async () => {
    // Every address written here is a cloud one, so an http:// address never gets this far (Q-39: no address_via in the API).
    const svc = await newService('q06-reach', []);
    expect((await put(svc, devEnv, 'http://reach.unconfirmed.test')).body.error).toMatchObject({ code: 'validation_failed', field: 'body.base_url' });
    // The service has no other address, and its SSL check of the new host:443 exists already: nothing is planned, so without the
    // limits on the HTTP check (cloud, every 120 seconds) the change would pass.
    await addHttp(svc, 120);
    const sslFor = (host: string) =>
      db.tenant(a.orgId, async ({ models, transaction, orgId }) =>
        (await models.Check.create({ orgId, serviceId: svc, kind: 'ssl', config: { host, port: 443, warn_days: 14, crit_days: 3 }, intervalS: 300, runFrom: ['fra'] }, { transaction })).id,
      );
    const seeded = [await sslFor('reach.unconfirmed.test'), await sslFor('reach.example.com')];
    const refused = await put(svc, devEnv, 'https://reach.unconfirmed.test');
    expect(refused.body.error).toMatchObject({ code: 'domain_not_verified', field: 'body.interval_s' });
    expect(Service.parse((await call(`/services/${svc}`)).body).envs).toEqual([]);
    expect((await sslOf(svc)).map((c) => c.id)).toEqual(seeded);
    // The same change onto a confirmed host passes and adds no SSL check: the refusal above was the HTTP check's alone.
    expect((await put(svc, devEnv, 'https://reach.example.com')).status).toBe(200);
    expect((await sslOf(svc)).map((c) => c.id)).toEqual(seeded);
  });

  it('Q-06: an address on an unconfirmed domain is judged as a saved check is; at the company cap the change fails and nothing changes', async () => {
    // The HTTP check reaches the new host from now on: an interval under the limit is refused (the same error as the checks module).
    const fast = await newService('q06-fast', [inProd('q06-fast.example.com')]);
    await addHttp(fast, 120);
    const tooFast = await put(fast, devEnv, 'https://victim.unconfirmed.test');
    expect(tooFast.body.error?.code).toBe('domain_not_verified');
    expect(Service.parse((await call(`/services/${fast}`)).body).envs.map((e) => e.env_id)).toEqual([a.envId]);
    // A confirmed domain passes with the same interval.
    expect((await put(fast, devEnv, 'https://fine.example.com')).status).toBe(200);

    // The company already has 21 checks of unconfirmed hosts: the cap of 20 is reached.
    const full = await newService('q06-full', [inProd('q06-full.unconfirmed.test')]);
    await db.tenant(a.orgId, ({ models, transaction, orgId }) =>
      models.Check.bulkCreate(Array.from({ length: 21 }, (_, i) => ({ orgId, serviceId: full, kind: 'tcp' as const, config: { host: 'cap.unconfirmed.test', port: 2000 + i }, runFrom: ['fra'] })), { transaction }),
    );
    const slow = await newService('q06-slow', [inProd('q06-slow.example.com')]);
    await addHttp(slow, 600);
    const refused = await put(slow, devEnv, 'https://victim.unconfirmed.test');
    expect(refused.body.error?.code).toBe('limit_reached');
    expect(Service.parse((await call(`/services/${slow}`)).body).envs.map((e) => e.env_id)).toEqual([a.envId]);
    expect(await sslOf(slow)).toEqual([]);
    // A confirmed host of the same service is still allowed at the cap.
    expect((await put(slow, devEnv, 'https://ok.example.com')).status).toBe(200);
  });

  it('Q-06: the SSL check itself is judged: an unchanged address that still lacks its SSL check fails at the cap and leaves nothing', async () => {
    // Its own 21 checks of unconfirmed hosts put the company over the cap of 20, whatever ran before.
    const cap = await newService('q06-ssl-cap', [inProd('q06-ssl-cap.unconfirmed.test')]);
    await db.tenant(a.orgId, ({ models, transaction, orgId }) =>
      models.Check.bulkCreate(Array.from({ length: 21 }, (_, i) => ({ orgId, serviceId: cap, kind: 'tcp' as const, config: { host: 'cap-ssl.unconfirmed.test', port: 3000 + i }, runFrom: ['fra'] })), { transaction }),
    );
    const svc = await newService('q06-ssl', [inProd('q06-ssl.unconfirmed.test')]);
    await addHttp(svc, 600);
    // The address is unchanged, so only the SSL check is planned, and its interval is within the limit: only the cap refuses it.
    const refused = await put(svc, a.envId, 'https://q06-ssl.unconfirmed.test');
    expect(refused.body.error?.code).toBe('limit_reached');
    expect(await sslOf(svc)).toEqual([]);
  });
});

describe('environment copy of secret values (T-227)', () => {
  it('keeps the not_after of a CA certificate value', async () => {
    const notAfter = new Date('2031-03-04T05:06:07.000Z');
    const secretId = await db.tenant(a.orgId, async (tenant) => {
      const row = await tenant.models.Secret.create({ orgId: tenant.orgId, name: 'copy-ca', type: 'ca_cert' }, { transaction: tenant.transaction });
      await writeValue(tenant, parseKeyring(KEY), row.id, a.envId, 'pem-text', notAfter);
      await writeValue(tenant, parseKeyring(KEY), row.id, devEnv, 'dev-pem', null);
      return row.id;
    });
    const body = { name: 'CopyCa', key: 'copyca', rewrite: { from: 'x', to: 'y' }, copy: { secrets: true } };
    const copied = await call(`/environments/${a.envId}/copy`, { method: 'POST', body });
    expect(copied.status, JSON.stringify(copied.body)).toBe(201);
    const copyId = copied.body['id'] as string;
    const values = await db.tenant(a.orgId, ({ models, transaction }) => models.SecretValue.findAll({ where: { secretId }, attributes: ['envId', 'notAfter'], transaction }));
    expect(values.find((v) => v.envId === copyId)?.notAfter?.toISOString()).toBe(notAfter.toISOString());
    // The source keeps its own, and a value without an expiry stays without one.
    expect(values.find((v) => v.envId === a.envId)?.notAfter?.toISOString()).toBe(notAfter.toISOString());
    const dev = await call(`/environments/${devEnv}/copy`, { method: 'POST', body: { ...body, name: 'CopyDev', key: 'copydev' } });
    expect(dev.status, JSON.stringify(dev.body)).toBe(201);
    const again = await db.tenant(a.orgId, ({ models, transaction }) => models.SecretValue.findAll({ where: { secretId, envId: dev.body['id'] as string }, attributes: ['notAfter'], transaction }));
    expect(again.map((v) => v.notAfter)).toEqual([null]);
  });
});

describe('environment copy of alert rules; on-call stays company-wide (T-179, Q-84)', () => {
  const RULES = { flap_n: 3, flap_m: 5, cooldown_warning_min: 30, thresholds: { node: { disk: { warning: 70, critical: 90 } } } };
  const OTHER_RULES = { flap_n: 1, flap_m: 1 };
  const NOT_COPIED = [
    { part: 'oncall_schedules', reason: 'company_wide' },
    { part: 'escalation_policies', reason: 'company_wide' },
  ];
  const copyBody = (key: string, copy: Record<string, boolean> = {}) => ({ name: key.toUpperCase(), key, rewrite: { from: 'x', to: 'y' }, copy });

  const setRules = (company: Company, envId: string, rules: Record<string, unknown>) =>
    db.tenant(company.orgId, ({ query, orgId }) =>
      query('INSERT INTO public.alert_rule_overrides (org_id, env_id, rules) VALUES ($1, $2, $3::jsonb) ON CONFLICT (org_id, env_id) DO UPDATE SET rules = EXCLUDED.rules', [orgId, envId, JSON.stringify(rules)]),
    );
  /** The stored rules of an environment, or undefined without a row (read in the company of the environment). */
  const rulesOf = (company: Company, envId: string): Promise<unknown> =>
    db.tenant(company.orgId, async ({ query, orgId }) => (await query('SELECT rules FROM public.alert_rule_overrides WHERE org_id = $1 AND env_id = $2', [orgId, envId]))[0]?.['rules']);
  const countOf = (company: Company, table: 'alert_rule_overrides' | 'schedules' | 'escalation_policies'): Promise<number> =>
    db.tenant(company.orgId, async ({ query, orgId }) => Number((await query(`SELECT count(*)::int AS n FROM public.${table} WHERE org_id = $1`, [orgId]))[0]?.['n']));
  const auditOf = (action: string, objectId: string) =>
    db.tenant(a.orgId, async ({ models, transaction }) => (await models.AuditLog.findAll({ where: { action, objectId }, transaction })).map((row) => row.diff));

  let source: string;
  beforeAll(async () => {
    source = await newEnv('rules-src');
    await newService('rules-svc', [{ env_id: source, base_url: 'https://rules.example.com', enabled: true }]);
    await setRules(a, source, RULES);
    // Rules of another environment of the same company: never taken for the source.
    await setRules(a, devEnv, OTHER_RULES);
  });

  it('the dry run lists the rules of the source and what is not copied, and writes nothing', async () => {
    const overridesBefore = await countOf(a, 'alert_rule_overrides');
    const preview = await call(`/environments/${source}/copy?dry_run=true`, { method: 'POST', body: copyBody('rules-dry') });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body['report']).toEqual({ rules: { requested: true, source_has_rules: true, source: RULES, copied: true }, not_copied: [] });
    const withOncall = await call(`/environments/${source}/copy?dry_run=true`, { method: 'POST', body: copyBody('rules-dry', { oncall: true, rules: false }) });
    expect(withOncall.body['report']).toEqual({ rules: { requested: false, source_has_rules: true, source: RULES, copied: false }, not_copied: NOT_COPIED });
    expect(((await call('/environments')).body as unknown as { key: string }[]).some((e) => e.key === 'rules-dry')).toBe(false);
    expect(await countOf(a, 'alert_rule_overrides')).toBe(overridesBefore);
    const audited = await auditOf('environments.copy_preview', source);
    const entry = (requested: boolean, notCopied: unknown[]): unknown =>
      expect.objectContaining({ after: expect.objectContaining({ rules: expect.objectContaining({ requested, source_has_rules: true, copied: requested }) as unknown, not_copied: notCopied }) as unknown }) as unknown;
    expect(audited).toEqual(expect.arrayContaining([entry(true, []), entry(false, NOT_COPIED)]));
  });

  it('copy.rules (the default) copies the rules of the source exactly; on-call schedules and policies are not copied, said in the answer and the audit', async () => {
    const schedules = await countOf(a, 'schedules');
    const policies = await countOf(a, 'escalation_policies');
    const copied = await call(`/environments/${source}/copy`, { method: 'POST', body: copyBody('rules-copy', { oncall: true }) });
    expect(copied.status, JSON.stringify(copied.body)).toBe(201);
    const copyId = copied.body['id'] as string;
    expect(copied.body).toMatchObject({ key: 'rules-copy', copied_from: source, report: { rules: { requested: true, source_has_rules: true, source: RULES, copied: true }, not_copied: NOT_COPIED } });
    expect(await rulesOf(a, copyId)).toEqual(RULES);
    // The source keeps its own; nothing company-wide was copied.
    expect(await rulesOf(a, source)).toEqual(RULES);
    expect(await countOf(a, 'schedules')).toBe(schedules);
    expect(await countOf(a, 'escalation_policies')).toBe(policies);
    const [audit] = await auditOf('environments.copy', copyId);
    expect(audit).toMatchObject({ after: { rules: { requested: true, source_has_rules: true, copied: true }, not_copied: NOT_COPIED } });
  });

  it('copy.rules false: the new environment follows the company defaults', async () => {
    const copied = await call(`/environments/${source}/copy`, { method: 'POST', body: copyBody('rules-off', { rules: false }) });
    expect(copied.status, JSON.stringify(copied.body)).toBe(201);
    expect(copied.body['report']).toEqual({ rules: { requested: false, source_has_rules: true, source: RULES, copied: false }, not_copied: [] });
    expect(await rulesOf(a, copied.body['id'] as string)).toBeUndefined();
  });

  it('a source with no rules: nothing is copied, the rules of other environments are never taken', async () => {
    const empty = await newEnv('rules-none');
    const preview = await call(`/environments/${empty}/copy?dry_run=true`, { method: 'POST', body: copyBody('rules-none-copy') });
    expect(preview.body['report']).toEqual({ rules: { requested: true, source_has_rules: false, source: null, copied: false }, not_copied: [] });
    const copied = await call(`/environments/${empty}/copy`, { method: 'POST', body: copyBody('rules-none-copy') });
    expect(copied.status, JSON.stringify(copied.body)).toBe(201);
    expect(copied.body['report']).toEqual({ rules: { requested: true, source_has_rules: false, source: null, copied: false }, not_copied: [] });
    expect(await rulesOf(a, copied.body['id'] as string)).toBeUndefined();
  });

  it('another company: its environment is not found from here, its rules never show or travel; in its own company it copies its own', async () => {
    const b = await createCompany(db, owner);
    const B_RULES = { flap_n: 4, flap_m: 4, min_locations: 1 };
    await setRules(b, b.envId, B_RULES);
    const overridesOfA = await countOf(a, 'alert_rule_overrides');
    // B's environment through company A, and A's source through company B: 404, nothing of the other company in the answer.
    for (const [env, org] of [[b.envId, a], [source, b]] as const) {
      for (const query of ['?dry_run=true', '']) {
        const answer = await call(`/environments/${env}/copy${query}`, { method: 'POST', org, body: copyBody('rules-leak') });
        expect(answer.body.error?.code).toBe('not_found');
        expect(JSON.stringify(answer.body)).not.toContain('"flap_n"');
      }
    }
    expect(await countOf(a, 'alert_rule_overrides')).toBe(overridesOfA);
    // The same person switched to company B copies B's rules there, and only there.
    const inB = await call(`/environments/${b.envId}/copy`, { method: 'POST', org: b, body: copyBody('rules-b') });
    expect(inB.status, JSON.stringify(inB.body)).toBe(201);
    expect(inB.body['report']).toMatchObject({ rules: { source: B_RULES, copied: true } });
    expect(await rulesOf(b, inB.body['id'] as string)).toEqual(B_RULES);
    expect(await countOf(a, 'alert_rule_overrides')).toBe(overridesOfA);
  });

  it('a rule changed while the copy runs: the company row serialises them, the copy waits and copies the committed change, never a deadlock', async () => {
    for (let round = 0; round < 3; round += 1) {
      const before = { flap_n: 2, flap_m: 3, cooldown_critical_min: round };
      const after = { flap_n: 2, flap_m: 4, cooldown_critical_min: round + 100 };
      await setRules(a, source, before);
      let copy: Promise<Answer> | null = null;
      // A writer of alert rules holds the company row first, as PUT /alert-rules does, and changes the rules of the source.
      await db.tenant(a.orgId, async ({ query, models, transaction, orgId }) => {
        await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
        await query('UPDATE public.alert_rule_overrides SET rules = $3::jsonb WHERE org_id = $1 AND env_id = $2', [orgId, source, JSON.stringify(after)]);
        copy = call(`/environments/${source}/copy`, { method: 'POST', body: copyBody(`rules-race${String(round)}`) });
        await new Promise((done) => setTimeout(done, 400));
      });
      const answer = await (copy as unknown as Promise<Answer>);
      expect(answer.status, JSON.stringify(answer.body)).toBe(201);
      expect(answer.body['report']).toMatchObject({ rules: { source: after, copied: true } });
      expect(await rulesOf(a, answer.body['id'] as string)).toEqual(after);
    }
    await setRules(a, source, RULES);
  });
});
