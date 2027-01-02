// GET /overview (A1, T-342) over HTTP against the real database of a slot: what the services run and where, the daily strip, the
// banner (acked by, probable cause), the KPIs (MTTA, certificates, SLO target), and what a member limited to one environment sees.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { MAX_OVERVIEW_SERVICES, Overview } from '@dozor/contracts/services';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { insertResults, type NewResult } from '@dozor/database/models/ops';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as checks } from '../checks/module.ts';
import { apiModule as services } from '../services/module.ts';
import { percentileOf } from '../services/overview.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { apiModule as ws } from '../ws/module.ts';
import { apiModule as overview } from './module.ts';

const USER_HEADER = 'x-test-user';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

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

async function call(path: string, options: { method?: string; body?: unknown; user?: Person; org?: Company } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { 'x-dozor-org': (options.org ?? a).slug, [USER_HEADER]: (options.user ?? owner).userId };
  if (method === 'POST' || method === 'PATCH' || method === 'PUT') headers['idempotency-key'] = randomUUID();
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

async function read(path: string, user: Person = owner, org: Company = a): Promise<ReturnType<typeof Overview.parse>> {
  const answer = await call(path, { user, org });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return Overview.parse(answer.body);
}

async function created(path: string, body: unknown): Promise<string> {
  const answer = await call(path, { method: 'POST', body });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body['id'] as string;
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  devOnly = await createPerson(db);
  a = await createCompany(db, owner);
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction })).id);
  await db.tenant(a.orgId, ({ models, transaction, orgId }) =>
    models.DomainVerification.create({ orgId, domain: 'example.com', method: 'dns', challenge: 'c'.repeat(43), verifiedAt: new Date() }, { transaction }),
  );
  await addMember(db, a, devOnly, 'viewer', [devEnv]);
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [services, overview, checks, tokens, ws, { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app?.close();
  await db.close();
});

describe('the overview blocks of A1', () => {
  let alpha: string;
  let beta: string;
  let agentId: string;
  let prodIncident: string;
  let devIncident: string;
  let expiringInProd = 0;
  let certificatesInDev = 0;
  const now = Date.now();

  beforeAll(async () => {
    agentId = await db.tenant(a.orgId, async ({ models, transaction, orgId }) =>
      (await models.Agent.create({ orgId, name: 'edge-1', tokenHash: randomBytes(32), envIds: [a.envId, devEnv], status: 'online' }, { transaction })).id,
    );
    alpha = await created('/services', {
      name: 'alpha',
      type: 'http',
      envs: [
        { env_id: a.envId, base_url: 'https://alpha.example.com', enabled: true },
        { env_id: devEnv, base_url: 'https://dev-alpha.example.com', enabled: true },
      ],
    });
    beta = await created('/services', { name: 'beta', type: 'http', envs: [{ env_id: a.envId, base_url: 'https://beta.example.com', enabled: true }] });
    const http = await created(`/services/${alpha}/checks`, {
      kind: 'http',
      config: { method: 'GET', path: '/health', expect: { status: 200 } },
      run_from: ['fra', `agent:${agentId}`],
      min_locations: 1,
    });
    // The SSL checks the https hosts brought, checked 10 minutes ago: valid_to 9.5 days after the check in production (the worker stored
    // days_left 9), 40.5 in dev. Counted from valid_to it is still 9 (40) whole days now; counting on from days_left would say 8 (39).
    const ssl = await db.tenant(a.orgId, ({ query, orgId }) => query(`SELECT id::text AS id, env_ids::text[] AS env_ids FROM public.checks WHERE org_id = $1 AND service_id = $2 AND kind = 'ssl'`, [orgId, alpha]));
    expect(ssl.length).toBeGreaterThan(0);
    const results = ssl.flatMap((row) => {
      const envs = Array.isArray(row['env_ids']) ? (row['env_ids'] as string[]) : [a.envId, devEnv];
      return envs.map((envId) => {
        if (envId === a.envId) expiringInProd++;
        else certificatesInDev++;
        return {
          time: new Date(now - 10 * MINUTE),
          checkId: String(row['id']),
          envId,
          location: 'fra',
          roundAt: null,
          outcome: 'ok' as const,
          latencyMs: 50,
          status: null,
          error: null,
          payload: { details: { days_left: envId === a.envId ? 9 : 40, chain: [{ subject: 'CN=example.com', valid_to: new Date(now - 10 * MINUTE + (envId === a.envId ? 9.5 : 40.5) * DAY).toISOString(), days_left: envId === a.envId ? 9 : 40 }] } },
        };
      });
    });
    await db.tenant(a.orgId, ({ query, orgId }) =>
      insertResults(query, orgId, [
        ...results,
        ...[1, 2, 3, 4].map((i) => ({ time: new Date(now - i * MINUTE), checkId: http, envId: a.envId, location: 'fra', roundAt: null, outcome: 'ok' as const, latencyMs: 100, status: 200, error: null, payload: null })),
      ]),
    );
    // Production: beta failed, the owner acknowledged it after 10 minutes. Dev: alpha failed and was grouped into it.
    prodIncident = uuidv7();
    devIncident = uuidv7();
    const started = new Date(now - 60 * MINUTE);
    await db.tenant(a.orgId, ({ query, orgId }) =>
      query(
        `INSERT INTO public.incidents (org_id, id, number, kind, env_id, root_service_id, severity, status, title, started_at, acked_at, acked_by, escalation_policy_snapshot)
         VALUES ($1, $2, 1, 'check', $3, $4, 'critical', 'acknowledged', 'beta down', $5, $6, $7, '{}'::jsonb),
                ($1, $8, 2, 'check', $9, $10, 'warning', 'triggered', 'alpha slow', $11, NULL, NULL, '{}'::jsonb)`,
        [orgId, prodIncident, a.envId, beta, started, new Date(started.getTime() + 10 * MINUTE), owner.userId, devIncident, devEnv, alpha, new Date(now - 30 * MINUTE)],
      ),
    );
    await db.tenant(a.orgId, ({ query, orgId }) => query(`UPDATE public.incidents SET grouped_into = $2 WHERE org_id = $1 AND id = $3`, [orgId, prodIncident, devIncident]));
    await db.tenant(a.orgId, ({ query, orgId }) =>
      query(
        `INSERT INTO public.slos (org_id, id, name, service_ids, sli, target) VALUES ($1, $2, 'loose', $4::uuid[], '{}'::jsonb, 99.5), ($1, $3, 'strict', $4::uuid[], '{}'::jsonb, 99.9)`,
        [orgId, uuidv7(), uuidv7(), [alpha]],
      ),
    );
  });

  it('a member of every environment: what runs where, the strip, the banner and the KPIs', async () => {
    const answer = await read('/overview');
    expect(answer.env_id).toBeNull();
    expect(answer.truncated).toBe(false);
    expect(answer.services.map((s) => s.name)).toEqual(['alpha', 'beta']);
    const first = answer.services[0];
    expect(first?.check_kinds).toEqual(['http', 'ssl']);
    expect(first?.regions).toEqual(['fra']);
    expect(first?.agents).toEqual([{ id: agentId, name: 'edge-1' }]);
    expect(first?.days).toHaveLength(90);
    expect(first?.days.at(-1)).toBe('up');
    expect(answer.services[1]?.days.every((d) => d === 'none')).toBe(true);

    expect(answer.open_incidents.map((i) => i.id)).toEqual([devIncident, prodIncident]);
    expect(answer.open_incidents[1]).toMatchObject({ title: 'beta down', acked_by: owner.userId, acked_by_name: 'Hidden Name', cause: null });
    expect(answer.open_incidents[0]).toMatchObject({ title: 'alpha slow', acked_at: null, cause: { incident_id: prodIncident, service_id: beta, name: 'beta' } });
    expect(answer.kpis).toMatchObject({ services_total: 2, open_incidents: 2, mtta: 600, ssl_expiring: expiringInProd, slo_target: 99.9 });
    expect(answer.kpis.checks_total).toBeGreaterThanOrEqual(2);
  });

  it('T-553 per service: days of the certificate that expires first, usual and slow response times of 7 days; null without data', async () => {
    const answer = await read('/overview');
    // valid_to 9.5 days after a check 10 minutes ago: 9 whole days now (the stored days_left counted on would give 8); dev expires later.
    expect(answer.services[0]).toMatchObject({ name: 'alpha', ssl_days_left: 9 });
    // The days of both environments: four answers of 100 ms (http, production) and one of 50 ms per certificate result.
    const histogram = [0, expiringInProd + certificatesInDev, 4];
    expect(answer.services[0]).toMatchObject({ usual_ms: percentileOf(histogram, 0.5, 100), slow_ms: percentileOf(histogram, 0.95, 100) });
    expect(answer.services[1]).toMatchObject({ name: 'beta', ssl_days_left: null, usual_ms: null, slow_ms: null });
  });

  it('a member limited to dev: no production service, incident, cause, agent name or figure', async () => {
    const answer = await read('/overview', devOnly);
    expect(answer.services.map((s) => s.name)).toEqual(['alpha']);
    expect(answer.services[0]?.env_ids).toEqual([devEnv]);
    expect(answer.services[0]?.agents).toEqual([{ id: agentId, name: null }]);
    expect(answer.open_incidents.map((i) => i.id)).toEqual([devIncident]);
    expect(answer.open_incidents[0]?.cause).toBeNull();
    expect(answer.kpis).toMatchObject({ services_total: 1, open_incidents: 1, mtta: null, ssl_expiring: 0 });
    // T-553: the certificate and the answers of dev only (50 ms), nothing of production.
    expect(answer.services[0]).toMatchObject({ ssl_days_left: 40, usual_ms: 50, slow_ms: 50 });
    expect((await call(`/overview?env=${a.envId}`, { user: devOnly })).body.error?.code).toBe('not_found');
  });

  it('`env` narrows the owner to one environment', async () => {
    const answer = await read(`/overview?env=${devEnv}`);
    expect(answer.env_id).toBe(devEnv);
    expect(answer.services.map((s) => s.name)).toEqual(['alpha']);
    expect(answer.open_incidents.map((i) => i.id)).toEqual([devIncident]);
    // Its root incident is of production, an environment not shown: the cause is not named although beta is visible to the owner.
    expect(answer.open_incidents[0]?.cause).toBeNull();
    expect(answer.kpis).toMatchObject({ mtta: null, ssl_expiring: 0, slo_target: 99.9 });
    expect(answer.services[0]).toMatchObject({ ssl_days_left: 40, usual_ms: 50, slow_ms: 50 });
    const prod = await read(`/overview?env=${a.envId}`);
    const histogram = [0, expiringInProd, 4];
    expect(prod.services.find((s) => s.id === alpha)).toMatchObject({ ssl_days_left: 9, usual_ms: percentileOf(histogram, 0.5, 100), slow_ms: percentileOf(histogram, 0.95, 100) });
  });
});

describe('T-565: the newest readable certificate within 48 hours, looked up window by window', () => {
  const HOUR = 60 * MINUTE;
  let certOwner: Person;
  let certs: Company;
  let stagingEnv: string;
  const ids = { chainAt3h: uuidv7(), chainAt2d: uuidv7(), noChain: uuidv7(), twoEnvs: uuidv7() };

  beforeAll(async () => {
    certOwner = await createPerson(db);
    certs = await createCompany(db, certOwner);
    const now = Date.now();
    const at = (ms: number): Date => new Date(now - ms);
    const chain = (daysLeft: number): NonNullable<NewResult['payload']> => ({ details: { chain: [{ subject: 'CN=example.com', valid_to: new Date(now + (daysLeft + 0.5) * DAY).toISOString() }] } });
    const handshakeFailed: NonNullable<NewResult['payload']> = { details: { error: 'handshake failed' } };
    stagingEnv = await db.tenant(certs.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Staging', key: 'staging', oncallEnabled: false }, { transaction })).id);
    const checks = Object.fromEntries(Object.keys(ids).map((name) => [name, uuidv7()])) as Record<keyof typeof ids, string>;
    await db.tenant(certs.orgId, async ({ query, orgId }) => {
      const names = Object.keys(ids) as (keyof typeof ids)[];
      await query(`INSERT INTO public.services (org_id, id, name, type) SELECT $1, unnest($2::uuid[]), unnest($3::text[]), 'http'`, [orgId, names.map((n) => ids[n]), names]);
      await query(`INSERT INTO public.service_envs (org_id, service_id, env_id, base_url) SELECT $1, unnest($2::uuid[]), $3, NULL`, [orgId, names.map((n) => ids[n]), certs.envId]);
      await query(`INSERT INTO public.service_envs (org_id, service_id, env_id, base_url) VALUES ($1, $2, $3, NULL)`, [orgId, ids.twoEnvs, stagingEnv]);
      await query(`INSERT INTO public.checks (org_id, id, service_id, kind, config, run_from, min_locations) SELECT $1, unnest($2::uuid[]), unnest($3::uuid[]), 'ssl', $4::jsonb, ARRAY['fra'], 1`, [
        orgId,
        names.map((n) => checks[n]),
        names.map((n) => ids[n]),
        JSON.stringify({ host: 'example.com', port: 443 }),
      ]);
      const result = (check: string, envId: string, time: Date, payload: NonNullable<NewResult['payload']>): NewResult => ({
        time, checkId: check, envId, location: 'fra', roundAt: null, outcome: payload === handshakeFailed ? ('fail' as const) : ('ok' as const), latencyMs: 80, status: null, error: null, payload,
      });
      await insertResults(query, orgId, [
        // A chain 3 hours old under a newer failed handshake: the windows of 2 minutes to 2 hours hold only the failure, 1 day finds it.
        result(checks.chainAt3h, certs.envId, at(3 * HOUR), chain(20)),
        result(checks.chainAt3h, certs.envId, at(MINUTE), handshakeFailed),
        // The same 2 days and an hour old: beyond the lookback, so unknown.
        result(checks.chainAt2d, certs.envId, at(2 * DAY + HOUR), chain(20)),
        result(checks.chainAt2d, certs.envId, at(MINUTE), handshakeFailed),
        // No readable chain at all in 48 hours.
        result(checks.noChain, certs.envId, at(MINUTE), handshakeFailed),
        result(checks.noChain, certs.envId, at(10 * HOUR), handshakeFailed),
        result(checks.noChain, certs.envId, at(40 * HOUR), handshakeFailed),
        // Two environments found in different windows: production in the first (2 minutes), staging in the fourth (1 day 1 hour).
        result(checks.twoEnvs, certs.envId, at(30_000), chain(30)),
        result(checks.twoEnvs, stagingEnv, at(20 * HOUR), chain(12)),
      ]);
    });
  });

  it('a newer result without a chain does not hide an older chain within 48 hours; beyond them, or without any, the days are unknown', async () => {
    const answer = await read('/overview', certOwner, certs);
    const days = Object.fromEntries(answer.services.map((s) => [s.name, s.ssl_days_left]));
    expect(days).toEqual({ chainAt2d: null, chainAt3h: 20, noChain: null, twoEnvs: 12 });
    expect(answer.kpis.ssl_expiring).toBe(1);
  });

  it('each environment is resolved in its own window: the one shown decides the days', async () => {
    const prod = await read(`/overview?env=${certs.envId}`, certOwner, certs);
    expect(prod.services.find((s) => s.id === ids.twoEnvs)?.ssl_days_left).toBe(30);
    const staging = await read(`/overview?env=${stagingEnv}`, certOwner, certs);
    expect(staging.services.map((s) => [s.name, s.ssl_days_left])).toEqual([['twoEnvs', 12]]);
    expect(staging.kpis.ssl_expiring).toBe(1);
  });
});

describe('T-553: a company with more services than one answer holds, and another company', () => {
  let bigOwner: Person;
  let big: Company;
  let first: string;
  let names: string[];

  beforeAll(async () => {
    bigOwner = await createPerson(db);
    big = await createCompany(db, bigOwner);
    // MAX_OVERVIEW_SERVICES + 1 services written as rows; the first by name has a check with slow answers.
    first = uuidv7();
    const check = uuidv7();
    names = Array.from({ length: MAX_OVERVIEW_SERVICES }, (_, i) => `svc-${String(i).padStart(5, '0')}`);
    const ids = [first, ...names.map(() => uuidv7())];
    await db.tenant(big.orgId, async ({ query, orgId }) => {
      await query(`INSERT INTO public.services (org_id, id, name, type) SELECT $1, unnest($2::uuid[]), unnest($3::text[]), 'http'`, [orgId, ids, ['aaa-first', ...names]]);
      await query(`INSERT INTO public.service_envs (org_id, service_id, env_id, base_url) SELECT $1, unnest($2::uuid[]), $3, NULL`, [orgId, ids, big.envId]);
      await query(`INSERT INTO public.checks (org_id, id, service_id, kind, config, run_from, min_locations) VALUES ($1, $2, $3, 'tcp', $4::jsonb, ARRAY['fra'], 1)`, [
        orgId,
        check,
        first,
        JSON.stringify({ host: 'db.example.com', port: 5432 }),
      ]);
      await insertResults(query, orgId, [1, 2, 3].map((i) => ({ time: new Date(Date.now() - i * MINUTE), checkId: check, envId: big.envId, location: 'fra', roundAt: null, outcome: 'ok' as const, latencyMs: 4000, status: null, error: null, payload: null })));
    });
  });

  it('the first MAX_OVERVIEW_SERVICES by name and `truncated`, with the figures of the first one, in one request', async () => {
    const answer = await read('/overview', bigOwner, big);
    expect(answer.truncated).toBe(true);
    expect(answer.services).toHaveLength(MAX_OVERVIEW_SERVICES);
    expect(answer.services[0]).toMatchObject({ id: first, name: 'aaa-first', usual_ms: 4000, slow_ms: 4000, ssl_days_left: null });
    // The last name of the company is the one left out.
    expect(answer.services.at(-1)?.name).toBe(names.at(-2));
    expect(answer.kpis.services_total).toBe(MAX_OVERVIEW_SERVICES);
  });

  it('tenant isolation: neither company sees a service, a figure or a certificate of the other', async () => {
    const mine = await read('/overview');
    expect(mine.truncated).toBe(false);
    expect(mine.services.map((s) => s.name)).toEqual(['alpha', 'beta']);
    // The 4000 ms answers of the other company do not reach the figures of alpha.
    expect(mine.services[0]?.slow_ms).toBeLessThanOrEqual(100);
    const theirs = await read('/overview', bigOwner, big);
    expect(theirs.services.some((s) => s.name === 'alpha' || s.name === 'beta')).toBe(false);
    expect(theirs.services.every((s) => s.ssl_days_left === null)).toBe(true);
    // A member of one company asking with the slug of the other gets no answer about it.
    const across = await call('/overview', { user: bigOwner });
    expect(across.status).toBe(404);
    expect(across.body['services']).toBeUndefined();
  });
});
