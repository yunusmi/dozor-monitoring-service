// GET /services/{id}/history (S3/K6, T-342) over HTTP against the real database of a slot: the four sources, the day cells, the scope
// of a limited member, the paging and the window. Check changes are made through the checks module, so the audit entries are real.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { ServiceHistory } from '@dozor/contracts/services';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { insertResults } from '@dozor/database/models/ops';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as checks } from '../checks/module.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { apiModule as ws } from '../ws/module.ts';
import { apiModule as services } from './module.ts';

const USER_HEADER = 'x-test-user';
const DAY = 24 * 3600 * 1000;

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
let devOnly: Person;
let a: Company;
let devEnv: string;

async function call(path: string, options: { method?: string; body?: unknown; user?: Person } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { 'x-dozor-org': a.slug, [USER_HEADER]: (options.user ?? owner).userId };
  if (method === 'POST' || method === 'PATCH' || method === 'PUT') headers['idempotency-key'] = randomUUID();
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

async function history(path: string, user: Person = owner): Promise<ReturnType<typeof ServiceHistory.parse>> {
  const answer = await call(path, { user });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return ServiceHistory.parse(answer.body);
}

async function newService(name: string, envs: { env_id: string; base_url: string | null; enabled: boolean }[]): Promise<string> {
  const answer = await call('/services', { method: 'POST', body: { name, type: 'http', envs } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body['id'] as string;
}

async function newCheck(serviceId: string, envIds: string[] | null, path: string): Promise<string> {
  const body = { kind: 'http', config: { method: 'GET', path, expect: { status: 200 } }, run_from: ['fra'], min_locations: 1, env_ids: envIds };
  const answer = await call(`/services/${serviceId}/checks`, { method: 'POST', body });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body['id'] as string;
}

async function incident(envId: string, serviceId: string, number: number, startedAt: Date, resolvedAt: Date | null): Promise<string> {
  const id = uuidv7();
  await db.tenant(a.orgId, ({ query, orgId }) =>
    query(
      `INSERT INTO public.incidents (org_id, id, number, kind, env_id, root_service_id, severity, status, title, started_at, resolved_at, escalation_policy_snapshot)
       VALUES ($1, $2, $3, 'check', $4, $5, 'critical', $6, $7, $8, $9, '{}'::jsonb)`,
      [orgId, id, number, envId, serviceId, resolvedAt === null ? 'triggered' : 'resolved', `INC ${String(number)}`, startedAt, resolvedAt],
    ),
  );
  return id;
}

// The time of a deploy is the time of its insert: the application may not set `at`.
async function deploy(envId: string, serviceId: string, version: string): Promise<string> {
  const id = uuidv7();
  await db.tenant(a.orgId, ({ query, orgId }) =>
    query(`INSERT INTO public.deploys (org_id, id, env_id, service_id, version, deployed_by, source) VALUES ($1, $2, $3, $4, $5, 'ci-bot', 'ci')`, [orgId, id, envId, serviceId, version]),
  );
  return id;
}

async function maintenance(serviceIds: string[], startsAt: Date): Promise<string> {
  const id = uuidv7();
  await db.tenant(a.orgId, ({ query, orgId }) =>
    query(
      `INSERT INTO public.maintenance_windows (org_id, id, title, starts_at, ends_at, service_ids, message, suppress_alerts) VALUES ($1, $2, 'works', $3, $4, $5::uuid[], '', true)`,
      [orgId, id, startsAt, new Date(startsAt.getTime() + 20 * 60_000), serviceIds],
    ),
  );
  return id;
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  devOnly = await createPerson(db);
  a = await createCompany(db, owner);
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction })).id);
  // example.com is confirmed, so the checks below are not under the limits of unconfirmed domains (Q-06).
  await db.tenant(a.orgId, ({ models, transaction, orgId }) =>
    models.DomainVerification.create({ orgId, domain: 'example.com', method: 'dns', challenge: 'c'.repeat(43), verifiedAt: new Date() }, { transaction }),
  );
  await addMember(db, a, devOnly, 'viewer', [devEnv]);
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [services, checks, tokens, ws, { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app?.close();
  await db.close();
});

describe('the history of a service', () => {
  let svc: string;
  let other: string;
  let prodCheck: string;
  let devCheck: string;
  const ids: Record<string, string> = {};
  const now = Date.now();

  beforeAll(async () => {
    svc = await newService('hist-api', [
      { env_id: a.envId, base_url: 'https://hist.example.com', enabled: true },
      { env_id: devEnv, base_url: 'https://dev-hist.example.com', enabled: true },
    ]);
    other = await newService('hist-other', [{ env_id: a.envId, base_url: 'https://other.example.com', enabled: true }]);
    // Changes of checks: created (prod only), updated, a dev check created and deleted; another service's check never shows.
    prodCheck = await newCheck(svc, [a.envId], '/health');
    expect((await call(`/checks/${prodCheck}`, { method: 'PATCH', body: { kind: 'http', interval_s: 120 } })).status).toBe(200);
    devCheck = await newCheck(svc, [devEnv], '/dev-health');
    expect((await call(`/checks/${devCheck}`, { method: 'DELETE' })).status).toBe(204);
    await newCheck(other, null, '/other');

    ids['prodIncident'] = await incident(a.envId, svc, 9001, new Date(now - 3 * DAY), new Date(now - 3 * DAY + 14 * 60_000));
    ids['devIncident'] = await incident(devEnv, svc, 9002, new Date(now - 2 * DAY), null);
    ids['otherIncident'] = await incident(a.envId, other, 9003, new Date(now - 2 * DAY), null);
    ids['oldIncident'] = await incident(a.envId, svc, 9004, new Date(now - 200 * DAY), new Date(now - 200 * DAY + 60_000));
    ids['prodDeploy'] = await deploy(a.envId, svc, '1.4.2');
    ids['devDeploy'] = await deploy(devEnv, svc, '1.4.2-dev');
    ids['works'] = await maintenance([svc, other], new Date(now - 5 * DAY));
    ids['otherWorks'] = await maintenance([other], new Date(now - 5 * DAY));
    // Results: one failure in prod today, all good in dev yesterday.
    await db.tenant(a.orgId, ({ query, orgId }) =>
      insertResults(query, orgId, [
        ...[0, 1, 2, 3].map((i) => ({ time: new Date(now - (i + 1) * 60_000), checkId: prodCheck, envId: a.envId, location: 'fra', roundAt: null, outcome: i === 0 ? ('fail' as const) : ('ok' as const), latencyMs: 100, status: 200, error: null, payload: null })),
        { time: new Date(now - DAY), checkId: prodCheck, envId: devEnv, location: 'fra', roundAt: null, outcome: 'ok', latencyMs: 100, status: 200, error: null, payload: null },
      ]),
    );
  });

  it('one timeline of incidents, deploys, maintenance and check changes of this service only, newest first', async () => {
    const answer = await history(`/services/${svc}/history?limit=200`);
    expect(answer.service_id).toBe(svc);
    expect([...answer.env_ids].sort()).toEqual([a.envId, devEnv].sort());
    const got = answer.items.map((i) => i.id);
    expect(got).toEqual(expect.arrayContaining([ids['prodIncident'], ids['devIncident'], ids['prodDeploy'], ids['devDeploy'], ids['works']]));
    // Another service's incident, a window of another service and an incident before the window: not here.
    for (const absent of [ids['otherIncident'], ids['otherWorks'], ids['oldIncident']]) expect(got).not.toContain(absent);
    const times = answer.items.map((i) => Date.parse(i.at));
    expect(times).toEqual([...times].sort((x, y) => y - x));
    expect(answer.items.find((i) => i.id === ids['prodIncident'])).toMatchObject({ kind: 'incident', number: 9001, status: 'resolved', env_id: a.envId, ended_at: expect.any(String) as string });
    expect(answer.items.find((i) => i.id === ids['devIncident'])).toMatchObject({ kind: 'incident', status: 'triggered', ended_at: null });
    expect(answer.items.find((i) => i.id === ids['prodDeploy'])).toMatchObject({ kind: 'deploy', version: '1.4.2', deployed_by: 'ci-bot', source: 'ci' });
    expect(answer.items.find((i) => i.id === ids['works'])).toMatchObject({ kind: 'maintenance', env_id: null, title: 'works' });

    const changes = answer.items.flatMap((i) => (i.kind === 'check_change' ? [i] : []));
    const of = (check: string) => changes.filter((c) => c.check_id === check).map((c) => [c.change, c.fields, c.name, c.check_kind, c.actor_type]);
    expect(of(prodCheck)).toEqual([
      ['updated', ['interval_s'], 'GET /health', 'http', 'user'],
      ['created', [], 'GET /health', 'http', 'user'],
    ]);
    // A deleted check keeps its name and kind from its deletion entry.
    expect(of(devCheck)).toEqual([
      ['deleted', [], 'GET /dev-health', 'http', 'user'],
      ['created', [], 'GET /dev-health', 'http', 'user'],
    ]);
    // The SSL checks its https hosts brought (checks.sslAuto) are changes of this service as well; those of the other service are not.
    expect(changes.some((c) => c.check_kind === 'ssl')).toBe(true);
    expect(changes.every((c) => c.name === null || !c.name.includes('/other'))).toBe(true);
  });

  it('day cells of the 91 days up to today, with the uptime of the window', async () => {
    const answer = await history(`/services/${svc}/history`);
    expect(answer.days).toHaveLength(91);
    const today = new Date(now).toISOString().slice(0, 10);
    expect(answer.days.at(-1)).toMatchObject({ date: today, partial: true, state: 'down', uptime: 75 });
    expect(answer.days.at(-2)).toMatchObject({ state: 'up', partial: false });
    expect(answer.days.filter((d) => d.state !== 'none')).toHaveLength(2);
    expect(answer.uptime).toBe(80);
  });

  it('a member limited to dev sees only dev: its incident, deploy, days and the dev check; the window of the service too', async () => {
    const answer = await history(`/services/${svc}/history?limit=200`, devOnly);
    expect(answer.env_ids).toEqual([devEnv]);
    const got = answer.items.map((i) => i.id);
    expect(got).toEqual(expect.arrayContaining([ids['devIncident'], ids['devDeploy'], ids['works']]));
    expect(got).not.toContain(ids['prodIncident']);
    expect(got).not.toContain(ids['prodDeploy']);
    const changed = new Set(answer.items.flatMap((i) => (i.kind === 'check_change' ? [i.check_id] : [])));
    expect(changed.has(devCheck)).toBe(true);
    expect(changed.has(prodCheck)).toBe(false);
    expect(answer.days.filter((d) => d.state !== 'none')).toHaveLength(1);
    expect(answer.uptime).toBe(100);
    // An environment it does not see is answered as missing; a service only in prod is not there at all.
    expect((await call(`/services/${svc}/history?env=${a.envId}`, { user: devOnly })).body.error).toMatchObject({ code: 'not_found', field: 'query.env' });
    expect((await call(`/services/${other}/history`, { user: devOnly })).body.error?.code).toBe('not_found');
  });

  it('`env` narrows the answer of a member of every environment', async () => {
    const answer = await history(`/services/${svc}/history?env=${devEnv}&limit=200`);
    expect(answer.env_ids).toEqual([devEnv]);
    expect(answer.items.every((i) => i.env_id === null || i.env_id === devEnv)).toBe(true);
    const changed = new Set(answer.items.flatMap((i) => (i.kind === 'check_change' ? [i.check_id] : [])));
    expect(changed.has(prodCheck)).toBe(false);
    expect(changed.has(devCheck)).toBe(true);
  });

  it('pages of 2 give the same timeline as one page, without a gap or a repeat', async () => {
    const whole = (await history(`/services/${svc}/history?limit=200`)).items.map((i) => i.id);
    const paged: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page++) {
      const answer: ReturnType<typeof ServiceHistory.parse> = await history(`/services/${svc}/history?limit=2${cursor === null ? '' : `&cursor=${cursor}`}`);
      expect(answer.items.length).toBeLessThanOrEqual(2);
      paged.push(...answer.items.map((i) => i.id));
      cursor = answer.next_cursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(paged).toEqual(whole);
  });

  it('many newer changes of a check hidden from a limited member do not empty its first page', async () => {
    // Runs after the paging test: it adds newer production changes the timeline of the owner would show first.
    for (const interval of [180, 240, 300, 360, 420]) expect((await call(`/checks/${prodCheck}`, { method: 'PATCH', body: { kind: 'http', interval_s: interval } })).status).toBe(200);
    const first = await history(`/services/${svc}/history?limit=2`, devOnly);
    expect(first.items).toHaveLength(2);
    expect(first.items.every((i) => i.kind !== 'check_change' || i.check_id !== prodCheck)).toBe(true);
    expect(first.next_cursor).not.toBeNull();
  });

  it('the window: asked bounds, refused ones, a broken cursor', async () => {
    const from = new Date(now - 2.5 * DAY).toISOString();
    const to = new Date(now - 1.5 * DAY).toISOString();
    const answer = await history(`/services/${svc}/history?from=${from}&to=${to}&limit=200`);
    expect(answer.items.map((i) => i.id)).toEqual([ids['devIncident']]);
    expect(answer.days).toHaveLength(2);
    expect((await call(`/services/${svc}/history?from=${to}&to=${from}`)).body.error).toMatchObject({ code: 'validation_failed', field: 'query.from' });
    const tooLong = new Date(now - 401 * DAY).toISOString();
    expect((await call(`/services/${svc}/history?from=${tooLong}`)).body.error).toMatchObject({ code: 'validation_failed', field: 'query.from' });
    expect((await call(`/services/${svc}/history?cursor=${randomBytes(12).toString('base64url')}`)).body.error).toMatchObject({ code: 'validation_failed', field: 'query.cursor' });
    expect((await call(`/services/${uuidv7()}/history`)).body.error?.code).toBe('not_found');
  });
});
