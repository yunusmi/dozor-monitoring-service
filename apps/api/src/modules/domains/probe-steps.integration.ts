// T-202 against the real database of a slot: network probes run outside the transaction of their request (app/probe-steps.ts).
// The API runs on a pool of TWO connections: while probes of two companies hang on a blackhole target, a third company is served;
// a domain deleted during its look-up gets no outcome; the audit entry of an attempt stays when its probe fails; a caller demoted during
// the look-up is refused in step 3 and nothing is written. The checks probe path
// (checks/probe.ts `testProbe`) runs through a small controller of this test (the checks controller is not changed by T-202): its
// audit entry is committed before the probe sends anything, and the per-company cap leaves a slot for another company.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Controller, Injectable, type INestApplication, Module } from '@nestjs/common';
import { createNetworkPolicy, type DnsQuery, nodeDialer, systemClock } from '@dozor/checkers/cloud';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createAppDatabase, parseDatabaseUrl } from '@dozor/database/client';
import { defineCoreModels } from '@dozor/database/models/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { url } from '../../../test/slots.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import { type ApiDatabase, type AuthRequest, type Authenticator, Ctx, type Principal, type RequestContext, Route } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { ProbeSlots } from '../../app/probe-steps.ts';
import { checksTestWithService } from '../checks/descriptors.ts';
import { type ProbeTools, TEST_PROBE_CAPS, testProbe } from '../checks/probe.ts';
import { OUTCOME_ACTION } from './domains.controller.ts';
import { domainsModule } from './module.ts';
import { VERIFY_CAPS } from './policy.ts';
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

type Mode = { readonly kind: 'answer'; readonly outcome: VerifyOutcome } | { readonly kind: 'blackhole' } | { readonly kind: 'wait'; readonly until: Promise<void> } | { readonly kind: 'fail' };

/** Look-ups by the domain name: an answer, a blackhole (silent until aborted), a wait for the test, or a failure. */
class StandInVerifier implements DomainVerifier {
  readonly modes = new Map<string, Mode>();
  readonly seen: string[] = [];
  readonly aborted: string[] = [];
  verify(request: VerifyRequest, signal?: AbortSignal): Promise<VerifyOutcome> {
    this.seen.push(request.domain);
    const mode = this.modes.get(request.domain) ?? { kind: 'answer', outcome: 'not_found' };
    switch (mode.kind) {
      case 'answer':
        return Promise.resolve(mode.outcome);
      case 'fail':
        return Promise.reject(new Error('the look-up broke'));
      case 'wait':
        return mode.until.then(() => 'verified');
      case 'blackhole':
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            this.aborted.push(request.domain);
            reject(new Error('aborted'));
          });
        });
    }
  }
}

/** Questions of the checks probe path: a hook may look at the database before answering; ENOTFOUND for every name. */
const dnsHooks = new Map<string, (query: DnsQuery) => Promise<void>>();
const tools: ProbeTools = {
  dns: {
    query: async (query) => {
      await dnsHooks.get(query.name)?.(query);
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    },
  },
  dialer: nodeDialer,
  clock: systemClock,
  policy: createNetworkPolicy({ addresses: { kind: 'public_only' }, denyCidrs: [], ports: 'any' }),
  families: [4],
};

/** The checks probe path as the checks controller is meant to call it: audit entry, then `testProbe` as the answer. */
@Controller()
class ProbePathController {
  @Route(checksTestWithService)
  async test(@Ctx() ctx: RequestContext<typeof checksTestWithService>): Promise<unknown> {
    await ctx.audit.record({ action: 'checks.test', objectType: 'check', after: { kind: ctx.body.kind, references: ['token'] } });
    return testProbe(tools, { draft: ctx.body, baseUrl: null, timeoutMs: 2_000, secrets: new Map() });
  }
}

@Module({ controllers: [ProbePathController] })
class ProbePathModule {}

interface Answer {
  readonly status: number;
  readonly ms: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown> & { error?: { code: string; message: string } };
}

let fixtures: ApiDatabase;
let small: ApiDatabase;
let app: INestApplication;
let base: string;
let now = new Date(Date.UTC(2026, 11, 5, 12, 0, 0));
const verifier = new StandInVerifier();
const probes = new ProbeSlots();
let owner: Person;
/** The owner of each company: one person per company, so that the per-caller caps do not join them. */
const owners = new Map<string, Person>();
let a: Company;
let b: Company;
let c: Company;

async function call(path: string, company: Company, options: { method?: string; body?: unknown; user?: Person } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { 'x-dozor-org': company.slug, [USER_HEADER]: (options.user ?? owners.get(company.orgId) ?? owner).userId };
  if (method === 'POST') headers['idempotency-key'] = randomUUID();
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const started = Date.now();
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, ms: Date.now() - started, headers: response.headers, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

async function create(domain: string, company: Company): Promise<string> {
  const answer = await call('/domains', company, { method: 'POST', body: { domain, method: 'dns' } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body['id'] as string;
}

async function auditOf(company: Company, objectId: string): Promise<string[]> {
  return fixtures.tenant(company.orgId, async ({ models, transaction }) =>
    (await models.AuditLog.findAll({ where: { objectType: 'domain', objectId }, order: [['at', 'ASC'], ['id', 'ASC']], transaction })).map((row) => row.action),
  );
}

async function rowOf(company: Company, id: string): Promise<{ verifiedAt: Date | null; lastCheckedAt: Date | null } | null> {
  return fixtures.tenant(company.orgId, async ({ models, transaction }) => {
    const row = await models.DomainVerification.findOne({ where: { id }, transaction });
    return row === null ? null : { verifiedAt: row.verifiedAt, lastCheckedAt: row.lastCheckedAt };
  });
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(condition()).toBe(true);
}

const later = (seconds: number): void => {
  now = new Date(now.getTime() + seconds * 1000);
};

const tcpDraft = (company: Company, host: string): Record<string, unknown> => ({ kind: 'tcp', config: { host, port: 443 }, env_id: company.envId, run_from: 'fra', timeout_ms: 2_000 });

beforeAll(async () => {
  fixtures = appDatabase();
  small = createAppDatabase(
    { ...parseDatabaseUrl(url('dozor_app')), tls: false, poolMax: 2, acquireTimeoutMs: 3_000, connectTimeoutMs: 15_000, scopeTimeoutMs: 30_000, applicationName: 'dozor-api-it-t202' },
    defineCoreModels,
  );
  owner = await createPerson(fixtures);
  a = await createCompany(fixtures, owner);
  const ownerB = await createPerson(fixtures);
  const ownerC = await createPerson(fixtures);
  b = await createCompany(fixtures, ownerB);
  c = await createCompany(fixtures, ownerC);
  owners.set(a.orgId, owner).set(b.orgId, ownerB).set(c.orgId, ownerC);
  app = await createApi({
    database: small,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => now,
    probes,
    modules: [
      { name: 'domains', module: domainsModule(verifier) },
      { name: 'probepath', module: ProbePathModule },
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

describe('probes outside the transaction (T-202)', () => {
  it('two blackhole look-ups of two companies hold no connection: a third company is served meanwhile on a pool of two', async () => {
    const one = await create('blackhole-a.example.com', a);
    const two = await create('blackhole-b.example.com', b);
    const mine = await create('served-c.example.com', c);
    verifier.modes.set('blackhole-a.example.com', { kind: 'blackhole' });
    verifier.modes.set('blackhole-b.example.com', { kind: 'blackhole' });
    later(60);
    const stuck = [call(`/domains/${one}/verify`, a, { method: 'POST' }), call(`/domains/${two}/verify`, b, { method: 'POST' })];
    await until(() => probes.running(VERIFY_CAPS.name) === 2);
    // Both probes hang. Before T-202 each held a connection of the pool of two: every request below waited for the pool.
    const served = await Promise.all(Array.from({ length: 10 }, () => call('/domains', c)));
    for (const answer of served) {
      expect(answer.status).toBe(200);
      expect(answer.ms).toBeLessThan(2_500);
    }
    expect((await call('/domains', c, { method: 'POST', body: { domain: 'served-c2.example.com', method: 'dns' } })).status).toBe(201);
    // The slots of the process are taken: a third look-up is refused at once, it does not wait.
    const refused = await call(`/domains/${mine}/verify`, c, { method: 'POST' });
    expect(refused.status).toBe(429);
    expect(refused.body.error?.message).toContain('too many');
    expect(refused.headers.get('retry-after')).toBe(String(Math.ceil(VERIFY_CAPS.timeoutMs / 1000)));
    // The stamp of both looks is committed while they run.
    expect((await rowOf(a, one))?.lastCheckedAt?.getTime()).toBe(now.getTime());
    // The caps end the blackhole: aborted, answered as unreachable, the confirmation unchanged.
    const answers = await Promise.all(stuck);
    for (const answer of answers) expect(answer.body).toMatchObject({ outcome: 'unreachable', domain: { verified: false } });
    expect(verifier.aborted.sort()).toEqual(['blackhole-a.example.com', 'blackhole-b.example.com']);
    expect(probes.running(VERIFY_CAPS.name)).toBe(0);
    expect(await auditOf(a, one)).toEqual(['domains.create', 'domains.verify', OUTCOME_ACTION]);
  });

  it('a domain deleted while it is looked at: the deletion does not wait for the look-up, and no outcome is written', async () => {
    const id = await create('deleted-meanwhile.example.com', a);
    let open: () => void = () => undefined;
    verifier.modes.set('deleted-meanwhile.example.com', { kind: 'wait', until: new Promise((resolve) => (open = resolve)) });
    later(60);
    const look = call(`/domains/${id}/verify`, a, { method: 'POST' });
    await until(() => verifier.seen.includes('deleted-meanwhile.example.com'));
    const removed = await call(`/domains/${id}`, a, { method: 'DELETE' });
    expect(removed.status).toBe(204);
    expect(removed.ms).toBeLessThan(2_500);
    open();
    const answer = await look;
    expect(answer.status).toBe(404);
    expect(answer.body.error?.code).toBe('not_found');
    expect(await auditOf(a, id)).toEqual(['domains.create', 'domains.verify', 'domains.delete']);
    expect(probes.running(VERIFY_CAPS.name)).toBe(0);
  });

  it('a look-up that fails: the audit entry and the stamp of the attempt stay, no outcome is written', async () => {
    const id = await create('broken-lookup.example.com', b);
    verifier.modes.set('broken-lookup.example.com', { kind: 'fail' });
    later(60);
    const answer = await call(`/domains/${id}/verify`, b, { method: 'POST' });
    expect(answer.status).toBe(500);
    expect(JSON.stringify(answer.body)).not.toContain('broke');
    expect(await auditOf(b, id)).toEqual(['domains.create', 'domains.verify']);
    expect(await rowOf(b, id)).toEqual({ verifiedAt: null, lastCheckedAt: now });
    expect(probes.running(VERIFY_CAPS.name)).toBe(0);
  });

  it('an admin demoted while the look-up runs: 403 in step 3, the proof found is not written', async () => {
    const admin = await createPerson(fixtures);
    await addMember(fixtures, c, admin, 'admin');
    const id = await create('demoted-admin.example.com', c);
    let open: () => void = () => undefined;
    verifier.modes.set('demoted-admin.example.com', { kind: 'wait', until: new Promise((resolve) => (open = resolve)) });
    later(60);
    const look = call(`/domains/${id}/verify`, c, { method: 'POST', user: admin });
    await until(() => verifier.seen.includes('demoted-admin.example.com'));
    await fixtures.tenant(c.orgId, ({ models, transaction }) => models.Membership.update({ role: 'viewer' }, { where: { userId: admin.userId }, transaction }));
    open();
    const answer = await look;
    expect(answer.status).toBe(403);
    expect(answer.body.error?.code).toBe('forbidden');
    expect(await auditOf(c, id)).toEqual(['domains.create', 'domains.verify']);
    expect((await rowOf(c, id))?.verifiedAt).toBeNull();
  });

  it('checks probe path: the checks.test audit entry is committed before the probe sends anything', async () => {
    const seenAudit: number[] = [];
    dnsHooks.set('audited-first.example.com', async () => {
      const rows = await fixtures.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { action: 'checks.test' }, transaction }));
      seenAudit.push(rows);
    });
    const before = await fixtures.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { action: 'checks.test' }, transaction }));
    const answer = await call('/checks/test', a, { method: 'POST', body: tcpDraft(a, 'audited-first.example.com') });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body).toMatchObject({ ok: false, error: 'ENOTFOUND' });
    // Seen by another connection while the probe ran: committed, not only written in an open transaction.
    expect(seenAudit).toEqual([before + 1]);
  });

  it('checks probe path: two callers of one company cannot take both slots of the process; another company still runs', async () => {
    const second = await createPerson(fixtures);
    await fixtures.tenant(a.orgId, { userId: second.userId }, ({ models, transaction }) =>
      models.Membership.create({ orgId: a.orgId, userId: second.userId, role: 'engineer', scopeKind: 'all', envScope: [] }, { transaction }),
    );
    let open: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (open = resolve));
    dnsHooks.set('held.example.com', () => held);
    const first = call('/checks/test', a, { method: 'POST', body: tcpDraft(a, 'held.example.com') });
    await until(() => probes.running(TEST_PROBE_CAPS.name) === 1);
    const refused = await call('/checks/test', a, { method: 'POST', body: tcpDraft(a, 'other.example.com'), user: second });
    expect(refused.status).toBe(429);
    expect(refused.body.error?.code).toBe('rate_limited');
    expect(refused.body.error?.message).toContain('of the company');
    const other = await call('/checks/test', b, { method: 'POST', body: tcpDraft(b, 'other.example.com') });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    open();
    expect((await first).status).toBe(200);
    expect(probes.running(TEST_PROBE_CAPS.name)).toBe(0);
  });
});
