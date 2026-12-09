// T-202 against the real database of a slot: network probes run outside the transaction of their request (app/probe-steps.ts).
// The API runs on a pool of TWO connections: while probes of two companies hang on a blackhole target, a third company is served;
// a domain deleted during its look-up gets no outcome; the audit entry of an attempt stays when its probe fails; a caller demoted during
// the look-up is refused in step 3 and nothing is written; an Idempotency-Key of a failed look-up runs again. An API token revoked,
// expired or narrowed during the probe is refused in step 3 (a route of this test: no real detached route takes API tokens yet).
// The checks probe path (`testProbe`) also runs here through a small controller with a pool of two; checks.integration.ts covers the
// real POST /checks/test (audit committed before the probe, no connection held).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Controller, Injectable, type INestApplication, Module } from '@nestjs/common';
import { createNetworkPolicy, type DnsQuery, nodeDialer, systemClock } from '@dozor/checkers/cloud';
import { parseKeyring } from '@dozor/crypto/keyring';
import { defineEndpoint, NONE, userOrToken } from '@dozor/contracts/common';
import { createAppDatabase, parseDatabaseUrl } from '@dozor/database/client';
import { defineCoreModels } from '@dozor/database/models/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { url } from '../../../test/slots.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import { type ApiDatabase, type AuthRequest, type Authenticator, Ctx, detached, type Principal, type RequestContext, Route } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { ProbeSlots } from '../../app/probe-steps.ts';
import { checksTest as checksTestWithService } from '@dozor/contracts/checks';
import { type ProbeTools, TEST_PROBE_CAPS, testProbe } from '../checks/probe.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { OUTCOME_ACTION } from './domains.controller.ts';
import { domainsModule } from './module.ts';
import { PROBE_SETTINGS, VERIFY_CAPS, VERIFY_POLICY } from './policy.ts';
import { ProbeGate } from './gate.ts';
import type { DomainVerifier, VerifyOutcome, VerifyRequest } from './verifier.ts';

const USER_HEADER = 'x-test-user';
/**
 * The caps of the look-ups here: those of the API with a time-out of 20 s instead of 6 s. A blackhole look-up then surely still hangs
 * while the test does its requests on a loaded machine (6 s did not: the probes ended and freed their slots before the refusal was
 * asked); the pool waits at most 10 s, less than that, so a request queued behind a probe holding a connection would fail.
 */
const CAPS = { ...VERIFY_CAPS, timeoutMs: 20_000 };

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

/** A company-wide action an API token may call, whose probe waits for the test and whose step 3 writes an audit entry. */
const tokenProbe = defineEndpoint({
  ...NONE,
  id: 'it.t202.token-probe',
  action: 'org.settings',
  minRole: 'admin',
  method: 'POST',
  path: '/api/v1/it/t202/token-probe',
  auth: userOrToken('checks:write'),
  body: z.strictObject({ name: z.string().min(1).max(40) }),
  response: z.object({ ok: z.boolean() }),
  status: 200,
  summary: 'T-202: a detached probe for API tokens',
});
const TOKEN_OUTCOME = 'it.t202.outcome';
/** Probes of tokenProbe by name: started, and the promise the probe waits for. */
const tokenWaits = new Map<string, { started: boolean; until: Promise<void> }>();

/** The checks probe path as the checks controller calls it (audit entry, then `testProbe`), and the token route above. */
@Controller()
class ProbePathController {
  @Route(checksTestWithService)
  async test(@Ctx() ctx: RequestContext<typeof checksTestWithService>): Promise<unknown> {
    await ctx.audit.record({ action: 'checks.test', objectType: 'check', after: { kind: ctx.body.kind, references: ['token'] } });
    return testProbe(tools, { draft: ctx.body, baseUrl: null, timeoutMs: 2_000, secrets: new Map() });
  }

  @Route(tokenProbe)
  async token(@Ctx() ctx: RequestContext<typeof tokenProbe>): Promise<unknown> {
    const { name } = ctx.body;
    await ctx.audit.record({ objectType: 'probe', objectId: name, after: { name } });
    return detached<string>({
      caps: { name: 'it.t202', perProcess: 4, perCompany: 4, perCaller: 4, timeoutMs: 10_000 },
      probe: async () => {
        const wait = tokenWaits.get(name);
        if (wait === undefined) return 'none';
        wait.started = true;
        await wait.until;
        return 'done';
      },
      settle: {
        kind: 'transaction',
        run: async (end, step) => {
          await step.audit.record({ action: TOKEN_OUTCOME, objectType: 'probe', objectId: name, after: { end: end.kind } });
          return { ok: true };
        },
      },
    });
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

async function call(path: string, company: Company, options: { method?: string; body?: unknown; user?: Person; key?: string; token?: string } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { 'x-dozor-org': company.slug, [USER_HEADER]: (options.user ?? owners.get(company.orgId) ?? owner).userId };
  if (method === 'POST') headers['idempotency-key'] = options.key ?? randomUUID();
  if (options.token !== undefined) {
    delete headers[USER_HEADER];
    headers['authorization'] = `Bearer ${options.token}`;
  }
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
    { ...parseDatabaseUrl(url('dozor_app')), tls: false, poolMax: 2, acquireTimeoutMs: 10_000, connectTimeoutMs: 15_000, scopeTimeoutMs: 30_000, applicationName: 'dozor-api-it-t202' },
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
      { name: 'domains', module: domainsModule(verifier, new ProbeGate(VERIFY_POLICY, PROBE_SETTINGS.timeoutMs), CAPS) },
      { name: 'probepath', module: ProbePathModule },
      tokens,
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
    await until(() => probes.running(CAPS.name) === 2);
    // Both probes hang. Before T-202 each held a connection of the pool of two: every request below would wait for the pool (at most
    // 10 s, then fail) until the caps end the probes (20 s).
    const served = await Promise.all(Array.from({ length: 10 }, () => call('/domains', c)));
    for (const answer of served) expect(answer.status).toBe(200);
    expect((await call('/domains', c, { method: 'POST', body: { domain: 'served-c2.example.com', method: 'dns' } })).status).toBe(201);
    // In order, not by the clock: all of that was answered while both probes still hung.
    expect(verifier.aborted).toEqual([]);
    expect(probes.running(CAPS.name)).toBe(2);
    // The slots of the process are taken: a third look-up is refused at once, it does not wait.
    const refused = await call(`/domains/${mine}/verify`, c, { method: 'POST' });
    expect(refused.status).toBe(429);
    expect(refused.body.error?.message).toContain('too many');
    expect(refused.headers.get('retry-after')).toBe(String(Math.ceil(CAPS.timeoutMs / 1000)));
    expect(verifier.aborted).toEqual([]);
    // The stamp of both looks is committed while they run.
    expect((await rowOf(a, one))?.lastCheckedAt?.getTime()).toBe(now.getTime());
    // The caps end the blackhole: aborted, answered as unreachable, the confirmation unchanged.
    const answers = await Promise.all(stuck);
    for (const answer of answers) expect(answer.body).toMatchObject({ outcome: 'unreachable', domain: { verified: false } });
    expect(verifier.aborted.sort()).toEqual(['blackhole-a.example.com', 'blackhole-b.example.com']);
    expect(probes.running(CAPS.name)).toBe(0);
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
    // Answered before open() below: had the look-up kept its row lock, this deletion would wait for it and never come back.
    expect(removed.status).toBe(204);
    open();
    const answer = await look;
    expect(answer.status).toBe(404);
    expect(answer.body.error?.code).toBe('not_found');
    expect(await auditOf(a, id)).toEqual(['domains.create', 'domains.verify', 'domains.delete']);
    expect(probes.running(CAPS.name)).toBe(0);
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
    expect(probes.running(CAPS.name)).toBe(0);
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

  it('a failed look-up leaves no Idempotency-Key behind: a repeat with the same key runs again', async () => {
    const id = await create('retried.example.com', a);
    verifier.modes.set('retried.example.com', { kind: 'fail' });
    later(60);
    const key = randomUUID();
    expect((await call(`/domains/${id}/verify`, a, { method: 'POST', key })).status).toBe(500);
    verifier.modes.set('retried.example.com', { kind: 'answer', outcome: 'verified' });
    later(60);
    const again = await call(`/domains/${id}/verify`, a, { method: 'POST', key });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toMatchObject({ outcome: 'verified', domain: { verified: true } });
    // Completed now: the same key answers the stored answer and looks up nothing.
    const seen = verifier.seen.length;
    later(60);
    const replay = await call(`/domains/${id}/verify`, a, { method: 'POST', key });
    expect(replay.body).toEqual(again.body);
    expect(verifier.seen.length).toBe(seen);
    expect(await auditOf(a, id)).toEqual(['domains.create', 'domains.verify', 'domains.verify', OUTCOME_ACTION]);
  });

  // The role dozor_app may not change a token row (only revoke it): an expiry comes from the clock of the API, a narrowing from the
  // creator, whose current rights bound the token (core tokenRights).
  it.each([
    ['revoked', 401, 'token_invalid'],
    ['expired', 401, 'token_expired'],
    ['narrowed to some environments', 403, 'env_scope_denied'],
  ] as const)('an API token %s while the probe runs is refused in step 3 (%i %s); nothing is written', async (label, status, code) => {
    const creator = await createPerson(fixtures);
    await addMember(fixtures, b, creator, 'admin');
    const expiresAt = label === 'expired' ? new Date(now.getTime() + 3_600_000).toISOString() : null;
    const made = await call(`/orgs/${b.orgId}/api-tokens`, b, { method: 'POST', user: creator, body: { name: `t202 ${label}`, scopes: ['checks:write'], env_scope: null, expires_at: expiresAt } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const token = made.body['token'] as string;
    const tokenId = made.body['id'] as string;
    const change = async (): Promise<void> => {
      if (label === 'expired') {
        later(3_601);
        return;
      }
      await fixtures.tenant(b.orgId, async ({ models, transaction }) => {
        if (label === 'revoked') await models.ApiToken.destroy({ where: { id: tokenId }, transaction });
        else await models.Membership.update({ scopeKind: 'list', envScope: [b.envId] }, { where: { userId: creator.userId }, transaction });
      });
    };
    const name = `token-${randomUUID().slice(0, 8)}`;
    let open: () => void = () => undefined;
    const wait = { started: false, until: new Promise<void>((resolve) => (open = resolve)) };
    tokenWaits.set(name, wait);
    try {
      const run = call('/it/t202/token-probe', b, { method: 'POST', token, body: { name } });
      await until(() => wait.started);
      await change();
      open();
      const answer = await run;
      expect(answer.status, JSON.stringify(answer.body)).toBe(status);
      expect(answer.body.error?.code).toBe(code);
    } finally {
      open();
      tokenWaits.delete(name);
    }
    const actions = await fixtures.tenant(b.orgId, async ({ models, transaction }) =>
      (await models.AuditLog.findAll({ where: { objectType: 'probe', objectId: name }, order: [['at', 'ASC'], ['id', 'ASC']], transaction })).map((row) => row.action),
    );
    expect(actions).toEqual(['it.t202.token-probe']);
  });

  it('a token that keeps its rights gets its answer, and step 3 writes', async () => {
    const made = await call(`/orgs/${b.orgId}/api-tokens`, b, { method: 'POST', body: { name: 't202 kept', scopes: ['checks:write'], env_scope: null, expires_at: null } });
    const name = `token-${randomUUID().slice(0, 8)}`;
    const answer = await call('/it/t202/token-probe', b, { method: 'POST', token: made.body['token'] as string, body: { name } });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const actions = await fixtures.tenant(b.orgId, async ({ models, transaction }) =>
      (await models.AuditLog.findAll({ where: { objectType: 'probe', objectId: name }, order: [['at', 'ASC'], ['id', 'ASC']], transaction })).map((row) => row.action),
    );
    expect(actions).toEqual(['it.t202.token-probe', TOKEN_OUTCOME]);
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
