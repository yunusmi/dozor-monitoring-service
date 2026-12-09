// The limits of unconfirmed domains (Q-06) after changes that are not a save of a check (T-213), over HTTP against the real database of
// a slot: an address set, an environment copied or restored, a confirmed domain deleted. Each company of a test is its own, so the
// count of unconfirmed checks of one test never leaks into another.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { UNVERIFIED_DOMAIN_LIMITS } from '../domains/limits.ts';
import { domainsModule } from '../domains/module.ts';
import type { DomainVerifier, VerifyOutcome } from '../domains/verifier.ts';
import { apiModule as ws } from '../ws/module.ts';
import { apiModule as services } from './module.ts';

const USER_HEADER = 'x-test-user';
/** The scan of the count when a domain is deleted, lowered so that the fail-closed path is reachable with a few rows. */
const DOMAIN_SCAN = 40;
const CAP = UNVERIFIED_DOMAIN_LIMITS.maxChecksPerCompany;
const MIN = UNVERIFIED_DOMAIN_LIMITS.minIntervalSeconds;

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

const neverLooks: DomainVerifier = { verify: (): Promise<VerifyOutcome> => Promise.resolve('not_found') };

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string } };
}

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;

async function call(company: Company, path: string, options: { method?: string; body?: unknown } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { 'x-dozor-org': company.slug, [USER_HEADER]: owner.userId };
  if (method === 'POST') headers['idempotency-key'] = randomUUID();
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

/** A company with example.com confirmed (DNS: its subdomains too). */
async function company(): Promise<Company> {
  const c = await createCompany(db, owner);
  await confirm(c, 'example.com');
  return c;
}

async function confirm(c: Company, domain: string, verified = true): Promise<string> {
  return db.tenant(c.orgId, async ({ models, transaction, orgId }) =>
    (await models.DomainVerification.create({ orgId, domain, method: 'dns', challenge: 'c'.repeat(43), verifiedAt: verified ? new Date() : null }, { transaction })).id,
  );
}

async function newEnv(c: Company, key: string): Promise<string> {
  return db.tenant(c.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: key, key, oncallEnabled: false }, { transaction })).id);
}

/** A service with rows written as they are (no judgement): the state before the change under test. */
async function service(c: Company, name: string, envs: [string, string | null, boolean][]): Promise<string> {
  return db.tenant(c.orgId, async ({ models, transaction, orgId }) => {
    const row = await models.Service.create({ orgId, name, type: 'http' }, { transaction });
    for (const [envId, baseUrl, enabled] of envs) await models.ServiceEnv.create({ orgId, serviceId: row.id, envId, baseUrl, enabled }, { transaction });
    return row.id;
  });
}

async function http(c: Company, serviceId: string, intervalS: number, extra: { envIds?: string[] | null; runFrom?: string[] } = {}): Promise<string> {
  return db.tenant(c.orgId, async ({ models, transaction, orgId }) =>
    (await models.Check.create({ orgId, serviceId, kind: 'http', config: {}, intervalS, runFrom: extra.runFrom ?? ['fra'], envIds: extra.envIds ?? null }, { transaction })).id,
  );
}

async function tcp(c: Company, serviceId: string, host: string, count: number, intervalS = MIN, runFrom: string[] = ['fra']): Promise<void> {
  await db.tenant(c.orgId, ({ models, transaction, orgId }) =>
    models.Check.bulkCreate(Array.from({ length: count }, (_, i) => ({ orgId, serviceId, kind: 'tcp' as const, config: { host, port: 1000 + i }, intervalS, runFrom })), { transaction }),
  );
}

async function setIntervalOf(c: Company, checkId: string, intervalS: number): Promise<void> {
  await db.tenant(c.orgId, ({ models, transaction }) => models.Check.update({ intervalS }, { where: { id: checkId }, transaction }));
}

async function baseUrlOf(c: Company, serviceId: string, envId: string): Promise<string | null | undefined> {
  return db.tenant(c.orgId, async ({ models, transaction }) => (await models.ServiceEnv.findOne({ where: { serviceId, envId }, transaction }))?.baseUrl);
}

async function domainIds(c: Company): Promise<string[]> {
  return ((await call(c, '/domains')).body as unknown as { id: string }[]).map((d) => d.id);
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [services, ws, { name: 'domains', module: domainsModule(neverLooks, undefined, undefined, DOMAIN_SCAN) }, { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('an address set (PUT /services/{id}/envs/{env})', () => {
  it('a check already reaching an unconfirmed host is not judged again when another environment gets the same host; a new one is', async () => {
    const c = await company();
    const dev = await newEnv(c, 'dev');
    // A check of 120 s that already reaches legacy.other.org, with its SSL check (written before the limits existed): no SSL check is
    // planned for that host.
    const svc = await service(c, 'legacy', [[c.envId, 'https://legacy.other.org', true]]);
    await http(c, svc, 120);
    await db.tenant(c.orgId, ({ models, transaction, orgId }) =>
      models.Check.create({ orgId, serviceId: svc, kind: 'ssl', config: { host: 'legacy.other.org', port: 443, warn_days: 14, crit_days: 3 }, intervalS: 120, runFrom: ['fra'] }, { transaction }),
    );
    const put = (url: string, enabled = true) => call(c, `/services/${svc}/envs/${dev}`, { method: 'PUT', body: { base_url: url, enabled } });
    const same = await put('https://legacy.other.org/v2');
    expect(same.status, JSON.stringify(same.body)).toBe(200);
    // A host it did not reach: judged as a saved check, refused on its interval; the address stays as it was.
    expect((await put('https://new.other.org')).body.error).toMatchObject({ code: 'domain_not_verified', field: 'body.interval_s' });
    expect(await baseUrlOf(c, svc, dev)).toBe('https://legacy.other.org/v2');
    // Switched off: nothing is reached there, nothing judged; switched on again: judged.
    expect((await put('https://new.other.org', false)).status).toBe(200);
    const on = await call(c, `/services/${svc}/envs/${dev}`, { method: 'PUT', body: { base_url: 'https://new.other.org', enabled: true } });
    expect(on.body.error?.code).toBe('domain_not_verified');
  });
});

describe('an environment copied (POST /environments/{id}/copy)', () => {
  const body = (key: string, to: string, checks = true) => ({ name: key, key, rewrite: { from: '{service}.example.com', to }, copy: { checks } });
  const envKeys = async (c: Company) => ((await call(c, '/environments')).body as unknown as { key: string }[]).map((e) => e.key);

  it('a rewrite onto an unconfirmed host moves the checks that follow the service: refused, nothing is created', async () => {
    const c = await company();
    const svc = await service(c, 'shop', [[c.envId, 'https://shop.example.com', true]]);
    await http(c, svc, 120);
    const refused = await call(c, `/environments/${c.envId}/copy`, { method: 'POST', body: body('stage', '{service}.stage.other.org') });
    expect(refused.body.error, JSON.stringify(refused.body)).toMatchObject({ code: 'domain_not_verified' });
    expect(await envKeys(c)).toEqual(['production']);
    // Onto a confirmed host: copied.
    expect((await call(c, `/environments/${c.envId}/copy`, { method: 'POST', body: body('stage', '{service}-stage.example.com') })).status).toBe(201);
  });

  it('without copying checks the checks stay where they ran: nothing moved, the copy passes', async () => {
    const c = await company();
    const svc = await service(c, 'shop', [[c.envId, 'https://shop.example.com', true]]);
    await http(c, svc, 120);
    const copied = await call(c, `/environments/${c.envId}/copy`, { method: 'POST', body: body('stage', '{service}.stage.other.org', false) });
    expect(copied.status, JSON.stringify(copied.body)).toBe(201);
  });

  it('at the company cap the copy is refused with limit_reached; a check with an own list naming the source is moved too', async () => {
    const c = await company();
    const filler = await service(c, 'filler', [[c.envId, null, true]]);
    await tcp(c, filler, 'db.other.org', CAP);
    const svc = await service(c, 'shop', [[c.envId, 'https://shop.example.com', true]]);
    await http(c, svc, MIN, { envIds: [c.envId] });
    const refused = await call(c, `/environments/${c.envId}/copy`, { method: 'POST', body: body('stage', '{service}.stage.other.org') });
    expect(refused.body.error?.code).toBe('limit_reached');
    expect(await envKeys(c)).toEqual(['production']);
    // One filler fewer: the moved check is the 20th.
    await db.tenant(c.orgId, async ({ models, transaction }) => {
      const one = await models.Check.findOne({ where: { serviceId: filler }, transaction });
      await one?.destroy({ transaction });
    });
    expect((await call(c, `/environments/${c.envId}/copy`, { method: 'POST', body: body('stage', '{service}.stage.other.org') })).status).toBe(201);
  });
});

describe('an environment restored (POST /environments/{id}/restore)', () => {
  it('the checks that run in it again reach its addresses again: judged; refused, it stays archived', async () => {
    const c = await company();
    const stage = await newEnv(c, 'stage');
    const svc = await service(c, 'shop', [
      [c.envId, 'https://shop.example.com', true],
      [stage, 'https://shop.stage.other.org', true],
    ]);
    const check = await http(c, svc, 120);
    expect((await call(c, `/environments/${stage}`, { method: 'DELETE' })).status).toBe(204);
    const refused = await call(c, `/environments/${stage}/restore`, { method: 'POST' });
    expect(refused.body.error?.code).toBe('domain_not_verified');
    expect(((await call(c, '/environments/archived')).body as unknown as { id: string }[]).map((e) => e.id)).toEqual([stage]);
    await setIntervalOf(c, check, MIN);
    expect((await call(c, `/environments/${stage}/restore`, { method: 'POST' })).status).toBe(200);
  });

  it('agent-only checks are exempt (Q-06 placeholder): the restore passes', async () => {
    const c = await company();
    const stage = await newEnv(c, 'stage');
    const agent = await db.tenant(c.orgId, async ({ models, transaction, orgId }) => (await models.Agent.create({ orgId, name: 'a1', tokenHash: randomBytes(32), envIds: [c.envId, stage] }, { transaction })).id);
    const svc = await service(c, 'shop', [[stage, 'https://shop.stage.other.org', true]]);
    await http(c, svc, 30, { runFrom: [`agent:${agent}`] });
    expect((await call(c, `/environments/${stage}`, { method: 'DELETE' })).status).toBe(204);
    expect((await call(c, `/environments/${stage}/restore`, { method: 'POST' })).status).toBe(200);
  });
});

describe('a confirmed domain deleted (DELETE /domains/{id})', () => {
  it('a check of its hosts under the interval limit keeps the domain; at the limit the domain goes', async () => {
    const c = await company();
    const other = await confirm(c, 'other.org');
    const svc = await service(c, 'db', [[c.envId, null, true]]);
    await tcp(c, svc, 'db.other.org', 1, MIN - 1);
    const refused = await call(c, `/domains/${other}`, { method: 'DELETE' });
    expect(refused.body.error?.code).toBe('domain_not_verified');
    expect(await domainIds(c)).toContain(other);
    await db.tenant(c.orgId, ({ models, transaction }) => models.Check.update({ intervalS: MIN }, { where: { serviceId: svc }, transaction }));
    expect((await call(c, `/domains/${other}`, { method: 'DELETE' })).status).toBe(204);
    expect(await domainIds(c)).not.toContain(other);
  });

  it('the count: exactly the cap after the deletion passes, one more is limit_reached', async () => {
    const c = await company();
    const other = await confirm(c, 'other.org');
    const svc = await service(c, 'db', [[c.envId, null, true]]);
    await tcp(c, svc, 'db.other.org', CAP - 1);
    await tcp(c, svc, 'db.third.net', 1);
    // A check another confirmed domain still covers and an agent-only check do not count.
    await tcp(c, svc, 'db.example.com', 3);
    const agent = await db.tenant(c.orgId, async ({ models, transaction, orgId }) => (await models.Agent.create({ orgId, name: 'a1', tokenHash: randomBytes(32), envIds: [c.envId] }, { transaction })).id);
    await tcp(c, svc, 'in.other.org', 2, 30, [`agent:${agent}`]);
    const twin = await confirm(c, 'twin.org');
    // twin.org covers nothing: deleting it moves nothing, even with the company at the cap.
    expect((await call(c, `/domains/${twin}`, { method: 'DELETE' })).status).toBe(204);
    await tcp(c, svc, 'db2.other.org', 1);
    expect((await call(c, `/domains/${other}`, { method: 'DELETE' })).body.error?.code).toBe('limit_reached');
    await db.tenant(c.orgId, async ({ models, transaction }) => {
      const third = (await models.Check.findAll({ where: { serviceId: svc }, transaction })).filter((row) => row.config['host'] === 'db.third.net');
      expect(third).toHaveLength(1);
      for (const row of third) await row.destroy({ transaction });
    });
    expect((await call(c, `/domains/${other}`, { method: 'DELETE' })).status).toBe(204);
  });

  it('a domain that was never confirmed covers nothing: deleted without a judgement, also over the cap', async () => {
    const c = await company();
    const pending = await confirm(c, 'pending.org', false);
    const svc = await service(c, 'db', [[c.envId, null, true]]);
    await tcp(c, svc, 'db.pending.org', CAP + 1, 30);
    expect((await call(c, `/domains/${pending}`, { method: 'DELETE' })).status).toBe(204);
  });

  it('an HTTP check whose address the domain covered is judged too', async () => {
    const c = await company();
    const other = await confirm(c, 'other.org');
    const svc = await service(c, 'web', [[c.envId, 'https://www.other.org', true]]);
    await http(c, svc, 60);
    expect((await call(c, `/domains/${other}`, { method: 'DELETE' })).body.error?.code).toBe('domain_not_verified');
  });

  it('more checks than the scan: the count is unknown, the deletion of a confirmed domain is refused (fail closed)', async () => {
    const c = await company();
    const other = await confirm(c, 'other.org');
    const svc = await service(c, 'db', [[c.envId, null, true]]);
    await tcp(c, svc, 'db.example.com', DOMAIN_SCAN + 1);
    expect((await call(c, `/domains/${other}`, { method: 'DELETE' })).body.error?.code).toBe('limit_reached');
    expect(await domainIds(c)).toContain(other);
  });

  it('the company row first: a save that holds it is waited for and counted, never passed', async () => {
    const c = await company();
    const other = await confirm(c, 'other.org');
    const svc = await service(c, 'db', [[c.envId, null, true]]);
    await tcp(c, svc, 'db.other.org', CAP);
    let deletion: Promise<Answer> | null = null;
    // A writer that holds the company row as a save of a check does, and adds the check that tips the count.
    await db.tenant(c.orgId, async ({ models, transaction, orgId }) => {
      await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
      await models.Check.create({ orgId, serviceId: svc, kind: 'tcp', config: { host: 'db.third.net', port: 1 }, intervalS: MIN, runFrom: ['fra'] }, { transaction });
      deletion = call(c, `/domains/${other}`, { method: 'DELETE' });
      await new Promise((done) => setTimeout(done, 400));
    });
    const answer = await (deletion as unknown as Promise<Answer>);
    expect(answer.body.error?.code).toBe('limit_reached');
    expect(await domainIds(c)).toContain(other);
  });
});
