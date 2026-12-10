// T-356: a confirmation ended on the domains screen (a look that finds the proof gone, a deletion) releases the status page claims it
// covered in the same transaction and drops their names from the domain look-up of this process after the COMMIT. Over HTTP against the
// real database of a slot, with the status pages and the public look-up in the same API process; the look-up of the proof is a stand-in.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import type { SubscriptionMailer } from '../public/mail.ts';
import { publicModule } from '../public/module.ts';
import { statusModule } from '../status/module.ts';
import { UNVERIFIED_DOMAIN_LIMITS } from './limits.ts';
import { PAGE_RELEASED_ACTION } from './claims.ts';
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

/** One stand-in for both routes of a look (the domains screen and verify-domain of a page). */
class StandInVerifier implements DomainVerifier {
  next: VerifyOutcome = 'not_found';
  readonly seen: VerifyRequest[] = [];
  /** While set, a look-up waits for it. */
  latch: Promise<void> | null = null;
  async verify(request: VerifyRequest): Promise<VerifyOutcome> {
    this.seen.push(request);
    const outcome = this.next;
    await this.latch;
    return outcome;
  }
}

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown> & { error?: { code: string } };
}

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let now = new Date(Date.UTC(2026, 11, 10, 12, 0, 0));
const verifier = new StandInVerifier();
const mailer: SubscriptionMailer = { send: () => undefined };
let owner: Person;
let tag = '';

async function call(path: string, options: { method?: string; body?: unknown; company?: Company | null } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (options.company !== undefined && options.company !== null) {
    headers['x-dozor-org'] = options.company.slug;
    headers[USER_HEADER] = owner.userId;
    if (method === 'POST') headers['idempotency-key'] = randomUUID();
  }
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  let body: Answer['body'] = {};
  try {
    body = text === '' ? {} : (JSON.parse(text) as Answer['body']);
  } catch {
    body = {};
  }
  return { status: response.status, text, body };
}

const later = (seconds: number): void => {
  now = new Date(now.getTime() + seconds * 1000);
};

const lookUp = (host: string): Promise<Answer> => call(`/public/v1/domains/${host}`, { company: null });

/** A domain row of `c` written as it is (no look), confirmed now. */
async function confirmed(c: Company, domain: string, method: 'dns' | 'file' = 'dns'): Promise<string> {
  return db.tenant(c.orgId, async ({ models, transaction, orgId }) =>
    (await models.DomainVerification.create({ orgId, domain, method, challenge: 'c'.repeat(43), verifiedAt: now }, { transaction })).id,
  );
}

/** A status page of `c` named `domain` through the API: confirmed at once when a confirmed domain of `c` covers it. */
async function page(c: Company, domain: string): Promise<{ id: string; slug: string; confirmed: boolean }> {
  const slug = `rel-${randomUUID().slice(0, 8)}`;
  const created = await call('/api/v1/status-pages', { method: 'POST', company: c, body: { name: 'Release', slug, custom_domain: domain, components: [] } });
  expect(created.status, created.text).toBe(201);
  return { id: String(created.body['id']), slug, confirmed: created.body['domain_verified_at'] !== null };
}

async function claimOf(c: Company, pageId: string): Promise<Date | null> {
  const [row] = await db.tenant(c.orgId, ({ query, orgId }) => query('SELECT domain_verified_at FROM status_pages WHERE org_id = $1 AND id = $2', [orgId, pageId]));
  const value = row?.['domain_verified_at'];
  if (value === null) return null;
  if (!(value instanceof Date)) throw new Error('no such page');
  return value;
}

async function releasesOf(c: Company, pageId: string): Promise<unknown[]> {
  return db.tenant(c.orgId, async ({ models, transaction }) =>
    (await models.AuditLog.findAll({ where: { objectType: 'status_page', objectId: pageId, action: PAGE_RELEASED_ACTION }, transaction })).map((row) => row.diff),
  );
}

/** Renames the page behind the API's back: a cached look-up still names the old slug, a fresh read the new one. */
async function renameBehind(c: Company, pageId: string): Promise<string> {
  const to = `rel-${randomUUID().slice(0, 8)}`;
  await db.tenant(c.orgId, ({ query, orgId }) => query('UPDATE status_pages SET slug = $3 WHERE org_id = $1 AND id = $2', [orgId, pageId, to]));
  return to;
}

/**
 * A writer of another domain row (the stamp of a look: the company, then its row) in a transaction of its own, held until `release`.
 * It holds no page.
 */
function holdRow(c: Company, rowId: string): Promise<Held> {
  return hold(c, async (query, orgId) => {
    await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
    await query('SELECT id FROM domain_verifications WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, rowId]);
  });
}

type Query = (sql: string, params: unknown[]) => Promise<unknown>;

interface Held {
  /** The transaction: settles after `release`, with its COMMIT. */
  readonly done: Promise<unknown>;
  readonly release: () => void;
}

/** Runs `work` in a transaction of `c` of its own and keeps it open (its locks held, its writes uncommitted) until `release`. */
async function hold(c: Company, work: (query: Query, orgId: string) => Promise<unknown>): Promise<Held> {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  let locked: () => void = () => undefined;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const done = db.tenant(c.orgId, async ({ query, orgId }) => {
    await work(query, orgId);
    locked();
    await held;
  });
  await isLocked;
  return { done, release };
}

/** The request, and whether it has answered yet. */
function track(request: Promise<Answer>): { readonly answer: Promise<Answer>; answered: () => boolean } {
  let answered = false;
  const answer = request.then((value) => {
    answered = true;
    return value;
  });
  return { answer, answered: () => answered };
}

const pause = (ms: number): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));

/** A second company takes the name over: its page confirms it through verify-domain (a look that finds its own proof). */
async function takeOver(domain: string): Promise<{ answer: Answer; slug: string }> {
  const other = await createCompany(db, owner);
  const taken = await page(other, domain);
  expect(taken.confirmed).toBe(false);
  verifier.next = 'verified';
  const answer = await call(`/api/v1/status-pages/${taken.id}/verify-domain`, { method: 'POST', company: other });
  return { answer, slug: taken.slug };
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => now,
    modules: [
      { name: 'domains', module: domainsModule(verifier) },
      { name: 'status', module: statusModule(verifier) },
      { name: 'public', module: publicModule({ settings: { linkKeys: null, publicUrl: null, smtp: null }, mailer, limits: { address: { limit: 10_000, windowMs: 60_000 }, email: { limit: 100, windowMs: 60_000 } } }) },
      { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] },
    ],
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
  verifier.latch = null;
  verifier.seen.length = 0;
  tag = randomUUID().slice(0, 8);
  // Every test a minute later: no cooldown or rate of an earlier test is left (the gate is per process).
  later(120);
});

describe('a look that finds the proof gone (settleLook)', () => {
  it('releases the claims the domain covered that no other confirmed domain covers; 404 at once; the new owner confirms', async () => {
    const c = await createCompany(db, owner);
    const domain = `rev-${tag}.acme-test.com`;
    const keep = `keep.${domain}`;
    const id = await confirmed(c, domain);
    await confirmed(c, keep);
    const apex = await page(c, domain);
    const below = await page(c, `www.${domain}`);
    const kept = await page(c, keep);
    expect([apex.confirmed, below.confirmed, kept.confirmed]).toEqual([true, true, true]);
    later(60);
    for (const [host, p] of [[domain, apex], [`www.${domain}`, below], [keep, kept]] as const) expect((await lookUp(host)).body).toEqual({ page: p.slug });

    const look = await call(`/api/v1/domains/${id}/verify`, { method: 'POST', company: c });
    expect(look.status, look.text).toBe(200);
    expect(look.body).toMatchObject({ outcome: 'not_found', domain: { verified: false } });

    expect(await claimOf(c, apex.id)).toBeNull();
    expect(await claimOf(c, below.id)).toBeNull();
    expect(await claimOf(c, kept.id)).not.toBeNull();
    // The same process answers at once (the clock stands still: without the eviction the cached answers would hold for 30 s).
    expect((await lookUp(domain)).status).toBe(404);
    expect((await lookUp(`www.${domain}`)).status).toBe(404);
    expect((await lookUp(keep)).body).toEqual({ page: kept.slug });
    expect(await releasesOf(c, apex.id)).toEqual([
      { before: { domain_verified_at: expect.any(String) as unknown }, after: { domain_verified_at: null, domain, domain_id: id, reason: 'proof_gone' } },
    ]);
    expect(await releasesOf(c, kept.id)).toEqual([]);

    const { answer, slug } = await takeOver(domain);
    expect(answer.body, answer.text).toMatchObject({ verified: true });
    expect((await lookUp(domain)).body).toEqual({ page: slug });
  });

  it('a look that keeps the confirmation (found, unreachable) releases nothing and drops nothing', async () => {
    const c = await createCompany(db, owner);
    const domain = `stay-${tag}.acme-test.com`;
    const id = await confirmed(c, domain);
    const p = await page(c, domain);
    for (const outcome of ['unreachable', 'verified'] as const) {
      // Past the cooldown of the name and the age of the cached answer: the look-up below reads and caches the page as it is.
      later(31);
      const cached = (await lookUp(domain)).body;
      expect(cached).toMatchObject({ page: expect.any(String) as unknown });
      await renameBehind(c, p.id);
      verifier.next = outcome;
      const look = await call(`/api/v1/domains/${id}/verify`, { method: 'POST', company: c });
      expect(look.body, look.text).toMatchObject({ outcome, domain: { verified: true } });
      expect(await claimOf(c, p.id)).not.toBeNull();
      expect((await lookUp(domain)).body).toEqual(cached);
    }
    expect(await releasesOf(c, p.id)).toEqual([]);
  });

  it('a look refused at its settle (the row was looked at again meanwhile, 409) changes nothing and drops nothing', async () => {
    const c = await createCompany(db, owner);
    const domain = `race-${tag}.acme-test.com`;
    const id = await confirmed(c, domain);
    const p = await page(c, domain);
    expect((await lookUp(domain)).body).toEqual({ page: p.slug });
    await renameBehind(c, p.id);
    let open: () => void = () => undefined;
    verifier.latch = new Promise((resolve) => (open = resolve));
    const look = call(`/api/v1/domains/${id}/verify`, { method: 'POST', company: c });
    for (let i = 0; i < 100 && verifier.seen.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(verifier.seen).toHaveLength(1);
    // Another look (another process) stamped the row meanwhile: this one's settle belongs to nobody.
    await db.tenant(c.orgId, ({ query, orgId }) => query("UPDATE domain_verifications SET last_checked_at = last_checked_at + interval '1 second' WHERE org_id = $1 AND id = $2", [orgId, id]));
    open();
    const answer = await look;
    expect(answer.status, answer.text).toBe(409);
    expect(answer.body.error?.code).toBe('conflict');
    expect(await claimOf(c, p.id)).not.toBeNull();
    expect(await releasesOf(c, p.id)).toEqual([]);
    expect((await lookUp(domain)).body).toEqual({ page: p.slug });
    const { answer: refused } = await takeOver(domain);
    expect(refused.body.error?.code).toBe('conflict');
  });

  it('lock order of T-277: the settle of a revoke locks every domain row of the company (it waits for a writer of another one)', async () => {
    const c = await createCompany(db, owner);
    const domain = `wait-${tag}.acme-test.com`;
    const id = await confirmed(c, domain);
    const other = await confirmed(c, `other-${tag}.acme-test.org`);
    const p = await page(c, domain);
    const { done, release } = await holdRow(c, other);
    let answered = false;
    // Step 1 (the stamp) locks this row alone and passes; the settle of the revoke waits for the other row.
    const look = call(`/api/v1/domains/${id}/verify`, { method: 'POST', company: c }).then((answer) => {
      answered = true;
      return answer;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(verifier.seen).toHaveLength(1);
    expect(answered).toBe(false);
    release();
    await done;
    expect((await look).body).toMatchObject({ outcome: 'not_found', domain: { verified: false } });
    expect(await claimOf(c, p.id)).toBeNull();
  });
});

describe('a confirmed domain deleted (DELETE /domains/{id})', () => {
  it('releases the claims it covered that no other confirmed domain covers; 404 at once; the new owner confirms', async () => {
    const c = await createCompany(db, owner);
    const domain = `del-${tag}.acme-test.com`;
    const exact = `exact.${domain}`;
    const id = await confirmed(c, domain);
    // A file proof covers only its own host.
    await confirmed(c, exact, 'file');
    const apex = await page(c, domain);
    const below = await page(c, `api.${domain}`);
    const kept = await page(c, exact);
    const deeper = await page(c, `x.${exact}`);
    expect([apex.confirmed, below.confirmed, kept.confirmed, deeper.confirmed]).toEqual([true, true, true, true]);
    for (const [host, p] of [[domain, apex], [exact, kept], [`x.${exact}`, deeper]] as const) expect((await lookUp(host)).body).toEqual({ page: p.slug });

    const deleted = await call(`/api/v1/domains/${id}`, { method: 'DELETE', company: c });
    expect(deleted.status, deleted.text).toBe(204);

    expect(await claimOf(c, apex.id)).toBeNull();
    expect(await claimOf(c, below.id)).toBeNull();
    expect(await claimOf(c, deeper.id)).toBeNull();
    expect(await claimOf(c, kept.id)).not.toBeNull();
    expect((await lookUp(domain)).status).toBe(404);
    expect((await lookUp(`x.${exact}`)).status).toBe(404);
    expect((await lookUp(exact)).body).toEqual({ page: kept.slug });
    expect(await releasesOf(c, below.id)).toEqual([
      { before: { domain_verified_at: expect.any(String) as unknown }, after: { domain_verified_at: null, domain: `api.${domain}`, domain_id: id, reason: 'domain_deleted' } },
    ]);

    const { answer, slug } = await takeOver(domain);
    expect(answer.body, answer.text).toMatchObject({ verified: true });
    expect((await lookUp(domain)).body).toEqual({ page: slug });
  });

  it('a domain never confirmed is deleted without touching a claim another domain holds', async () => {
    const c = await createCompany(db, owner);
    const parent = `par-${tag}.acme-test.com`;
    await confirmed(c, parent);
    const p = await page(c, `www.${parent}`);
    expect(p.confirmed).toBe(true);
    const rows = await call('/api/v1/domains', { company: c });
    const own = (rows.body as unknown as { id: string; domain: string; verified: boolean }[]).find((row) => row.domain === `www.${parent}`);
    expect(own).toMatchObject({ verified: false });
    expect((await lookUp(`www.${parent}`)).body).toEqual({ page: p.slug });
    await renameBehind(c, p.id);
    expect((await call(`/api/v1/domains/${own?.id ?? ''}`, { method: 'DELETE', company: c })).status).toBe(204);
    expect(await claimOf(c, p.id)).not.toBeNull();
    expect((await lookUp(`www.${parent}`)).body).toEqual({ page: p.slug });
  });

  it('a deletion refused by the limits of unconfirmed domains (T-213) keeps every claim and drops nothing', async () => {
    const c = await createCompany(db, owner);
    const domain = `ref-${tag}.acme-test.com`;
    const id = await confirmed(c, domain);
    const p = await page(c, domain);
    await db.tenant(c.orgId, async ({ models, transaction, orgId }) => {
      const svc = await models.Service.create({ orgId, name: 'db', type: 'http' }, { transaction });
      await models.ServiceEnv.create({ orgId, serviceId: svc.id, envId: c.envId, baseUrl: null, enabled: true }, { transaction });
      await models.Check.create({ orgId, serviceId: svc.id, kind: 'tcp', config: { host: `db.${domain}`, port: 5432 }, intervalS: UNVERIFIED_DOMAIN_LIMITS.minIntervalSeconds - 1, runFrom: ['fra'] }, { transaction });
    });
    expect((await lookUp(domain)).body).toEqual({ page: p.slug });
    await renameBehind(c, p.id);
    const refused = await call(`/api/v1/domains/${id}`, { method: 'DELETE', company: c });
    expect(refused.body.error?.code, refused.text).toBe('domain_not_verified');
    expect(await claimOf(c, p.id)).not.toBeNull();
    expect(await releasesOf(c, p.id)).toEqual([]);
    expect((await lookUp(domain)).body).toEqual({ page: p.slug });
  });

  it('lock order of T-277: the deletion locks every domain row of the company (it waits for a look holding another one), then releases', async () => {
    const c = await createCompany(db, owner);
    const domain = `lock-${tag}.acme-test.com`;
    const id = await confirmed(c, domain);
    const other = await confirmed(c, `other-${tag}.acme-test.org`);
    const p = await page(c, domain);
    const { done, release } = await holdRow(c, other);
    let answered = false;
    const deletion = call(`/api/v1/domains/${id}`, { method: 'DELETE', company: c }).then((answer) => {
      answered = true;
      return answer;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(answered).toBe(false);
    release();
    await done;
    expect((await deletion).status).toBe(204);
    expect(await claimOf(c, p.id)).toBeNull();
  });

  it('lock order of T-277: the deletion waits for a page it covers before it serialises the company or locks any domain row', async () => {
    const c = await createCompany(db, owner);
    const domain = `page-${tag}.acme-test.com`;
    const id = await confirmed(c, domain);
    const other = await confirmed(c, `other-${tag}.acme-test.org`);
    const p = await page(c, domain);
    const { done, release } = await hold(c, (query, orgId) => query('SELECT id FROM status_pages WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, p.id]));
    const deletion = track(call(`/api/v1/domains/${id}`, { method: 'DELETE', company: c }));
    await pause(300);
    expect(deletion.answered()).toBe(false);
    // While it waits for the page it holds neither the company NO KEY UPDATE nor any domain row: SKIP LOCKED sees them all free.
    const free = await db.tenant(c.orgId, async ({ query, orgId }) => ({
      company: (await query('SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED', [orgId])).length,
      rows: (await query('SELECT id FROM domain_verifications WHERE org_id = $1 ORDER BY id FOR NO KEY UPDATE SKIP LOCKED', [orgId])).map((row) => row['id']),
    }));
    expect(free.company).toBe(1);
    expect([...free.rows].sort()).toEqual([id, other].sort());
    release();
    await done;
    expect((await deletion.answer).status).toBe(204);
    expect(await claimOf(c, p.id)).toBeNull();
  });

  it('no deadlock with the status editor, which holds a page and then serialises the company (a new name without a domain row)', async () => {
    const c = await createCompany(db, owner);
    const domain = `dl-${tag}.acme-test.com`;
    const fresh = `fresh-${tag}.other-test.org`;
    const id = await confirmed(c, domain);
    const p = await page(c, domain);
    // A writer that serialises the company first, so both requests line up behind it: the deletion first, then the editor.
    const { done, release } = await hold(c, (query, orgId) => query('SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [orgId]));
    const deletion = track(call(`/api/v1/domains/${id}`, { method: 'DELETE', company: c }));
    await pause(300);
    // The editor: the company KEY SHARE, the page, then (ensureDomainRow for the new name) the company NO KEY UPDATE.
    const rename = track(call(`/api/v1/status-pages/${p.id}`, { method: 'PATCH', company: c, body: { custom_domain: fresh } }));
    await pause(300);
    expect(deletion.answered()).toBe(false);
    expect(rename.answered()).toBe(false);
    release();
    await done;
    const [deleted, renamed] = await Promise.all([deletion.answer, rename.answer]);
    expect(deleted.status, deleted.text).toBe(204);
    expect(renamed.status, renamed.text).toBe(200);
    expect(renamed.body).toMatchObject({ custom_domain: fresh, domain_verified_at: null });
    expect(await releasesOf(c, p.id)).toHaveLength(1);
  });

  it('a page being confirmed while the deletion runs is waited for and released after its COMMIT', async () => {
    const c = await createCompany(db, owner);
    const domain = `fly-${tag}.acme-test.com`;
    // The page first: no confirmed domain covers it yet.
    const p = await page(c, `www.${domain}`);
    expect(p.confirmed).toBe(false);
    const id = await confirmed(c, domain);
    // A confirmation of the page in flight (the status editor's covered path or its settle): the page locked and confirmed, uncommitted.
    const { done, release } = await hold(c, async (query, orgId) => {
      await query('SELECT id FROM status_pages WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, p.id]);
      await query('UPDATE status_pages SET domain_verified_at = $3 WHERE org_id = $1 AND id = $2', [orgId, p.id, now]);
    });
    const deletion = track(call(`/api/v1/domains/${id}`, { method: 'DELETE', company: c }));
    await pause(300);
    expect(deletion.answered()).toBe(false);
    release();
    await done;
    expect((await deletion.answer).status).toBe(204);
    expect(await claimOf(c, p.id)).toBeNull();
    expect(await releasesOf(c, p.id)).toHaveLength(1);
  });
});
