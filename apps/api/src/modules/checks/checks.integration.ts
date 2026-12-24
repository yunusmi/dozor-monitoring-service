// The checks module over HTTP against the real database of a slot (the shared test/vitest.integration.config.ts collects it). The
// network of POST /checks/test is a fake (a DNS of the test, a dialer that records): nothing leaves the machine.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { type Dialer, type DnsQuery, systemClock } from '@dozor/checkers/cloud';
import { parseKeyring } from '@dozor/crypto/keyring';
import { verifyToken } from '@dozor/crypto/tokens';
import { insertResults, type NewResult } from '@dozor/database/models/ops';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { ProbeSlots } from '../../app/probe-steps.ts';
import { apiModule as secrets } from '../secrets/module.ts';
import { apiModule as services } from '../services/module.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { apiModule as ws } from '../ws/module.ts';
import { TEST_RUN_RETRY_S, TestRuns } from './gate.ts';
import { checksModule } from './module.ts';
import { cloudPolicy, TEST_PROBE_CAPS } from './probe.ts';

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
  readonly retryAfter: string | null;
  readonly cacheControl: string | null;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string } };
}

const DNS: Record<string, readonly string[]> = { 'inside.example.com': ['10.1.2.3'], 'meta.example.com': ['169.254.169.254'] };
const dialled: string[] = [];
const dialer: Dialer = {
  dial: ({ address }) => {
    dialled.push(address);
    return Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
  },
};
/** Hooks by name, run when the probe asks for that name (T-202: the test looks at the database while the probe runs). */
const dnsHooks = new Map<string, () => Promise<void>>();
const dns = {
  query: async (q: DnsQuery): Promise<readonly string[]> => {
    await dnsHooks.get(q.name)?.();
    const answer = q.type === 'A' ? DNS[q.name] : undefined;
    return answer === undefined ? Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })) : Promise.resolve(answer);
  },
};

/** The gate of test runs of the app: a test holds slots of it to see the refusals. */
const runs = new TestRuns();
/** The probe caps of the app (T-202): a test holds slots of them to see the refusals. */
const probes = new ProbeSlots();
let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;
let devOnly: Person;
let viewer: Person;
let a: Company;
let devEnv: string;
/** Moves the clock of the app forward (T-481: a token past its expiry). */
let skewMs = 0;

async function call(path: string, options: { method?: string; body?: unknown; user?: Person; token?: string; org?: Company } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> =
    options.token === undefined ? { 'x-dozor-org': (options.org ?? a).slug, [USER_HEADER]: (options.user ?? owner).userId } : { authorization: `Bearer ${options.token}` };
  if (method === 'POST' || method === 'PATCH' || method === 'PUT') headers['idempotency-key'] = randomUUID();
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, retryAfter: response.headers.get('retry-after'), cacheControl: response.headers.get('cache-control'), body:text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

async function newService(name: string, envs: { env_id: string; base_url: string | null; enabled: boolean }[]): Promise<string> {
  const answer = await call('/services', { method: 'POST', body: { name, type: 'http', envs } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body['id'] as string;
}

async function confirm(company: Company, domain: string): Promise<void> {
  await db.tenant(company.orgId, ({ models, transaction, orgId }) =>
    models.DomainVerification.create({ orgId, domain, method: 'dns', challenge: 'c'.repeat(43), verifiedAt: new Date() }, { transaction }),
  );
}

const http = (extra: Record<string, unknown> = {}) => ({ kind: 'http', config: { method: 'GET', path: '/health', expect: { status: 200 } }, run_from: ['fra'], min_locations: 1, ...extra });
const listOf = async (serviceId: string, user: Person = owner) => (await call(`/services/${serviceId}/checks`, { user })).body as unknown as { id: string; kind: string; env_ids: string[] | null; config: Record<string, unknown> }[];

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  devOnly = await createPerson(db);
  viewer = await createPerson(db);
  a = await createCompany(db, owner);
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction })).id);
  // example.com is confirmed (by a DNS record: its subdomains too), so the checks below are not under the limits of unconfirmed domains.
  await confirm(a, 'example.com');
  await addMember(db, a, devOnly, 'engineer', [devEnv]);
  await addMember(db, a, viewer, 'viewer');
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => new Date(Date.now() + skewMs),
    probes,
    modules: [
      services,
      secrets,
      tokens,
      ws,
      { name: 'checks', module: checksModule({ dns, dialer, clock: systemClock, policy: cloudPolicy(), families: [4] }, runs) },
      { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] },
    ],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app?.close();
  await db.close();
});

describe('CRUD and SSL per https host', () => {
  it('an HTTP check brings one SSL check per https host; a second check of the same host adds none; audited', async () => {
    const svc = await newService('shop', [
      { env_id: a.envId, base_url: 'https://shop.example.com', enabled: true },
      { env_id: devEnv, base_url: 'https://dev.shop.example.com', enabled: true },
    ]);
    const created = await call(`/services/${svc}/checks`, { method: 'POST', body: http() });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ kind: 'http', service_id: svc, env_ids: null, interval_s: 30, timeout_ms: 5000 });
    const ssl = (await listOf(svc)).filter((c) => c.kind === 'ssl');
    expect(ssl.map((c) => ({ host: c.config['host'], env_ids: c.env_ids })).sort((x, y) => String(x.host).localeCompare(String(y.host)))).toEqual([
      { host: 'dev.shop.example.com', env_ids: [devEnv] },
      { host: 'shop.example.com', env_ids: [a.envId] },
    ]);
    expect((await call(`/services/${svc}/checks`, { method: 'POST', body: http({ config: { method: 'GET', path: '/ready', expect: { status: 200 } } }) })).status).toBe(201);
    expect((await listOf(svc)).filter((c) => c.kind === 'ssl')).toHaveLength(2);
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { objectType: 'check' }, attributes: ['action'], transaction }));
    expect(audit.map((row) => row.action).filter((x) => x === 'checks.sslAuto')).toHaveLength(2);
    expect(audit.map((row) => row.action).filter((x) => x === 'checks.create')).toHaveLength(2);
  });

  it('get, patch (kind fixed, timeout within the interval), delete', async () => {
    const svc = await newService('crud', [{ env_id: a.envId, base_url: 'https://crud.example.com', enabled: true }]);
    const id = (await call(`/services/${svc}/checks`, { method: 'POST', body: { ...http(), run_from: ['fra', 'hel'], min_locations: 2 } })).body['id'] as string;
    expect((await call(`/checks/${id}`)).body).toMatchObject({ id, kind: 'http' });
    expect((await call(`/checks/${id}`, { method: 'PATCH', body: { kind: 'http', interval_s: 60, timeout_ms: 60_000 } })).body).toMatchObject({ interval_s: 60, timeout_ms: 60_000 });
    expect((await call(`/checks/${id}`, { method: 'PATCH', body: { kind: 'http', timeout_ms: 60_001 } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.timeout_ms' });
    expect((await call(`/checks/${id}`, { method: 'PATCH', body: { kind: 'tcp' } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.kind' });
    expect((await call(`/checks/${id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await call(`/checks/${id}`)).status).toBe(404);
  });

  it('cloud addresses: an IP address in any spelling is refused, a name is stored normalised', async () => {
    const svc = await newService('tcp-svc', [{ env_id: a.envId, base_url: null, enabled: true }]);
    for (const host of ['127.0.0.1', '0177.0.0.1', '2130706433', '::ffff:127.0.0.1']) {
      const answer = await call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'tcp', config: { host, port: 22 }, run_from: ['fra'], min_locations: 1 } });
      expect(answer.body.error, host).toMatchObject({ code: 'validation_failed', field: 'body.config.host' });
    }
    const ok = await call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'tcp', config: { host: 'Mail.Example.COM.', port: 25 }, run_from: ['fra'], min_locations: 1 } });
    expect(ok.body).toMatchObject({ config: { host: 'mail.example.com', port: 25 } });
  });

  it('heartbeat (T-209): no creation, read, list or change carries the token, whoever asks; it is not in the stored config', async () => {
    const svc = await newService('cron', [{ env_id: a.envId, base_url: null, enabled: true }]);
    const created = await call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'heartbeat', config: { cron: '0 2 * * *', tz: 'Europe/Berlin' } } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body['id'] as string;
    expect(created.body['config']).toEqual({ cron: '0 2 * * *', tz: 'Europe/Berlin', grace_min: 15 });
    const changed = await call(`/checks/${id}`, { method: 'PATCH', body: { kind: 'heartbeat', config: { cron: '0 3 * * *', tz: 'UTC', grace_min: 5 } } });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body['config']).toEqual({ cron: '0 3 * * *', tz: 'UTC', grace_min: 5 });
    for (const user of [owner, viewer]) {
      expect((await call(`/checks/${id}`, { user })).body['config']).not.toHaveProperty('token');
      expect((await listOf(svc, user))[0]?.config).not.toHaveProperty('token');
    }
    const stored = await db.tenant(a.orgId, ({ models, transaction }) => models.Check.findOne({ where: { id }, transaction }));
    expect(stored?.config).not.toHaveProperty('token');
    // the token exists (the reveal shows it): none of the answers above contains it
    const revealed = (await call(`/checks/${id}/heartbeat-url`)).body['token'] as string;
    expect(revealed).toMatch(/^dz_hb_/);
    for (const answer of [created, changed]) expect(JSON.stringify(answer.body)).not.toContain(revealed);
    expect((await call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'heartbeat', config: { cron: '0 0 31 2 *', tz: 'UTC' } } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.config.cron' });
  });

  it('heartbeat: an API token never sees the token, not even of a heartbeat it creates', async () => {
    const svc = await newService('cron-token', [{ env_id: a.envId, base_url: null, enabled: true }]);
    const id = (await call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'heartbeat', config: { cron: '0 3 * * *', tz: 'UTC' } } })).body['id'] as string;
    const made = await call(`/orgs/${a.orgId}/api-tokens`, { method: 'POST', body: { name: 'TF checks', scopes: ['checks:write'], env_scope: null, expires_at: null } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const token = made.body['token'] as string;
    const read = await call(`/checks/${id}`, { token });
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body['config']).not.toHaveProperty('token');
    const own = await call(`/services/${svc}/checks`, { method: 'POST', token, body: { kind: 'heartbeat', config: { cron: '0 4 * * *', tz: 'UTC' } } });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    expect(own.body['config']).not.toHaveProperty('token');
  });
});

describe('GET /checks/{id}/heartbeat-url (T-209)', () => {
  const reveals = (id: string) =>
    db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { action: 'checks.heartbeatUrl', objectId: id }, order: [['at', 'ASC'], ['id', 'ASC']], transaction }));
  const heartbeat = async (svc: string, envIds: string[] | null = null): Promise<string> => {
    const created = await call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'heartbeat', config: { cron: '0 2 * * *', tz: 'UTC' }, env_ids: envIds } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body['id'] as string;
  };

  it('engineer and up get the issued token and its ping path, never cached; every reveal is audited without the token', async () => {
    const svc = await newService('reveal', [{ env_id: a.envId, base_url: null, enabled: true }]);
    const id = await heartbeat(svc);
    const engineer = await createPerson(db);
    await addMember(db, a, engineer, 'engineer');
    const first = await call(`/checks/${id}/heartbeat-url`);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.cacheControl).toBe('no-store');
    const token = first.body['token'] as string;
    expect(first.body).toEqual({ token, path: `/api/v1/heartbeat/${token}` });
    // the very token whose hash the heartbeat receiver looks up
    const stored = await db.tenant(a.orgId, ({ models, transaction }) => models.Check.findOne({ where: { id }, transaction }));
    expect(verifyToken(token, 'heartbeat', stored?.heartbeatTokenHash)).toBe(true);
    const second = await call(`/checks/${id}/heartbeat-url`, { user: engineer });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body['token']).toBe(token);
    const rows = await reveals(id);
    expect(rows.map((row) => [row.actorType, row.actorId, row.objectType])).toEqual([
      ['user', owner.userId, 'check'],
      ['user', engineer.userId, 'check'],
    ]);
    expect(rows[0]?.diff).toEqual({ after: { kind: 'heartbeat', service_id: svc } });
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ transaction }));
    expect(JSON.stringify(audit.map((row) => row.diff))).not.toContain(token);
    expect(JSON.stringify(audit.map((row) => row.diff))).not.toContain(token.slice(6, 30));
  });

  it('a viewer, an API token, another company, a check that is not a heartbeat and an unknown id are refused; nothing is audited', async () => {
    const svc = await newService('reveal-refused', [{ env_id: a.envId, base_url: 'https://reveal.example.com', enabled: true }]);
    const id = await heartbeat(svc);
    const httpCheck = (await call(`/services/${svc}/checks`, { method: 'POST', body: http() })).body['id'] as string;
    const made = await call(`/orgs/${a.orgId}/api-tokens`, { method: 'POST', body: { name: 'TF reveal', scopes: ['checks:write'], env_scope: null, expires_at: null } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const other = await createPerson(db);
    const company = await createCompany(db, other);
    const before = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { action: 'checks.heartbeatUrl' }, transaction }));

    const viewerAnswer = await call(`/checks/${id}/heartbeat-url`, { user: viewer });
    expect([viewerAnswer.status, viewerAnswer.body.error?.code]).toEqual([403, 'forbidden']);
    const tokenAnswer = await call(`/checks/${id}/heartbeat-url`, { token: made.body['token'] as string });
    expect(tokenAnswer.status, JSON.stringify(tokenAnswer.body)).toBe(401);
    expect(JSON.stringify(tokenAnswer.body)).not.toMatch(/dz_hb_/);
    // the owner of another company asks for a check of this one in their own company: as if it did not exist
    expect((await call(`/checks/${id}/heartbeat-url`, { user: other, org: company })).status).toBe(404);
    expect((await call(`/checks/${httpCheck}/heartbeat-url`)).body.error?.code).toBe('not_found');
    expect((await call(`/checks/${randomUUID()}/heartbeat-url`)).status).toBe(404);
    expect((await call('/checks/not-a-uuid/heartbeat-url')).status).toBe(400);

    const after = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { action: 'checks.heartbeatUrl' }, transaction }));
    expect(after).toBe(before);
    expect(await db.tenant(company.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { action: 'checks.heartbeatUrl' }, transaction }))).toBe(0);
  });

  it('a member limited to some environments gets the URL only of a check whose every environment it covers (the run-now rule)', async () => {
    const svc = await newService('reveal-envs', [
      { env_id: a.envId, base_url: null, enabled: true },
      { env_id: devEnv, base_url: null, enabled: true },
    ]);
    const devOnlyCheck = await heartbeat(svc, [devEnv]);
    const everywhere = await heartbeat(svc);
    const prodOnly = await heartbeat(svc, [a.envId]);
    const covered = await call(`/checks/${devOnlyCheck}/heartbeat-url`, { user: devOnly });
    expect(covered.status, JSON.stringify(covered.body)).toBe(200);
    expect(covered.body['token']).toMatch(/^dz_hb_/);
    expect((await reveals(devOnlyCheck)).map((row) => row.actorId)).toEqual([devOnly.userId]);
    // it sees the check (dev), but the URL would mark the job alive in production too
    expect((await call(`/checks/${everywhere}`, { user: devOnly })).status).toBe(200);
    const partial = await call(`/checks/${everywhere}/heartbeat-url`, { user: devOnly });
    expect([partial.status, partial.body.error?.code]).toEqual([403, 'env_scope_denied']);
    expect((await call(`/checks/${prodOnly}/heartbeat-url`, { user: devOnly })).status).toBe(404);
    expect(await reveals(everywhere)).toEqual([]);
    expect(await reveals(prodOnly)).toEqual([]);
  });
});

// T-481 (Q-58): a checks:write token reads checks, and on the checks routes their service, through core tokenObjectView over the token
// and the CURRENT membership of its creator read again in the transaction of the request.
describe('API token reads of checks (T-481)', () => {
  const DAY_MS = 86_400_000;
  const issue = async (scopes: string[], envScope: string[] | null, by: Person = owner, expiresAt: string | null = null): Promise<string> => {
    const made = await call(`/orgs/${a.orgId}/api-tokens`, { method: 'POST', user: by, body: { name: `t481-${randomUUID().slice(0, 6)}`, scopes, env_scope: envScope, expires_at: expiresAt } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body['token'] as string;
  };
  const setCreator = (person: Person, values: { role?: 'admin' | 'engineer' | 'viewer'; scopeKind?: 'all' | 'list'; envScope?: string[] }) =>
    db.tenant(a.orgId, ({ models, transaction }) => models.Membership.update(values, { where: { userId: person.userId }, transaction }));
  const ids = (answer: Answer): string[] => (answer.body as unknown as { id: string }[]).map((c) => c.id);
  /** A service in production and dev with a check in each and one with both as its own list (shown narrowed to what the caller sees). */
  const fixture = async (name: string): Promise<{ svc: string; prodCheck: string; devCheck: string; bothCheck: string }> => {
    const svc = await newService(name, [
      { env_id: a.envId, base_url: null, enabled: true },
      { env_id: devEnv, base_url: null, enabled: true },
    ]);
    const make = async (envIds: string[] | null, cron: string): Promise<string> => {
      const created = await call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'heartbeat', config: { cron, tz: 'UTC' }, env_ids: envIds } });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      return created.body['id'] as string;
    };
    return { svc, prodCheck: await make([a.envId], '0 1 * * *'), devCheck: await make([devEnv], '0 2 * * *'), bothCheck: await make([a.envId, devEnv], '0 3 * * *') };
  };

  it('an unrestricted token of a creator limited to dev reads only dev: list, one check, and the service of its checks', async () => {
    const admin = await createPerson(db);
    await addMember(db, a, admin, 'admin');
    const { svc, prodCheck, devCheck, bothCheck } = await fixture('t481-limited');
    const token = await issue(['checks:write'], null, admin);
    // Before the creator is limited: every check, every environment.
    expect(ids(await call(`/services/${svc}/checks`, { token })).sort()).toEqual([prodCheck, devCheck, bothCheck].sort());
    await setCreator(admin, { role: 'engineer', scopeKind: 'list', envScope: [devEnv] });
    const listed = await call(`/services/${svc}/checks`, { token });
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(ids(listed).sort()).toEqual([devCheck, bothCheck].sort());
    expect((listed.body as unknown as { id: string; env_ids: string[] | null }[]).find((c) => c.id === bothCheck)?.env_ids).toEqual([devEnv]);
    expect((await call(`/checks/${prodCheck}`, { token })).body.error?.code).toBe('not_found');
    const both = await call(`/checks/${bothCheck}`, { token });
    expect(both.status, JSON.stringify(both.body)).toBe(200);
    expect(both.body['env_ids']).toEqual([devEnv]);
    // A change sees by the same rule: the production check is not there, the dev one is changed and answered in dev.
    expect((await call(`/checks/${prodCheck}`, { method: 'PATCH', token, body: { kind: 'heartbeat', severity: 'warning' } })).body.error?.code).toBe('not_found');
    const patched = await call(`/checks/${devCheck}`, { method: 'PATCH', token, body: { kind: 'heartbeat', severity: 'warning' } });
    expect(patched.body, JSON.stringify(patched.body)).toMatchObject({ id: devCheck, severity: 'warning', env_ids: [devEnv] });
    // A service only in production is not seen through the checks routes either.
    const prodSvc = await newService('t481-limited-prod', [{ env_id: a.envId, base_url: null, enabled: true }]);
    expect((await call(`/services/${prodSvc}/checks`, { token })).body.error?.code).toBe('not_found');
    expect((await call(`/services/${prodSvc}/checks`, { method: 'POST', token, body: { kind: 'heartbeat', config: { cron: '0 5 * * *', tz: 'UTC' } } })).body.error?.code).toBe('not_found');
  });

  it('a token limited to dev of an unlimited creator reads dev only', async () => {
    const { svc, prodCheck, devCheck, bothCheck } = await fixture('t481-token-dev');
    const token = await issue(['checks:write'], [devEnv]);
    expect(ids(await call(`/services/${svc}/checks`, { token })).sort()).toEqual([devCheck, bothCheck].sort());
    expect((await call(`/checks/${prodCheck}`, { token })).status).toBe(404);
    expect((await call(`/checks/${bothCheck}`, { token })).body['env_ids']).toEqual([devEnv]);
  });

  it('an expired token is refused on every checks route', async () => {
    const { svc, devCheck } = await fixture('t481-expired');
    const token = await issue(['checks:write'], null, owner, new Date(Date.now() + DAY_MS).toISOString());
    expect((await call(`/checks/${devCheck}`, { token })).status).toBe(200);
    try {
      skewMs = 2 * DAY_MS;
      for (const path of [`/checks/${devCheck}`, `/services/${svc}/checks`]) {
        const refused = await call(path, { token });
        expect([path, refused.status, refused.body.error?.code]).toEqual([path, 401, 'token_expired']);
      }
    } finally {
      skewMs = 0;
    }
  });

  it('a token whose creator lost the role, the environment or the membership reads nothing; it reads again when the creator has them back', async () => {
    const admin = await createPerson(db);
    await addMember(db, a, admin, 'admin');
    const { svc, devCheck } = await fixture('t481-creator');
    const token = await issue(['checks:write'], [devEnv], admin);
    expect((await call(`/checks/${devCheck}`, { token })).status).toBe(200);
    // The role: a viewer may not hold checks:write.
    await setCreator(admin, { role: 'viewer' });
    for (const path of [`/checks/${devCheck}`, `/services/${svc}/checks`]) {
      const demoted = await call(path, { token });
      expect([path, demoted.status, demoted.body.error?.code]).toEqual([path, 403, 'insufficient_scope']);
    }
    // The environment: the creator is limited to production, the token to dev: together nothing.
    await setCreator(admin, { role: 'engineer', scopeKind: 'list', envScope: [a.envId] });
    const narrowed = await call(`/checks/${devCheck}`, { token });
    expect([narrowed.status, narrowed.body.error?.code]).toEqual([403, 'env_scope_denied']);
    // A change route asks no list scope: the check itself is not seen (tokenObjectView), a 404 as if it did not exist.
    expect((await call(`/checks/${devCheck}`, { method: 'PATCH', token, body: { kind: 'heartbeat', severity: 'warning' } })).body.error?.code).toBe('not_found');
    expect((await call(`/checks/${devCheck}`, { method: 'DELETE', token })).body.error?.code).toBe('not_found');
    await setCreator(admin, { envScope: [a.envId, devEnv] });
    expect((await call(`/checks/${devCheck}`, { token })).body['env_ids']).toEqual([devEnv]);
    // The membership: the creator left.
    await db.tenant(a.orgId, ({ models, transaction }) => models.Membership.destroy({ where: { userId: admin.userId }, transaction }));
    const left = await call(`/checks/${devCheck}`, { token });
    expect([left.status, left.body.error?.code]).toEqual([403, 'insufficient_scope']);
  });

  it('a checks:write token gets 403 insufficient_scope on the services routes; a services:write-only token on the checks routes', async () => {
    const { svc, devCheck } = await fixture('t481-scopes');
    const checksToken = await issue(['checks:write'], null);
    for (const [method, path, body] of [
      ['GET', `/services/${svc}`, undefined],
      ['GET', '/services?limit=10', undefined],
      ['PATCH', `/services/${svc}`, { owner_team: 'x' }],
      ['DELETE', `/services/${svc}`, undefined],
    ] as const) {
      const refused = await call(path, { method, token: checksToken, body });
      expect([method, path, refused.status, refused.body.error?.code]).toEqual([method, path, 403, 'insufficient_scope']);
    }
    const servicesToken = await issue(['services:write'], null);
    for (const [method, path, body] of [
      ['GET', `/checks/${devCheck}`, undefined],
      ['GET', `/services/${svc}/checks`, undefined],
      ['PATCH', `/checks/${devCheck}`, { kind: 'heartbeat', severity: 'warning' }],
      ['POST', `/services/${svc}/checks`, { kind: 'heartbeat', config: { cron: '0 6 * * *', tz: 'UTC' } }],
    ] as const) {
      const refused = await call(path, { method, token: servicesToken, body });
      expect([method, path, refused.status, refused.body.error?.code]).toEqual([method, path, 403, 'insufficient_scope']);
    }
    // Both scopes: each set of routes, by its own scope.
    const both = await issue(['checks:write', 'services:write'], [devEnv]);
    expect((await call(`/services/${svc}`, { token: both })).status).toBe(200);
    expect((await call(`/checks/${devCheck}`, { token: both })).status).toBe(200);
  });
});

describe('limited members (Q-51)', () => {
  it('a dev-only member sees only checks with dev, only dev of their lists, and changes only what lies in dev', async () => {
    const svc = await newService('both', [
      { env_id: a.envId, base_url: 'https://both.example.com', enabled: true },
      { env_id: devEnv, base_url: 'https://dev.both.example.com', enabled: true },
    ]);
    const prodOnly = (await call(`/services/${svc}/checks`, { method: 'POST', body: http({ env_ids: [a.envId] }) })).body['id'] as string;
    const both = (await call(`/services/${svc}/checks`, { method: 'POST', body: http({ env_ids: [a.envId, devEnv], config: { method: 'GET', path: '/x', expect: { status: 200 } } }) })).body['id'] as string;
    const seen = await listOf(svc, devOnly);
    expect(seen.some((c) => c.id === prodOnly)).toBe(false);
    expect(seen.find((c) => c.id === both)?.env_ids).toEqual([devEnv]);
    expect((await call(`/checks/${prodOnly}`, { user: devOnly })).status).toBe(404);
    expect((await call(`/checks/${both}`, { method: 'PATCH', user: devOnly, body: { kind: 'http', interval_s: 120, timeout_ms: 5000 } })).body.error?.code).toBe('env_scope_denied');
    expect((await call(`/checks/${both}`, { method: 'DELETE', user: devOnly })).body.error?.code).toBe('env_scope_denied');
    expect((await call(`/services/${svc}/checks`, { method: 'POST', user: devOnly, body: http({ env_ids: [a.envId] }) })).body.error?.code).toBe('env_scope_denied');
    const own = await call(`/services/${svc}/checks`, { method: 'POST', user: devOnly, body: http({ env_ids: [devEnv], config: { method: 'GET', path: '/dev', expect: { status: 200 } } }) });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    expect((await call(`/services/${svc}/checks?env=${a.envId}`, { user: devOnly })).body).toEqual([]);
  });

  it('T-238: a member whose environments are all archived is refused, reading (pipeline) and writing (handler); a restore gives it back', async () => {
    const svc = await newService('archived-scope', [
      { env_id: a.envId, base_url: 'https://arch.example.com', enabled: true },
      { env_id: devEnv, base_url: 'https://dev.arch.example.com', enabled: true },
    ]);
    const devCheck = (await call(`/services/${svc}/checks`, { method: 'POST', body: http({ env_ids: [devEnv] }) })).body['id'] as string;
    const archive = (archivedAt: Date | null) => db.tenant(a.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt }, { where: { id: devEnv }, transaction }));
    const stored = (await listOf(svc)).map((c) => c.id);
    await archive(new Date());
    try {
      // viewing routes (a list and a page): the pipeline refuses, never every environment
      expect((await call(`/services/${svc}/checks`, { user: devOnly })).body.error?.code).toBe('env_scope_denied');
      expect((await call(`/checks/${devCheck}`, { user: devOnly })).body.error?.code).toBe('env_scope_denied');
      // a change and a creation: the handler, with the live environments, finds nothing the member may touch
      expect((await call(`/checks/${devCheck}`, { method: 'PATCH', user: devOnly, body: { kind: 'http', interval_s: 120, timeout_ms: 5000 } })).body.error?.code).toBe('not_found');
      const created = await call(`/services/${svc}/checks`, { method: 'POST', user: devOnly, body: http({ env_ids: [devEnv], config: { method: 'GET', path: '/a', expect: { status: 200 } } }) });
      expect(created.body.error?.code, JSON.stringify(created.body)).toBe('not_found');
      expect((await listOf(svc)).map((c) => c.id)).toEqual(stored);
    } finally {
      await archive(null);
    }
    expect((await call(`/checks/${devCheck}`, { user: devOnly })).status).toBe(200);
  });
});

describe('secret references', () => {
  it('unknown name and wrong type are refused at save time; Q-58: a dev-only member needs a dev value of its own', async () => {
    const svc = await newService('mq', [{ env_id: a.envId, base_url: null, enabled: true }, { env_id: devEnv, base_url: null, enabled: true }]);
    expect((await call('/secrets', { method: 'POST', body: { name: 'mq-pass', type: 'password', values: [{ env_id: null, value: 'p' }] } })).status).toBe(201);
    expect((await call('/secrets', { method: 'POST', body: { name: 'mq-login', type: 'login', values: [{ env_id: null, value: 'u:p' }] } })).status).toBe(201);
    expect((await call('/secrets', { method: 'POST', body: { name: 'mq-dev', type: 'login', values: [{ env_id: devEnv, value: 'u:d' }] } })).status).toBe(201);
    const rabbit = (auth: string, env: string | null = null) => ({
      kind: 'rabbitmq',
      config: { mgmt_url: 'https://mq.example.com', auth: { secret: auth }, vhost: '/' },
      run_from: ['fra'],
      min_locations: 1,
      ...(env === null ? {} : { env_ids: [env] }),
    });
    expect((await call(`/services/${svc}/checks`, { method: 'POST', body: rabbit('nope') })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.config.auth.secret' });
    expect((await call(`/services/${svc}/checks`, { method: 'POST', body: rabbit('mq-pass') })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.config.auth.secret' });
    const shared = await call(`/services/${svc}/checks`, { method: 'POST', body: rabbit('mq-login') });
    expect(shared.status).toBe(201);
    expect((await call(`/services/${svc}/checks`, { method: 'POST', user: devOnly, body: rabbit('mq-login', devEnv) })).body.error?.code).toBe('env_scope_denied');
    expect((await call(`/services/${svc}/checks`, { method: 'POST', user: devOnly, body: rabbit('mq-dev', devEnv) })).status).toBe(201);
    // A member who may not save the check learns nothing of the secrets it names: canChange answers first, for an unknown name, a
    // wrong type and a good one alike (create in prod; change of a check that runs in prod too).
    for (const name of ['nope', 'mq-pass', 'mq-login']) {
      expect((await call(`/services/${svc}/checks`, { method: 'POST', user: devOnly, body: rabbit(name, a.envId) })).body.error?.code, name).toBe('env_scope_denied');
      const patch = { kind: 'rabbitmq', config: { mgmt_url: 'https://mq.example.com', auth: { secret: name }, vhost: '/' } };
      expect((await call(`/checks/${String(shared.body['id'])}`, { method: 'PATCH', user: devOnly, body: patch })).body.error?.code, name).toBe('env_scope_denied');
    }
  });

  it('a save waits for a secret held NO KEY UPDATE (as a secret PATCH holds it): the reference takes FOR SHARE', async () => {
    const svc = await newService('lock', [{ env_id: a.envId, base_url: null, enabled: true }]);
    expect((await call('/secrets', { method: 'POST', body: { name: 'lock-pass', type: 'password', values: [{ env_id: null, value: 'p' }] } })).status).toBe(201);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked = (): void => undefined;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.tenant(a.orgId, async ({ models, transaction }) => {
      await models.Secret.findOne({ where: { name: 'lock-pass' }, transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
      locked();
      await held;
    });
    await isLocked;
    let done = false;
    const saving = call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'postgres', config: { host: 'db.example.com', port: 5432, db: 'a', user: 'a', password: { secret: 'lock-pass' }, ssl: true, reject_unauthorized: true }, run_from: ['fra'], min_locations: 1 } }).then((answer) => {
      done = true;
      return answer;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(done).toBe(false);
    release();
    await holder;
    expect((await saving).status).toBe(201);
  });
});

describe('POST /checks/test', () => {
  afterEach(() => {
    dnsHooks.clear();
  });

  it('a refused internal address answers exactly like a name that does not exist; nothing is dialled', async () => {
    dialled.length = 0;
    const test = (host: string) => call('/checks/test', { method: 'POST', body: { kind: 'tcp', config: { host, port: 443 }, env_id: a.envId, run_from: 'fra' } });
    const missing = await test('missing.example.com');
    expect(missing.status).toBe(200);
    expect(missing.body).toMatchObject({ ok: false, error: 'ENOTFOUND' });
    expect((await test('inside.example.com')).body).toEqual(missing.body);
    expect((await test('meta.example.com')).body).toEqual(missing.body);
    expect(dialled).toEqual([]);
  });

  it('an HTTP test needs the service; a limited member tests only in its environments; an unknown agent is refused on run_from', async () => {
    const svc = await newService('tested', [{ env_id: a.envId, base_url: 'https://inside.example.com', enabled: true }]);
    const body = { kind: 'http', config: { method: 'GET', path: '/', expect: { status: 200 } }, env_id: a.envId, run_from: 'fra' };
    expect((await call('/checks/test', { method: 'POST', body })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.service_id' });
    const answer = await call('/checks/test', { method: 'POST', body: { ...body, service_id: svc } });
    expect(answer.body).toMatchObject({ ok: false, error: 'ENOTFOUND', status: null });
    expect((await call('/checks/test', { method: 'POST', user: devOnly, body: { ...body, service_id: svc } })).status).toBe(404);
    expect((await call('/checks/test', { method: 'POST', user: devOnly, body: { kind: 'tcp', config: { host: 'x.example.com', port: 1 }, env_id: a.envId, run_from: 'fra' } })).body.error?.code).toBe('env_scope_denied');
    expect((await call('/checks/test', { method: 'POST', user: viewer, body: { kind: 'tcp', config: { host: 'x.example.com', port: 1 }, env_id: a.envId, run_from: 'fra' } })).body.error?.code).toBe('forbidden');
    const agent = `agent:${randomUUID()}`;
    expect((await call('/checks/test', { method: 'POST', body: { kind: 'tcp', config: { host: 'x.example.com', port: 1 }, env_id: a.envId, run_from: agent } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.run_from' });
  });

  it('Q-58: a dev-only member tests with a secret only when it has a dev value; a run with secrets is audited by name, never by value', async () => {
    const VALUE = 'hidden-value-7d3f';
    expect((await call('/secrets', { method: 'POST', body: { name: 'pg-default', type: 'password', values: [{ env_id: null, value: VALUE }] } })).status).toBe(201);
    expect((await call('/secrets', { method: 'POST', body: { name: 'pg-dev', type: 'password', values: [{ env_id: devEnv, value: VALUE }] } })).status).toBe(201);
    const pg = (secret: string, env: string) => ({
      kind: 'postgres',
      config: { host: 'DB.Audit.Example.com.', port: 5432, db: 'app', user: 'app', password: { secret }, ssl: true, reject_unauthorized: true },
      env_id: env,
      run_from: 'fra',
    });
    expect((await call('/checks/test', { method: 'POST', user: devOnly, body: pg('pg-default', devEnv) })).body.error?.code).toBe('env_scope_denied');
    const own = await call('/checks/test', { method: 'POST', user: devOnly, body: pg('pg-dev', devEnv) });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body).toMatchObject({ ok: false, error: 'ENOTFOUND' });
    // A run without secrets writes nothing.
    expect((await call('/checks/test', { method: 'POST', body: { kind: 'tcp', config: { host: 'quiet.example.com', port: 1 }, env_id: a.envId, run_from: 'fra' } })).status).toBe(200);
    const rows = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { action: 'checks.test' }, transaction }));
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({ objectType: 'check', objectId: null, envId: devEnv, actorId: devOnly.userId });
    expect(row?.diff).toEqual({ after: { kind: 'postgres', target: 'db.audit.example.com:5432', env_id: devEnv, references: ['pg-dev'] } });
    const diff = JSON.stringify(row?.diff);
    expect(diff).not.toContain(VALUE);
    expect(diff).not.toContain('quiet.example.com');
  });

  it('T-202, the real route: the audit entry is committed and no connection of the request is in use while the probe runs', async () => {
    expect((await call('/secrets', { method: 'POST', body: { name: 'pg-order', type: 'password', values: [{ env_id: null, value: 'order-value-1' }] } })).status).toBe(201);
    const seen: { audited: number; busy: number; memberLocked: boolean }[] = [];
    const failures: string[] = [];
    // A hook that throws looks like a name that does not exist to the probe: its failure is kept for the assertion below.
    const look = async (): Promise<void> => {
      const audited = await db.tenant(a.orgId, async ({ models, transaction }) =>
        (await models.AuditLog.findAll({ where: { action: 'checks.test' }, transaction })).filter((row) => JSON.stringify(row.diff).includes('pg-order')).length,
      );
      // Every connection of the pool at once (appDatabase: poolMax 8, shared with the API): each transaction waits until all have
      // started. Were the request of the probe still holding one, the last could not start and the barrier would not complete.
      const POOL = 8;
      let arrived = 0;
      let all: () => void = () => undefined;
      const barrier = new Promise<void>((resolve) => (all = resolve));
      const busy = await Promise.race([
        Promise.all(
          Array.from({ length: POOL }, () =>
            db.tenant(a.orgId, async ({ models, transaction }) => {
              await models.Environment.count({ transaction });
              arrived += 1;
              if (arrived === POOL) all();
              await barrier;
            }),
          ),
        ).then(() => 0),
        new Promise<number>((resolve) => setTimeout(() => resolve(POOL - arrived), 8_000)),
      ]);
      all();
      // Step 1 read the membership FOR SHARE: were its transaction still open, the row would be locked.
      const free = await db.tenant(a.orgId, ({ models, transaction }) =>
        models.Membership.findOne({ where: { userId: owner.userId }, lock: transaction.LOCK.UPDATE, skipLocked: true, transaction }),
      );
      seen.push({ audited, busy, memberLocked: free === null });
    };
    dnsHooks.set('order.example.com', () => look().catch((error: unknown) => void failures.push(error instanceof Error ? error.message : String(error))));
    const body = {
      kind: 'postgres',
      config: { host: 'order.example.com', port: 5432, db: 'app', user: 'app', password: { secret: 'pg-order' }, ssl: true, reject_unauthorized: true },
      env_id: a.envId,
      run_from: 'fra',
      // The longest run (caps 12 s): the barrier above may take its time on a slow machine.
      timeout_ms: 10_000,
    };
    const answer = await call('/checks/test', { method: 'POST', body });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body).toMatchObject({ ok: false, error: 'ENOTFOUND' });
    expect(failures).toEqual([]);
    expect(seen).toEqual([{ audited: 1, busy: 0, memberLocked: false }]);
  });

  it('T-202: a member removed or demoted while the probe runs gets 404 or 403, not the answer', async () => {
    const leaving = await createPerson(db);
    const demoted = await createPerson(db);
    await addMember(db, a, leaving, 'engineer');
    await addMember(db, a, demoted, 'engineer');
    dnsHooks.set('leaving.example.com', async () => {
      await db.tenant(a.orgId, ({ models, transaction }) => models.Membership.destroy({ where: { userId: leaving.userId }, transaction }));
    });
    dnsHooks.set('demoted.example.com', async () => {
      await db.tenant(a.orgId, ({ models, transaction }) => models.Membership.update({ role: 'viewer' }, { where: { userId: demoted.userId }, transaction }));
    });
    const tcp = (host: string) => ({ kind: 'tcp', config: { host, port: 443 }, env_id: a.envId, run_from: 'fra' });
    const gone = await call('/checks/test', { method: 'POST', user: leaving, body: tcp('leaving.example.com') });
    expect(gone.status).toBe(404);
    expect(gone.body.error?.code).toBe('not_found');
    const lower = await call('/checks/test', { method: 'POST', user: demoted, body: tcp('demoted.example.com') });
    expect(lower.status).toBe(403);
    expect(lower.body.error?.code).toBe('forbidden');
  });

  it('T-202: a caller the probe caps would refuse gets 429 before any secret is decrypted', async () => {
    const made = await call('/secrets', { method: 'POST', body: { name: 'pg-broken', type: 'password', values: [{ env_id: null, value: 'broken-value-1' }] } });
    expect(made.status).toBe(201);
    const secretId = made.body['id'] as string;
    // A stored value that cannot be decrypted (the envelope of another secret: bound to that secret, it fails here): reaching the
    // decryption answers 400 ("cannot be read"), so a 429 shows it was never reached.
    const donor = await call('/secrets', { method: 'POST', body: { name: 'pg-donor', type: 'password', values: [{ env_id: null, value: 'donor-value-1' }] } });
    expect(donor.status).toBe(201);
    await db.tenant(a.orgId, async ({ models, transaction }) => {
      const other = await models.SecretValue.findOne({ attributes: ['valueEnc'], where: { secretId: donor.body['id'] as string }, transaction });
      if (other === null) throw new Error('the donor secret has no value');
      await models.SecretValue.update({ valueEnc: other.valueEnc }, { where: { secretId }, transaction });
    });
    const body = {
      kind: 'postgres',
      config: { host: 'broken.example.com', port: 5432, db: 'app', user: 'app', password: { secret: 'pg-broken' }, ssl: true, reject_unauthorized: true },
      env_id: a.envId,
      run_from: 'fra',
    };
    const lease = probes.acquire(TEST_PROBE_CAPS, a.orgId, 'user:someone-else');
    try {
      const refused = await call('/checks/test', { method: 'POST', body });
      expect(refused.status).toBe(429);
      expect(refused.retryAfter).toBe(String(Math.ceil(TEST_PROBE_CAPS.timeoutMs / 1000)));
      // What never probes is not held up by the caps: a heartbeat gets its answer, an agent location its own refusal.
      const heartbeat = await call('/checks/test', { method: 'POST', body: { kind: 'heartbeat', config: { cron: '0 4 * * *', tz: 'UTC' }, env_id: a.envId } });
      expect(heartbeat.status, JSON.stringify(heartbeat.body)).toBe(200);
      expect(heartbeat.body).toMatchObject({ ok: true, assertions: [{ name: 'schedule', ok: true }] });
      const agent = await call('/checks/test', { method: 'POST', body: { kind: 'tcp', config: { host: 'x.example.com', port: 1 }, env_id: a.envId, run_from: `agent:${randomUUID()}` } });
      // An unknown agent is refused on run_from (T-410) without waiting for the caps.
      expect(agent.status, JSON.stringify(agent.body)).toBe(400);
      expect(agent.body.error?.code).toBe('validation_failed');
      expect(JSON.stringify(agent.body)).toContain('run_from');
    } finally {
      lease.release();
    }
    const reached = await call('/checks/test', { method: 'POST', body });
    expect(reached.status).toBe(400);
    expect(reached.body.error?.code).toBe('validation_failed');
    expect(JSON.stringify(reached.body)).toContain('cannot be read');
  });

  it('T-384, Q-86: a credential without TLS is refused before its value is decrypted and before any name is resolved; not audited', async () => {
    const VALUE = 'clear-value-5e1a';
    const made = await call('/secrets', { method: 'POST', body: { name: 'pg-clear', type: 'password', values: [{ env_id: null, value: VALUE }] } });
    expect(made.status).toBe(201);
    // The value cannot be decrypted (the envelope of another secret, as in the 429 test above): reaching valuesForRun answers 400.
    const donor = await call('/secrets', { method: 'POST', body: { name: 'pg-clear-donor', type: 'password', values: [{ env_id: null, value: 'donor-value-2' }] } });
    expect(donor.status).toBe(201);
    await db.tenant(a.orgId, async ({ models, transaction }) => {
      const other = await models.SecretValue.findOne({ attributes: ['valueEnc'], where: { secretId: donor.body['id'] as string }, transaction });
      if (other === null) throw new Error('the donor secret has no value');
      await models.SecretValue.update({ valueEnc: other.valueEnc }, { where: { secretId: made.body['id'] as string }, transaction });
    });
    let resolved = 0;
    dnsHooks.set('clear.example.com', () => {
      resolved += 1;
      return Promise.resolve();
    });
    const pg = (ssl: boolean) => ({
      kind: 'postgres',
      config: { host: 'clear.example.com', port: 5432, db: 'app', user: 'app', password: { secret: 'pg-clear' }, ssl, reject_unauthorized: true },
      env_id: a.envId,
      run_from: 'fra',
    });
    const refusal = (field: string) => ({
      ok: false,
      status: null,
      latency_ms: null,
      phases: { dns: null, tcp: null, tls: null, ttfb: null },
      body_preview: null,
      assertions: [],
      error: `cleartext_credentials (field=${field})`,
    });
    const clear = await call('/checks/test', { method: 'POST', body: pg(false) });
    expect(clear.status, JSON.stringify(clear.body)).toBe(200);
    expect(clear.body).toEqual(refusal('password'));
    const redis = await call('/checks/test', { method: 'POST', body: { kind: 'redis', config: { host: 'clear.example.com', port: 6379, password: { secret: 'pg-clear' }, tls: false }, env_id: a.envId, run_from: 'fra' } });
    expect(redis.status, JSON.stringify(redis.body)).toBe(200);
    expect(redis.body).toEqual(refusal('password'));
    expect(JSON.stringify([clear.body, redis.body])).not.toContain(VALUE);
    expect(resolved).toBe(0);
    // The control: with TLS the same draft reaches the decryption, which fails.
    const tls = await call('/checks/test', { method: 'POST', body: pg(true) });
    expect(tls.status).toBe(400);
    expect(JSON.stringify(tls.body)).toContain('cannot be read');
    // Nothing was sent, so nothing was audited.
    const audited = await db.tenant(a.orgId, async ({ models, transaction }) =>
      (await models.AuditLog.findAll({ where: { action: 'checks.test' }, transaction })).filter((row) => JSON.stringify(row.diff).includes('pg-clear')),
    );
    expect(audited).toEqual([]);
  });

  it('T-384: kafka, k8s and node run from the cloud: an internal name answers exactly like a missing one; brokers are audited normalised', async () => {
    expect((await call('/secrets', { method: 'POST', body: { name: 'kube-token', type: 'token', values: [{ env_id: null, value: 'kube-value-0c4b' }] } })).status).toBe(201);
    expect((await call('/secrets', { method: 'POST', body: { name: 'kafka-login', type: 'login', values: [{ env_id: null, value: 'svc:kafka-value-9d2e' }] } })).status).toBe(201);
    const test = (kind: string, config: Record<string, unknown>) => call('/checks/test', { method: 'POST', body: { kind, config, env_id: a.envId, run_from: 'fra' } });
    const kafka = (broker: string) => test('kafka', { brokers: [broker], tls: true, min_brokers: 1, sasl: 'scram-sha-256', auth: { secret: 'kafka-login' }, groups: 'events-*' });
    const k8s = (host: string) => test('k8s', { api_url: `https://${host}:6443`, token: { secret: 'kube-token' }, namespace: 'default', selector: 'app=api', min_ready_pct: 100 });
    const node = (host: string) => test('node', { url: `https://${host}:9100/metrics` });
    const notFound = { ok: false, status: null, latency_ms: null, phases: { dns: null, tcp: null, tls: null, ttfb: null }, body_preview: null, assertions: [], error: 'ENOTFOUND' };
    for (const [name, run] of [
      ['kafka', kafka],
      ['k8s', k8s],
      ['node', node],
    ] as const) {
      const inside = await run(name === 'kafka' ? 'inside.example.com:9092' : 'inside.example.com');
      const missing = await run(name === 'kafka' ? 'missing.example.com:9092' : 'missing.example.com');
      expect(inside.status, `${name} ${JSON.stringify(inside.body)}`).toBe(200);
      expect(inside.body, name).toEqual(notFound);
      expect(missing.body, name).toEqual(inside.body);
      expect(JSON.stringify(inside.body)).not.toMatch(/kube-value|kafka-value/);
    }
    // An IP address is refused from the cloud with its field, like a saved check.
    const literal = await kafka('10.0.0.1:9092');
    expect(literal.status).toBe(400);
    expect(literal.body.error).toMatchObject({ code: 'validation_failed', field: 'body.config.brokers.0' });
    // The audit entry names the brokers as the run reads them, never as typed, and never a value.
    await kafka('KAFKA.Audit.Example.com.:09092');
    const rows = await db.tenant(a.orgId, async ({ models, transaction }) =>
      (await models.AuditLog.findAll({ where: { action: 'checks.test' }, transaction })).filter((row) => JSON.stringify(row.diff).includes('kafka.audit')),
    );
    expect(rows.map((row) => row.diff)).toEqual([{ after: { kind: 'kafka', target: 'kafka.audit.example.com:9092', env_id: a.envId, references: ['kafka-login'] } }]);
    expect(JSON.stringify(rows[0]?.diff)).not.toContain('kafka-value');
  });

  it('the gate: one run per caller, two per process; the rest is refused at once with 429 and Retry-After', async () => {
    const body = { kind: 'tcp', config: { host: 'gate.example.com', port: 1 }, env_id: a.envId, run_from: 'fra' };
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const ownerRun = runs.run(`user:${owner.userId}`, () => held);
    try {
      const mine = await call('/checks/test', { method: 'POST', body });
      expect(mine.status).toBe(429);
      expect(mine.body.error?.code).toBe('rate_limited');
      expect(mine.retryAfter).toBe(String(TEST_RUN_RETRY_S));
      // Another caller still has a slot of the process.
      expect((await call('/checks/test', { method: 'POST', user: devOnly, body: { ...body, env_id: devEnv } })).status).toBe(200);
      const otherRun = runs.run('user:someone-else', () => held);
      try {
        const full = await call('/checks/test', { method: 'POST', user: devOnly, body: { ...body, env_id: devEnv } });
        expect(full.status).toBe(429);
        expect(full.retryAfter).toBe(String(TEST_RUN_RETRY_S));
      } finally {
        release();
        await otherRun;
      }
    } finally {
      release();
      await ownerRun;
    }
    expect(runs.running).toBe(0);
    expect((await call('/checks/test', { method: 'POST', body })).status).toBe(200);
  });
});

describe('GET /checks/not-running (Q-62)', () => {
  it('lists checks without an environment and checks whose agents are gone or offline, with the reason', async () => {
    const svc = await newService('nr', [{ env_id: a.envId, base_url: null, enabled: true }, { env_id: devEnv, base_url: null, enabled: true }]);
    const agentId = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Agent.create({ orgId, name: 'edge', tokenHash: randomBytes(32), envIds: [a.envId], status: 'online' }, { transaction })).id);
    const tcp = (extra: Record<string, unknown>) => call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'tcp', config: { host: 'nr.example.com', port: 1 }, run_from: ['fra'], min_locations: 1, ...extra } });
    const devCheck = (await tcp({ env_ids: [devEnv] })).body['id'] as string;
    const agentCheck = (await tcp({ run_from: [`agent:${agentId}`] })).body['id'] as string;
    const prodAgentCheck = (await tcp({ run_from: [`agent:${agentId}`], env_ids: [a.envId] })).body['id'] as string;
    const running = (await call('/checks/not-running')).body['items'] as { id: string; reason: string }[];
    expect(running.some((c) => c.id === devCheck || c.id === agentCheck)).toBe(false);
    // The dev address of the service switched off, the agent offline.
    expect((await call(`/services/${svc}/envs/${devEnv}`, { method: 'PUT', body: { base_url: null, enabled: false } })).status).toBe(200);
    await db.tenant(a.orgId, ({ models, transaction }) => models.Agent.update({ status: 'offline' }, { where: { id: agentId }, transaction }));
    const items = (await call('/checks/not-running')).body['items'] as { id: string; reason: string; service_name: string; name: string }[];
    expect(items.find((c) => c.id === devCheck)).toMatchObject({ reason: 'no_environments', service_name: 'nr', name: 'tcp nr.example.com:1' });
    expect(items.find((c) => c.id === agentCheck)).toMatchObject({ reason: 'agent_offline' });
    // A dev-only member sees what lies in dev (the switched-off row still belongs to the service, objectView), never a prod-only one.
    const limited = (await call('/checks/not-running', { user: devOnly })).body['items'] as { id: string; reason: string }[];
    expect(limited.find((c) => c.id === devCheck)).toMatchObject({ reason: 'no_environments' });
    expect(limited.find((c) => c.id === agentCheck)).toMatchObject({ reason: 'agent_offline' });
    expect(limited.some((c) => c.id === prodAgentCheck)).toBe(false);
    expect(items.find((c) => c.id === prodAgentCheck)).toMatchObject({ reason: 'agent_offline' });
  });
  it('many services at once: each one gets its reason, and a service without any environment row counts as no environments', async () => {
    const names = ['nr-a', 'nr-b', 'nr-c'];
    const ids: string[] = [];
    for (const name of names) ids.push(await newService(name, name === 'nr-c' ? [] : [{ env_id: a.envId, base_url: null, enabled: name === 'nr-a' }]));
    const checks: string[] = [];
    for (const svcId of ids) checks.push((await call(`/services/${svcId}/checks`, { method: 'POST', body: { kind: 'tcp', config: { host: 'many.example.com', port: 1 }, run_from: ['fra'], min_locations: 1 } })).body['id'] as string);
    const body = (await call('/checks/not-running')).body as { items: { id: string; reason: string; service_id: string; service_name: string; kind: string }[]; truncated: boolean };
    expect(body.truncated).toBe(false);
    expect(body.items.some((c) => c.id === checks[0])).toBe(false);
    expect(body.items.find((c) => c.id === checks[1])).toMatchObject({ reason: 'no_environments', service_name: 'nr-b', service_id: ids[1], kind: 'tcp' });
    expect(body.items.find((c) => c.id === checks[2])).toMatchObject({ reason: 'no_environments', service_name: 'nr-c' });
    // A viewer reads it as any list.
    expect(((await call('/checks/not-running', { user: viewer })).body['items'] as { id: string }[]).some((c) => c.id === checks[1])).toBe(true);
  });
});

describe('GET /checks/{id}/results (environment filtering)', () => {
  type Point = { time: string; env_id: string; location: string; ok: boolean; outcome: string; latency_ms: number | null; total?: number; failed?: number; p95_latency_ms?: number | null; avg_latency_ms?: number | null };
  type Page = { step: string | null; next_cursor: string | null; points: Point[] };
  let svc: string;
  let both: string;
  let prodOnly: string;
  const T0 = Date.now() - 30 * 60_000;
  const row = (checkId: string, envId: string, minute: number, outcome: NewResult['outcome'], latencyMs: number | null): NewResult => ({
    time: new Date(T0 + minute * 60_000), checkId, envId, location: 'fra', roundAt: null, outcome, latencyMs, status: outcome === 'ok' ? 200 : null, error: outcome === 'fail' ? 'timeout' : null, payload: null,
  });
  const results = async (id: string, query = '', user: Person = owner): Promise<{ status: number; body: Page & { error?: { code: string; field?: string } } }> => {
    const answer = await call(`/checks/${id}/results${query}`, { user });
    return { status: answer.status, body: answer.body as unknown as Page & { error?: { code: string; field?: string } } };
  };

  beforeAll(async () => {
    svc = await newService('results', [{ env_id: a.envId, base_url: null, enabled: true }, { env_id: devEnv, base_url: null, enabled: true }]);
    const tcp = async (extra: Record<string, unknown>): Promise<string> =>
      (await call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'tcp', config: { host: 'res.example.com', port: 1 }, run_from: ['fra'], min_locations: 1, ...extra } })).body['id'] as string;
    both = await tcp({});
    prodOnly = await tcp({ env_ids: [a.envId] });
    await db.tenant(a.orgId, ({ query, orgId }) =>
      insertResults(query, orgId, [
        row(both, a.envId, 0, 'ok', 100),
        row(both, a.envId, 1, 'ok', 300),
        row(both, devEnv, 2, 'fail', null),
        row(both, devEnv, 3, 'ok', 200),
        row(both, a.envId, 4, 'no_data', null),
        row(prodOnly, a.envId, 5, 'ok', 50),
        row(prodOnly, devEnv, 6, 'ok', 60), // a result of an environment the check no longer lists: never shown
      ]),
    );
  });

  it('raw points newest first, with the outcome; env narrows; an environment outside the caller scope gives nothing', async () => {
    const all = await results(both);
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.step).toBeNull();
    expect(all.body.next_cursor).toBeNull();
    expect(all.body.points.map((p) => [p.env_id, p.outcome, p.ok])).toEqual([
      [a.envId, 'no_data', false],
      [devEnv, 'ok', true],
      [devEnv, 'fail', false],
      [a.envId, 'ok', true],
      [a.envId, 'ok', true],
    ]);
    expect(all.body.points[2]).toMatchObject({ latency_ms: null, location: 'fra' });
    expect((await results(both, `?env=${devEnv}`)).body.points.map((p) => p.env_id)).toEqual([devEnv, devEnv]);
    expect((await results(both, `?env=${a.envId.toUpperCase()}`)).body.points).toHaveLength(3);
    expect((await results(both, `?env=${randomUUID()}`)).body.points).toEqual([]);
    // A viewer of every environment sees all; a dev-only member only dev, and nothing when it asks for prod.
    expect((await results(both, '', viewer)).body.points).toHaveLength(5);
    expect((await results(both, '', devOnly)).body.points.map((p) => p.env_id)).toEqual([devEnv, devEnv]);
    expect((await results(both, `?env=${a.envId}`, devOnly)).body.points).toEqual([]);
  });

  it('K4 (T-350): raw points of an SSL check carry the certificate of their stored details, scoped as the points; other kinds have none', async () => {
    const created = await call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'ssl', config: { host: 'cert.example.com', port: 443, warn_days: 14, crit_days: 3 }, run_from: ['fra', 'hel'], min_locations: 1 } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const ssl = created.body['id'] as string;
    // valid_to half a day past a whole day count: the days left stay 20 for the next 12 hours of the run
    const validTo = new Date(Date.now() + 20.5 * 86_400_000);
    validTo.setUTCMilliseconds(0);
    // the payload exactly as the worker writes a certificate reading (apps/worker/src/checks/result.ts toRunResult, `certificate`)
    const certificate = (tls: string | null, leaf: Record<string, unknown> = {}) => ({
      v: 1, kind: 'ssl', outcome: 'ok', judges_target: true, subject: null, code: null, params: {}, level: 'ok',
      phases: { dns: 1, tcp: 2, tls: 3, ttfb: null },
      assertions: [{ name: 'days_left', ok: true, level: 'ok', actual: 2 }],
      details: {
        days_left: 2, host_matches: true, trusted: true, tls_version: tls,
        chain: [
          { subject: 'CN=cert.example.com', issuer: "CN=R11, O=Let's Encrypt, C=US", valid_to: validTo.toISOString(), days_left: 2, self_signed: false, ...leaf },
          { subject: "CN=R11, O=Let's Encrypt, C=US", issuer: 'CN=ISRG Root X1', valid_to: '2027-03-12T23:59:59.000Z', days_left: 90, self_signed: false },
        ],
      },
    });
    const at = (minute: number, envId: string, location: string, outcome: NewResult['outcome'], error: string | null, payload: NewResult['payload']): NewResult => ({
      time: new Date(T0 + minute * 60_000), checkId: ssl, envId, location, roundAt: null, outcome, latencyMs: outcome === 'ok' ? 30 : null, status: null, error, payload,
    });
    await write([
      at(20, a.envId, 'fra', 'ok', null, certificate('TLSv1.3')),
      // a failure before the handshake stores no details: no certificate, never the one of an older point
      at(21, a.envId, 'hel', 'fail', 'ECONNREFUSED', { v: 1, kind: 'ssl', outcome: 'fail', judges_target: true, subject: 'target', code: 'ECONNREFUSED', params: {} }),
      // broken details: no reading at all, never a partial one
      at(22, a.envId, 'fra', 'ok', null, certificate('TLSv1.3', { valid_to: 'soon' })),
      // a runner no_data row: no payload details
      at(23, a.envId, 'fra', 'no_data', 'agent offline', null),
      at(24, devEnv, 'fra', 'fail', 'checks.ssl.warning', certificate(null, { issuer: '' })),
    ]);
    const page = await results(ssl);
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const certs = (page.body.points as (Point & { cert?: unknown })[]).map((p) => [p.env_id, p.location, p.cert]);
    expect(certs).toEqual([
      [devEnv, 'fra', { issuer: null, valid_to: validTo.toISOString(), days_left: 20, san: null, tls: null }],
      [a.envId, 'fra', null],
      [a.envId, 'fra', null],
      [a.envId, 'hel', null],
      [a.envId, 'fra', { issuer: "CN=R11, O=Let's Encrypt, C=US", valid_to: validTo.toISOString(), days_left: 20, san: null, tls: 'TLSv1.3' }],
    ]);
    // the stored days (2) never show: they were counted when the check ran
    expect(JSON.stringify(page.body)).not.toMatch(/"days_left":2[,}]/);
    // scoped exactly as the points: a dev-only member sees only the dev point and its certificate; env narrows
    const limited = await results(ssl, '', devOnly);
    expect((limited.body.points as (Point & { cert?: unknown })[]).map((p) => [p.env_id, (p.cert as { tls: unknown } | null)?.tls])).toEqual([[devEnv, null]]);
    expect((await results(ssl, `?env=${a.envId}`, devOnly)).body.points).toEqual([]);
    expect((await results(ssl, `?env=${devEnv}`)).body.points).toHaveLength(1);
    // aggregates carry no certificate; a check of another kind has no cert key on its points
    expect((await results(ssl, '?step=1h')).body.points.every((p) => !('cert' in p))).toBe(true);
    expect((await results(both)).body.points.every((p) => !('cert' in p))).toBe(true);
  });

  it('K4 (T-350 review): a stored certificate the contract would refuse (a year before 1970, a name of spaces) is cert null, the page still 200', async () => {
    const created = await call(`/services/${svc}/checks`, { method: 'POST', body: { kind: 'ssl', config: { host: 'old.example.com', port: 443 }, run_from: ['fra'], min_locations: 1 } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const ssl = created.body['id'] as string;
    const payload = (leaf: Record<string, unknown>): NewResult['payload'] => ({
      v: 1, kind: 'ssl', outcome: 'ok', judges_target: true, subject: null, code: null, params: {},
      details: { days_left: 1, host_matches: true, trusted: true, tls_version: 'TLSv1.2', chain: [{ subject: 'CN=old', issuer: 'CN=Old CA', valid_to: '2030-01-01T00:00:00.000Z', days_left: 1, self_signed: false, ...leaf }] },
    });
    const point = (minute: number, leaf: Record<string, unknown>): NewResult => ({ ...row(ssl, a.envId, minute, 'ok', 10), payload: payload(leaf) });
    await write([point(25, { valid_to: '1969-12-31T23:59:59.000Z' }), point(26, { alt_names: ['  '] }), point(27, {})]);
    const page = await results(ssl);
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    expect((page.body.points as (Point & { cert?: { issuer: string } | null })[]).map((p) => p.cert?.issuer ?? null)).toEqual(['CN=Old CA', null, null]);
  });

  it('a check only shows the environments it has: a result of another one stays hidden; a check outside the scope is a 404', async () => {
    expect((await results(prodOnly)).body.points.map((p) => p.env_id)).toEqual([a.envId]);
    expect((await results(prodOnly, `?env=${devEnv}`)).body.points).toEqual([]);
    expect((await results(prodOnly, '', devOnly)).status).toBe(404);
    expect((await results(randomUUID())).body.error?.code).toBe('not_found');
  });

  it('an archived environment grants nothing, and gives its data back when restored', async () => {
    const archive = (archivedAt: Date | null) => db.tenant(a.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt }, { where: { id: devEnv }, transaction }));
    await archive(new Date());
    try {
      expect((await results(both)).body.points.map((p) => p.env_id)).toEqual([a.envId, a.envId, a.envId]);
      expect((await results(both, `?env=${devEnv}`)).body.points).toEqual([]);
      expect((await results(both, '', devOnly)).body.error?.code).toBe('env_scope_denied'); // nothing of its scope is left
    } finally {
      await archive(null);
    }
    expect((await results(both)).body.points).toHaveLength(5);
  });

  it('keyset pages: every point once, in order, whatever the page size', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: { status: number; body: Page } = await results(both, `?limit=2${cursor === null ? '' : `&cursor=${cursor}`}`);
      expect(page.status).toBe(200);
      seen.push(...page.body.points.map((p) => `${p.time}|${p.env_id}`));
      cursor = page.body.next_cursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(5);
    expect([...seen].sort().reverse()).toEqual(seen);
  });

  it('aggregates add up the environments in view: counts, average, p95 of hours; the minute has no p95', async () => {
    const hours = await results(both, '?step=1h');
    expect(hours.status, JSON.stringify(hours.body)).toBe(200);
    expect(hours.body.step).toBe('1h');
    const sum = (points: Point[], key: 'total' | 'failed'): number => points.reduce((n, p) => n + (p[key] ?? 0), 0);
    // total leaves out no_data as every reader does (T-191): 4 of the 5 rows.
    expect(sum(hours.body.points, 'total')).toBe(4);
    expect(sum(hours.body.points, 'failed')).toBe(1);
    const dev = await results(both, `?step=1h&env=${devEnv}`);
    expect([sum(dev.body.points, 'total'), sum(dev.body.points, 'failed')]).toEqual([2, 1]);
    expect(dev.body.points[0]).toMatchObject({ avg_latency_ms: 200 });
    expect(dev.body.points.some((p) => typeof p.p95_latency_ms === 'number')).toBe(true);
    const limited = await results(both, '?step=1h', devOnly);
    expect(sum(limited.body.points, 'total')).toBe(2);
    const minutes = await results(both, '?step=1m');
    expect(minutes.body.step).toBe('1m');
    expect(sum(minutes.body.points, 'total')).toBe(4);
    expect(minutes.body.points.every((p) => p.p95_latency_ms === null)).toBe(true);
    const days = await results(both, '?step=1d');
    expect(days.status, JSON.stringify(days.body)).toBe(200);
    expect(days.body.points.reduce((n, p) => n + (p.total ?? 0), 0)).toBe(4);
    const first = await results(both, '?step=1m&limit=2');
    expect(first.body.points).toHaveLength(2);
    expect(first.body.next_cursor).not.toBeNull();
    const second = await results(both, `?step=1m&limit=2&cursor=${first.body.next_cursor ?? ''}`);
    expect(Date.parse(second.body.points[0]?.time ?? '')).toBeLessThan(Date.parse(first.body.points[1]?.time ?? ''));
  });

  const newCheck = async (user: Person = owner, org: Company = a, service: string = svc): Promise<string> => {
    const answer = await call(`/services/${service}/checks`, { method: 'POST', user, org, body: { kind: 'tcp', config: { host: 'res.example.com', port: 1 }, run_from: ['fra'], min_locations: 1, interval_s: 300 } });
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    return answer.body['id'] as string;
  };
  const write = (rows: NewResult[]) => db.tenant(a.orgId, ({ query, orgId }) => insertResults(query, orgId, rows));

  it('a bucket of no_data only stays, with total 0 and no latency; failed never counted it', async () => {
    const dark = await newCheck();
    await write([row(dark, a.envId, 7, 'no_data', null), row(dark, a.envId, 8, 'no_data', null)]);
    for (const step of ['1m', '1h', '1d']) {
      const answer = await results(dark, `?step=${step}`);
      expect(answer.status, `${step} ${JSON.stringify(answer.body)}`).toBe(200);
      expect(answer.body.points.length, step).toBeGreaterThan(0);
      for (const p of answer.body.points) expect(p, step).toMatchObject({ total: 0, failed: 0, avg_latency_ms: null, p95_latency_ms: null });
    }
  });

  /**
   * Migration 0003-98: the hourly and daily histograms of a check hold its answers only, as many cells as latency_count, row by row (one
   * per environment and bucket; `counts` are the latency_counts of the hours). Before it, histogram() counted every result, timeouts and
   * no_data rows at whatever latency it had seen before them, so the cells were the results.
   */
  const expectAnswersOnly = async (checkId: string, counts: number[]): Promise<void> => {
    for (const view of ['check_results_1h_of_org', 'uptime_daily_of_org']) {
      const stored = await db.tenant(a.orgId, ({ query }) => query(`SELECT latency_count, latency_histogram FROM ${view} WHERE check_id = $1`, [checkId]));
      const pairs = stored.map((r) => {
        const histogram: unknown = r['latency_histogram'];
        return [Number(r['latency_count']), Array.isArray(histogram) ? histogram.reduce((n: number, c: unknown) => n + Number(c), 0) : 0];
      });
      expect(pairs.map(([count]) => count).sort((x = 0, y = 0) => x - y), view).toEqual(counts);
      for (const [count, cells] of pairs) expect(cells, view).toBe(count);
    }
  };

  it('T-323: a mixed bucket (19 timeouts over two environments + 1 answer at 5000 ms in one hour) has a p95 of the answer, not of the timeouts', async () => {
    const mixed = await newCheck();
    const hour = new Date();
    hour.setUTCMinutes(0, 0, 0);
    const start = hour.getTime() - 2 * HOUR;
    const at = (envId: string, second: number, outcome: NewResult['outcome'], latency: number | null): NewResult => ({ ...row(mixed, envId, 0, outcome, latency), time: new Date(start + second * 1000) });
    await write([
      ...Array.from({ length: 10 }, (_, i) => at(a.envId, i, 'fail', null)),
      ...Array.from({ length: 9 }, (_, i) => at(devEnv, 100 + i, 'fail', null)),
      at(a.envId, 200, 'ok', 5000),
    ]);
    await expectAnswersOnly(mixed, [0, 1]);
    for (const step of ['1h', '1d']) {
      const answer = await results(mixed, `?step=${step}`);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(answer.body.points, step).toHaveLength(1);
      expect(answer.body.points[0], step).toMatchObject({ total: 20, failed: 19, avg_latency_ms: 5000, p95_latency_ms: 5000 });
      // one environment of timeouts only: nothing answered there, no p95; the other one has the answer alone
      expect((await results(mixed, `?step=${step}&env=${devEnv}`)).body.points[0], step).toMatchObject({ total: 9, p95_latency_ms: null });
      expect((await results(mixed, `?step=${step}&env=${a.envId}`)).body.points[0], step).toMatchObject({ total: 11, p95_latency_ms: 5000 });
    }
  });

  it('T-323: mostly timeouts with a few slow answers: the p95 is of the answers (800 ms), never ~95 ms', async () => {
    const slow = await newCheck();
    const hour = new Date();
    hour.setUTCMinutes(0, 0, 0);
    const start = hour.getTime() - 3 * HOUR;
    const at = (second: number, outcome: NewResult['outcome'], latency: number | null): NewResult => ({ ...row(slow, a.envId, 0, outcome, latency), time: new Date(start + second * 1000) });
    await write([...Array.from({ length: 40 }, (_, i) => at(i, 'fail', null)), at(50, 'ok', 780), at(51, 'ok', 790), at(52, 'no_data', null)]);
    await expectAnswersOnly(slow, [2]);
    const point = (await results(slow, '?step=1h')).body.points[0];
    expect(point).toMatchObject({ total: 42, failed: 40, avg_latency_ms: 785 });
    expect(point?.p95_latency_ms).toBeGreaterThanOrEqual(780);
    expect(point?.p95_latency_ms).toBeLessThanOrEqual(790);
  });

  it('results sharing an instant (a judged row, a no_data row of the same location, other locations and environments) are each served once across page boundaries', async () => {
    const tie = await newCheck();
    const at = new Date(T0 + 10 * 60_000);
    const same = (envId: string, location: string, outcome: NewResult['outcome']): NewResult => ({ ...row(tie, envId, 10, outcome, outcome === 'ok' ? 5 : null), time: at, location });
    await write([same(a.envId, 'fra', 'fail'), same(a.envId, 'fra', 'no_data'), same(a.envId, 'hel', 'ok'), same(devEnv, 'fra', 'ok'), row(tie, a.envId, 9, 'ok', 1)]);
    const key = (p: Point): string => `${p.env_id}|${p.location}|${p.outcome}`;
    const everything = (await results(tie)).body.points;
    expect(everything).toHaveLength(5);
    for (const limit of [1, 2, 3]) {
      const seen: Point[] = [];
      let cursor: string | null = null;
      for (let pages = 0; pages < 10; pages++) {
        const page: { status: number; body: Page } = await results(tie, `?limit=${String(limit)}${cursor === null ? '' : `&cursor=${cursor}`}`);
        expect(page.status, JSON.stringify(page.body)).toBe(200);
        seen.push(...page.body.points);
        cursor = page.body.next_cursor;
        if (cursor === null) break;
      }
      expect(seen.map(key), `limit ${String(limit)}`).toEqual(everything.map(key));
    }
    expect(everything.slice(0, 4).map((p) => p.time)).toEqual(Array(4).fill(at.toISOString()));
  });

  it('1d: the bucket of `from` is whole (from is rounded down to the UTC day), the days are midnight-aligned, newest first', async () => {
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const d3 = day.getTime() - 3 * 24 * 3_600_000;
    const aligned = await newCheck();
    const at = (ms: number, outcome: NewResult['outcome'], latency: number | null): NewResult => ({ ...row(aligned, a.envId, 0, outcome, latency), time: new Date(ms) });
    await write([at(d3 + 3_600_000, 'ok', 10), at(d3 + 23 * 3_600_000, 'fail', null), at(d3 + 36 * 3_600_000, 'ok', 20)]);
    // From the middle of the first day: its two rows are in the first bucket all the same.
    const answer = await results(aligned, `?step=1d&from=${new Date(d3 + 12 * 3_600_000).toISOString()}`);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body.points.map((p) => [p.time, p.total, p.failed])).toEqual([
      [new Date(d3 + 24 * 3_600_000).toISOString(), 1, 0],
      [new Date(d3).toISOString(), 2, 1],
    ]);
    // A window that starts after the first day has begun but before its end still sees it; one that starts the next day does not.
    expect((await results(aligned, `?step=1d&from=${new Date(d3 + 24 * 3_600_000).toISOString()}`)).body.points.map((p) => p.time)).toEqual([new Date(d3 + 24 * 3_600_000).toISOString()]);
  });

  it('the check of another company is a 404, whoever asks', async () => {
    const other = await createPerson(db);
    const company = await createCompany(db, other);
    const otherSvc = (await call('/services', { method: 'POST', user: other, org: company, body: { name: 'theirs', type: 'http', envs: [{ env_id: company.envId, base_url: null, enabled: true }] } })).body['id'] as string;
    const theirs = await newCheck(other, company, otherSvc);
    expect((await results(theirs)).body.error?.code).toBe('not_found');
    expect((await results(theirs, '?step=1h')).status).toBe(404);
    expect((await call(`/checks/${theirs}/results`, { user: other, org: company })).status).toBe(200);
  });

  it('refuses a window that is empty or too long, a step or cursor that is not valid; a time window narrows', async () => {
    expect((await results(both, `?from=${new Date(T0 + 3_600_000).toISOString()}&to=${new Date(T0).toISOString()}`)).body.error).toMatchObject({ code: 'validation_failed', field: 'query.from' });
    expect((await results(both, `?from=${new Date(T0 - 40 * 24 * 3_600_000).toISOString()}`)).body.error?.code).toBe('validation_failed');
    expect((await results(both, '?step=5m')).status).toBe(400);
    expect((await results(both, '?cursor=garbage')).body.error).toMatchObject({ code: 'validation_failed', field: 'query.cursor' });
    const narrow = await results(both, `?from=${new Date(T0 + 2 * 60_000).toISOString()}&to=${new Date(T0 + 4 * 60_000).toISOString()}`);
    expect(narrow.body.points.map((p) => p.outcome)).toEqual(['ok', 'fail']);
  });
});

describe('limits of unconfirmed domains (Q-06)', () => {
  let b: Company;
  let bEnv: string;
  const tcpBody = (host: string, extra: Record<string, unknown> = {}) => ({ kind: 'tcp', config: { host, port: 25 }, run_from: ['fra'], min_locations: 1, interval_s: 300, timeout_ms: 5000, ...extra });
  const post = (svc: string, body: unknown) => call(`/services/${svc}/checks`, { method: 'POST', body, org: b });
  const service = async (name: string, baseUrl: string | null = null): Promise<string> => {
    const answer = await call('/services', { method: 'POST', body: { name, type: 'http', envs: [{ env_id: b.envId, base_url: baseUrl, enabled: true }] }, org: b });
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    return answer.body['id'] as string;
  };

  beforeAll(async () => {
    b = await createCompany(db, owner);
    bEnv = b.envId;
    await confirm(b, 'confirmed.example.org');
  });

  it('an unconfirmed host below the interval limit: domain_not_verified on body.interval_s; at the limit and on a confirmed host it passes', async () => {
    const svc = await service('interval');
    const short = await post(svc, tcpBody('free.example.net', { interval_s: 299 }));
    expect(short.status).toBe(409);
    expect(short.body.error).toMatchObject({ code: 'domain_not_verified', field: 'body.interval_s' });
    expect((await post(svc, tcpBody('free.example.net', { interval_s: 300 }))).status).toBe(201);
    // A confirmed domain covers its subdomains and its own name; the interval is free there.
    expect((await post(svc, tcpBody('confirmed.example.org', { interval_s: 30 }))).status).toBe(201);
    expect((await post(svc, tcpBody('db.confirmed.example.org', { interval_s: 30 }))).status).toBe(201);
    // badconfirmed.example.org is not below confirmed.example.org.
    expect((await post(svc, tcpBody('badconfirmed.example.org', { interval_s: 30 }))).body.error).toMatchObject({ code: 'domain_not_verified' });
    // Nothing was stored by a refusal.
    const hosts = (await listOfB(svc)).map((c) => c.config['host']);
    expect(hosts.sort()).toEqual(['confirmed.example.org', 'db.confirmed.example.org', 'free.example.net']);
  });

  const listOfB = async (svc: string) => (await call(`/services/${svc}/checks`, { org: b })).body as unknown as { id: string; kind: string; config: Record<string, unknown>; interval_s: number }[];

  it('an HTTP check: every environment address is judged; its SSL checks count too', async () => {
    const svc = await service('web', 'https://web.example.net');
    const fast = await post(svc, { ...http(), interval_s: 30 });
    expect(fast.body.error).toMatchObject({ code: 'domain_not_verified', field: 'body.interval_s' });
    expect((await post(svc, { ...http(), interval_s: 300 })).status).toBe(201);
    expect((await listOfB(svc)).map((c) => c.kind).sort()).toEqual(['http', 'ssl']);
  });

  it('a check on agents only is exempt (AGENT_CHECKS_EXEMPT); changing it to a cloud location is judged again', async () => {
    const agentId = await db.tenant(b.orgId, async ({ models, transaction, orgId }) => (await models.Agent.create({ orgId, name: 'edge', tokenHash: randomBytes(32), envIds: [bEnv], status: 'online' }, { transaction })).id);
    const svc = await service('agents');
    const created = await post(svc, tcpBody('inside.example.net', { interval_s: 30, run_from: [`agent:${agentId}`] }));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body['id'] as string;
    const toCloud = await call(`/checks/${id}`, { method: 'PATCH', body: { kind: 'tcp', run_from: ['fra', `agent:${agentId}`] }, org: b });
    expect(toCloud.body.error).toMatchObject({ code: 'domain_not_verified', field: 'body.interval_s' });
    expect((await call(`/checks/${id}`, { method: 'PATCH', body: { kind: 'tcp', run_from: ['fra'], interval_s: 300 }, org: b })).status).toBe(200);
  });

  it('a change is judged again: interval down, host change; a change of the severity only is not', async () => {
    const svc = await service('change');
    const id = (await post(svc, tcpBody('change.example.net'))).body['id'] as string;
    const patch = (body: Record<string, unknown>) => call(`/checks/${id}`, { method: 'PATCH', body: { kind: 'tcp', ...body }, org: b });
    expect((await patch({ interval_s: 60 })).body.error).toMatchObject({ code: 'domain_not_verified', field: 'body.interval_s' });
    expect((await patch({ interval_s: 600 })).status).toBe(200);
    expect((await patch({ config: { host: 'other.example.net', port: 25 }, interval_s: 60 })).body.error).toMatchObject({ code: 'domain_not_verified' });
    expect((await patch({ severity: 'warning' })).status).toBe(200);
    // Moving to a confirmed host frees the interval.
    expect((await patch({ config: { host: 'a.confirmed.example.org', port: 25 }, interval_s: 30 })).status).toBe(200);
  });

  it('the 21st unconfirmed check of a company is limit_reached; two saves at once never both pass; a confirmed host and deleting free a place', async () => {
    // A company of its own: the count starts at zero.
    const c = await createCompany(db, owner);
    await confirm(c, 'confirmed.example.org');
    const mk = async (name: string): Promise<string> => {
      const answer = await call('/services', { method: 'POST', body: { name, type: 'http', envs: [{ env_id: c.envId, base_url: null, enabled: true }] }, org: c });
      return answer.body['id'] as string;
    };
    const put = (svc: string, host: string, extra: Record<string, unknown> = {}) => call(`/services/${svc}/checks`, { method: 'POST', body: tcpBody(host, extra), org: c });
    const [s1, s2, s3] = [await mk('c1'), await mk('c2'), await mk('c3')] as [string, string, string];
    const first = await put(s1, 'fill0.example.net');
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    for (let i = 1; i < 19; i += 1) expect((await put(s1, `fill${String(i)}.example.net`)).status).toBe(201);
    // 19 now; two saves of two services at once: one takes the 20th place, the other is refused.
    const [x, y] = await Promise.all([put(s2, 'race-a.example.net'), put(s3, 'race-b.example.net')]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    expect((x.status === 201 ? y : x).body.error).toMatchObject({ code: 'limit_reached' });
    expect((await put(s2, 'late.example.net')).body.error).toMatchObject({ code: 'limit_reached' });
    // A confirmed host is neither counted nor limited.
    expect((await put(s2, 'ok.confirmed.example.org', { interval_s: 30 })).status).toBe(201);
    // Deleting one frees a place.
    expect((await call(`/checks/${first.body['id'] as string}`, { method: 'DELETE', org: c })).status).toBe(204);
    expect((await put(s2, 'late.example.net')).status).toBe(201);
  });

  /** A company with a confirmed domain, a service without an address and `count` unconfirmed TCP checks (interval 300). */
  async function companyWith(count: number, baseUrl: string | null = null): Promise<{ c: Company; svc: string; put: (host: string, extra?: Record<string, unknown>) => Promise<Answer> }> {
    const c = await createCompany(db, owner);
    await confirm(c, 'confirmed.example.org');
    const made = await call('/services', { method: 'POST', body: { name: 'svc', type: 'http', envs: [{ env_id: c.envId, base_url: baseUrl, enabled: true }] }, org: c });
    const svc = made.body['id'] as string;
    const put = (host: string, extra: Record<string, unknown> = {}) => call(`/services/${svc}/checks`, { method: 'POST', body: tcpBody(host, extra), org: c });
    for (let i = 0; i < count; i += 1) expect((await put(`fill${String(i)}.example.net`)).status).toBe(201);
    return { c, svc, put };
  }

  it('the 21st check reached through the SSL check of an HTTP check is limit_reached and nothing is stored', async () => {
    const { c, svc } = await companyWith(19, 'https://web.example.net');
    // The HTTP check is the 20th, its SSL check would be the 21st: the whole save is refused.
    const answer = await call(`/services/${svc}/checks`, { method: 'POST', body: { ...http(), interval_s: 300 }, org: c });
    expect(answer.status).toBe(409);
    expect(answer.body.error).toMatchObject({ code: 'limit_reached' });
    const kinds = ((await call(`/services/${svc}/checks`, { org: c })).body as unknown as { kind: string }[]).map((x) => x.kind);
    expect(kinds).toHaveLength(19);
    expect(kinds.every((k) => k === 'tcp')).toBe(true);
  });

  it('a severity-only change of an HTTP check at the limit is not judged and adds no SSL check', async () => {
    const { c, svc } = await companyWith(18, 'https://web.example.net');
    const created = await call(`/services/${svc}/checks`, { method: 'POST', body: { ...http(), interval_s: 300 }, org: c });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const list = async () => (await call(`/services/${svc}/checks`, { org: c })).body as unknown as { id: string; kind: string }[];
    const ssl = (await list()).find((x) => x.kind === 'ssl');
    expect(ssl).toBeDefined();
    expect((await call(`/checks/${ssl?.id ?? ''}`, { method: 'DELETE', org: c })).status).toBe(204);
    // 19 now; one more fills the company to 20, and the SSL check would be the 21st.
    expect((await call(`/services/${svc}/checks`, { method: 'POST', body: tcpBody('last.example.net'), org: c })).status).toBe(201);
    const patched = await call(`/checks/${created.body['id'] as string}`, { method: 'PATCH', body: { kind: 'http', severity: 'warning' }, org: c });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect((await list()).some((x) => x.kind === 'ssl')).toBe(false);
  });

  it('a change that resends the same config (keys in another order, host in another case) is not judged', async () => {
    const { c, svc, put } = await companyWith(20);
    // A 21st check that is there already (saved before the limits existed): judged only if its reach changes.
    const legacy = await db.tenant(c.orgId, async ({ models, transaction, orgId }) =>
      (await models.Check.create({ orgId, serviceId: svc, kind: 'tcp', config: { host: 'legacy.example.net', port: 25 }, intervalS: 300, timeoutMs: 5000, severity: 'critical', runFrom: ['fra'], envIds: null, flapN: 2, flapM: 3, minLocations: 1 }, { transaction })).id,
    );
    expect((await put('refused.example.net')).body.error).toMatchObject({ code: 'limit_reached' });
    const patch = (body: Record<string, unknown>) => call(`/checks/${legacy}`, { method: 'PATCH', body: { kind: 'tcp', ...body }, org: c });
    expect((await patch({ config: { port: 25, host: 'LEGACY.Example.NET' } })).status).toBe(200);
    expect((await patch({ interval_s: 300, run_from: ['fra'] })).status).toBe(200);
    expect((await patch({ interval_s: 600 })).body.error).toMatchObject({ code: 'limit_reached' });
  });

  it('a multi-host check: one unconfirmed broker puts the whole check under the limits', async () => {
    const { c, svc } = await companyWith(0);
    const kafka = (brokers: string[], interval: number) => ({ kind: 'kafka', config: { brokers, tls: true, min_brokers: 1, groups: '*' }, run_from: ['fra'], min_locations: 1, interval_s: interval, timeout_ms: 5000 });
    const post = (body: unknown) => call(`/services/${svc}/checks`, { method: 'POST', body, org: c });
    expect((await post(kafka(['k1.confirmed.example.org:9092', 'k2.example.net:9092'], 30))).body.error).toMatchObject({ code: 'domain_not_verified', field: 'body.interval_s' });
    expect((await post(kafka(['k1.confirmed.example.org:9092', 'k2.confirmed.example.org:9092'], 30))).status).toBe(201);
    expect((await post(kafka(['k1.confirmed.example.org:9092', 'k2.example.net:9092'], 300))).status).toBe(201);
  });
});

describe('the scan cap of the count fails closed', () => {
  /** An API on the same database whose count looks at `cap` checks at most, and a caller of it. */
  async function cappedApi(cap: number): Promise<{ app: INestApplication; send: (org: Company, method: string, path: string, body: unknown) => Promise<Answer> }> {
    const capped = await createApi({
      database: db,
      keyring: parseKeyring(KEY),
      logger: createLogger(() => undefined),
      modules: [
        services,
        secrets,
        tokens,
        ws,
        { name: 'checks', module: checksModule({ dns, dialer, clock: systemClock, policy: cloudPolicy(), families: [4] }, new TestRuns(), cap) },
        { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] },
      ],
    });
    await capped.listen(0, '127.0.0.1');
    const url = (await capped.getUrl()).replace('[::1]', '127.0.0.1');
    const send = async (org: Company, method: string, path: string, body: unknown): Promise<Answer> => {
      const response = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: { 'x-dozor-org': org.slug, [USER_HEADER]: owner.userId, 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, retryAfter: null, cacheControl: null, body: (await response.json()) as Answer['body'] };
    };
    return { app: capped, send };
  }
  const tcpOf = (host: string, extra: Record<string, unknown> = {}) => ({ kind: 'tcp', config: { host, port: 25 }, run_from: ['fra'], min_locations: 1, interval_s: 300, timeout_ms: 5000, ...extra });

  it('a company with more checks than the cap is at the limit for an unconfirmed host, not for a confirmed one', async () => {
    const other = await createCompany(db, owner);
    await confirm(other, 'confirmed.example.org');
    const { app: capped, send } = await cappedApi(5);
    try {
      const svc = (await send(other, 'POST', '/services', { name: 'cap', type: 'http', envs: [{ env_id: other.envId, base_url: null, enabled: true }] })).body['id'] as string;
      const tcp = (host: string) => send(other, 'POST', `/services/${svc}/checks`, tcpOf(host));
      // Confirmed hosts: many checks, never counted.
      for (let i = 0; i < 6; i += 1) expect((await tcp(`h${String(i)}.confirmed.example.org`)).status).toBe(201);
      // More checks than the cap are there, so the count is unknown: an unconfirmed host is refused although none is unconfirmed.
      expect((await tcp('unknown.example.net')).body.error).toMatchObject({ code: 'limit_reached' });
      expect((await tcp('again.confirmed.example.org')).status).toBe(201);
    } finally {
      await capped.close();
    }
  });

  it('the overflow is seen on the rows as loaded: the changed check and an agent-only check among the oldest do not hide it', async () => {
    const other = await createCompany(db, owner);
    await confirm(other, 'confirmed.example.org');
    const agentId = await db.tenant(other.orgId, async ({ models, transaction, orgId }) => (await models.Agent.create({ orgId, name: 'edge', tokenHash: randomBytes(32), envIds: [other.envId], status: 'online' }, { transaction })).id);
    const { app: capped, send } = await cappedApi(5);
    try {
      const svc = (await send(other, 'POST', '/services', { name: 'cap2', type: 'http', envs: [{ env_id: other.envId, base_url: null, enabled: true }] })).body['id'] as string;
      const post = (body: unknown) => send(other, 'POST', `/services/${svc}/checks`, body);
      // The oldest two rows: the check that is changed below, and an agent-only one (exempt, so dropped from the count).
      const changed = await post(tcpOf('changed.example.net'));
      expect(changed.status, JSON.stringify(changed.body)).toBe(201);
      expect((await post(tcpOf('inside.example.net', { run_from: [`agent:${agentId}`] }))).status).toBe(201);
      // Five more rows on a confirmed host: 7 rows, cap 5; none of them is unconfirmed.
      for (let i = 0; i < 5; i += 1) expect((await post(tcpOf(`h${String(i)}.confirmed.example.org`))).status).toBe(201);
      const patched = await send(other, 'PATCH', `/checks/${changed.body['id'] as string}`, { kind: 'tcp', interval_s: 600 });
      expect(patched.body.error).toMatchObject({ code: 'limit_reached' });
    } finally {
      await capped.close();
    }
  });
});
