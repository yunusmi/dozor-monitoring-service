// T-272 against the real database of a slot: the DNS look-up of POST /status-pages/{id}/verify-domain holds no pooled connection and no
// transaction (the API runs on a pool of ONE connection), and its looks share the gate and the caps of POST /domains/{id}/verify: the
// modules are built as the running API builds them (VERIFY_GATE, VERIFY_CAPS by default), with a stand-in for the DNS look-up.
import 'reflect-metadata';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createAppDatabase, parseDatabaseUrl } from '@dozor/database/client';
import { defineCoreModels } from '@dozor/database/models/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import { type ApiDatabase, type AuthRequest, type Authenticator, type Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { ProbeSlots } from '../../app/probe-steps.ts';
import { VERIFY_GATE } from '../domains/gate.ts';
import { domainsModule } from '../domains/module.ts';
import { VERIFY_CAPS, VERIFY_POLICY } from '../domains/policy.ts';
import type { DomainVerifier, VerifyOutcome, VerifyRequest } from '../domains/verifier.ts';
import { statusModule } from './module.ts';

const USER_HEADER = 'x-test-user';
const APPLICATION = 'dozor-api-it-t272';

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

interface PgClient {
  connect: () => Promise<void>;
  query: (sql: string, values?: unknown[]) => Promise<{ rows: { n?: number }[] }>;
  end: () => Promise<void>;
}

/** A look-up of a name with a latch waits for it (a slow DNS server); the outcome is per name, `not_found` by default. */
class StandInVerifier implements DomainVerifier {
  readonly outcomes = new Map<string, VerifyOutcome>();
  readonly seen: string[] = [];
  readonly latches = new Map<string, Promise<void>>();
  async verify(request: VerifyRequest): Promise<VerifyOutcome> {
    this.seen.push(request.domain);
    await this.latches.get(request.domain);
    return this.outcomes.get(request.domain) ?? 'not_found';
  }
}

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown> & { error?: { code: string; message: string } };
}

let fixtures: ApiDatabase;
let small: ApiDatabase;
let app: INestApplication;
let base: string;
let now = new Date(Date.UTC(2026, 11, 10, 12, 0, 0));
const verifier = new StandInVerifier();
const probes = new ProbeSlots();
let a: Company;
let b: Company;
let c: Company;
/** The owner of each company, and a second admin of `a` (so a refusal is not the per-caller cap). */
const owners = new Map<string, Person>();
let adminA: Person;

async function call(path: string, company: Company, options: { method?: string; body?: unknown; user?: Person } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const user = options.user ?? owners.get(company.orgId);
  if (user === undefined) throw new Error('no owner of the company');
  const headers: Record<string, string> = { 'x-dozor-org': company.slug, [USER_HEADER]: user.userId };
  if (method === 'POST') headers['idempotency-key'] = randomUUID();
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  let body: Answer['body'] = {};
  try {
    body = text === '' ? {} : (JSON.parse(text) as Answer['body']);
  } catch {
    body = {};
  }
  return { status: response.status, text, body };
}

/** A status page of the company naming `domain` (its domain row is made with it). */
async function page(company: Company, domain: string): Promise<string> {
  const answer = await call('/status-pages', company, { method: 'POST', body: { name: 'T-272', slug: `t272-${randomUUID().slice(0, 8)}`, custom_domain: domain, components: [] } });
  expect(answer.status, answer.text).toBe(201);
  return String(answer.body['id']);
}

/** A domain of the company in the domains screen. */
async function domain(company: Company, name: string): Promise<string> {
  const answer = await call('/domains', company, { method: 'POST', body: { domain: name, method: 'dns' } });
  expect(answer.status, answer.text).toBe(201);
  return String(answer.body['id']);
}

const verifyPage = (company: Company, id: string, user?: Person): Promise<Answer> => call(`/status-pages/${id}/verify-domain`, company, { method: 'POST', ...(user === undefined ? {} : { user }) });
const verifyDomain = (company: Company, id: string, user?: Person): Promise<Answer> => call(`/domains/${id}/verify`, company, { method: 'POST', ...(user === undefined ? {} : { user }) });

function latch(name: string): () => void {
  let open: () => void = () => undefined;
  verifier.latches.set(name, new Promise<void>((resolve) => (open = resolve)));
  return () => {
    open();
    verifier.latches.delete(name);
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(condition()).toBe(true);
}

/** Connections of the API's pool (by its application name): those in a transaction, and all of them. Own connection, not the pool's. */
async function poolState(): Promise<{ inTransaction: number; connections: number }> {
  const { Client } = createRequire(`${DATABASE_PACKAGE}package.json`)('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: url('dozor_app') });
  await client.connect();
  try {
    const open = await client.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND xact_start IS NOT NULL', [APPLICATION]);
    const all = await client.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1', [APPLICATION]);
    return { inTransaction: open.rows[0]?.n ?? -1, connections: all.rows[0]?.n ?? -1 };
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  fixtures = appDatabase();
  small = createAppDatabase(
    { ...parseDatabaseUrl(url('dozor_app')), tls: false, poolMax: 1, acquireTimeoutMs: 10_000, connectTimeoutMs: 15_000, scopeTimeoutMs: 30_000, applicationName: APPLICATION },
    defineCoreModels,
  );
  for (const assign of [(x: Company) => (a = x), (x: Company) => (b = x), (x: Company) => (c = x)]) {
    const owner = await createPerson(fixtures);
    const company = await createCompany(fixtures, owner);
    owners.set(company.orgId, owner);
    assign(company);
  }
  adminA = await createPerson(fixtures);
  await addMember(fixtures, a, adminA, 'admin');
  app = await createApi({
    database: small,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => now,
    probes,
    // As the running API: no gate and no caps passed, so both modules take VERIFY_GATE and VERIFY_CAPS.
    modules: [
      { name: 'status', module: statusModule(verifier) },
      { name: 'domains', module: domainsModule(verifier) },
      { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] },
    ],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await small.close();
  await fixtures.close();
});

describe('verify-domain of a status page: no connection held, one gate with the domains module (T-272)', () => {
  it('while the DNS look-up waits, the pool of ONE connection is free and no transaction of the API is open', async () => {
    const name = 'pool.t272-free.com';
    const id = await page(a, name);
    now = new Date(now.getTime() + 120_000);
    verifier.outcomes.set(name, 'verified');
    const open = latch(name);
    const look = verifyPage(a, id);
    try {
      await until(() => verifier.seen.includes(name));
      const during = await poolState();
      expect(during.inTransaction).toBe(0);
      expect(during.connections).toBeLessThanOrEqual(1);
      // Served meanwhile on the same single connection: another company's list, and a write (a page) of the waiting company itself.
      const list = await call('/status-pages', b);
      expect(list.status, list.text).toBe(200);
      const other = await call('/status-pages', a, { method: 'POST', body: { name: 'Meanwhile', slug: `t272-${randomUUID().slice(0, 8)}`, components: [] } });
      expect(other.status, other.text).toBe(201);
      expect((await poolState()).inTransaction).toBe(0);
    } finally {
      open();
    }
    const answer = await look;
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ verified: true, domain_verified_at: now.toISOString() });
    expect(probes.running(VERIFY_CAPS.name)).toBe(0);
  });

  it('a look of the company running through one route refuses a look through the other (429), another company is served', async () => {
    const pageId = await page(a, 'caps-page.t272-caps.com');
    const domainId = await domain(a, 'caps-domain.t272-caps.com');
    const otherId = await domain(b, 'caps-other.t272-caps.com');
    now = new Date(now.getTime() + 120_000);
    const seenBefore = verifier.seen.length;
    // Status page first: its look-up waits; the domains route of the same company (another admin, another name) is refused.
    const openPage = latch('caps-page.t272-caps.com');
    const pageLook = verifyPage(a, pageId);
    try {
      await until(() => verifier.seen.includes('caps-page.t272-caps.com'));
      const refused = await verifyDomain(a, domainId, adminA);
      expect(refused.status, refused.text).toBe(429);
      expect(refused.body.error?.code).toBe('rate_limited');
      const served = await verifyDomain(b, otherId);
      expect(served.status, served.text).toBe(200);
    } finally {
      openPage();
    }
    expect((await pageLook).status).toBe(200);
    expect(verifier.seen.slice(seenBefore)).toEqual(['caps-page.t272-caps.com', 'caps-other.t272-caps.com']);
    // The other way round: the domains route waits; the status page route of the same company is refused.
    now = new Date(now.getTime() + 120_000);
    const openDomain = latch('caps-domain.t272-caps.com');
    const domainLook = verifyDomain(a, domainId, adminA);
    try {
      await until(() => verifier.seen.includes('caps-domain.t272-caps.com'));
      const refused = await verifyPage(a, pageId);
      expect(refused.status, refused.text).toBe(429);
      expect(refused.body.error?.code).toBe('rate_limited');
    } finally {
      openDomain();
    }
    expect((await domainLook).status).toBe(200);
    expect(verifier.seen.filter((name) => name === 'caps-page.t272-caps.com')).toHaveLength(1);
    expect(probes.running(VERIFY_CAPS.name)).toBe(0);
  });

  it('the looks per minute of a company count both routes together: alternating them does not double the rate', async () => {
    const perMinute = VERIFY_POLICY.probesPerMinutePerCompany;
    const half = Math.ceil(perMinute / 2);
    const pages: string[] = [];
    const domains: string[] = [];
    for (let i = 0; i <= half; i += 1) {
      pages.push(await page(c, `p${String(i)}.t272-rate.com`));
      domains.push(await domain(c, `d${String(i)}.t272-rate.com`));
    }
    // A fresh minute for the gate; every look below has the same `now`, so all of them are within it.
    now = new Date(now.getTime() + 120_000);
    const seenBefore = verifier.seen.length;
    for (let i = 0; i < perMinute; i += 1) {
      const index = Math.floor(i / 2);
      const answer = i % 2 === 0 ? await verifyPage(c, pages[index] ?? '') : await verifyDomain(c, domains[index] ?? '');
      expect(answer.status, `look ${String(i)}: ${answer.text}`).toBe(200);
    }
    expect(verifier.seen.length - seenBefore).toBe(perMinute);
    // Both routes refuse the next look of this minute, before any look-up; neither name has been looked at yet.
    const byPage = await verifyPage(c, pages[half] ?? '');
    expect(byPage.status, byPage.text).toBe(429);
    expect(byPage.body.error?.message).toContain('this minute');
    const byDomain = await verifyDomain(c, domains[half] ?? '');
    expect(byDomain.status, byDomain.text).toBe(429);
    expect(byDomain.body.error?.message).toContain('this minute');
    expect(verifier.seen.length - seenBefore).toBe(perMinute);
    // A minute later the company may look again.
    now = new Date(now.getTime() + 61_000);
    expect((await verifyPage(c, pages[half] ?? '')).status).toBe(200);
    expect(VERIFY_GATE.running).toBe(0);
    expect(probes.running(VERIFY_CAPS.name)).toBe(0);
  });
});
