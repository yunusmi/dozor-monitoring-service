// The re-verification of confirmed domains (T-277) against the slot database (DOZOR_IT_SLOT): a confirmation whose TXT proof stayed gone
// for the grace is released with the status page's unique claim, and the new owner can then confirm the name; a DNS failure never
// releases; a proof found again (by the sweep or by an API look) restarts the wait; a lost file host is released; page claims no
// confirmed domain covers are released; two workers look once; a row locked elsewhere is skipped; an API look meanwhile wins; RLS
// keeps companies apart; the tick budget. DNS goes through DomainProofProbe with a fake transport: no network. The clock of the sweep
// is a variable of the test, reset before each test. Ticks see only the companies of this file (the slot database may be shared).
import { randomUUID } from 'node:crypto';
import type { Dialer, DnsTransport } from '@dozor/checkers/cloud';
import { DbError, uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type App, appDatabase, type System, systemDatabase } from '../integration/support.ts';
import { silentLogger } from '../logger.ts';
import { REVERIFY_ACTIONS } from './decide.ts';
import { DomainProofProbe, expectedValue, type ProofProbe, TXT_PREFIX } from './probe.ts';
import { PAGE_RELEASED_ACTION, ReverifySweep, type ReverifySweepOptions } from './sweep.ts';

const H = 60 * 60 * 1000;
const PARAMS = { intervalMs: H, graceMs: 2 * H };

let app: App;
let system: System;

/** DNS answers by name (any type): a list of records, or a c-ares code to fail with. Unknown names: SERVFAIL (never "gone"). */
const answers = new Map<string, readonly string[] | string>();
const dns: DnsTransport = {
  query: (query) => {
    const answer = answers.get(query.name) ?? 'ESERVFAIL';
    if (typeof answer === 'string') return Promise.reject(Object.assign(new Error('dns'), { code: answer }));
    return Promise.resolve(answer);
  },
};
const dialer: Dialer = { dial: () => Promise.reject(Object.assign(new Error('no network in tests'), { code: 'ECONNREFUSED' })) };
const probe = new DomainProofProbe({ timeoutMs: 2_000, denyCidrs: [], dns, dialer, trust: { kind: 'system' } });

let now = Date.now();
/** The companies this file created, in id order (uuidv7). */
const mine: string[] = [];
const onlyMine =
  (ids: readonly string[] = mine) =>
  (after: string | null, limit: number): Promise<readonly string[]> =>
    Promise.resolve([...ids].sort().filter((id) => after === null || id > after).slice(0, limit));
const sweep = (overrides: Partial<ReverifySweepOptions> = {}): ReverifySweep =>
  new ReverifySweep({
    system,
    app,
    logger: silentLogger,
    probe,
    params: PARAMS,
    clock: () => now,
    looksPerTick: 10_000,
    companiesPerTick: 10_000,
    looksPerCompany: 100,
    companies: onlyMine(),
    ...overrides,
  });

const CHALLENGE_A = 'a'.repeat(43);
const CHALLENGE_B = 'b'.repeat(43);

async function company(): Promise<string> {
  const orgId = uuidv7();
  const userId = uuidv7();
  await app.user(userId, ({ query }) =>
    query('INSERT INTO users (id, email, locale, timezone, name) VALUES ($1, $2, $3, $4, $5)', [userId, `${randomUUID().slice(0, 8)}@example.invalid`, 'ru', 'Europe/Moscow', 'Hidden']),
  );
  await app.tenant(orgId, { userId }, async ({ query }) => {
    await query('INSERT INTO orgs (id, name, slug, region, timezone) VALUES ($1, $2, $3, $4, $5)', [orgId, 'Reverify IT', `it-${randomUUID().slice(0, 8)}`, 'eu', 'Europe/Berlin']);
    await query(`INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'owner', 'all', '{}')`, [orgId, userId]);
  });
  mine.push(orgId);
  return orgId;
}

/** A domain row of the company; `verified` true confirms it a day before the clock. */
async function domainRow(orgId: string, domain: string, method: 'dns' | 'file', challenge: string, verified: boolean): Promise<string> {
  const id = uuidv7();
  await app.tenant(orgId, ({ query }) =>
    query('INSERT INTO domain_verifications (org_id, id, domain, method, challenge, verified_at) VALUES ($1, $2, $3, $4, $5, $6)', [
      orgId,
      id,
      domain,
      method,
      challenge,
      verified ? new Date(now - 24 * H) : null,
    ]),
  );
  return id;
}

async function page(orgId: string, customDomain: string, verified: boolean): Promise<string> {
  const id = uuidv7();
  await app.tenant(orgId, ({ query }) =>
    query(`INSERT INTO status_pages (org_id, id, name, slug, custom_domain, domain_verified_at, options) VALUES ($1, $2, 'Status', $3, $4, $5, '{}'::jsonb)`, [
      orgId,
      id,
      `p-${randomUUID().slice(0, 12)}`,
      customDomain,
      verified ? new Date(now - 24 * H) : null,
    ]),
  );
  return id;
}

const domainState = (orgId: string, id: string): Promise<{ verified: boolean; lastCheckedAt: number | null } | null> =>
  app.tenant(orgId, async ({ query }) => {
    const [row] = await query('SELECT verified_at, last_checked_at FROM domain_verifications WHERE id = $1', [id]);
    if (row === undefined) return null;
    const last = row['last_checked_at'];
    return { verified: row['verified_at'] !== null, lastCheckedAt: last instanceof Date ? last.getTime() : null };
  });

const pageVerified = (orgId: string, id: string): Promise<boolean> =>
  app.tenant(orgId, async ({ query }) => (await query('SELECT domain_verified_at FROM status_pages WHERE id = $1', [id]))[0]?.['domain_verified_at'] != null);

const actions = (orgId: string, objectId: string): Promise<string[]> =>
  app.tenant(orgId, async ({ query }) =>
    (await query(`SELECT action, actor_type, source FROM audit_log WHERE object_id = $1 AND action LIKE ANY (ARRAY['domains.reverify.%', 'statusPages.domain.%']) ORDER BY at, id`, [objectId])).map(
      (row) => `${String(row['action'])}/${String(row['actor_type'])}/${String(row['source'])}`,
    ),
  );

/** What the API's verify-domain writes when its look finds the proof (status.controller settleLook): the page claims the name. */
async function claim(orgId: string, pageId: string): Promise<string> {
  try {
    await app.tenant(orgId, ({ query }) => query('UPDATE status_pages SET domain_verified_at = $2 WHERE id = $1', [pageId, new Date(now)]));
    return 'ok';
  } catch (error) {
    if (error instanceof DbError) return `${error.sqlState ?? '?'} ${error.constraint ?? ''}`.trim();
    throw error;
  }
}

const txt = (domain: string): string => `${TXT_PREFIX}.${domain}`;
const fresh = (): string => `rv-${randomUUID().slice(0, 12)}.example.org`;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

beforeEach(() => {
  now = Date.now();
  answers.clear();
});

afterAll(async () => {
  await app.close();
  await system.close();
});

describe('a domain whose proof is gone', () => {
  it('is released after the grace with the page claim (a DNS failure on the way changes nothing); the new owner can then confirm it', async () => {
    const domain = fresh();
    const host = `status.${domain}`;
    const [a, b] = [await company(), await company()];
    const rowA = await domainRow(a, domain, 'dns', CHALLENGE_A, true);
    const pageA = await page(a, host, true);
    // A second page of A on a name only the released domain covered, and one the company also confirmed by a file: the second stays.
    const otherHost = `www.${domain}`;
    await domainRow(a, otherHost, 'file', CHALLENGE_A, true);
    const pageA2 = await page(a, otherHost, true);
    await domainRow(b, domain, 'dns', CHALLENGE_B, false);
    const pageB = await page(b, host, false);
    expect(await claim(b, pageB)).toBe('23505 status_pages_custom_domain_key');

    // The name moved to B: the TXT record carries B's challenge only.
    answers.set(txt(domain), [expectedValue(CHALLENGE_B)]);
    const s = sweep();
    const t0 = now;
    expect(await s.reverify(a, rowA)).toEqual({ status: 'looked', look: 'not_found', decision: 'missing', pagesReleased: 0, checksPaused: 0 });
    expect(await domainState(a, rowA)).toEqual({ verified: true, lastCheckedAt: t0 });
    // Inside the interval nothing is due.
    now = t0 + H - 1;
    expect(await s.due(a, 10)).not.toContain(rowA);
    expect(await s.reverify(a, rowA)).toEqual({ status: 'skipped', reason: 'not_due' });

    now = t0 + H;
    expect(await s.due(a, 10)).toContain(rowA);
    expect(await s.reverify(a, rowA)).toMatchObject({ look: 'not_found', decision: 'keep' });

    // At the grace, a resolver failure: no answer, nothing released.
    now = t0 + 2 * H;
    answers.set(txt(domain), 'ESERVFAIL');
    expect(await s.reverify(a, rowA)).toMatchObject({ look: 'unreachable', decision: 'keep' });
    answers.set(txt(domain), 'ETIMEOUT');
    now = t0 + 3 * H;
    expect(await s.reverify(a, rowA)).toMatchObject({ look: 'unreachable', decision: 'keep' });
    expect(await domainState(a, rowA)).toMatchObject({ verified: true });
    expect(await pageVerified(a, pageA)).toBe(true);
    expect(await claim(b, pageB)).toBe('23505 status_pages_custom_domain_key');

    // The next definite answer after the grace releases.
    answers.set(txt(domain), 'ENOTFOUND');
    now = t0 + 4 * H;
    expect(await s.reverify(a, rowA)).toEqual({ status: 'looked', look: 'not_found', decision: 'release', pagesReleased: 1, checksPaused: 0 });
    expect(await domainState(a, rowA)).toEqual({ verified: false, lastCheckedAt: t0 + 4 * H });
    expect(await pageVerified(a, pageA)).toBe(false);
    expect(await pageVerified(a, pageA2)).toBe(true);
    expect(await actions(a, rowA)).toEqual([`${REVERIFY_ACTIONS.missing}/system/system`, `${REVERIFY_ACTIONS.released}/system/system`]);
    expect(await actions(a, pageA)).toEqual([`${PAGE_RELEASED_ACTION}/system/system`]);
    expect(await actions(a, pageA2)).toEqual([]);

    // A released row is no longer looked at; the new owner claims the name.
    now = t0 + 10 * H;
    expect(await s.due(a, 10)).not.toContain(rowA);
    expect(await s.reverify(a, rowA)).toEqual({ status: 'skipped', reason: 'not_confirmed' });
    expect(await claim(b, pageB)).toBe('ok');
  });

  it('a proof found again ends the wait; the next loss waits the whole grace again', async () => {
    const domain = fresh();
    const a = await company();
    const row = await domainRow(a, domain, 'dns', CHALLENGE_A, true);
    const s = sweep();
    const t0 = now;
    answers.set(txt(domain), []);
    expect(await s.reverify(a, row)).toMatchObject({ look: 'not_found', decision: 'missing' });
    now = t0 + H;
    answers.set(txt(domain), [expectedValue(CHALLENGE_A)]);
    expect(await s.reverify(a, row)).toMatchObject({ look: 'verified', decision: 'restored' });
    now = t0 + 2 * H;
    answers.set(txt(domain), 'ENODATA');
    expect(await s.reverify(a, row)).toMatchObject({ look: 'not_found', decision: 'missing' });
    // The grace counted from the first loss would be over; from the new one it is not.
    now = t0 + 3 * H;
    expect(await s.reverify(a, row)).toMatchObject({ look: 'not_found', decision: 'keep' });
    now = t0 + 4 * H;
    expect(await s.reverify(a, row)).toMatchObject({ look: 'not_found', decision: 'release' });
    expect(await actions(a, row)).toEqual([REVERIFY_ACTIONS.missing, REVERIFY_ACTIONS.restored, REVERIFY_ACTIONS.missing, REVERIFY_ACTIONS.released].map((x) => `${x}/system/system`));
  });

  it('a proof that is there writes nothing but the stamp', async () => {
    const domain = fresh();
    const a = await company();
    const row = await domainRow(a, domain, 'dns', CHALLENGE_A, true);
    answers.set(txt(domain), [expectedValue(CHALLENGE_A)]);
    const s = sweep();
    expect(await s.reverify(a, row)).toMatchObject({ look: 'verified', decision: 'keep' });
    expect(await domainState(a, row)).toEqual({ verified: true, lastCheckedAt: now });
    expect(await actions(a, row)).toEqual([]);
  });
});

describe('two workers, the API and other companies', () => {
  /** A probe that waits until `release` is called; counts its looks. */
  function gatedProbe(outcome: 'verified' | 'not_found'): { probe: ProofProbe; looks: () => number; started: Promise<void>; release: () => void } {
    let looks = 0;
    let release = (): void => undefined;
    let started = (): void => undefined;
    const startedPromise = new Promise<void>((resolve) => (started = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    return {
      probe: {
        look: async () => {
          looks += 1;
          started();
          await gate;
          return outcome;
        },
      },
      looks: () => looks,
      started: startedPromise,
      release: () => release(),
    };
  }

  it('two workers on the same row: one looks, the other leaves it', async () => {
    const a = await company();
    const row = await domainRow(a, fresh(), 'dns', CHALLENGE_A, true);
    const gated = gatedProbe('not_found');
    const [one, two] = [sweep({ probe: gated.probe }), sweep({ probe: gated.probe })];
    const first = one.reverify(a, row);
    await gated.started;
    expect(await two.reverify(a, row)).toEqual({ status: 'skipped', reason: 'not_due' });
    gated.release();
    expect(await first).toMatchObject({ look: 'not_found', decision: 'missing' });
    expect(gated.looks()).toBe(1);
    expect(await actions(a, row)).toEqual([`${REVERIFY_ACTIONS.missing}/system/system`]);
  });

  it('an API look during the look-up wins: nothing is written', async () => {
    const a = await company();
    const row = await domainRow(a, fresh(), 'dns', CHALLENGE_A, true);
    const gated = gatedProbe('not_found');
    const pending = sweep({ probe: gated.probe }).reverify(a, row);
    await gated.started;
    await app.tenant(a, ({ query }) => query('UPDATE domain_verifications SET last_checked_at = $2 WHERE id = $1', [row, new Date(now + 1)]));
    gated.release();
    expect(await pending).toEqual({ status: 'superseded', reason: 'looked_again' });
    expect(await actions(a, row)).toEqual([]);
  });

  it('a row deleted or revoked during the look-up: nothing is written', async () => {
    const a = await company();
    const gone = await domainRow(a, fresh(), 'dns', CHALLENGE_A, true);
    const revoked = await domainRow(a, fresh(), 'dns', CHALLENGE_A, true);
    for (const [row, sql, reason] of [
      [gone, 'DELETE FROM domain_verifications WHERE id = $1', 'gone'],
      [revoked, 'UPDATE domain_verifications SET verified_at = NULL WHERE id = $1', 'not_confirmed'],
    ] as const) {
      const gated = gatedProbe('not_found');
      const pending = sweep({ probe: gated.probe }).reverify(a, row);
      await gated.started;
      await app.tenant(a, ({ query }) => query(sql, [row]));
      gated.release();
      expect(await pending).toEqual({ status: 'superseded', reason });
      expect(await actions(a, row)).toEqual([]);
    }
  });

  it('a row of another company is invisible in a company scope (RLS)', async () => {
    const [a, b] = [await company(), await company()];
    const row = await domainRow(a, fresh(), 'dns', CHALLENGE_A, true);
    const s = sweep();
    expect(await s.reverify(b, row)).toEqual({ status: 'skipped', reason: 'busy_or_gone' });
    expect(await s.due(b, 100)).not.toContain(row);
    expect(await domainState(a, row)).toEqual({ verified: true, lastCheckedAt: null });
  });

  it('a tick finds the due rows of every company through the company pages, and a look that throws is no answer', async () => {
    const [a, b] = [await company(), await company()];
    const [domainA, domainB] = [fresh(), fresh()];
    const rowA = await domainRow(a, domainA, 'dns', CHALLENGE_A, true);
    const rowB = await domainRow(b, domainB, 'dns', CHALLENGE_B, true);
    const seen: string[] = [];
    const s = sweep({
      companies: onlyMine([a, b]),
      probe: {
        look: (request) => {
          seen.push(request.domain);
          if (request.domain === domainB) return Promise.reject(new Error('resolver crashed'));
          return Promise.resolve(request.domain === domainA ? 'not_found' : 'unreachable');
        },
      },
    });
    const report = await s.tick();
    expect(report).toEqual({ companies: 2, looked: 2, unreachable: 1, released: 0, pagesReleased: 0, checksPaused: 0, failed: 0, wrapped: true });
    expect(seen).toEqual([domainA, domainB]);
    expect(await actions(a, rowA)).toEqual([`${REVERIFY_ACTIONS.missing}/system/system`]);
    expect(await actions(b, rowB)).toEqual([]);
    expect(await domainState(b, rowB)).toEqual({ verified: true, lastCheckedAt: now });
    expect(s.cursor).toBeNull();
  });

  it('the company list of dozor_system (no seam) pages company ids in order', async () => {
    const a = await company();
    const ids = await system.system(async ({ query }) => (await query('SELECT id FROM orgs WHERE ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2', [null, 100_000])).map((row) => String(row['id'])));
    expect(ids).toContain(a);
    expect([...ids].sort()).toEqual(ids);
  });

  it('a row locked by another transaction is skipped without a look (SKIP LOCKED), not waited for', async () => {
    const a = await company();
    const row = await domainRow(a, fresh(), 'dns', CHALLENGE_A, true);
    let looks = 0;
    const counting: ProofProbe = {
      look: () => {
        looks += 1;
        return Promise.resolve('not_found');
      },
    };
    let release = (): void => undefined;
    let locked = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = app.tenant(a, async ({ query }) => {
      await query('SELECT id FROM domain_verifications WHERE id = $1 FOR NO KEY UPDATE', [row]);
      locked();
      await gate;
    });
    await isLocked;
    try {
      const started = Date.now();
      expect(await sweep({ probe: counting, scopeTimeoutMs: 5_000 }).reverify(a, row)).toEqual({ status: 'skipped', reason: 'busy_or_gone' });
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(looks).toBe(0);
    } finally {
      release();
      await holder;
    }
    expect(await domainState(a, row)).toEqual({ verified: true, lastCheckedAt: null });
  });

  it('the tick budget and looksPerCompany: a company never takes more than its share, the cursor resumes where the budget ended', async () => {
    const [a, b] = [await company(), await company()];
    for (let i = 0; i < 3; i += 1) await domainRow(a, fresh(), 'dns', CHALLENGE_A, true);
    await domainRow(b, fresh(), 'dns', CHALLENGE_B, true);
    const looked: string[] = [];
    const recording: ProofProbe = {
      look: (request) => {
        looked.push(request.domain);
        return Promise.resolve('unreachable');
      },
    };
    const wide = sweep({ probe: recording, companies: onlyMine([a, b]), looksPerTick: 3, looksPerCompany: 2 });
    expect(await wide.tick()).toMatchObject({ companies: 2, looked: 3, unreachable: 3, wrapped: true });
    // The third row of A waited for the next pass.
    expect(await wide.tick()).toMatchObject({ companies: 2, looked: 1, wrapped: true });
    expect(new Set(looked).size).toBe(4);

    now += H;
    const narrow = sweep({ probe: recording, companies: onlyMine([a, b]), looksPerTick: 1, looksPerCompany: 5 });
    expect(await narrow.tick()).toMatchObject({ companies: 1, looked: 1, wrapped: false });
    expect(narrow.cursor).toBe(a);
    expect(await narrow.tick()).toMatchObject({ companies: 1, looked: 1, wrapped: true });
    expect(narrow.cursor).toBeNull();
  });
});

describe('file hosts, uncovered page claims and API looks', () => {
  it('a file-confirmed host that no longer exists is released after the grace; a resolver failure on the way is no answer', async () => {
    const host = fresh();
    const a = await company();
    const row = await domainRow(a, host, 'file', CHALLENGE_A, true);
    const pageA = await page(a, host, true);
    const s = sweep();
    const t0 = now;
    answers.set(host, 'ENOTFOUND');
    expect(await s.reverify(a, row)).toMatchObject({ look: 'not_found', decision: 'missing' });
    now = t0 + H;
    answers.set(host, 'ESERVFAIL');
    expect(await s.reverify(a, row)).toMatchObject({ look: 'unreachable', decision: 'keep' });
    now = t0 + 2 * H;
    answers.set(host, 'ENODATA');
    expect(await s.reverify(a, row)).toEqual({ status: 'looked', look: 'not_found', decision: 'release', pagesReleased: 1, checksPaused: 0 });
    expect(await domainState(a, row)).toMatchObject({ verified: false });
    expect(await pageVerified(a, pageA)).toBe(false);
  });

  it('a file-confirmed host with an address that refuses connections is never released', async () => {
    const host = fresh();
    const a = await company();
    const row = await domainRow(a, host, 'file', CHALLENGE_A, true);
    answers.set(host, ['93.184.216.34']);
    const s = sweep();
    const t0 = now;
    for (let i = 0; i < 4; i += 1) {
      now = t0 + i * H;
      expect(await s.reverify(a, row)).toMatchObject({ look: 'unreachable', decision: 'keep' });
    }
    expect(await domainState(a, row)).toMatchObject({ verified: true });
    expect(await actions(a, row)).toEqual([]);
  });

  it('page claims no confirmed domain covers (row revoked by the API, row deleted) are released at once; a covered claim stays', async () => {
    const a = await company();
    const [revokedName, deletedName, coveredName] = [fresh(), fresh(), fresh()];
    await domainRow(a, revokedName, 'dns', CHALLENGE_A, false);
    const revokedPage = await page(a, revokedName, true);
    const deletedPage = await page(a, `status.${deletedName}`, true);
    await domainRow(a, coveredName, 'dns', CHALLENGE_A, true);
    const coveredPage = await page(a, `status.${coveredName}`, true);
    // Another company that waits for the name.
    const b = await company();
    const waiting = await page(b, revokedName, false);
    expect(await claim(b, waiting)).toBe('23505 status_pages_custom_domain_key');

    const report = await sweep({ companies: onlyMine([a]), probe: { look: () => Promise.resolve('verified') } }).tick();
    expect(report).toMatchObject({ companies: 1, pagesReleased: 2 });
    expect(await pageVerified(a, revokedPage)).toBe(false);
    expect(await pageVerified(a, deletedPage)).toBe(false);
    expect(await pageVerified(a, coveredPage)).toBe(true);
    expect(await actions(a, revokedPage)).toEqual([`${PAGE_RELEASED_ACTION}/system/system`]);
    expect(await actions(a, deletedPage)).toEqual([`${PAGE_RELEASED_ACTION}/system/system`]);
    expect(await actions(a, coveredPage)).toEqual([]);
    expect(await claim(b, waiting)).toBe('ok');
    // Nothing left to release: a second pass writes nothing.
    expect(await sweep({ companies: onlyMine([a]) }).companyPass(a, 1)).toMatchObject({ pagesReleased: 0 });
  });

  it('an API look that found the proof ends the wait; an API look without an answer does not', async () => {
    const domain = fresh();
    const a = await company();
    const row = await domainRow(a, domain, 'dns', CHALLENGE_A, true);
    const apiLook = (action: string, outcome: string): Promise<unknown> =>
      app.tenant(a, ({ query }) =>
        query(`INSERT INTO audit_log (org_id, id, actor_type, actor_id, action, object_type, object_id, env_id, diff, source) VALUES ($1, $2, 'system', NULL, $3, 'domain', $4, NULL, $5::jsonb, 'api')`, [
          a,
          uuidv7(),
          action,
          row,
          JSON.stringify({ before: {}, after: { outcome } }),
        ]),
      );
    answers.set(txt(domain), []);
    const s = sweep();
    const t0 = now;
    expect(await s.reverify(a, row)).toMatchObject({ decision: 'missing' });
    await apiLook('statusPages.verifyDomain.outcome', 'verified');
    now = t0 + 2 * H;
    // The grace from t0 is over, but the API found the proof since: a new wait starts.
    expect(await s.reverify(a, row)).toMatchObject({ look: 'not_found', decision: 'missing' });
    await apiLook('domains.verify.outcome', 'unreachable');
    await apiLook('domains.verify.outcome', 'not_found');
    now = t0 + 4 * H;
    expect(await s.reverify(a, row)).toMatchObject({ look: 'not_found', decision: 'release' });
  });
});
