// T-357: a verify-domain look of the status editor that finds the proof of a confirmed DNS row gone (step 3, #settleLook) releases the
// claims of every page the row covered that no other confirmed domain covers, in the same transaction and with the lock order of T-277
// (pages before domain rows), and drops their names from the domain look-up of this process after the COMMIT. Over HTTP against the
// real database of a slot, with the domains screen and the public look-up in the same API process; the look-up of the proof is a stand-in.
//
// verify-domain answers a name a confirmed domain covers at once (no look), so the row it looks at is unconfirmed in step 1: these tests
// confirm the row and the pages under it behind the API's back while the look-up waits (as a look of the domains screen and the status
// editor would meanwhile), then let the look end with `not_found`.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import { appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { COVERED_CLAIMS_SQL, PAGE_RELEASED_ACTION } from '../domains/claims.ts';
import { domainsModule } from '../domains/module.ts';
import type { DomainVerifier, VerifyOutcome, VerifyRequest } from '../domains/verifier.ts';
import type { SubscriptionMailer } from '../public/mail.ts';
import { publicModule } from '../public/module.ts';
import { statusModule } from './module.ts';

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

/** One stand-in for both routes of a look; a look-up of a name with a latch waits for it (a slow DNS server). */
class StandInVerifier implements DomainVerifier {
  next: VerifyOutcome = 'not_found';
  readonly seen: VerifyRequest[] = [];
  readonly latches = new Map<string, Promise<void>>();
  async verify(request: VerifyRequest): Promise<VerifyOutcome> {
    this.seen.push(request);
    const outcome = this.next;
    await this.latches.get(request.domain);
    return outcome;
  }
}

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown> & { error?: { code: string } };
}

interface PgClient {
  connect: () => Promise<void>;
  query: (sql: string, values: unknown[]) => Promise<{ rows: { n?: number }[] }>;
  end: () => Promise<void>;
}

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let now = new Date(Date.UTC(2026, 11, 11, 12, 0, 0));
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

const pause = (ms: number): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));

const lookUp = (host: string): Promise<Answer> => call(`/public/v1/domains/${host}`, { company: null });

/** A domain row of `c` written as it is (no look), confirmed now. */
async function confirmed(c: Company, domain: string, method: 'dns' | 'file' = 'dns'): Promise<string> {
  return db.tenant(c.orgId, async ({ models, transaction, orgId }) =>
    (await models.DomainVerification.create({ orgId, domain, method, challenge: 'c'.repeat(43), verifiedAt: now }, { transaction })).id,
  );
}

interface Page {
  readonly id: string;
  readonly slug: string;
  readonly confirmed: boolean;
}

/** A status page of `c` named `domain` through the API (its own domain row is made when missing). */
async function page(c: Company, domain: string): Promise<Page> {
  const slug = `st-${randomUUID().slice(0, 8)}`;
  const created = await call('/api/v1/status-pages', { method: 'POST', company: c, body: { name: 'Release', slug, custom_domain: domain, components: [] } });
  expect(created.status, created.text).toBe(201);
  return { id: String(created.body['id']), slug, confirmed: created.body['domain_verified_at'] !== null };
}

async function rowOf(c: Company, domain: string): Promise<{ id: string; verifiedAt: Date | null } | null> {
  const row = await db.tenant(c.orgId, async ({ models, transaction }) => models.DomainVerification.findOne({ where: { domain }, transaction }));
  return row === null ? null : { id: row.id, verifiedAt: row.verifiedAt };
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

/** Confirms the domain row and the pages behind the API's back (a look of the domains screen and the editor's covered path meanwhile). */
async function confirmBehind(c: Company, rowId: string, pageIds: readonly string[]): Promise<void> {
  await db.tenant(c.orgId, async ({ query, orgId }) => {
    await query('UPDATE domain_verifications SET verified_at = $3 WHERE org_id = $1 AND id = $2', [orgId, rowId, now]);
    for (const id of pageIds) await query('UPDATE status_pages SET domain_verified_at = $3 WHERE org_id = $1 AND id = $2', [orgId, id, now]);
  });
}

/** Renames the page behind the API's back: a cached look-up still names the old slug, a fresh read the new one. */
async function renameBehind(c: Company, pageId: string): Promise<string> {
  const to = `st-${randomUUID().slice(0, 8)}`;
  await db.tenant(c.orgId, ({ query, orgId }) => query('UPDATE status_pages SET slug = $3 WHERE org_id = $1 AND id = $2', [orgId, pageId, to]));
  return to;
}

/** A verify-domain look of the page whose look-up waits until `open` (step 1 committed when this returns). */
async function heldLook(c: Company, pageId: string, domain: string): Promise<{ readonly answer: Promise<Answer>; readonly open: () => void; answered: () => boolean }> {
  let release: () => void = () => undefined;
  verifier.latches.set(domain, new Promise<void>((resolve) => (release = resolve)));
  const seen = verifier.seen.length;
  let answered = false;
  const answer = call(`/api/v1/status-pages/${pageId}/verify-domain`, { method: 'POST', company: c }).then((value) => {
    answered = true;
    return value;
  });
  for (let i = 0; i < 250 && verifier.seen.length === seen; i += 1) await pause(20);
  expect(verifier.seen.at(-1)?.domain).toBe(domain);
  return {
    answer,
    open: () => {
      release();
      verifier.latches.delete(domain);
    },
    answered: () => answered,
  };
}

type Query = (sql: string, params: unknown[]) => Promise<unknown>;

interface Held {
  /** The transaction: settles after `release`, with its COMMIT. */
  readonly done: Promise<unknown>;
  readonly release: () => void;
}

/** Runs `work` in a transaction of `c` of its own and keeps it open (its locks held) until `release`. */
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

/** A holder of one page; `marker` is in the text of its statement, so `waitingBehind` finds its server process. */
interface PageHolder extends Held {
  readonly marker: string;
}

async function holdPage(c: Company, pageId: string): Promise<PageHolder> {
  const marker = `holder_${randomUUID().replaceAll('-', '')}`;
  const held = await hold(c, (query, orgId) => query(`SELECT id AS ${marker} FROM status_pages WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE`, [orgId, pageId]));
  return { ...held, marker };
}

/**
 * The backends that wait, directly or in the queue behind another waiter, for the lock of `holder` while running the statement that
 * locks the pages a domain row covers (COVERED_CLAIMS_SQL: the settle of a look and a DELETE of the domains screen). Another suite on
 * the same database, or another statement of these requests, is not counted.
 */
const WAITING_BEHIND_SQL = `WITH RECURSIVE holder AS (
    SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND position($1 in query) > 0 AND pid <> pg_backend_pid()
  ), behind(pid) AS (
    SELECT a.pid FROM pg_stat_activity a JOIN holder h ON h.pid = ANY (pg_blocking_pids(a.pid))
    UNION SELECT a.pid FROM pg_stat_activity a JOIN behind b ON b.pid = ANY (pg_blocking_pids(a.pid))
  )
  SELECT count(*)::int AS n FROM pg_stat_activity a JOIN behind USING (pid)
  WHERE a.datname = current_database() AND a.wait_event_type = 'Lock' AND position($2 in a.query) > 0`;

/** Polls (own connection: the tenant client refuses this statement) until `count` such backends wait behind `holder`, bounded. */
async function waitingBehind(holder: PageHolder, count: number): Promise<void> {
  const { Client } = createRequire(`${DATABASE_PACKAGE}package.json`)('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: url('dozor_app') });
  await client.connect();
  try {
    const until = Date.now() + 15_000;
    for (;;) {
      const { rows } = await client.query(WAITING_BEHIND_SQL, [holder.marker, COVERED_CLAIMS_SQL]);
      if ((rows[0]?.n ?? 0) >= count) return;
      if (Date.now() > until) throw new Error(`fewer than ${String(count)} requests ever waited behind the holder`);
      await pause(25);
    }
  } finally {
    await client.end();
  }
}

/** A second company takes the name over: its page confirms it through verify-domain (a look that finds its own proof). */
async function takeOver(domain: string): Promise<Answer> {
  const other = await createCompany(db, owner);
  const taken = await page(other, domain);
  expect(taken.confirmed).toBe(false);
  verifier.next = 'verified';
  return call(`/api/v1/status-pages/${taken.id}/verify-domain`, { method: 'POST', company: other });
}

/**
 * A company with a page `sibling` (www.<domain>, made first: the smallest id), a page `kept` (keep.<domain>, its own confirmed DNS row
 * covers it too), the page `own` (<domain>) whose verify-domain looks at the row `rowId`, and a page `apart` of an unrelated confirmed name.
 */
async function scene(prefix: string): Promise<{ c: Company; domain: string; rowId: string; own: Page; sibling: Page; kept: Page; apart: Page }> {
  const c = await createCompany(db, owner);
  const domain = `${prefix}-${tag}.acme-test.com`;
  const sibling = await page(c, `www.${domain}`);
  await confirmed(c, `keep.${domain}`);
  const kept = await page(c, `keep.${domain}`);
  const own = await page(c, domain);
  await confirmed(c, `apart-${prefix}-${tag}.acme-test.org`);
  const apart = await page(c, `apart-${prefix}-${tag}.acme-test.org`);
  expect([sibling.confirmed, kept.confirmed, own.confirmed, apart.confirmed]).toEqual([false, true, false, true]);
  expect(sibling.id < own.id).toBe(true);
  const row = await rowOf(c, domain);
  if (row === null) throw new Error('the page made no domain row');
  return { c, domain, rowId: row.id, own, sibling, kept, apart };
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
  verifier.latches.clear();
  verifier.seen.length = 0;
  tag = randomUUID().slice(0, 8);
  // Every test two minutes later: no cooldown or rate of an earlier test is left (the gate is per process).
  later(120);
});

describe('verify-domain finds the proof of a confirmed row gone (T-357)', () => {
  it('releases the page and the pages under the row that no other confirmed domain covers; 404 at once; audited; the name is free', async () => {
    const { c, domain, rowId, own, sibling, kept, apart } = await scene('rel');
    const look = await heldLook(c, own.id, domain);
    await confirmBehind(c, rowId, [own.id, sibling.id]);
    const hosts = [domain, `www.${domain}`, `keep.${domain}`, `apart-rel-${tag}.acme-test.org`];
    const slugs = [own.slug, sibling.slug, kept.slug, apart.slug];
    for (const [i, host] of hosts.entries()) expect((await lookUp(host)).body).toEqual({ page: slugs[i] });

    look.open();
    const answer = await look.answer;
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ verified: false, domain_verified_at: null });

    expect((await rowOf(c, domain))?.verifiedAt).toBeNull();
    expect(await claimOf(c, own.id)).toBeNull();
    expect(await claimOf(c, sibling.id)).toBeNull();
    expect(await claimOf(c, kept.id)).not.toBeNull();
    expect(await claimOf(c, apart.id)).not.toBeNull();
    // The same process answers at once (the clock stands still: without the eviction the cached answers would hold for 30 s).
    expect((await lookUp(domain)).status).toBe(404);
    expect((await lookUp(`www.${domain}`)).status).toBe(404);
    expect((await lookUp(`keep.${domain}`)).body).toEqual({ page: kept.slug });
    expect((await lookUp(`apart-rel-${tag}.acme-test.org`)).body).toEqual({ page: apart.slug });
    const entry = (name: string): unknown => ({
      before: { domain_verified_at: now.toISOString() },
      after: { domain_verified_at: null, domain: name, domain_id: rowId, reason: 'proof_gone' },
    });
    expect(await releasesOf(c, own.id)).toEqual([entry(domain)]);
    expect(await releasesOf(c, sibling.id)).toEqual([entry(`www.${domain}`)]);
    expect(await releasesOf(c, kept.id)).toEqual([]);
    expect(await releasesOf(c, apart.id)).toEqual([]);

    // Another company confirms the name at once (the unique verified claim is free), and the look-up shows its page.
    later(31);
    const taken = await takeOver(domain);
    expect(taken.body, taken.text).toMatchObject({ verified: true });
  });

  it('the page itself keeps its claim when another confirmed domain covers it (a parent confirmed by DNS meanwhile)', async () => {
    const c = await createCompany(db, owner);
    const parent = `par-${tag}.acme-test.com`;
    const domain = `www.${parent}`;
    const own = await page(c, domain);
    const below = await page(c, `api.${domain}`);
    const row = await rowOf(c, domain);
    if (row === null) throw new Error('the page made no domain row');
    const look = await heldLook(c, own.id, domain);
    await confirmBehind(c, row.id, [own.id, below.id]);
    await confirmed(c, parent);
    expect((await lookUp(domain)).body).toEqual({ page: own.slug });
    await renameBehind(c, own.id);
    look.open();
    const answer = await look.answer;
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ verified: true, domain_verified_at: now.toISOString() });
    expect((await rowOf(c, domain))?.verifiedAt).toBeNull();
    expect(await claimOf(c, own.id)).not.toBeNull();
    expect(await claimOf(c, below.id)).not.toBeNull();
    expect(await releasesOf(c, own.id)).toEqual([]);
    expect(await releasesOf(c, below.id)).toEqual([]);
    // Nothing released, nothing dropped: the cached answer (the slug before the rename behind the API's back) stays.
    expect((await lookUp(domain)).body).toEqual({ page: own.slug });
  });
});

describe('a look that finds no proof on a row that was never confirmed', () => {
  it('keeps the page confirmed through a parent confirmed meanwhile (a second verify-domain answered as covered during the look-up)', async () => {
    const c = await createCompany(db, owner);
    const parent = `cov-${tag}.acme-test.com`;
    const domain = `www.${parent}`;
    const own = await page(c, domain);
    expect(own.confirmed).toBe(false);
    const look = await heldLook(c, own.id, domain);
    await confirmed(c, parent);
    // The second click: step 1 finds the name covered by the parent and confirms the page at once, without a look-up.
    const seen = verifier.seen.length;
    const second = await call(`/api/v1/status-pages/${own.id}/verify-domain`, { method: 'POST', company: c });
    expect(second.status, second.text).toBe(200);
    expect(second.body).toMatchObject({ verified: true, domain_verified_at: now.toISOString() });
    expect(verifier.seen.length).toBe(seen);
    expect((await lookUp(domain)).body).toEqual({ page: own.slug });
    await renameBehind(c, own.id);

    look.open();
    const answer = await look.answer;
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ verified: true, domain_verified_at: now.toISOString() });
    expect((await rowOf(c, domain))?.verifiedAt).toBeNull();
    expect(await claimOf(c, own.id)).not.toBeNull();
    expect(await releasesOf(c, own.id)).toEqual([]);
    // Nothing dropped: the cached answer (the slug before the rename behind the API's back) stays.
    expect((await lookUp(domain)).body).toEqual({ page: own.slug });
  });
});

describe('a look that does not revoke releases and drops nothing', () => {
  /** The scene with the row and the pages confirmed during the look-up and every name cached, its pages renamed behind the API's back. */
  async function cachedScene(prefix: string, outcome: VerifyOutcome = 'not_found'): Promise<{ c: Company; domain: string; rowId: string; own: Page; sibling: Page; look: Awaited<ReturnType<typeof heldLook>> }> {
    const s = await scene(prefix);
    // The stand-in answers what `next` was when the look-up started.
    verifier.next = outcome;
    const look = await heldLook(s.c, s.own.id, s.domain);
    await confirmBehind(s.c, s.rowId, [s.own.id, s.sibling.id]);
    expect((await lookUp(s.domain)).body).toEqual({ page: s.own.slug });
    expect((await lookUp(`www.${s.domain}`)).body).toEqual({ page: s.sibling.slug });
    await renameBehind(s.c, s.own.id);
    await renameBehind(s.c, s.sibling.id);
    return { ...s, look };
  }

  async function nothingChanged(s: { c: Company; domain: string; own: Page; sibling: Page }): Promise<void> {
    expect(await claimOf(s.c, s.sibling.id)).not.toBeNull();
    expect(await releasesOf(s.c, s.own.id)).toEqual([]);
    expect(await releasesOf(s.c, s.sibling.id)).toEqual([]);
    expect((await lookUp(`www.${s.domain}`)).body).toEqual({ page: s.sibling.slug });
  }

  it('the row was looked at again meanwhile: 409, the row stays confirmed', async () => {
    const s = await cachedScene('again');
    await db.tenant(s.c.orgId, ({ query, orgId }) => query("UPDATE domain_verifications SET last_checked_at = last_checked_at + interval '1 second' WHERE org_id = $1 AND id = $2", [orgId, s.rowId]));
    s.look.open();
    const answer = await s.look.answer;
    expect(answer.status, answer.text).toBe(409);
    expect(answer.body.error?.code).toBe('conflict');
    expect((await rowOf(s.c, s.domain))?.verifiedAt).not.toBeNull();
    expect(await claimOf(s.c, s.own.id)).not.toBeNull();
    expect((await lookUp(s.domain)).body).toEqual({ page: s.own.slug });
    await nothingChanged(s);
  });

  it('the page names another domain meanwhile: 409; the page is deleted meanwhile: 404', async () => {
    const s = await cachedScene('moved');
    await db.tenant(s.c.orgId, ({ query, orgId }) => query('UPDATE status_pages SET custom_domain = $3 WHERE org_id = $1 AND id = $2', [orgId, s.own.id, `elsewhere-${tag}.acme-test.org`]));
    s.look.open();
    const moved = await s.look.answer;
    expect(moved.status, moved.text).toBe(409);
    expect(moved.body.error?.code).toBe('conflict');
    expect((await rowOf(s.c, s.domain))?.verifiedAt).not.toBeNull();
    await nothingChanged(s);

    const t = await cachedScene('gone');
    await db.tenant(t.c.orgId, async ({ query, orgId }) => {
      await query('DELETE FROM status_components WHERE org_id = $1 AND page_id = $2', [orgId, t.own.id]);
      await query('DELETE FROM status_pages WHERE org_id = $1 AND id = $2', [orgId, t.own.id]);
    });
    t.look.open();
    const gone = await t.look.answer;
    expect(gone.status, gone.text).toBe(404);
    expect(gone.text).toContain('status page');
    expect((await rowOf(t.c, t.domain))?.verifiedAt).not.toBeNull();
    await nothingChanged(t);
  });

  it('the domain row is deleted meanwhile (behind the API): 404, nothing written by the look', async () => {
    const s = await cachedScene('norow');
    await db.tenant(s.c.orgId, ({ query, orgId }) => query('DELETE FROM domain_verifications WHERE org_id = $1 AND id = $2', [orgId, s.rowId]));
    s.look.open();
    const answer = await s.look.answer;
    expect(answer.status, answer.text).toBe(404);
    expect(answer.text).toContain('domain');
    expect(await claimOf(s.c, s.own.id)).not.toBeNull();
    expect((await lookUp(s.domain)).body).toEqual({ page: s.own.slug });
    await nothingChanged(s);
  });

  it('an unreachable look keeps the row, the page and the pages under it confirmed', async () => {
    const s = await cachedScene('unsure', 'unreachable');
    s.look.open();
    const answer = await s.look.answer;
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ verified: true });
    expect((await rowOf(s.c, s.domain))?.verifiedAt).not.toBeNull();
    expect(await claimOf(s.c, s.own.id)).not.toBeNull();
    expect((await lookUp(s.domain)).body).toEqual({ page: s.own.slug });
    await nothingChanged(s);
  });
});

describe('lock order of T-277 in the settle of a look that may revoke', () => {
  it('waits for the covered page with the smallest id before it locks its own page or any domain row', async () => {
    const { c, domain, rowId, own, sibling } = await scene('order');
    const look = await heldLook(c, own.id, domain);
    await confirmBehind(c, rowId, [own.id, sibling.id]);
    const holder = await holdPage(c, sibling.id);
    const { done, release } = holder;
    look.open();
    await waitingBehind(holder, 1);
    expect(look.answered()).toBe(false);
    // While it waits for the sibling it holds neither its own page nor any domain row: SKIP LOCKED sees them all free.
    const free = await db.tenant(c.orgId, async ({ query, orgId }) => ({
      own: (await query('SELECT id FROM status_pages WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE SKIP LOCKED', [orgId, own.id])).length,
      rows: (await query('SELECT id FROM domain_verifications WHERE org_id = $1 FOR NO KEY UPDATE SKIP LOCKED', [orgId])).length,
      all: (await query('SELECT id FROM domain_verifications WHERE org_id = $1', [orgId])).length,
    }));
    expect(free.own).toBe(1);
    expect(free.rows).toBe(free.all);
    release();
    await done;
    const answer = await look.answer;
    expect(answer.status, answer.text).toBe(200);
    expect(await claimOf(c, sibling.id)).toBeNull();
    expect(await claimOf(c, own.id)).toBeNull();
  });

  it('no deadlock with a DELETE of the same row on the domains screen queued first: 204, then the look finds no row (404)', async () => {
    const { c, domain, rowId, own, sibling, kept } = await scene('dldel');
    const look = await heldLook(c, own.id, domain);
    await confirmBehind(c, rowId, [own.id, sibling.id]);
    expect((await lookUp(domain)).body).toEqual({ page: own.slug });
    // Both line up behind a holder of the sibling (the smallest id): the deletion first, then the settle of the look.
    const holder = await holdPage(c, sibling.id);
    const { done, release } = holder;
    let deleted = false;
    const deletion = call(`/api/v1/domains/${rowId}`, { method: 'DELETE', company: c }).then((value) => {
      deleted = true;
      return value;
    });
    await waitingBehind(holder, 1);
    look.open();
    await waitingBehind(holder, 2);
    expect(deleted).toBe(false);
    expect(look.answered()).toBe(false);
    release();
    await done;
    const [removed, answer] = await Promise.all([deletion, look.answer]);
    expect(removed.status, removed.text).toBe(204);
    expect(answer.status, answer.text).toBe(404);
    expect(answer.text).toContain('domain');
    expect(await rowOf(c, domain)).toBeNull();
    expect(await claimOf(c, own.id)).toBeNull();
    expect(await claimOf(c, sibling.id)).toBeNull();
    expect(await claimOf(c, kept.id)).not.toBeNull();
    for (const id of [own.id, sibling.id]) expect(await releasesOf(c, id)).toEqual([expect.objectContaining({ after: expect.objectContaining({ reason: 'domain_deleted' }) as unknown })]);
    expect((await lookUp(domain)).status).toBe(404);
  });

  it('no deadlock with a DELETE of the same row queued after the settle: the look revokes (200), the deletion removes the row (204)', async () => {
    const { c, domain, rowId, own, sibling } = await scene('dllook');
    const look = await heldLook(c, own.id, domain);
    await confirmBehind(c, rowId, [own.id, sibling.id]);
    const holder = await holdPage(c, sibling.id);
    const { done, release } = holder;
    look.open();
    await waitingBehind(holder, 1);
    let deleted = false;
    const deletion = call(`/api/v1/domains/${rowId}`, { method: 'DELETE', company: c }).then((value) => {
      deleted = true;
      return value;
    });
    await waitingBehind(holder, 2);
    expect(deleted).toBe(false);
    expect(look.answered()).toBe(false);
    release();
    await done;
    const [answer, removed] = await Promise.all([look.answer, deletion]);
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ verified: false });
    expect(removed.status, removed.text).toBe(204);
    expect(await rowOf(c, domain)).toBeNull();
    // Released once, by the look: the deletion found the row unconfirmed and had nothing to release.
    for (const id of [own.id, sibling.id]) expect(await releasesOf(c, id)).toEqual([expect.objectContaining({ after: expect.objectContaining({ reason: 'proof_gone' }) as unknown })]);
  });
});
