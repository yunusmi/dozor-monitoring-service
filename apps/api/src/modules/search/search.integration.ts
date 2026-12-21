// GET /search (X6, T-393) over HTTP against the real database of a slot: what each kind finds and in which order, one hit per
// environment, the asked environment, role and environment scope (a member limited to one environment, an archived environment, a
// scope with nothing left), isolation between companies, the incident number, case, literal text (no LIKE wildcards), the limits and
// the windows of the long lists.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { SearchResult, type SearchHit } from '@dozor/contracts/search';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as search } from './module.ts';
import { readChecks, readIncidents } from './read.ts';

const USER_HEADER = 'x-test-user';
const MINUTE = 60_000;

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
let viewer: Person;
let stagingOnly: Person;
let archivedOnly: Person;
let ownerB: Person;
let a: Company;
let b: Company;
let staging: string;
let dev: string;
let old: string;

const ids: Record<string, string> = {};

async function call(path: string, user: Person, company: Company = a): Promise<Answer> {
  const response = await fetch(`${base}/api/v1${path}`, { headers: { 'x-dozor-org': company.slug, [USER_HEADER]: user.userId } });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

async function find(query: string, user: Person = owner, company: Company = a): Promise<{ items: SearchHit[]; truncated: boolean }> {
  const answer = await call(`/search?${query}`, user, company);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return SearchResult.parse(answer.body);
}

/** `type title @env-name` per hit, the short form the expectations are written in. */
const brief = (items: readonly SearchHit[]): string[] => items.map((h) => `${h.type} ${h.title}${h.env_id === null ? '' : ` @${h.env_name ?? 'archived'}`}`);
const q = (text: string): string => `q=${encodeURIComponent(text)}`;

async function service(company: Company, name: string, envIds: readonly string[]): Promise<string> {
  return db.tenant(company.orgId, async ({ models, transaction, orgId }) => {
    const row = await models.Service.create({ orgId, name, type: 'http' }, { transaction });
    for (const envId of envIds) await models.ServiceEnv.create({ orgId, serviceId: row.id, envId, baseUrl: null, enabled: true }, { transaction });
    return row.id;
  });
}

async function check(company: Company, serviceId: string, path: string, envIds: readonly string[] | null): Promise<string> {
  return db.tenant(company.orgId, async ({ models, transaction, orgId }) =>
    (
      await models.Check.create(
        { orgId, serviceId, kind: 'http', config: { method: 'GET', path, expect: { status: 200 } }, runFrom: ['fra'], envIds: envIds === null ? null : [...envIds] },
        { transaction },
      )
    ).id,
  );
}

async function incident(company: Company, number: number, envId: string, serviceId: string | null, status: 'triggered' | 'resolved', title: string, startedAt: Date): Promise<string> {
  const id = uuidv7();
  await db.tenant(company.orgId, ({ query, orgId }) =>
    query(
      `INSERT INTO public.incidents (org_id, id, number, kind, env_id, root_service_id, severity, status, title, started_at, resolved_at, escalation_policy_snapshot)
       VALUES ($1, $2, $3, 'check', $4, $5, 'critical', $6, $7, $8, $9, '{}'::jsonb)`,
      [orgId, id, number, envId, serviceId, status, title, startedAt, status === 'resolved' ? new Date(startedAt.getTime() + MINUTE) : null],
    ),
  );
  return id;
}

async function schedule(company: Company, name: string): Promise<string> {
  const id = uuidv7();
  // 2026-12-21 is a Monday: the anchor is on the handoff day.
  await db.tenant(company.orgId, ({ query, orgId }) =>
    query("INSERT INTO public.schedules (org_id, id, name, timezone, handoff_dow, handoff_time, anchor_date) VALUES ($1, $2, $3, 'UTC', 1, '10:00', '2026-12-21'::date)", [orgId, id, name]),
  );
  return id;
}

async function environment(company: Company, name: string, key: string): Promise<string> {
  return db.tenant(company.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name, key, oncallEnabled: false }, { transaction })).id);
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  viewer = await createPerson(db);
  stagingOnly = await createPerson(db);
  archivedOnly = await createPerson(db);
  ownerB = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, ownerB);
  staging = await environment(a, 'Staging', 'staging');
  dev = await environment(a, 'Dev', 'dev');
  old = await environment(a, 'Old', 'old');
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, stagingOnly, 'viewer', [staging]);
  await addMember(db, a, archivedOnly, 'engineer', [old]);

  ids['gateway'] = await service(a, 'gateway', [a.envId, staging]);
  ids['gate-keeper'] = await service(a, 'gate-keeper', [dev]);
  ids['api-gateway'] = await service(a, 'api-gateway', [old]);
  ids['gateless'] = await service(a, 'gateless', []);
  ids['B gateway'] = await service(b, 'gateway', [b.envId]);

  ids['check health'] = await check(a, ids['gateway'], '/push-api/health', null);
  ids['check gate-status'] = await check(a, ids['gate-keeper'], '/gate-status', null);
  ids['check gate-only-stg'] = await check(a, ids['gateway'], '/gate-only-stg', [staging]);
  ids['B check'] = await check(b, ids['B gateway'], '/gate-b', null);

  const now = Date.now();
  ids['INC-1'] = await incident(a, 1, a.envId, ids['gateway'], 'triggered', 'gateway: /push-api/health → 503', new Date(now - 40 * MINUTE));
  ids['INC-2'] = await incident(a, 2, staging, ids['gateway'], 'resolved', 'gateway slow', new Date(now - 10 * MINUTE));
  ids['INC-3'] = await incident(a, 3, dev, ids['gate-keeper'], 'triggered', 'gate-keeper down', new Date(now - 30 * MINUTE));
  ids['INC-4'] = await incident(a, 4, old, ids['api-gateway'], 'triggered', 'old gateway', new Date(now - 20 * MINUTE));
  ids['B INC-1'] = await incident(b, 1, b.envId, ids['B gateway'], 'triggered', 'gateway of B', new Date(now - 5 * MINUTE));

  ids['schedule'] = await schedule(a, 'Gateway on-call');
  ids['schedule ru'] = await schedule(a, 'Основное дежурство');
  ids['B schedule'] = await schedule(b, 'Gateway B');

  // Archived after everything was put in it (Q-65): it grants nothing and is in no list.
  await db.tenant(a.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt: new Date() }, { where: { id: old }, transaction }));

  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [search, { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app?.close();
  await db.close();
});

describe('a member of every environment', () => {
  it('finds every kind, grouped, best first, one service or check hit per environment; nothing of another company', async () => {
    const answer = await find(q('gate'));
    expect(brief(answer.items)).toEqual([
      // a name that starts with the text first, then by name; api-gateway lies only in an archived environment: no environment
      'service gate-keeper @Dev',
      'service gateless',
      'service gateway @Production',
      'service gateway @Staging',
      'service api-gateway',
      // open first, then the newest; an incident of an archived environment is found as GET /incidents lists it, without its name
      'incident old gateway @archived',
      'incident gate-keeper down @Dev',
      'incident gateway: /push-api/health → 503 @Production',
      'incident gateway slow @Staging',
      'check GET /gate-only-stg @Staging',
      'check GET /gate-status @Dev',
      'schedule Gateway on-call',
    ]);
    expect(answer.truncated).toBe(false);
    const found = new Set(answer.items.map((h) => h.id));
    for (const key of ['B gateway', 'B check', 'B INC-1', 'B schedule']) expect(found.has(ids[key] ?? ''), key).toBe(false);
  });

  it('a hit carries what opens and labels it: the service of a check, the number and status of an incident', async () => {
    const { items } = await find(q('gate-status'));
    expect(items).toEqual([
      { type: 'check', id: ids['check gate-status'], title: 'GET /gate-status', env_id: dev, env_name: 'Dev', service_id: ids['gate-keeper'], service_name: 'gate-keeper', number: null, status: null },
    ]);
    const incident = (await find(q('slow'))).items;
    expect(incident).toEqual([{ type: 'incident', id: ids['INC-2'], title: 'gateway slow', env_id: staging, env_name: 'Staging', service_id: null, service_name: null, number: 2, status: 'resolved' }]);
  });

  it('a viewer of every environment finds the same as the owner', async () => {
    expect(brief((await find(q('gate'), viewer)).items)).toEqual(brief((await find(q('gate'))).items));
  });

  it('the asked environment narrows services, checks and incidents, never schedules', async () => {
    expect(brief((await find(`${q('gate')}&env=${dev}`)).items)).toEqual(['service gate-keeper @Dev', 'incident gate-keeper down @Dev', 'check GET /gate-status @Dev', 'schedule Gateway on-call']);
    expect(brief((await find(`${q('gate')}&env=${staging.toUpperCase()}`)).items)).toEqual([
      'service gateway @Staging',
      'incident gateway slow @Staging',
      'check GET /gate-only-stg @Staging',
      'schedule Gateway on-call',
    ]);
  });

  it('an archived, unknown or foreign environment finds only schedules', async () => {
    for (const env of [old, randomUUID(), b.envId]) {
      expect(brief((await find(`${q('gate')}&env=${env}`)).items), env).toEqual(['schedule Gateway on-call']);
    }
  });
});

describe('a member limited to one environment (Q-51)', () => {
  it('finds only what lies in it, and every schedule of the company', async () => {
    const answer = await find(q('gate'), stagingOnly);
    expect(brief(answer.items)).toEqual(['service gateway @Staging', 'incident gateway slow @Staging', 'check GET /gate-only-stg @Staging', 'schedule Gateway on-call']);
  });

  it('an incident number outside the scope is not found; one inside is', async () => {
    expect(brief((await find(q('INC-3'), stagingOnly)).items)).toEqual([]);
    expect(brief((await find(q('#2'), stagingOnly)).items)).toEqual(['incident gateway slow @Staging']);
  });

  it('asking for an environment outside the scope finds only schedules', async () => {
    expect(brief((await find(`${q('gate')}&env=${a.envId}`, stagingOnly)).items)).toEqual(['schedule Gateway on-call']);
    expect(brief((await find(`${q('gate')}&env=${dev}`, stagingOnly)).items)).toEqual(['schedule Gateway on-call']);
  });

  it('a member whose only environment is archived is refused, like every list', async () => {
    const answer = await call(`/search?${q('gate')}`, archivedOnly);
    expect(answer.status).toBe(403);
    expect(answer.body.error?.code).toBe('env_scope_denied');
  });
});

describe('another company', () => {
  it('its owner finds only its own objects', async () => {
    const answer = await find(q('gate'), ownerB, b);
    expect(answer.items.map((h) => h.id).sort()).toEqual([ids['B gateway'], ids['B INC-1'], ids['B check'], ids['B schedule']].sort());
    expect(brief(answer.items)).toEqual(['service gateway @Production', 'incident gateway of B @Production', 'check GET /gate-b @Production', 'schedule Gateway B']);
  });

  it('a person who is not its member is refused, whatever they search', async () => {
    const answer = await call(`/search?${q('gate')}`, owner, b);
    expect(answer.status).toBeGreaterThanOrEqual(403);
    expect(answer.status).toBeLessThan(405);
    expect(JSON.stringify(answer.body)).not.toContain('gateway');
  });

  it('an anonymous caller is refused', async () => {
    const response = await fetch(`${base}/api/v1/search?${q('gate')}`, { headers: { 'x-dozor-org': a.slug } });
    expect(response.status).toBe(401);
  });
});

describe('the text', () => {
  it('the incident number comes first, by any of its spellings; older ones are found by it too', async () => {
    for (const text of ['3', '#3', 'INC-3', 'inc 3']) {
      expect(brief((await find(q(text))).items)[0], text).toBe('incident gate-keeper down @Dev');
    }
  });

  it('is matched without regard to case, also in Cyrillic, and trimmed', async () => {
    expect(brief((await find(q('  GATEWAY ON'))).items)).toEqual(['schedule Gateway on-call']);
    expect(brief((await find(q('ДЕЖУРСТВО'))).items)).toEqual(['schedule Основное дежурство']);
  });

  it('is literal: LIKE wildcards and a backslash match nothing', async () => {
    for (const text of ['%', '_', 'gate%', 'g_te', '\\']) expect((await find(q(text))).items, text).toEqual([]);
  });

  it('a blank, too long or broken text, a bad limit or an unknown key is a validation error', async () => {
    for (const query of [q('   '), q('a'.repeat(101)), 'q=a%00b', `${q('a')}&limit=0`, `${q('a')}&limit=51`, `${q('a')}&env=dev`, `${q('a')}&kind=service`, '']) {
      const answer = await call(`/search?${query}`, owner);
      expect(answer.status, query).toBe(400);
      expect(answer.body.error?.code, query).toBe('validation_failed');
    }
  });
});

describe('limits and windows', () => {
  it('a short answer keeps every kind that has hits, and says it was cut', async () => {
    const answer = await find(`${q('gate')}&limit=4`);
    expect(answer.items.map((h) => h.type)).toEqual(['service', 'incident', 'check', 'schedule']);
    expect(answer.truncated).toBe(true);
    const two = await find(`${q('gate')}&limit=2`);
    expect(brief(two.items)).toEqual(['service gate-keeper @Dev', 'incident old gateway @archived']);
    expect(two.truncated).toBe(true);
  });

  it('incidents are searched by title within the newest of the company only, and the answer says so', async () => {
    // 5 incidents in A, newest first: B is another company. INC-2 (-10 min), INC-4 (-20), INC-3 (-30), INC-1 (-40).
    const read = (scan: number) => db.tenant(a.orgId, (tenant) => readIncidents(tenant, 'gate', 10, null, null, scan));
    const narrow = await read(2);
    expect(narrow.rows.map((i) => i.number).sort()).toEqual([2, 4]);
    expect(narrow.windowFull).toBe(true);
    // exactly as many as the window: everything searched, nothing outside it
    const exact = await read(4);
    expect(exact.rows.map((i) => i.number).sort()).toEqual([1, 2, 3, 4]);
    expect(exact.windowFull).toBe(false);
    expect((await read(3)).windowFull).toBe(true);
  });

  it('checks are matched within the newest of the company only', async () => {
    const newest = await db.tenant(a.orgId, (tenant) => readChecks(tenant, 2));
    expect(newest.rows.map((c) => c.id)).toEqual([ids['check gate-only-stg'], ids['check gate-status']]);
    expect(newest.windowFull).toBe(true);
    const all = await db.tenant(a.orgId, (tenant) => readChecks(tenant, 3));
    expect(all.rows).toHaveLength(3);
    expect(all.windowFull).toBe(false);
  });
});
