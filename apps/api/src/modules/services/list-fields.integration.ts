// T-413: the list fields the web screens show, over HTTP against the real database of a slot: `summary` of S2 (GET /services, GET
// /services/{id}), `stats` of S3/G1 (GET /services/{id}/checks) and the node `state` of K2 (GET /services/graph). Values by the rules of
// GET /overview, the env parameter, a member limited to one environment, an archived environment, another company (RLS) and the
// number of statements of the readers.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { Check } from '@dozor/contracts/checks';
import { Page } from '@dozor/contracts/common';
import { Service, ServiceGraph } from '@dozor/contracts/services';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { insertResults, type NewResult } from '@dozor/database/models/ops';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as checks } from '../checks/module.ts';
import { readCheckStats } from '../checks/stats.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { apiModule as ws } from '../ws/module.ts';
import { apiModule as services } from './module.ts';
import { loadServices, type Tenant } from './store.ts';
import { serviceStates, serviceSummaries } from './summary.ts';

const USER_HEADER = 'x-test-user';
const HOUR = 3_600_000;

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
  readonly body: unknown;
}

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;
let devOnly: Person;
let ownerB: Person;
let a: Company;
let b: Company;
let devEnv: string;
/** The start of the current hour: results of a test lie in whole hours before it. */
let hourStart: number;

async function call(path: string, user: Person = owner, org: Company = a): Promise<Answer> {
  const response = await fetch(`${base}/api/v1${path}`, { headers: { 'x-dozor-org': org.slug, [USER_HEADER]: user.userId } });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as unknown) };
}

/** A read with an API token (Bearer), the raw JSON as it came. */
async function callWithToken(path: string, token: string): Promise<Answer> {
  const response = await fetch(`${base}/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as unknown) };
}

/** A token of company A made by its owner over HTTP; its secret. */
async function newToken(scopes: readonly string[]): Promise<string> {
  const response = await fetch(`${base}/api/v1/orgs/${a.orgId}/api-tokens`, {
    method: 'POST',
    headers: { 'x-dozor-org': a.slug, [USER_HEADER]: owner.userId, 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
    body: JSON.stringify({ name: `list-fields-${randomUUID().slice(0, 6)}`, scopes, env_scope: null, expires_at: null }),
  });
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(201);
  return z.object({ token: z.string() }).parse(body).token;
}

async function ok<T extends z.ZodType>(schema: T, path: string, user: Person = owner, org: Company = a): Promise<z.infer<T>> {
  const answer = await call(path, user, org);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return schema.parse(answer.body);
}

const ServicePage = Page(Service);
const Checks = z.array(Check);

/** `name -> summary` of the services list. */
async function summaries(path: string, user: Person = owner, org: Company = a): Promise<Record<string, unknown>> {
  const page = await ok(ServicePage, path, user, org);
  return Object.fromEntries(page.items.map((s) => [s.name, s.summary]));
}

/** `name -> state` of the graph. */
async function graphStates(path: string, user: Person = owner): Promise<Record<string, unknown>> {
  const graph = await ok(ServiceGraph, path, user);
  return Object.fromEntries(graph.nodes.map((n) => [n.name, n.state]));
}

async function service(company: Company, name: string, envIds: readonly string[]): Promise<string> {
  return db.tenant(company.orgId, async ({ models, transaction, orgId }) => {
    const svc = await models.Service.create({ orgId, name, type: 'server' }, { transaction });
    for (const envId of envIds) await models.ServiceEnv.create({ orgId, serviceId: svc.id, envId, baseUrl: null, addressVia: 'cloud' }, { transaction });
    return svc.id;
  });
}

async function check(company: Company, serviceId: string, envIds: string[] | null = null): Promise<string> {
  return db.tenant(company.orgId, async ({ models, transaction, orgId }) =>
    (await models.Check.create({ orgId, serviceId, kind: 'tcp', config: { host: 'svc.example.com', port: 1 }, runFrom: ['fra'], intervalS: 30, timeoutMs: 5000, envIds }, { transaction })).id,
  );
}

/** `count` results of a check in the hour `hoursAgo` hours before the current one. */
function results(checkId: string, envId: string, hoursAgo: number, count: number, outcome: NewResult['outcome'], latencyMs: number | null): NewResult[] {
  return Array.from({ length: count }, (_, i) => ({
    time: new Date(hourStart - hoursAgo * HOUR + 60_000 + i * 1000),
    checkId,
    envId,
    location: 'fra',
    roundAt: null,
    outcome,
    latencyMs,
    status: outcome === 'ok' ? 200 : null,
    error: outcome === 'fail' ? 'timeout' : null,
    payload: null,
  }));
}
const write = (company: Company, rows: NewResult[]) => db.tenant(company.orgId, ({ query, orgId }) => insertResults(query, orgId, rows));

let incidentNumber = 0;
async function incident(company: Company, serviceId: string, envId: string, severity: 'warning' | 'critical', status: 'triggered' | 'resolved' = 'triggered'): Promise<void> {
  incidentNumber += 1;
  await db.tenant(company.orgId, ({ query, orgId }) =>
    query(
      `INSERT INTO public.incidents (org_id, id, number, kind, env_id, root_service_id, severity, status, title, started_at, resolved_at, escalation_policy_snapshot)
       VALUES ($1, $2, $3, 'check', $4, $5, $6, $7, 'down', $8, $9, '{}'::jsonb)`,
      [orgId, uuidv7(), incidentNumber, envId, serviceId, severity, status, new Date(hourStart - HOUR), status === 'resolved' ? new Date(hourStart - HOUR / 2) : null],
    ),
  );
}

/** The tenant of a scope with every raw statement counted (the readers use no model: `models` is the real one, unused). */
function counted(tenant: Tenant): { tenant: Tenant; statements: () => number } {
  let n = 0;
  return {
    tenant: {
      orgId: tenant.orgId,
      transaction: tenant.transaction,
      models: tenant.models,
      savepoint: tenant.savepoint,
      query: (sql, values) => {
        n += 1;
        return tenant.query(sql, values);
      },
    },
    statements: () => n,
  };
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  devOnly = await createPerson(db);
  ownerB = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, ownerB);
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction })).id);
  await addMember(db, a, devOnly, 'viewer', [devEnv]);
  const hour = new Date();
  hour.setUTCMinutes(0, 0, 0);
  hourStart = hour.getTime();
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

describe('the list fields of S2, S3/G1 and K2 (T-413)', () => {
  let alpha: string;
  let beta: string;
  let epsilon: string;
  let alphaCheck: string;
  let prodOnlyCheck: string;
  let prod: string;

  beforeAll(async () => {
    prod = a.envId;
    // alpha: results with data in both environments; ok.
    alpha = await service(a, 'alpha', [prod, devEnv]);
    alphaCheck = await check(a, alpha);
    // a check of alpha that runs in production only: a member of dev never sees it
    prodOnlyCheck = await check(a, alpha, [prod]);
    // beta: a warning in production, a critical incident in dev, results in production.
    beta = await service(a, 'beta', [prod, devEnv]);
    const betaCheck = await check(a, beta);
    // gamma: only no_data in the last 24 hours, but 3 days ago it ran fine (the 30 days say nothing about now).
    const gamma = await service(a, 'gamma', [prod]);
    const gammaCheck = await check(a, gamma);
    // delta: in dev only, no check.
    await service(a, 'delta', [devEnv]);
    // epsilon: in both environments; data and a critical incident in production only.
    epsilon = await service(a, 'epsilon', [prod, devEnv]);
    const epsilonCheck = await check(a, epsilon);
    await write(a, [
      // alpha: prod -3h up (800 ms), prod -2h down (timeouts only), dev -1h up (800 ms; no_data beside it), dev -4h only no_data
      ...results(alphaCheck, prod, 3, 3, 'ok', 800),
      ...results(alphaCheck, prod, 2, 10, 'fail', null),
      ...results(alphaCheck, devEnv, 1, 1, 'ok', 800),
      ...results(alphaCheck, devEnv, 1, 2, 'no_data', null),
      ...results(alphaCheck, devEnv, 4, 2, 'no_data', null),
      ...results(prodOnlyCheck, prod, 1, 2, 'ok', 40),
      ...results(betaCheck, prod, 1, 4, 'ok', 100),
      ...results(gammaCheck, prod, 1, 3, 'no_data', null),
      ...results(gammaCheck, prod, 72, 3, 'ok', 100),
      ...results(epsilonCheck, prod, 1, 2, 'ok', 300),
      // older than the window: no bar, no p95
      ...results(epsilonCheck, prod, 30, 5, 'fail', null),
    ]);
    await incident(a, beta, prod, 'warning');
    await incident(a, beta, devEnv, 'critical');
    await incident(a, epsilon, prod, 'critical');
    // a resolved incident decides nothing
    await incident(a, alpha, prod, 'critical', 'resolved');
  });

  it('S2: the state and the checks of every service over every environment in view, and over the asked env', async () => {
    expect(await summaries('/services')).toEqual({
      alpha: { state: 'ok', checks: 2 },
      beta: { state: 'critical', checks: 1 },
      gamma: { state: 'no_data', checks: 1 },
      delta: { state: 'no_data', checks: 0 },
      epsilon: { state: 'critical', checks: 1 },
    });
    expect(await summaries(`/services?env=${prod}`)).toEqual({
      alpha: { state: 'ok', checks: 2 },
      beta: { state: 'warning', checks: 1 },
      gamma: { state: 'no_data', checks: 1 },
      epsilon: { state: 'critical', checks: 1 },
    });
    expect(await summaries(`/services?env=${devEnv}`)).toEqual({
      alpha: { state: 'ok', checks: 1 },
      beta: { state: 'critical', checks: 1 },
      delta: { state: 'no_data', checks: 0 },
      epsilon: { state: 'no_data', checks: 1 },
    });
  });

  it('S2: every page carries the summaries of its own rows', async () => {
    const first = await ok(ServicePage, '/services?limit=2');
    expect(first.items).toHaveLength(2);
    expect(first.items.every((s) => s.summary !== undefined)).toBe(true);
    const next = await ok(ServicePage, `/services?limit=10&cursor=${encodeURIComponent(first.next_cursor ?? '')}`);
    expect(next.items).toHaveLength(3);
    expect(next.items.every((s) => s.summary !== undefined)).toBe(true);
  });

  it('S2: the read of one service carries the summary of its row', async () => {
    expect((await ok(Service, `/services/${beta}`)).summary).toEqual({ state: 'critical', checks: 1 });
    expect((await ok(Service, `/services/${alpha}`)).summary).toEqual({ state: 'ok', checks: 2 });
  });

  it('scope: a member limited to dev gets the state of dev only; production data and incidents never show', async () => {
    expect(await summaries('/services', devOnly)).toEqual({
      alpha: { state: 'ok', checks: 1 },
      beta: { state: 'critical', checks: 1 },
      delta: { state: 'no_data', checks: 0 },
      epsilon: { state: 'no_data', checks: 1 },
    });
    expect((await ok(Service, `/services/${epsilon}`, devOnly)).summary).toEqual({ state: 'no_data', checks: 1 });
    expect((await call(`/services?env=${prod}`, devOnly)).body).toMatchObject({ items: [] });
  });

  it('S3/G1: p95 of the answers only, one bar per hour oldest first, no bar for no_data; env narrows; the scope too', async () => {
    const rows = await ok(Checks, `/services/${alpha}/checks`);
    const stats = Object.fromEntries(rows.map((r) => [r.id, r.stats]));
    expect(stats[alphaCheck]).toEqual({ p95_ms: 800, recent: ['up', 'down', 'up'] });
    expect(stats[prodOnlyCheck]).toEqual({ p95_ms: 40, recent: ['up'] });
    const inProd = Object.fromEntries((await ok(Checks, `/services/${alpha}/checks?env=${prod}`)).map((r) => [r.id, r.stats]));
    expect(inProd[alphaCheck]).toEqual({ p95_ms: 800, recent: ['up', 'down'] });
    const inDev = Object.fromEntries((await ok(Checks, `/services/${alpha}/checks?env=${devEnv}`)).map((r) => [r.id, r.stats]));
    expect(inDev).toEqual({ [alphaCheck]: { p95_ms: 800, recent: ['up'] } });
    // the member of dev: the check of production is not there, the other one shows dev only
    const limited = await ok(Checks, `/services/${alpha}/checks`, devOnly);
    expect(Object.fromEntries(limited.map((r) => [r.id, r.stats]))).toEqual({ [alphaCheck]: { p95_ms: 800, recent: ['up'] } });
  });

  it('S3: a check without results in the window has stats of no data, never up', async () => {
    const rows = await ok(Checks, `/services/${epsilon}/checks?env=${devEnv}`);
    expect(rows.map((r) => r.stats)).toEqual([{ p95_ms: null, recent: [] }]);
    // production: the failures of 30 hours ago are outside the window
    expect((await ok(Checks, `/services/${epsilon}/checks?env=${prod}`)).map((r) => r.stats)).toEqual([{ p95_ms: 300, recent: ['up'] }]);
  });

  it('K2: every node carries its state, over env when asked', async () => {
    expect(await graphStates('/services/graph')).toEqual({ alpha: 'ok', beta: 'critical', gamma: 'no_data', delta: 'no_data', epsilon: 'critical' });
    expect(await graphStates(`/services/graph?env=${prod}`)).toEqual({ alpha: 'ok', beta: 'warning', gamma: 'no_data', epsilon: 'critical' });
    expect(await graphStates(`/services/graph?env=${devEnv}`)).toEqual({ alpha: 'ok', beta: 'critical', delta: 'no_data', epsilon: 'no_data' });
    expect(await graphStates('/services/graph', devOnly)).toEqual({ alpha: 'ok', beta: 'critical', delta: 'no_data', epsilon: 'no_data' });
    expect((await call(`/services/graph?env=${prod}`, devOnly)).status).toBe(404);
  });

  it('another company: its own figures only; the readers asked in it for the services and checks of A find nothing (RLS)', async () => {
    const other = await service(b, 'alpha', [b.envId]);
    const otherCheck = await check(b, other);
    await write(b, results(otherCheck, b.envId, 1, 2, 'fail', null));
    await incident(b, other, b.envId, 'warning');
    expect(await summaries('/services', ownerB, b)).toEqual({ alpha: { state: 'warning', checks: 1 } });
    expect((await ok(Checks, `/services/${other}/checks`, ownerB, b)).map((r) => r.stats)).toEqual([{ p95_ms: null, recent: ['down'] }]);
    // A is untouched by B
    expect((await summaries('/services'))['alpha']).toEqual({ state: 'ok', checks: 2 });
    // A's ids asked inside B's scope: no row of A comes back
    const ofA = await db.tenant(a.orgId, (tenant) => loadServices(tenant, [alpha, beta, epsilon]));
    const envsOfA = [prod, devEnv];
    const now = new Date();
    const states = await db.tenant(b.orgId, (tenant) => serviceSummaries(tenant, { role: 'owner', envScope: null }, ofA, envsOfA, envsOfA, now));
    expect([...states.values()]).toEqual([
      { state: 'no_data', checks: 0 },
      { state: 'no_data', checks: 0 },
      { state: 'no_data', checks: 0 },
    ]);
    const stats = await db.tenant(b.orgId, (tenant) => readCheckStats(tenant, [{ checkId: alphaCheck, envIds: envsOfA }], now));
    expect(stats.get(alphaCheck)).toEqual({ p95_ms: null, recent: [] });
  });

  it('bounded: the same number of statements for one service or check as for many', async () => {
    const many = await service(a, 'many', [prod]);
    const manyChecks: string[] = [];
    for (let i = 0; i < 30; i++) manyChecks.push(await check(a, many));
    await write(a, manyChecks.flatMap((id, i) => results(id, prod, 1 + (i % 3), 1, i % 2 === 0 ? 'ok' : 'fail', i % 2 === 0 ? 100 : null)));
    const now = new Date();
    const envs = [prod, devEnv];
    const owner_ = { role: 'owner', envScope: null } as const;
    const counts = await db.tenant(a.orgId, async (real) => {
      const all = await loadServices(real);
      const one = all.filter((s) => s.id === alpha);
      const out: number[] = [];
      for (const list of [one, all]) {
        const s = counted(real);
        const answer = await serviceSummaries(s.tenant, owner_, list, envs, envs, now);
        expect(answer.size).toBe(list.length);
        out.push(s.statements());
      }
      for (const list of [one, all]) {
        const s = counted(real);
        await serviceStates(s.tenant, owner_, list, envs, envs, now);
        out.push(s.statements());
      }
      for (const ids of [[alphaCheck], manyChecks]) {
        const s = counted(real);
        const answer = await readCheckStats(s.tenant, ids.map((checkId) => ({ checkId, envIds: envs })), now);
        expect(answer.size).toBe(ids.length);
        out.push(s.statements());
      }
      return out;
    });
    // summaries: the last 24 hours, open incidents, checks; states: without the checks; never the 30 days of uptime
    expect(counts).toEqual([3, 3, 2, 2, 1, 1]);
  });

  it('a token gets neither summary nor stats, whatever its scopes (Q-58); a session still gets both', async () => {
    const token = await newToken(['services:write', 'checks:write', 'incidents:read', 'metrics:read']);
    const list = await callWithToken('/services?limit=100', token);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const items = ServicePage.parse(list.body).items;
    expect(items.map((s) => s.name)).toContain('beta');
    // checked on the raw JSON: not even an empty key
    const rawItems = z.object({ items: z.array(z.record(z.string(), z.unknown())) }).parse(list.body).items;
    expect(rawItems.some((s) => 'summary' in s)).toBe(false);
    const one = await callWithToken(`/services/${beta}`, token);
    expect(one.status).toBe(200);
    expect(z.record(z.string(), z.unknown()).parse(one.body)).not.toHaveProperty('summary');
    const rows = await callWithToken(`/services/${alpha}/checks`, token);
    expect(rows.status, JSON.stringify(rows.body)).toBe(200);
    const rawRows = z.array(z.record(z.string(), z.unknown())).parse(rows.body);
    expect(rawRows.map((r) => r['id'])).toContain(alphaCheck);
    expect(rawRows.some((r) => 'stats' in r)).toBe(false);
    // the same reads in a session of the owner carry both
    expect((await ok(Service, `/services/${beta}`)).summary).toEqual({ state: 'critical', checks: 1 });
    expect((await ok(ServicePage, '/services?limit=100')).items.every((s) => s.summary !== undefined)).toBe(true);
    expect((await ok(Checks, `/services/${alpha}/checks`)).every((r) => r.stats !== undefined)).toBe(true);
  });

  it('an archived environment counts no more: its incidents, results and bars are gone, and it cannot be asked for', async () => {
    await db.tenant(a.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt: new Date() }, { where: { id: devEnv }, transaction }));
    const all = await summaries('/services');
    expect(all['beta']).toEqual({ state: 'warning', checks: 1 });
    expect(all['alpha']).toEqual({ state: 'ok', checks: 2 });
    // delta lives in dev only: still listed to a member of every environment, with nothing to show
    expect(all['delta']).toEqual({ state: 'no_data', checks: 0 });
    expect((await ok(Checks, `/services/${alpha}/checks`)).find((r) => r.id === alphaCheck)?.stats).toEqual({ p95_ms: 800, recent: ['up', 'down'] });
    expect(await summaries(`/services?env=${devEnv}`)).toEqual({});
    expect((await call(`/services/graph?env=${devEnv}`)).status).toBe(404);
    expect((await graphStates('/services/graph'))['beta']).toBe('warning');
  });
});

