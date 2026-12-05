// The domains module over HTTP against the real database of a slot (the shared test/vitest.integration.config.ts collects it). The
// look-up is a stand-in (no network in tests); its SSRF rules are tested in domains.test.ts.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { Domain, VerifyDomainAnswer } from './descriptors.ts';
import { UNVERIFIED_DOMAIN_LIMITS, enforceUnverifiedDomainLimits, loadVerifiedDomains } from './limits.ts';
import { OUTCOME_ACTION } from './domains.controller.ts';
import { domainsModule } from './module.ts';
import type { DomainVerifier, VerifyOutcome, VerifyRequest } from './verifier.ts';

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

/** The answer the stand-in gives next, and every request it got. */
class StandInVerifier implements DomainVerifier {
  next: VerifyOutcome = 'not_found';
  readonly seen: VerifyRequest[] = [];
  /** While set, a look-up waits for it: two requests at once. */
  gate: Promise<void> | null = null;
  verify(request: VerifyRequest): Promise<VerifyOutcome> {
    this.seen.push(request);
    const outcome = this.next;
    return (this.gate ?? Promise.resolve()).then(() => outcome);
  }
}

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string; message: string } };
}

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let now = new Date(Date.UTC(2026, 11, 5, 12, 0, 0));
const verifier = new StandInVerifier();
let owner: Person;
let admin: Person;
let engineer: Person;
let viewer: Person;
let limited: Person;
let a: Company;
let b: Company;

async function call(path: string, options: { method?: string; body?: unknown; user?: Person; company?: Company } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { 'x-dozor-org': (options.company ?? a).slug, [USER_HEADER]: (options.user ?? owner).userId };
  if (method === 'POST') headers['idempotency-key'] = randomUUID();
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

async function create(domain: string, method: 'dns' | 'file' = 'dns', company: Company = a): Promise<string> {
  const answer = await call('/domains', { method: 'POST', body: { domain, method }, company });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body['id'] as string;
}

const later = (seconds: number): void => {
  now = new Date(now.getTime() + seconds * 1000);
};

async function auditOf(company: Company, objectId: string): Promise<{ action: string; actorId: string | null; diff: unknown }[]> {
  return db.tenant(company.orgId, async ({ models, transaction }) =>
    (await models.AuditLog.findAll({ where: { objectType: 'domain', objectId }, order: [['at', 'ASC'], ['id', 'ASC']], transaction })).map((row) => ({
      action: row.action,
      actorId: row.actorId,
      diff: row.diff,
    })),
  );
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  admin = await createPerson(db);
  engineer = await createPerson(db);
  viewer = await createPerson(db);
  limited = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, owner);
  await addMember(db, a, admin, 'admin');
  await addMember(db, a, engineer, 'engineer');
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, limited, 'admin', [a.envId]);
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => now,
    modules: [{ name: 'domains', module: domainsModule(verifier) }, { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

beforeEach(() => {
  verifier.next = 'not_found';
  verifier.gate = null;
  verifier.seen.length = 0;
});

describe('domains', () => {
  it('create: normalised, with instructions, audited; the list shows it to a viewer', async () => {
    const created = await call('/domains', { method: 'POST', user: admin, body: { domain: 'Example.COM.', method: 'dns' } });
    expect(created.status).toBe(201);
    expect(Domain.safeParse(created.body).success).toBe(true);
    expect(created.body).toMatchObject({ domain: 'example.com', method: 'dns', verified: false, verified_at: null, last_checked_at: null });
    expect(created.body['instructions']).toMatchObject({ method: 'dns', target: '_dozor-verification.example.com' });
    expect(String((created.body['instructions'] as { content: string }).content)).toMatch(/^dozor-verification=[A-Za-z0-9_-]{43}$/);
    const id = created.body['id'] as string;
    const audit = await auditOf(a, id);
    expect(audit).toEqual([expect.objectContaining({ action: 'domains.create', actorId: admin.userId })]);
    expect(JSON.stringify(audit)).not.toContain('challenge');
    const list = await call('/domains', { user: viewer });
    expect(list.status).toBe(200);
    expect((list.body as unknown as { id: string }[]).map((d) => d.id)).toContain(id);
  });

  it('who may: an engineer and a viewer may not change; a member limited to environments may not even look', async () => {
    expect((await call('/domains', { method: 'POST', user: engineer, body: { domain: 'eng.example.org', method: 'dns' } })).body.error?.code).toBe('forbidden');
    expect((await call('/domains', { method: 'POST', user: viewer, body: { domain: 'view.example.org', method: 'dns' } })).body.error?.code).toBe('forbidden');
    expect((await call('/domains', { user: limited })).body.error?.code).toBe('env_scope_denied');
    expect((await call('/domains', { method: 'POST', user: limited, body: { domain: 'lim.example.org', method: 'dns' } })).body.error?.code).toBe('env_scope_denied');
  });

  it('refuses internal, special-use, IP and malformed names without echoing them; a duplicate is a conflict', async () => {
    for (const domain of ['10.0.0.1', 'localhost', 'db.internal', 'printer.local', 'example.com:8080', 'a b.com', 'пример.рф']) {
      const answer = await call('/domains', { method: 'POST', body: { domain, method: 'file' } });
      expect(answer.status, domain).toBe(400);
      expect(answer.body.error).toMatchObject({ code: 'validation_failed', field: 'body.domain' });
      expect(answer.body.error?.message).not.toContain(domain);
    }
    expect((await call('/domains', { method: 'POST', body: { domain: 'x.com', method: 'smtp' } })).body.error?.code).toBe('validation_failed');
    await create('dup.example.net');
    const dup = await call('/domains', { method: 'POST', body: { domain: 'DUP.example.net', method: 'file' } });
    expect(dup.body.error).toMatchObject({ code: 'conflict', field: 'body.domain' });
  });

  it('a DNS proof needs room for the record below the domain', async () => {
    const long = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(45)}.com`; // 241 characters: the record name would be 261
    expect((await call('/domains', { method: 'POST', body: { domain: long, method: 'dns' } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.domain' });
    expect((await call('/domains', { method: 'POST', body: { domain: long, method: 'file' } })).status).toBe(201);
  });

  it('verify: not found, then found; the cooldown answers 429 with Retry-After; exactly at its end a look passes', async () => {
    const id = await create('proof.example.com', 'file');
    later(1);
    const first = await call(`/domains/${id}/verify`, { method: 'POST' });
    expect(first.status).toBe(200);
    expect(VerifyDomainAnswer.safeParse(first.body).success).toBe(true);
    expect(first.body).toMatchObject({ outcome: 'not_found', domain: { verified: false, last_checked_at: now.toISOString() } });
    expect(verifier.seen).toEqual([expect.objectContaining({ domain: 'proof.example.com', method: 'file' })]);
    later(29);
    const tooSoon = await call(`/domains/${id}/verify`, { method: 'POST' });
    expect(tooSoon.status).toBe(429);
    expect(tooSoon.body.error?.code).toBe('rate_limited');
    expect(tooSoon.headers.get('retry-after')).toBe('1');
    expect(verifier.seen).toHaveLength(1);
    later(1);
    verifier.next = 'verified';
    const found = await call(`/domains/${id}/verify`, { method: 'POST' });
    expect(found.body).toMatchObject({ outcome: 'verified', domain: { verified: true, verified_at: now.toISOString() } });
    const audit = await auditOf(a, id);
    // T-202: each look is audited twice, its stamp in the request (before the look-up) and its outcome in the short step after it.
    expect(audit.map((e) => e.action)).toEqual(['domains.create', 'domains.verify', OUTCOME_ACTION, 'domains.verify', OUTCOME_ACTION]);
    expect(audit[4]?.diff).toMatchObject({ after: { verified_at: now.toISOString(), outcome: 'verified' } });
    expect(JSON.stringify(audit[3]?.diff)).not.toContain('verified_at');
  });

  it('a proof that is gone revokes the confirmation; an unreachable name changes nothing', async () => {
    const id = await create('gone.example.com');
    verifier.next = 'verified';
    later(60);
    const confirmedAt = now.toISOString();
    expect((await call(`/domains/${id}/verify`, { method: 'POST' })).body).toMatchObject({ domain: { verified: true } });
    later(60);
    verifier.next = 'unreachable';
    expect((await call(`/domains/${id}/verify`, { method: 'POST' })).body).toMatchObject({ outcome: 'unreachable', domain: { verified: true, verified_at: confirmedAt } });
    later(60);
    verifier.next = 'not_found';
    expect((await call(`/domains/${id}/verify`, { method: 'POST' })).body).toMatchObject({ outcome: 'not_found', domain: { verified: false, verified_at: null } });
  });

  it('two looks at once: the second is refused at once (429, Retry-After), before any lock; one request to the target', async () => {
    const id = await create('race.example.com');
    const other = await create('race-other.example.com');
    later(60);
    let open: () => void = () => undefined;
    verifier.gate = new Promise((resolve) => (open = resolve));
    const one = call(`/domains/${id}/verify`, { method: 'POST' });
    for (let i = 0; i < 100 && verifier.seen.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(verifier.seen).toHaveLength(1);
    // The first look-up is still running: the same domain and another domain of the company are refused without waiting for it.
    for (const target of [id, other]) {
      const refused = await call(`/domains/${target}/verify`, { method: 'POST' });
      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe('rate_limited');
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    }
    expect(verifier.seen).toHaveLength(1);
    open();
    expect((await one).status).toBe(200);
    expect(verifier.seen).toHaveLength(1);
  });

  it('deleting and creating a domain again does not skip the cooldown of its name', async () => {
    const id = await create('again.example.com');
    later(60);
    expect((await call(`/domains/${id}/verify`, { method: 'POST' })).status).toBe(200);
    expect((await call(`/domains/${id}`, { method: 'DELETE' })).status).toBe(204);
    const recreated = await create('again.example.com');
    const refused = await call(`/domains/${recreated}/verify`, { method: 'POST' });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('30');
    expect(verifier.seen).toHaveLength(1);
    later(30);
    expect((await call(`/domains/${recreated}/verify`, { method: 'POST' })).status).toBe(200);
  });

  it('another company does not see, verify or delete the domain; it may have the same name itself', async () => {
    const id = await create('shared.example.com');
    expect(((await call('/domains', { company: b })).body as unknown as { id: string }[]).map((d) => d.id)).not.toContain(id);
    expect((await call(`/domains/${id}/verify`, { method: 'POST', company: b })).body.error?.code).toBe('not_found');
    expect((await call(`/domains/${id}`, { method: 'DELETE', company: b })).body.error?.code).toBe('not_found');
    const other = await create('shared.example.com', 'dns', b);
    expect(other).not.toBe(id);
  });

  it('delete: gone, audited; a second delete is not found', async () => {
    const id = await create('bye.example.com');
    const deleted = await call(`/domains/${id}`, { method: 'DELETE', user: admin });
    expect(deleted.status).toBe(204);
    expect(((await call('/domains')).body as unknown as { id: string }[]).map((d) => d.id)).not.toContain(id);
    expect((await call(`/domains/${id}`, { method: 'DELETE' })).body.error?.code).toBe('not_found');
    expect((await auditOf(a, id)).map((e) => e.action)).toEqual(['domains.create', 'domains.delete']);
  });

  it('the limits read only confirmed domains of the company, in its transaction', async () => {
    const id = await create('limits.example.com', 'dns');
    const target = { host: 'api.limits.example.com', intervalSeconds: 60, existingUnverifiedChecks: 0 };
    await expect(db.tenant(a.orgId, (tenant) => enforceUnverifiedDomainLimits(tenant, target))).rejects.toMatchObject({ code: 'domain_not_verified' });
    verifier.next = 'verified';
    later(60);
    await call(`/domains/${id}/verify`, { method: 'POST' });
    await expect(db.tenant(a.orgId, (tenant) => enforceUnverifiedDomainLimits(tenant, target))).resolves.toBeUndefined();
    // Company b has no such domain confirmed.
    await expect(db.tenant(b.orgId, (tenant) => enforceUnverifiedDomainLimits(tenant, target))).rejects.toMatchObject({ code: 'domain_not_verified' });
    const verified = await db.tenant(a.orgId, (tenant) => loadVerifiedDomains(tenant));
    expect(verified).toContainEqual({ domain: 'limits.example.com', method: 'dns' });
    expect(verified.every((d) => d.domain !== 'proof.example.org')).toBe(true);
    await expect(
      db.tenant(a.orgId, (tenant) => enforceUnverifiedDomainLimits(tenant, { host: 'x.org', intervalSeconds: 300, existingUnverifiedChecks: UNVERIFIED_DOMAIN_LIMITS.maxChecksPerCompany })),
    ).rejects.toMatchObject({ code: 'limit_reached' });
  });

  it(`at most 100 domains per company`, async () => {
    const c = await createCompany(db, owner);
    await db.tenant(c.orgId, async ({ models, transaction, orgId }) => {
      for (let i = 0; i < 100; i += 1) {
        await models.DomainVerification.create({ orgId, domain: `d${String(i)}.example.com`, method: 'dns', challenge: 'c'.repeat(43) }, { transaction });
      }
    });
    const refused = await call('/domains', { method: 'POST', company: c, body: { domain: 'one-more.example.com', method: 'dns' } });
    expect(refused.body.error?.code).toBe('limit_reached');
    const list = await call('/domains', { company: c });
    expect((list.body as unknown as unknown[]).length).toBe(100);
  });
});
