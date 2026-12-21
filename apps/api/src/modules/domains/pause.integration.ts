// T-353 (owner answers Q-06 (a) and Q-123): a look that revokes a confirmed domain (the domains screen, or verify-domain of a status page)
// pauses the cloud runs of the checks that now reach a host no confirmed domain covers and are over the limits of unconfirmed domains;
// a look that confirms it again resumes them; a save of a paused check the limits allow resumes it; the checks that run nowhere show
// `domain_revoked`. Over HTTP against the real database of a slot (DOZOR_IT_SLOT), with the domains screen, the status editor and the
// checks in one API process; the look-up of the proof is a stand-in. The worker's sweep is tested in apps/worker/src/domains.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { checksModule } from '../checks/module.ts';
import { CLOUD_PAUSED_ACTION, CLOUD_RESUMED_ACTION } from '../checks/pause.ts';
import { cloudProbeTools } from '../checks/probe.ts';
import { statusModule } from '../status/module.ts';
import { UNVERIFIED_DOMAIN_LIMITS } from './limits.ts';
import { domainsModule } from './module.ts';
import type { DomainVerifier, VerifyOutcome, VerifyRequest } from './verifier.ts';

const USER_HEADER = 'x-test-user';
const MIN = UNVERIFIED_DOMAIN_LIMITS.minIntervalSeconds;
const CAP = UNVERIFIED_DOMAIN_LIMITS.maxChecksPerCompany;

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

/** One stand-in for both routes of a look; while `latch` is set, a look-up waits for it. */
class StandInVerifier implements DomainVerifier {
  next: VerifyOutcome = 'not_found';
  readonly seen: VerifyRequest[] = [];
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
let now = new Date(Date.UTC(2026, 11, 21, 12, 0, 0));
const verifier = new StandInVerifier();
let owner: Person;
let tag = '';

async function call(path: string, options: { method?: string; body?: unknown; company: Company }): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { 'x-dozor-org': options.company.slug, [USER_HEADER]: owner.userId };
  if (method !== 'GET' && method !== 'DELETE') headers['idempotency-key'] = randomUUID();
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

/** A domain row of `c` written as it is (no look); confirmed now unless `confirmedNow` is false. */
async function domainRow(c: Company, domain: string, confirmedNow = true): Promise<string> {
  return db.tenant(c.orgId, async ({ models, transaction, orgId }) =>
    (await models.DomainVerification.create({ orgId, domain, method: 'dns', challenge: 'c'.repeat(43), verifiedAt: confirmedNow ? now : null }, { transaction })).id,
  );
}

/** A service of `c` (no address) with one cloud TCP check per entry, created in this order (oldest first); their ids. */
async function checks(c: Company, entries: readonly { host: string; interval: number; runFrom?: string[] }[]): Promise<string[]> {
  return db.tenant(c.orgId, async ({ models, transaction, orgId }) => {
    const svc = await models.Service.create({ orgId, name: `svc-${randomUUID().slice(0, 6)}`, type: 'http' }, { transaction });
    await models.ServiceEnv.create({ orgId, serviceId: svc.id, envId: c.envId, baseUrl: null, enabled: true }, { transaction });
    const ids: string[] = [];
    for (const entry of entries) {
      const row = await models.Check.create({ orgId, serviceId: svc.id, kind: 'tcp', config: { host: entry.host, port: 443 }, intervalS: entry.interval, runFrom: entry.runFrom ?? ['fra'], minLocations: 1 }, { transaction });
      ids.push(row.id);
    }
    return ids;
  });
}

/** The pause of each check: its reason, or null while it runs. */
async function pausesOf(c: Company, ids: readonly string[]): Promise<(string | null)[]> {
  const rows = await db.tenant(c.orgId, ({ query, orgId }) => query('SELECT id, cloud_paused_reason, cloud_paused_at FROM checks WHERE org_id = $1 AND id = ANY ($2::uuid[])', [orgId, [...ids]]));
  const byId = new Map(rows.map((row) => [String(row['id']), row]));
  return ids.map((id) => {
    const row = byId.get(id);
    if (row === undefined) throw new Error('no such check');
    const reason = row['cloud_paused_reason'];
    // both or neither
    expect(reason === null).toBe(row['cloud_paused_at'] === null);
    return typeof reason === 'string' ? reason : null;
  });
}

/** The audit entries of the pause and resume of a check, oldest first. */
async function trail(c: Company, id: string): Promise<{ action: string; diff: unknown; actorType: string }[]> {
  return db.tenant(c.orgId, async ({ models, transaction }) =>
    (
      await models.AuditLog.findAll({ where: { objectType: 'check', objectId: id, action: [CLOUD_PAUSED_ACTION, CLOUD_RESUMED_ACTION] }, order: [['at', 'ASC'], ['id', 'ASC']], transaction })
    ).map((row) => ({ action: row.action, diff: row.diff, actorType: row.actorType })),
  );
}

async function notRunning(c: Company): Promise<Record<string, unknown>> {
  const answer = await call('/api/v1/checks/not-running', { company: c });
  expect(answer.status, answer.text).toBe(200);
  const items = answer.body['items'] as { id: string; reason: string }[];
  return Object.fromEntries(items.map((item) => [item.id, item.reason]));
}

const look = (c: Company, id: string): Promise<Answer> => call(`/api/v1/domains/${id}/verify`, { method: 'POST', company: c });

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
      { name: 'checks', module: checksModule(cloudProbeTools()) },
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
  // Every test two minutes later: no cooldown or rate of an earlier test is left (the gate is per process).
  later(120);
});

describe('a look of the domains screen that revokes', () => {
  it('pauses the checks under the minimum interval on the hosts it covered; the others run; audited; shown as domain_revoked', async () => {
    const c = await createCompany(db, owner);
    const domain = `rev-${tag}.acme-test.com`;
    const kept = `keep-${tag}.acme-test.net`;
    const id = await domainRow(c, domain);
    await domainRow(c, kept);
    const [fast, slow, elsewhere, edge] = await checks(c, [
      { host: `db.${domain}`, interval: 60 },
      { host: `api.${domain}`, interval: MIN },
      { host: `db.${kept}`, interval: 60 },
      { host: domain, interval: MIN - 1 },
    ]);
    const ids = [fast ?? '', slow ?? '', elsewhere ?? '', edge ?? ''];
    later(31);
    const answer = await look(c, id);
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ outcome: 'not_found', domain: { verified: false } });
    expect(await pausesOf(c, ids)).toEqual(['domain_revoked', null, null, 'domain_revoked']);
    const entries = await trail(c, ids[0] ?? '');
    expect(entries).toEqual([
      {
        action: CLOUD_PAUSED_ACTION,
        actorType: 'user',
        diff: {
          before: { cloud_paused_reason: null, cloud_paused_at: null },
          // the time of the look (its stamp)
          after: { cloud_paused_reason: 'domain_revoked', cloud_paused_at: now.toISOString(), domain, domain_id: id, cause: 'proof_gone' },
        },
      },
    ]);
    expect(await trail(c, ids[1] ?? '')).toEqual([]);
    const shown = await notRunning(c);
    expect([shown[ids[0] ?? ''], shown[ids[1] ?? ''], shown[ids[2] ?? ''], shown[ids[3] ?? '']]).toEqual(['domain_revoked', undefined, undefined, 'domain_revoked']);

    // a second look that finds the proof gone again changes nothing: the row is not confirmed, nothing is paused twice
    later(31);
    expect((await look(c, id)).body).toMatchObject({ outcome: 'not_found' });
    expect(await trail(c, ids[0] ?? '')).toHaveLength(1);

    // a deletion of the revoked row judges nothing and keeps the pauses (a confirmation of a domain that covers them resumes them)
    expect((await call(`/api/v1/domains/${id}`, { method: 'DELETE', company: c })).status).toBe(204);
    expect(await pausesOf(c, ids)).toEqual(['domain_revoked', null, null, 'domain_revoked']);
  });

  it('the count: checks that ran unconfirmed already come first, then the newly uncovered ones oldest first up to the limit', async () => {
    const c = await createCompany(db, owner);
    const domain = `cnt-${tag}.acme-test.com`;
    const id = await domainRow(c, domain);
    // CAP - 2 slow checks of a domain never confirmed: they run within the limits
    await checks(c, Array.from({ length: CAP - 2 }, () => ({ host: `x.never-${tag}.acme-test.org`, interval: MIN })));
    const newly = await checks(c, [1, 2, 3, 4].map((n) => ({ host: `h${String(n)}.${domain}`, interval: MIN })));
    later(31);
    expect((await look(c, id)).status).toBe(200);
    // two fit (CAP - 2 + 2 = CAP), the two youngest are paused
    expect(await pausesOf(c, newly)).toEqual([null, null, 'domain_revoked', 'domain_revoked']);
  });

  it('a look that confirms resumes the checks it covers again; one that still reaches another unconfirmed host stays paused', async () => {
    const c = await createCompany(db, owner);
    const domain = `res-${tag}.acme-test.com`;
    const second = `two-${tag}.acme-test.com`;
    const id = await domainRow(c, domain);
    const secondId = await domainRow(c, second);
    const [back, alsoBack] = await checks(c, [{ host: `db.${domain}`, interval: 60 }, { host: domain, interval: 60 }]);
    // a check that reaches both domains: a broker on each
    const [kafka] = await db.tenant(c.orgId, async ({ models, transaction, orgId }) => {
      const svc = await models.Service.create({ orgId, name: 'kafka', type: 'kafka' }, { transaction });
      await models.ServiceEnv.create({ orgId, serviceId: svc.id, envId: c.envId, baseUrl: null, enabled: true }, { transaction });
      const row = await models.Check.create({ orgId, serviceId: svc.id, kind: 'kafka', config: { brokers: [`k1.${domain}:9092`, `k2.${second}:9092`] }, intervalS: 60, runFrom: ['fra'] }, { transaction });
      return [row.id];
    });
    const ids = [back ?? '', alsoBack ?? '', kafka ?? ''];
    later(31);
    expect((await look(c, id)).status).toBe(200);
    later(31);
    expect((await look(c, secondId)).status).toBe(200);
    expect(await pausesOf(c, ids)).toEqual(['domain_revoked', 'domain_revoked', 'domain_revoked']);

    verifier.next = 'verified';
    later(31);
    const confirm = await look(c, id);
    expect(confirm.body, confirm.text).toMatchObject({ outcome: 'verified', domain: { verified: true } });
    expect(await pausesOf(c, ids)).toEqual([null, null, 'domain_revoked']);
    expect((await trail(c, ids[0] ?? '')).map((entry) => [entry.action, entry.diff])).toEqual([
      [CLOUD_PAUSED_ACTION, expect.anything() as unknown],
      [CLOUD_RESUMED_ACTION, { before: { cloud_paused_reason: 'domain_revoked', cloud_paused_at: expect.any(String) as unknown }, after: { cloud_paused_reason: null, cloud_paused_at: null, domain, domain_id: id, cause: 'domain_confirmed' } }],
    ]);
    expect((await notRunning(c))[ids[0] ?? '']).toBeUndefined();

    later(31);
    expect((await look(c, secondId)).body).toMatchObject({ outcome: 'verified' });
    expect(await pausesOf(c, ids)).toEqual([null, null, null]);
    // a look that finds a confirmed row confirmed again resumes nothing more and writes no entry
    later(31);
    expect((await look(c, secondId)).body).toMatchObject({ outcome: 'verified' });
    expect(await trail(c, ids[2] ?? '')).toHaveLength(2);
  });
});

describe('a save of a paused check (the checks module)', () => {
  it('a save the limits allow resumes it; a save they refuse changes nothing; a save that changes no reach leaves the pause', async () => {
    const c = await createCompany(db, owner);
    const domain = `sav-${tag}.acme-test.com`;
    const id = await domainRow(c, domain);
    const [check] = await checks(c, [{ host: `db.${domain}`, interval: 60 }]);
    const checkId = check ?? '';
    later(31);
    expect((await look(c, id)).status).toBe(200);
    expect(await pausesOf(c, [checkId])).toEqual(['domain_revoked']);

    const severity = await call(`/api/v1/checks/${checkId}`, { method: 'PATCH', company: c, body: { kind: 'tcp', severity: 'warning' } });
    expect(severity.status, severity.text).toBe(200);
    expect(await pausesOf(c, [checkId])).toEqual(['domain_revoked']);

    const refused = await call(`/api/v1/checks/${checkId}`, { method: 'PATCH', company: c, body: { kind: 'tcp', interval_s: MIN - 1 } });
    expect(refused.body.error?.code, refused.text).toBe('domain_not_verified');
    expect(await pausesOf(c, [checkId])).toEqual(['domain_revoked']);

    const allowed = await call(`/api/v1/checks/${checkId}`, { method: 'PATCH', company: c, body: { kind: 'tcp', interval_s: MIN } });
    expect(allowed.status, allowed.text).toBe(200);
    expect(await pausesOf(c, [checkId])).toEqual([null]);
    expect((await trail(c, checkId)).map((entry) => entry.action)).toEqual([CLOUD_PAUSED_ACTION, CLOUD_RESUMED_ACTION]);
    expect((await trail(c, checkId))[1]?.diff).toMatchObject({ after: { cloud_paused_reason: null, cause: 'check_saved' } });
  });

  it('paused checks take no place in the count of a save', async () => {
    const c = await createCompany(db, owner);
    const domain = `cap-${tag}.acme-test.com`;
    const id = await domainRow(c, domain);
    const paused = await checks(c, Array.from({ length: CAP }, (_, n) => ({ host: `h${String(n)}.${domain}`, interval: 60 })));
    later(31);
    expect((await look(c, id)).status).toBe(200);
    expect(new Set(await pausesOf(c, paused))).toEqual(new Set(['domain_revoked']));
    // CAP paused checks: the first one saved slow is the only unconfirmed check that runs, so it is allowed
    const first = await call(`/api/v1/checks/${paused[0] ?? ''}`, { method: 'PATCH', company: c, body: { kind: 'tcp', interval_s: MIN } });
    expect(first.status, first.text).toBe(200);
  });
});

describe('a revoke racing a save of a check', () => {
  it('a save holding the company row is waited for: the revoke plans with the saved interval (the check stays running)', async () => {
    const c = await createCompany(db, owner);
    const domain = `race-${tag}.acme-test.com`;
    const id = await domainRow(c, domain);
    const [check] = await checks(c, [{ host: `db.${domain}`, interval: 60 }]);
    const checkId = check ?? '';
    // The save of a check that changes its reach takes the company NO KEY UPDATE first (checks.controller update); held here.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const save = db.tenant(c.orgId, async ({ query, orgId }) => {
      await query('SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [orgId]);
      await query('UPDATE checks SET interval_s = $3 WHERE org_id = $1 AND id = $2', [orgId, checkId, MIN]);
      locked();
      await held;
    });
    await isLocked;
    later(31);
    let answered = false;
    const revoke = look(c, id).then((answer) => {
      answered = true;
      return answer;
    });
    await pause(300);
    expect(answered).toBe(false);
    release();
    await save;
    const answer = await revoke;
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ outcome: 'not_found' });
    expect(await pausesOf(c, [checkId])).toEqual([null]);
  });

  it('a save after the revoke sees the pause and the revoked coverage: refused under the minimum, resumed at it', async () => {
    const c = await createCompany(db, owner);
    const domain = `race2-${tag}.acme-test.com`;
    const id = await domainRow(c, domain);
    const [check] = await checks(c, [{ host: `db.${domain}`, interval: 60 }]);
    const checkId = check ?? '';
    let open: () => void = () => undefined;
    verifier.latch = new Promise((resolve) => (open = resolve));
    later(31);
    const revoke = look(c, id);
    for (let i = 0; i < 100 && verifier.seen.length === 0; i += 1) await pause(20);
    expect(verifier.seen).toHaveLength(1);
    // During the look-up (no transaction held) the domain is still confirmed: a fast save passes.
    const during = await call(`/api/v1/checks/${checkId}`, { method: 'PATCH', company: c, body: { kind: 'tcp', interval_s: 120 } });
    expect(during.status, during.text).toBe(200);
    open();
    expect((await revoke).status).toBe(200);
    expect(await pausesOf(c, [checkId])).toEqual(['domain_revoked']);
    const refused = await call(`/api/v1/checks/${checkId}`, { method: 'PATCH', company: c, body: { kind: 'tcp', interval_s: 90 } });
    expect(refused.body.error?.code, refused.text).toBe('domain_not_verified');
    const allowed = await call(`/api/v1/checks/${checkId}`, { method: 'PATCH', company: c, body: { kind: 'tcp', interval_s: MIN } });
    expect(allowed.status, allowed.text).toBe(200);
    expect(await pausesOf(c, [checkId])).toEqual([null]);
  });

  it('a check deleted while the revoke waits for the company is not paused, the others are', async () => {
    const c = await createCompany(db, owner);
    const domain = `del-${tag}.acme-test.com`;
    const id = await domainRow(c, domain);
    const ids = await checks(c, [{ host: `db.${domain}`, interval: 60 }, { host: `api.${domain}`, interval: 60 }]);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const deletion = db.tenant(c.orgId, async ({ query, orgId }) => {
      await query('SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [orgId]);
      await query('DELETE FROM checks WHERE org_id = $1 AND id = $2', [orgId, ids[0]]);
      locked();
      await held;
    });
    await isLocked;
    later(31);
    const revoke = look(c, id);
    await pause(300);
    release();
    await deletion;
    expect((await revoke).status).toBe(200);
    expect(await pausesOf(c, [ids[1] ?? ''])).toEqual(['domain_revoked']);
    expect(await trail(c, ids[0] ?? '')).toEqual([]);
  });
});

describe('verify-domain of a status page (the third path)', () => {
  async function page(c: Company, domain: string): Promise<string> {
    const created = await call('/api/v1/status-pages', { method: 'POST', company: c, body: { name: 'Pause', slug: `pau-${randomUUID().slice(0, 8)}`, custom_domain: domain, components: [] } });
    expect(created.status, created.text).toBe(201);
    return String(created.body['id']);
  }

  it('a look that revokes the row pauses (the row confirmed behind the API while the look-up waits); one that confirms resumes', async () => {
    const c = await createCompany(db, owner);
    const domain = `sp-${tag}.acme-test.com`;
    const pageId = await page(c, domain);
    const [check] = await checks(c, [{ host: `db.${domain}`, interval: 60 }]);
    const checkId = check ?? '';
    // verify-domain answers a covered name without a look: the row is unconfirmed in step 1 and confirmed while the look-up waits
    let open: () => void = () => undefined;
    verifier.latch = new Promise((resolve) => (open = resolve));
    const revoke = call(`/api/v1/status-pages/${pageId}/verify-domain`, { method: 'POST', company: c });
    for (let i = 0; i < 100 && verifier.seen.length === 0; i += 1) await pause(20);
    expect(verifier.seen).toHaveLength(1);
    await db.tenant(c.orgId, ({ query, orgId }) => query('UPDATE domain_verifications SET verified_at = $3 WHERE org_id = $1 AND domain = $2', [orgId, domain, now]));
    open();
    const answer = await revoke;
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ verified: false });
    expect(await pausesOf(c, [checkId])).toEqual(['domain_revoked']);

    verifier.latch = null;
    verifier.next = 'verified';
    later(31);
    const confirm = await call(`/api/v1/status-pages/${pageId}/verify-domain`, { method: 'POST', company: c });
    expect(confirm.body, confirm.text).toMatchObject({ verified: true });
    expect(await pausesOf(c, [checkId])).toEqual([null]);
    expect((await trail(c, checkId)).map((entry) => entry.action)).toEqual([CLOUD_PAUSED_ACTION, CLOUD_RESUMED_ACTION]);
  });
});
