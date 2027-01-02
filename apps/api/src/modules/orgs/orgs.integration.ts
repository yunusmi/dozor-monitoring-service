// The orgs module against the real database of the slot (test/vitest.integration.config.ts): roles from core, env_scope, owners counted
// in the writing transaction, invites checked against the sender's rights of the moment, conditional accepted_at, audit of every
// change; the accept route on the real sign-in (sessions, cookie and app tokens); the lock order of acceptances against leaving,
// removal and the archive of an environment.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable, type INestApplication, Module, type Type } from '@nestjs/common';
import { ErrorResponse } from '@dozor/contracts/common';
import { Invite, InvitePreview, Member, Org } from '@dozor/contracts/orgs';
import { parseKeyring } from '@dozor/crypto/keyring';
import { decrypt } from '@dozor/crypto/envelope';
import { enrolTotp } from '@dozor/crypto/totp';
import { issueToken, parseToken, verifyToken } from '@dozor/crypto/tokens';
import { type TenantScope, uuidv7 } from '@dozor/database/client';
import { findInviteByHash } from '@dozor/database/models/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditRecorder } from '../../app/audit.ts';
import type { AuthRequest, Authenticator, Principal } from '../../app/auth.ts';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import { type ApiDatabase, type ApiModels, DATABASE } from '../../app/tokens.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { companySecondFactorMissing, hasSecondFactor, SHIPPED_COMPANY_MFA } from '../auth/company-mfa.ts';
import { defineAuthCore } from '../auth/core.ts';
import { SETTINGS } from '../auth/integration-support.ts';
import { defineAuthModules } from '../auth/module.ts';
import { SessionService } from '../auth/sessions.ts';
import { TOTP } from '../auth/settings.ts';
import { acceptInvite, noInvite } from './accept.ts';
import { ACCEPT_THROTTLE } from './accept.controller.ts';
import type { LoginThrottle } from '../auth/throttle.ts';
import type { InviteDelivery, InviteLetter } from './invite-delivery.ts';
import type { InviteMailLimits } from './invite-limits.ts';
import { defineOrgsModule } from './module.ts';

/** The stub of T-030: `x-test-user` is the signed-in person. */
@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  constructor(@Inject(DATABASE) private readonly database: ApiDatabase) {}
  /** The second factor as the session authenticator reads it (T-382): in the person's account scope, before any tenant scope. */
  async authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    if (typeof user !== 'string') return null;
    const secondFactor = await this.database.user(user, (scope) => hasSecondFactor(scope, user));
    return { kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web', secondFactor };
  }
}

/** A letter as the worker would send it: the letter of the row and the address and sender of its invite, read in the transaction. */
type Captured = InviteLetter & { readonly email: string; readonly invitedBy: string | null };
const letters: Captured[] = [];
/** `failDelivery` makes the handler throw after the letter was reserved: the request rolls back (T-258). */
let failDelivery = false;
const capture: InviteDelivery = {
  deliver: async (scope, letter) => {
    if (failDelivery) throw new Error('delivery refused');
    const [row] = await scope.query('SELECT email, invited_by FROM invites WHERE id = $1', [letter.inviteId]);
    const invitedBy = row?.['invited_by'];
    const captured = { ...letter, email: String(row?.['email']), invitedBy: typeof invitedBy === 'string' ? invitedBy : null };
    // Kept when written: a tenant scope has no commit hook (@dozor/database refuses transaction.afterCommit, forbidden_statement), and
    // deliver is the last write of create and resend, so a request that fails before it (failDelivery included) keeps no letter.
    letters.push(captured);
  },
};
const logs: string[] = [];

/** The orgs module of `core` behind the stub authenticator. */
function withHeaderAuth(orgs: Type<unknown>): Type<unknown> {
  class HeaderOrgs {}
  Module({ imports: [orgs], providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })(HeaderOrgs);
  return HeaderOrgs;
}

const testCore = defineAuthCore({ settings: SETTINGS, mailer: { send: () => undefined } });
/** Small enough to reach in a test: 6 letters a company a day, 3 an address across companies, the real 60 s per address. */
const TEST_LIMITS: InviteMailLimits = { cooldownMs: 60_000, dailyPerCompany: 6, dailyPerAddress: 3, windowMs: 24 * 3600 * 1000 };
const CapturingOrgs = withHeaderAuth(defineOrgsModule(testCore, { delivery: capture, inviteLimits: TEST_LIMITS, previewEmail: 'full', mfaSwitch: 'own_second_factor' }));
/** The clock of the apps with the stub authenticator; `later` moves it past the cooldown of an address. */
let offset = 0;
const clock = (): Date => new Date(Date.now() + offset);
const later = (ms = 60_000): void => {
  offset += ms;
};
/** The module as shipped (the default delivery: the outbox row of the letter) with the stub authenticator. */
const ShippedOrgs = withHeaderAuth(defineOrgsModule(testCore, { previewEmail: 'full', mfaSwitch: 'own_second_factor' }));

let db: ApiDatabase;
let app: INestApplication;
let shipped: INestApplication;
let signin: INestApplication;
let base = '';
let shippedBase = '';
let signinBase = '';

async function listening(started: INestApplication): Promise<{ app: INestApplication; base: string }> {
  await started.listen(0, '127.0.0.1');
  return { app: started, base: (await started.getUrl()).replace('[::1]', '127.0.0.1') };
}

async function start(module: Type<unknown>): Promise<{ app: INestApplication; base: string }> {
  return listening(
    await createApi({
      database: db,
      keyring: parseKeyring(KEY),
      logger: createLogger((_level, line) => void logs.push(line)),
      clock,
      modules: [{ name: 'orgs', module, authenticators: [HeaderAuthenticator] }],
      limits: { address: { limit: 100_000, windowMs: 60_000 }, caller: { limit: 100_000, windowMs: 60_000 } },
    }),
  );
}

/** The real sign-in (session cookie and bearer authenticators) with the orgs module on its services. */
async function startSignin(): Promise<{ app: INestApplication; base: string }> {
  const auth = defineAuthModules({ settings: SETTINGS, mailer: { send: () => undefined }, sessionEvents: { sessionEnded: () => undefined } });
  return listening(
    await createApi({
      database: db,
      keyring: parseKeyring(KEY),
      logger: createLogger(() => undefined),
      modules: [auth.auth, { name: 'orgs', module: defineOrgsModule(auth.core, { delivery: capture, previewEmail: 'full', mfaSwitch: 'own_second_factor' }) }],
      trustedProxies: ['127.0.0.1'],
      limits: { address: { limit: 100_000, windowMs: 60_000 }, caller: { limit: 100_000, windowMs: 60_000 } },
    }),
  );
}

beforeAll(async () => {
  db = appDatabase();
  ({ app, base } = await start(CapturingOrgs));
  ({ app: shipped, base: shippedBase } = await start(ShippedOrgs));
  ({ app: signin, base: signinBase } = await startSignin());
});
afterAll(async () => {
  await app.close();
  await shipped.close();
  await signin.close();
  await db.close();
});

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function call(path: string, user: Person | null, init: { method?: string; body?: unknown; key?: string; at?: string } = {}): Promise<Answer> {
  const headers: Record<string, string> = user === null ? {} : { 'x-test-user': user.userId };
  if (init.key !== undefined) headers['idempotency-key'] = init.key;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${init.at ?? base}/api/v1${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

const errorOf = (answer: Answer): { code: string; field?: string | undefined } => {
  const { code, field } = ErrorResponse.parse(answer.body).error;
  return { code, field };
};

async function makeOwner(company: Company, person: Person): Promise<void> {
  await db.tenant(company.orgId, { userId: person.userId }, ({ models, transaction }) =>
    models.Membership.create({ orgId: company.orgId, userId: person.userId, role: 'owner', scopeKind: 'all', envScope: [] }, { transaction }),
  );
}

async function addEnv(company: Company, key: string): Promise<string> {
  const id = uuidv7();
  await db.tenant(company.orgId, ({ models, transaction }) =>
    models.Environment.create({ orgId: company.orgId, id, name: key, key, oncallEnabled: false }, { transaction }),
  );
  return id;
}

const roleOf = (company: Company, userId: string): Promise<string | null> =>
  db.tenant(company.orgId, async ({ models, transaction }) => (await models.Membership.findOne({ where: { userId }, transaction }))?.role ?? null);

const owners = (company: Company): Promise<number> =>
  db.tenant(company.orgId, ({ models, transaction }) => models.Membership.count({ where: { role: 'owner' }, transaction }));

const audit = (company: Company, action: string) =>
  db.tenant(company.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { action }, order: [['at', 'ASC']], transaction }));

/** A team: owner, admin, engineer, viewer, an admin limited to production; a second environment `staging`. */
async function team() {
  const owner = await createPerson(db);
  const company = await createCompany(db, owner);
  const staging = await addEnv(company, 'staging');
  const admin = await createPerson(db);
  const engineer = await createPerson(db);
  const viewer = await createPerson(db);
  const limited = await createPerson(db);
  await addMember(db, company, admin, 'admin');
  await addMember(db, company, engineer, 'engineer');
  await addMember(db, company, viewer, 'viewer');
  await addMember(db, company, limited, 'admin', [company.envId]);
  return { company, staging, owner, admin, engineer, viewer, limited, org: `/orgs/${company.slug}` };
}

describe('POST /orgs', () => {
  const body = { name: 'Компания Клуб', timezone: 'Europe/Moscow', environments: [{ name: 'Production', key: 'production' }, { name: 'Staging', key: 'staging' }] };

  it('creates the company, its environments and the creator as owner, all audited', async () => {
    const person = await createPerson(db);
    const answer = await call('/orgs', person, { method: 'POST', body, key: randomUUID() });
    expect(answer.status).toBe(201);
    const org = Org.parse(answer.body);
    expect(org).toMatchObject({ name: body.name, region: 'ru', timezone: 'Europe/Moscow', ai_enabled: true });
    expect(org.slug).toMatch(/^kompaniya-klub(-\d+)?$/);
    const company: Company = { orgId: org.id, slug: org.slug, envId: '' };
    expect(await roleOf(company, person.userId)).toBe('owner');
    const envs = await db.tenant(org.id, ({ models, transaction }) => models.Environment.findAll({ order: [['key', 'ASC']], transaction }));
    expect(envs.map((e) => [e.key, e.oncallEnabled])).toEqual([['production', true], ['staging', false]]);
    const entries = await audit(company, 'orgs.create');
    expect(entries.map((e) => e.objectType).sort()).toEqual(['environment', 'environment', 'member', 'org']);
    expect(entries.every((e) => e.actorId === person.userId && e.source === 'web')).toBe(true);
    // The same name again: the next free slug.
    const second = Org.parse((await call('/orgs', person, { method: 'POST', body, key: randomUUID() })).body);
    expect(second.slug).not.toBe(org.slug);
    expect(second.slug.startsWith('kompaniya-klub')).toBe(true);
  });

  it('environments are checked by core: production, key length; nothing is left behind', async () => {
    const person = await createPerson(db);
    const noProd = await call('/orgs', person, { method: 'POST', body: { ...body, environments: [{ name: 'Dev', key: 'dev' }] }, key: randomUUID() });
    expect(errorOf(noProd).code).toBe('validation_failed');
    const shortKey = await call('/orgs', person, { method: 'POST', body: { ...body, environments: [{ name: 'Production', key: 'production' }, { name: 'X', key: 'x' }] }, key: randomUUID() });
    expect(errorOf(shortKey)).toEqual({ code: 'validation_failed', field: 'body.environments.1.key' });
    const mine = await db.user(person.userId, ({ models, transaction }) => models.Membership.count({ transaction }));
    expect(mine).toBe(0);
  });

  it('needs a signed-in person', async () => {
    expect((await call('/orgs', null, { method: 'POST', body, key: randomUUID() })).status).toBe(401);
  });
});

describe('GET and PATCH /orgs/{org}', () => {
  it('a member reads it; a stranger gets not_found; a limited member is refused (view is company-wide)', async () => {
    const t = await team();
    expect(Org.parse((await call(t.org, t.viewer)).body).id).toBe(t.company.orgId);
    expect(errorOf(await call(t.org, await createPerson(db)))).toMatchObject({ code: 'not_found' });
    expect(errorOf(await call(t.org, t.limited))).toMatchObject({ code: 'env_scope_denied' });
  });

  it('admin changes the settings with an audited diff; engineer and limited admin may not', async () => {
    const t = await team();
    const answer = await call(t.org, t.admin, { method: 'PATCH', body: { name: 'Renamed', ai_enabled: false } });
    expect(answer.status).toBe(200);
    expect(Org.parse(answer.body)).toMatchObject({ name: 'Renamed', ai_enabled: false, slug: t.company.slug });
    const [entry] = await audit(t.company, 'orgs.update');
    expect(entry?.diff).toEqual({ before: { name: 'IT', aiEnabled: true }, after: { name: 'Renamed', aiEnabled: false } });
    expect(errorOf(await call(t.org, t.engineer, { method: 'PATCH', body: { name: 'No' } }))).toMatchObject({ code: 'forbidden' });
    expect(errorOf(await call(t.org, t.limited, { method: 'PATCH', body: { name: 'No' } }))).toMatchObject({ code: 'env_scope_denied' });
    // The region cannot be changed: it is not in the body.
    expect(errorOf(await call(t.org, t.admin, { method: 'PATCH', body: { region: 'ru' } }))).toMatchObject({ code: 'validation_failed' });
  });

  it('a change of the company or of a role does not wait for an open transaction that inserted rows referencing them', async () => {
    const t = await team();
    let release: () => void = () => undefined;
    let inserted: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => (inserted = resolve));
    // Foreign-key inserts take FOR KEY SHARE on the company row (audit_log) and on the sender's membership (invites).
    const held = db.tenant(t.company.orgId, async ({ models, transaction }) => {
      await models.AuditLog.create({ orgId: t.company.orgId, actorType: 'system', actorId: null, action: 'it.hold', objectType: 'it', source: 'api' }, { transaction });
      await models.Invite.create(
        { orgId: t.company.orgId, email: 'held@example.invalid', role: 'viewer', scopeKind: 'all', envScope: [], invitedBy: t.admin.userId, tokenHash: randomBytes(32), expiresAt: new Date(Date.now() + 60_000) },
        { transaction },
      );
      inserted();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await ready;
    const blocked = (ms: number) => new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), ms));
    try {
      const org = await Promise.race([call(t.org, t.owner, { method: 'PATCH', body: { name: 'Not blocked' } }), blocked(5_000)]);
      expect(org === 'blocked' ? org : org.status).toBe(200);
      const member = await Promise.race([call(`${t.org}/members/${t.admin.userId}`, t.owner, { method: 'PATCH', body: { role: 'engineer' } }), blocked(5_000)]);
      expect(member === 'blocked' ? member : member.status).toBe(200);
    } finally {
      release();
      await held;
    }
  });
});

describe('members', () => {
  it('the list: address, name, role, scope, teams', async () => {
    const t = await team();
    const answer = await call(`${t.org}/members`, t.viewer);
    expect(answer.status).toBe(200);
    const list = Member.array().parse(answer.body);
    expect(list).toHaveLength(5);
    expect(list.find((m) => m.user_id === t.limited.userId)).toEqual({
      user_id: t.limited.userId, email: t.limited.email, name: 'Hidden Name', role: 'admin', env_scope: [t.company.envId], teams: [],
    });
    expect(list.find((m) => m.user_id === t.owner.userId)?.env_scope).toBeNull();
    expect(errorOf(await call(`${t.org}/members`, t.limited))).toMatchObject({ code: 'env_scope_denied' });
  });

  it('admin changes role, scope and teams; the diff is audited', async () => {
    const t = await team();
    const answer = await call(`${t.org}/members/${t.engineer.userId}`, t.admin, { method: 'PATCH', body: { role: 'viewer', env_scope: [t.staging], teams: ['ops', 'ops', 'web'] } });
    expect(answer.status).toBe(200);
    expect(Member.parse(answer.body)).toMatchObject({ role: 'viewer', env_scope: [t.staging], teams: ['ops', 'web'] });
    const [entry] = await audit(t.company, 'orgs.members.update');
    expect(entry).toMatchObject({ objectType: 'member', objectId: t.engineer.userId, actorId: t.admin.userId });
    expect(entry?.diff).toMatchObject({ before: { role: 'engineer', env_scope: null }, after: { role: 'viewer', env_scope: [t.staging] } });
  });

  it('the rules of core: roles, owners, scopes', async () => {
    const t = await team();
    const path = (p: Person) => `${t.org}/members/${p.userId}`;
    expect(errorOf(await call(path(t.viewer), t.engineer, { method: 'PATCH', body: { role: 'engineer' } }))).toMatchObject({ code: 'forbidden' });
    expect(errorOf(await call(path(t.viewer), t.limited, { method: 'PATCH', body: { role: 'engineer' } }))).toMatchObject({ code: 'env_scope_denied' });
    expect(errorOf(await call(path(t.owner), t.admin, { method: 'PATCH', body: { role: 'admin' } }))).toMatchObject({ code: 'forbidden' });
    expect(errorOf(await call(path(t.owner), t.owner, { method: 'PATCH', body: { role: 'admin' } }))).toMatchObject({ code: 'conflict' });
    expect(errorOf(await call(path(t.owner), t.owner, { method: 'PATCH', body: { env_scope: [t.staging] } }))).toMatchObject({ code: 'validation_failed', field: 'body.env_scope' });
    expect(errorOf(await call(path(t.viewer), t.admin, { method: 'PATCH', body: { role: 'owner' } }))).toMatchObject({ code: 'validation_failed' });
    expect(errorOf(await call(path(t.viewer), t.admin, { method: 'PATCH', body: { env_scope: [uuidv7()] } }))).toEqual({ code: 'validation_failed', field: 'body.env_scope' });
    expect(errorOf(await call(path(t.viewer), t.admin, { method: 'PATCH', body: { env_scope: [] } }))).toEqual({ code: 'validation_failed', field: 'body.env_scope' });
    expect(errorOf(await call(`${t.org}/members/${uuidv7()}`, t.admin, { method: 'PATCH', body: { role: 'viewer' } }))).toMatchObject({ code: 'not_found' });
    expect(await roleOf(t.company, t.owner.userId)).toBe('owner');
  });

  it('T-238: a scope that adds an archived environment is 400 validation_failed on body.env_scope (member PATCH and invite), not the 409 of the trigger', async () => {
    const t = await team();
    const path = (p: Person) => `${t.org}/members/${p.userId}`;
    // Before the archive the engineer gets staging next to production.
    const before = await call(path(t.engineer), t.admin, { method: 'PATCH', body: { env_scope: [t.company.envId, t.staging] } });
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    await db.tenant(t.company.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt: new Date() }, { where: { id: t.staging }, transaction }));
    const refused = { code: 'validation_failed', field: 'body.env_scope' };
    expect(errorOf(await call(path(t.viewer), t.admin, { method: 'PATCH', body: { env_scope: [t.staging] } }))).toEqual(refused);
    expect(errorOf(await call(path(t.viewer), t.admin, { method: 'PATCH', body: { env_scope: [t.company.envId, t.staging] } }))).toEqual(refused);
    expect(errorOf(await call(`${t.org}/invites`, t.admin, { method: 'POST', body: { email: `${randomUUID().slice(0, 8)}@example.invalid`, role: 'viewer', env_scope: [t.staging] }, key: randomUUID() }))).toEqual(refused);
    expect(errorOf(await call(`${t.org}/invites`, t.admin, { method: 'POST', body: { email: `${randomUUID().slice(0, 8)}@example.invalid`, role: 'viewer', env_scope: [t.company.envId, t.staging] }, key: randomUUID() }))).toEqual(refused);
    // Nothing was written: the viewer is still of every environment.
    const viewer = await db.tenant(t.company.orgId, ({ models, transaction }) => models.Membership.findOne({ where: { userId: t.viewer.userId }, transaction }));
    expect(viewer?.scopeKind).toBe('all');
    // An archived environment the member already has may stay (a restore brings it back, as the database trigger allows).
    const kept = await call(path(t.engineer), t.admin, { method: 'PATCH', body: { role: 'viewer', env_scope: [t.company.envId, t.staging] } });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    // A live environment is still accepted.
    expect((await call(path(t.viewer), t.admin, { method: 'PATCH', body: { env_scope: [t.company.envId] } })).status).toBe(200);
  });

  it('remove: admin removes others, not owners, not themselves; tokens and invites of the removed lose their sender', async () => {
    const t = await team();
    expect((await call(`${t.org}/invites`, t.engineer, { method: 'POST', body: { email: 'x@example.invalid', role: 'viewer' }, key: randomUUID() })).status).toBe(403);
    const sent = await call(`${t.org}/invites`, t.admin, { method: 'POST', body: { email: `${randomUUID().slice(0, 8)}@example.invalid`, role: 'viewer' }, key: randomUUID() });
    const inviteId = Invite.parse(sent.body).id;
    expect(errorOf(await call(`${t.org}/members/${t.owner.userId}`, t.admin, { method: 'DELETE' }))).toMatchObject({ code: 'forbidden' });
    expect(errorOf(await call(`${t.org}/members/${t.admin.userId}`, t.admin, { method: 'DELETE' }))).toMatchObject({ code: 'invalid_state' });
    expect((await call(`${t.org}/members/${t.viewer.userId}`, t.admin, { method: 'DELETE' })).status).toBe(204);
    expect((await call(`${t.org}/members/${t.admin.userId}`, t.owner, { method: 'DELETE' })).status).toBe(204);
    expect(await roleOf(t.company, t.viewer.userId)).toBeNull();
    const invitedBy = await db.tenant(t.company.orgId, async ({ models, transaction }) => (await models.Invite.findOne({ where: { id: inviteId }, transaction }))?.invitedBy);
    expect(invitedBy).toBeNull();
    expect((await audit(t.company, 'orgs.members.remove')).map((e) => e.objectId)).toEqual([t.viewer.userId, t.admin.userId]);
  });

  it('two owners demoting each other at once: never zero owners', async () => {
    const t = await team();
    const second = await createPerson(db);
    await makeOwner(t.company, second);
    const answers = await Promise.all([
      call(`${t.org}/members/${second.userId}`, t.owner, { method: 'PATCH', body: { role: 'admin' } }),
      call(`${t.org}/members/${t.owner.userId}`, second, { method: 'PATCH', body: { role: 'admin' } }),
    ]);
    expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
    expect(await owners(t.company)).toBe(1);
  });

  it('two owners each demoting THEMSELVES at once: exactly one goes, one owner stays (the owner rows are locked)', async () => {
    for (let round = 0; round < 3; round += 1) {
      const t = await team();
      const second = await createPerson(db);
      await makeOwner(t.company, second);
      const answers = await Promise.all(
        [t.owner, second].map((p) => call(`${t.org}/members/${p.userId}`, p, { method: 'PATCH', body: { role: 'admin' } })),
      );
      expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
      expect(await owners(t.company)).toBe(1);
    }
  });
});

describe('POST /orgs/{org}/leave', () => {
  it('any member leaves; the last owner may not; the leaving is audited', async () => {
    const t = await team();
    expect((await call(`${t.org}/leave`, t.viewer, { method: 'POST', key: randomUUID() })).status).toBe(204);
    expect(await roleOf(t.company, t.viewer.userId)).toBeNull();
    expect(errorOf(await call(t.org, t.viewer))).toMatchObject({ code: 'not_found' });
    expect(errorOf(await call(`${t.org}/leave`, t.owner, { method: 'POST', key: randomUUID() }))).toMatchObject({ code: 'conflict' });
    expect(await roleOf(t.company, t.owner.userId)).toBe('owner');
    const [entry] = await audit(t.company, 'orgs.leave');
    expect(entry).toMatchObject({ objectId: t.viewer.userId, actorId: t.viewer.userId });
  });

  it('two owners leaving at once: exactly one goes', async () => {
    const t = await team();
    const second = await createPerson(db);
    await makeOwner(t.company, second);
    const answers = await Promise.all([t.owner, second].map((p) => call(`${t.org}/leave`, p, { method: 'POST', key: randomUUID() })));
    expect(answers.map((a) => a.status).sort()).toEqual([204, 409]);
    expect(await owners(t.company)).toBe(1);
  });
});

describe('invites', () => {
  async function invite(t: Awaited<ReturnType<typeof team>>, by: Person, body: Record<string, unknown>): Promise<Answer> {
    return call(`${t.org}/invites`, by, { method: 'POST', body, key: randomUUID() });
  }
  const tokenOf = (inviteId: string): Captured => {
    const letter = letters.find((l) => l.inviteId === inviteId);
    if (letter === undefined) throw new Error('no letter');
    return letter;
  };
  const record = (scope: Parameters<AuditRecorder['recordIn']>[0], entry: Parameters<AuditRecorder['recordIn']>[1]) =>
    new AuditRecorder('invites.accept', { type: 'system', id: null, source: 'api' }, null).recordIn(scope, entry);

  /** The account of the invited address, then the company part of the acceptance in one tenant scope with its user id. */
  async function accept(company: Company, letter: Captured, email = letter.email, existing?: string): Promise<unknown> {
    const parsed = parseToken(letter.token.expose(), 'invite');
    if (parsed === null) throw new Error('not an invite token');
    const found = await findInviteByHash(db, parsed.hash);
    if (found === null) throw noInvite();
    expect(found.orgId).toBe(company.orgId);
    const userId = existing ?? uuidv7();
    return db.tenant(company.orgId, { userId }, async (scope) => {
      if (existing === undefined) await scope.models.User.create({ id: userId, email, locale: 'ru', timezone: 'Europe/Moscow', name: 'New' }, { transaction: scope.transaction });
      return acceptInvite(scope, userId, found.inviteId, parsed.hash, new Date(), record);
    });
  }
  const email = (): string => `${randomUUID().slice(0, 8)}@example.invalid`;

  it('admin invites with a scope: 201, the token only in the letter, the hash stored, audited', async () => {
    const t = await team();
    const answer = await invite(t, t.admin, { email: email(), role: 'engineer', env_scope: [t.staging] });
    expect(answer.status).toBe(201);
    const created = Invite.parse(answer.body);
    expect(created).toMatchObject({ role: 'engineer', env_scope: [t.staging], accepted_at: null });
    expect(Date.parse(created.expires_at) - Date.now()).toBeGreaterThan(6.9 * 24 * 3600 * 1000);
    expect(JSON.stringify(answer.body)).not.toContain('dz_inv_');
    expect(tokenOf(created.id).token.expose()).toMatch(/^dz_inv_/);
    const [entry] = await audit(t.company, 'orgs.invites.create');
    expect(JSON.stringify(entry?.diff)).not.toMatch(/dz_inv_|hash/);
  });

  it('the rules of core: existing member, unknown environment, roles; limited admin refused', async () => {
    const t = await team();
    expect(errorOf(await invite(t, t.admin, { email: t.viewer.email.toUpperCase(), role: 'viewer' }))).toEqual({ code: 'conflict', field: 'body.email' });
    expect(errorOf(await invite(t, t.admin, { email: email(), role: 'viewer', env_scope: [uuidv7()] }))).toEqual({ code: 'validation_failed', field: 'body.env_scope' });
    expect(errorOf(await invite(t, t.admin, { email: email(), role: 'owner' }))).toMatchObject({ code: 'validation_failed' });
    expect(errorOf(await invite(t, t.limited, { email: email(), role: 'viewer' }))).toMatchObject({ code: 'env_scope_denied' });
  });

  it('a new invite to the same address replaces the pending one', async () => {
    const t = await team();
    const address = email();
    const first = Invite.parse((await invite(t, t.admin, { email: address, role: 'viewer' })).body);
    later();
    const second = Invite.parse((await invite(t, t.owner, { email: address, role: 'engineer' })).body);
    await expect(accept(t.company, tokenOf(first.id))).rejects.toMatchObject({ code: 'token_invalid' });
    expect(await accept(t.company, tokenOf(second.id))).toMatchObject({ role: 'engineer', envScope: null });
  });

  it('two invites to the same new address at once: one pending invite stays', async () => {
    const t = await team();
    const address = email();
    const answers = await Promise.all([invite(t, t.admin, { email: address, role: 'viewer' }), invite(t, t.owner, { email: address, role: 'engineer' })]);
    // The second letter to the address within a minute is refused (cooldown); either way one invite stays.
    expect(answers.map((a) => a.status).sort()).toEqual([201, 429]);
    const pending = await db.tenant(t.company.orgId, async ({ models, transaction }) =>
      (await models.Invite.findAll({ where: { email: address, acceptedAt: null }, transaction })).filter((row) => row.expiresAt.getTime() > Date.now()),
    );
    expect(pending).toHaveLength(1);
  });

  it('the shipped delivery (T-251): one outbox row per invite and per resend, no address in it, the token sealed for the invite', async () => {
    const t = await team();
    const address = email();
    const answer = await call(`${t.org}/invites`, t.admin, { method: 'POST', body: { email: address, role: 'viewer' }, key: randomUUID(), at: shippedBase });
    expect(answer.status).toBe(201);
    const created = Invite.parse(answer.body);
    later();
    const resent = await call(`${t.org}/invites/${created.id}/resend`, t.admin, { method: 'POST', key: randomUUID(), at: shippedBase });
    expect(resent.status).toBe(200);
    // a refused invite (the address of a member) writes no row
    later();
    const refused = await call(`${t.org}/invites`, t.admin, { method: 'POST', body: { email: t.owner.email, role: 'viewer' }, key: randomUUID(), at: shippedBase });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    const rows = await db.tenant(t.company.orgId, ({ query }) => query("SELECT payload, status FROM outbox WHERE kind = 'invite_email' ORDER BY id"));
    expect(rows.map((row) => row['status'])).toEqual(['pending', 'pending']);
    expect(JSON.stringify(rows)).not.toContain(address);
    const ring = parseKeyring(KEY);
    const tokens = rows.map((row) => {
      const payload = row['payload'] as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(['inviteId', 'locale', 'token', 'v']);
      expect(payload).toMatchObject({ v: 1, inviteId: created.id });
      expect(['ru', 'en']).toContain(payload['locale']);
      return decrypt(ring, { purpose: 'invite-token', orgId: t.company.orgId, inviteId: created.id }, Buffer.from(String(payload['token']), 'base64')).expose();
    });
    expect(JSON.stringify(rows)).not.toContain(tokens[0] ?? 'dz_inv_');
    const stored = await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.findOne({ where: { id: created.id }, transaction }));
    // the resend replaced the token: the worker cancels the first row and sends the second
    expect(verifyToken(tokens[0], 'invite', stored?.tokenHash)).toBe(false);
    expect(verifyToken(tokens[1], 'invite', stored?.tokenHash)).toBe(true);
    // the API sends no invite mail and logs nothing of the letter
    expect(logs.join(' ')).not.toContain(address);
    expect(logs.some((line) => line.includes('invite_mail'))).toBe(false);
  });

  it('accepting: member with the scope of the invite, accepted_at set, audited; a second use fails', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'engineer', env_scope: [t.staging] })).body);
    const accepted = (await accept(t.company, tokenOf(created.id))) as { userId: string };
    expect(accepted).toMatchObject({ role: 'engineer', envScope: [t.staging] });
    expect(await roleOf(t.company, accepted.userId)).toBe('engineer');
    const row = await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.findOne({ where: { id: created.id }, transaction }));
    expect(row?.acceptedAt).toBeInstanceOf(Date);
    expect((await audit(t.company, 'invites.accept')).map((e) => e.objectId)).toEqual([accepted.userId]);
    await expect(accept(t.company, tokenOf(created.id), undefined, accepted.userId)).rejects.toMatchObject({ code: 'token_invalid' });
  });

  it('two acceptances at once: exactly one member is made', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    const results = await Promise.allSettled([accept(t.company, tokenOf(created.id)), accept(t.company, tokenOf(created.id))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const members = await db.tenant(t.company.orgId, ({ models, transaction }) => models.Membership.count({ where: { role: 'viewer' }, transaction }));
    expect(members).toBe(2);
  });

  it('Q-51: the sender demoted or gone makes the invite unusable', async () => {
    const t = await team();
    const byAdmin = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    const byEngineerLater = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    await call(`${t.org}/members/${t.admin.userId}`, t.owner, { method: 'PATCH', body: { role: 'engineer' } });
    await expect(accept(t.company, tokenOf(byAdmin.id))).rejects.toMatchObject({ code: 'invalid_state' });
    await call(`${t.org}/members/${t.admin.userId}`, t.owner, { method: 'DELETE' });
    await expect(accept(t.company, tokenOf(byEngineerLater.id))).rejects.toMatchObject({ code: 'invalid_state' });
    // A second admin removed while still an admin (never demoted): the invite has no sender any more.
    const second = await createPerson(db);
    await addMember(db, t.company, second, 'admin');
    const bySecond = Invite.parse((await invite(t, second, { email: email(), role: 'viewer' })).body);
    expect((await call(`${t.org}/members/${second.userId}`, t.owner, { method: 'DELETE' })).status).toBe(204);
    await expect(accept(t.company, tokenOf(bySecond.id))).rejects.toMatchObject({ code: 'invalid_state' });
    // A sender limited to some environments since then has no right to invite either.
    const other = await team();
    const byLimitedLater = Invite.parse((await invite(other, other.admin, { email: email(), role: 'viewer' })).body);
    await call(`${other.org}/members/${other.admin.userId}`, other.owner, { method: 'PATCH', body: { env_scope: [other.staging] } });
    await expect(accept(other.company, tokenOf(byLimitedLater.id))).rejects.toMatchObject({ code: 'invalid_state' });
  });

  it('expired, wrong address; deleted environments narrow the scope, none left is invalid (Q-62)', async () => {
    const t = await team();
    const expired = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: expired.id }, transaction }));
    await expect(accept(t.company, tokenOf(expired.id))).rejects.toMatchObject({ code: 'token_invalid' });
    const wrong = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    await expect(accept(t.company, tokenOf(wrong.id), email())).rejects.toMatchObject({ code: 'forbidden' });

    const extra = await addEnv(t.company, 'extra');
    const narrowed = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer', env_scope: [t.staging, extra] })).body);
    const gone = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer', env_scope: [extra] })).body);
    await db.tenant(t.company.orgId, ({ models, transaction }) => models.Environment.destroy({ where: { id: extra }, transaction }));
    expect(await accept(t.company, tokenOf(narrowed.id))).toMatchObject({ envScope: [t.staging] });
    await expect(accept(t.company, tokenOf(gone.id))).rejects.toMatchObject({ code: 'invalid_state' });
  });

  // ---- T-249: teams on an invite (free labels, Q-62 9) ----

  const teamsOf = (company: Company, userId: string): Promise<string[] | null> =>
    db.tenant(company.orgId, async ({ models, transaction }) => {
      const row = await models.Membership.findOne({ where: { userId }, transaction });
      return row === null ? null : [...row.teams];
    });
  const storedTeams = (company: Company, inviteId: string): Promise<string[] | null> =>
    db.tenant(company.orgId, async ({ models, transaction }) => {
      const row = await models.Invite.findOne({ where: { id: inviteId }, transaction });
      return row === null ? null : [...row.teams];
    });

  it('T-249: teams are stored without repeats in the order sent, answered, listed and audited; none and [] are no teams', async () => {
    const t = await team();
    const answer = await invite(t, t.admin, { email: email(), role: 'viewer', teams: ['SRE', 'Платформа', 'SRE', 'sre'] });
    expect(answer.status).toBe(201);
    const created = Invite.parse(answer.body);
    // exact labels: `SRE` and `sre` are two teams, as for a member PATCH
    expect(created.teams).toEqual(['SRE', 'Платформа', 'sre']);
    expect(await storedTeams(t.company, created.id)).toEqual(['SRE', 'Платформа', 'sre']);
    const [entry] = await audit(t.company, 'orgs.invites.create');
    expect(entry?.diff).toMatchObject({ after: { teams: ['SRE', 'Платформа', 'sre'] } });
    const listed = (await call(`${t.org}/invites`, t.admin)).body as unknown as unknown[];
    expect(listed.map((row) => Invite.parse(row).teams)).toEqual([['SRE', 'Платформа', 'sre']]);

    for (const body of [{}, { teams: [] }]) {
      const none = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer', ...body })).body);
      expect(none.teams).toEqual([]);
      expect(await storedTeams(t.company, none.id)).toEqual([]);
    }
  });

  it('T-249: more than 20, empty, blank, too long or not text: 400 on body.teams, nothing written and no letter', async () => {
    const t = await team();
    const twenty = Array.from({ length: 20 }, (_, i) => `team-${i}`);
    expect((await invite(t, t.admin, { email: email(), role: 'viewer', teams: twenty })).status).toBe(201);
    const lettersBefore = letters.length;
    for (const teams of [[...twenty, 'one more'], [''], ['  '], ['к'.repeat(81)], ['ok', 1], 'SRE', null]) {
      const refused = errorOf(await invite(t, t.admin, { email: email(), role: 'viewer', teams }));
      expect(refused.code, JSON.stringify(teams)).toBe('validation_failed');
      expect(refused.field, JSON.stringify(teams)).toMatch(/^body\.teams/);
    }
    // 25 entries that collapse to fewer than 20 are refused all the same: the bound is of the request, as for a member PATCH
    expect(errorOf(await invite(t, t.admin, { email: email(), role: 'viewer', teams: Array.from({ length: 25 }, () => 'SRE') }))).toMatchObject({ code: 'validation_failed' });
    expect(letters.length).toBe(lettersBefore);
    expect(await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.count({ transaction }))).toBe(1);
  });

  it('T-249: acceptance makes the member with the teams of the invite, in the same insert; the audit names them', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'engineer', env_scope: [t.staging], teams: ['SRE', 'Платформа'] })).body);
    const accepted = (await accept(t.company, tokenOf(created.id))) as { userId: string };
    expect(await teamsOf(t.company, accepted.userId)).toEqual(['SRE', 'Платформа']);
    const [entry] = await audit(t.company, 'invites.accept');
    expect(entry?.diff).toMatchObject({ after: { role: 'engineer', env_scope: [t.staging], teams: ['SRE', 'Платформа'], invite_id: created.id } });
    const members = Member.array().parse((await call(`${t.org}/members`, t.admin)).body);
    expect(members.find((m) => m.user_id === accepted.userId)?.teams).toEqual(['SRE', 'Платформа']);
    // an invite without teams makes a member without teams
    const plain = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    const plainMember = (await accept(t.company, tokenOf(plain.id))) as { userId: string };
    expect(await teamsOf(t.company, plainMember.userId)).toEqual([]);
  });

  it('T-249: an acceptance that fails after the insert leaves neither the member nor its teams, and the invite usable', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer', teams: ['SRE'] })).body);
    const letter = tokenOf(created.id);
    const parsed = parseToken(letter.token.expose(), 'invite');
    if (parsed === null) throw new Error('not an invite token');
    const found = await findInviteByHash(db, parsed.hash);
    if (found === null) throw noInvite();
    const userId = uuidv7();
    // The audit entry is the last write of the acceptance, after the membership insert: its failure rolls the whole transaction back.
    const failing = (): Promise<void> => Promise.reject(new Error('audit refused'));
    await expect(
      db.tenant(t.company.orgId, { userId }, async (scope) => {
        await scope.models.User.create({ id: userId, email: letter.email, locale: 'ru', timezone: 'Europe/Moscow', name: 'New' }, { transaction: scope.transaction });
        return acceptInvite(scope, userId, found.inviteId, parsed.hash, new Date(), failing);
      }),
    ).rejects.toThrow('audit refused');
    expect(await teamsOf(t.company, userId)).toBeNull();
    const row = await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.findOne({ where: { id: created.id }, transaction }));
    expect(row?.acceptedAt).toBeNull();
    const accepted = (await accept(t.company, letter)) as { userId: string };
    expect(await teamsOf(t.company, accepted.userId)).toEqual(['SRE']);
  });

  it('T-249: an invite made before the column (no teams written) is accepted without teams', async () => {
    const t = await team();
    // as the code of before T-249 wrote it: an INSERT without the column, which keeps its default
    const issued = issueToken('invite');
    const letter: Captured = { inviteId: uuidv7(), locale: 'ru', token: issued.token, email: email(), invitedBy: t.admin.userId };
    await db.tenant(t.company.orgId, ({ query, orgId }) =>
      query(
        `INSERT INTO invites (org_id, id, email, role, scope_kind, env_scope, invited_by, token_hash, expires_at)
         VALUES ($1, $2, $3, 'viewer', 'all', '{}', $4, $5, now() + interval '1 day')`,
        [orgId, letter.inviteId, letter.email, t.admin.userId, Buffer.from(issued.hash)],
      ),
    );
    expect(await storedTeams(t.company, letter.inviteId)).toEqual([]);
    const accepted = (await accept(t.company, letter)) as { userId: string };
    expect(await teamsOf(t.company, accepted.userId)).toEqual([]);
  });

  it('T-249: the teams of an invite are fixed: a resend keeps them, and the resent link joins them', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer', teams: ['Платформа', 'SRE'] })).body);
    later();
    const resent = Invite.parse((await call(`${t.org}/invites/${created.id}/resend`, t.owner, { method: 'POST', key: randomUUID() })).body);
    expect(resent).toMatchObject({ id: created.id, teams: ['Платформа', 'SRE'] });
    const [entry] = await audit(t.company, 'orgs.invites.resend');
    // the audit keeps what changed: the sender and the expiry, not the teams
    expect(entry?.diff).toMatchObject({ before: { invited_by: t.admin.userId }, after: { invited_by: t.owner.userId } });
    expect(JSON.stringify(entry?.diff)).not.toContain('teams');
    expect(await storedTeams(t.company, created.id)).toEqual(['Платформа', 'SRE']);
    const second = letters.filter((l) => l.inviteId === created.id).at(-1);
    if (second === undefined) throw new Error('no second letter');
    const accepted = (await accept(t.company, second)) as { userId: string };
    expect(await teamsOf(t.company, accepted.userId)).toEqual(['Платформа', 'SRE']);
  });

  it('T-249: the web acceptance (new account) joins the teams too', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer', teams: ['SRE'] })).body);
    const answer = await acceptCall(tokenOf(created.id).token.expose(), { body: { name: 'Новый', password: PASSWORD } });
    expect(answer.status).toBe(200);
    const userId = (answer.body as { user: { id: string } }).user.id;
    expect(await teamsOf(t.company, userId)).toEqual(['SRE']);
  });
// ---- T-158: list, resend, revoke ----

  const listOf = async (t: Awaited<ReturnType<typeof team>>, by: Person): Promise<Answer> => call(`${t.org}/invites`, by);

  it('list: pending and expired, newest first; accepted, revoked and replaced are not listed; admins only', async () => {
    const t = await team();
    const accepted = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    await accept(t.company, tokenOf(accepted.id));
    const expired = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: expired.id }, transaction }));
    const address = email();
    await invite(t, t.admin, { email: address, role: 'viewer' });
    later();
    const replacing = Invite.parse((await invite(t, t.admin, { email: address, role: 'engineer' })).body);
    const answer = await listOf(t, t.admin);
    expect(answer.status).toBe(200);
    const ids = (answer.body as unknown as unknown[]).map((row) => Invite.parse(row).id);
    expect(ids).toEqual([replacing.id, expired.id]);
    for (const who of [t.engineer, t.viewer]) expect(errorOf(await listOf(t, who))).toMatchObject({ code: 'forbidden' });
    expect(errorOf(await listOf(t, t.limited))).toMatchObject({ code: 'env_scope_denied' });
  });

  it('resend: same id, new link (the old one is token_invalid), 7 days, the resender is the sender; works after the first sender left', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'engineer', env_scope: [t.staging] })).body);
    const firstLetter = tokenOf(created.id);
    expect((await call(`${t.org}/members/${t.admin.userId}`, t.owner, { method: 'DELETE' })).status).toBe(204);
    later();
    const answer = await call(`${t.org}/invites/${created.id}/resend`, t.owner, { method: 'POST', key: randomUUID() });
    expect(answer.status).toBe(200);
    const resent = Invite.parse(answer.body);
    expect(resent).toMatchObject({ id: created.id, role: 'engineer', env_scope: [t.staging], accepted_at: null });
    const second = letters.filter((l) => l.inviteId === created.id).at(-1);
    if (second === undefined) throw new Error('no second letter');
    expect(second.token.expose()).not.toBe(firstLetter.token.expose());
    expect(second.invitedBy).toBe(t.owner.userId);
    await expect(accept(t.company, firstLetter)).rejects.toMatchObject({ code: 'token_invalid' });
    expect(await accept(t.company, second)).toMatchObject({ role: 'engineer', envScope: [t.staging] });
    // Accepted: not resendable, not revocable.
    later();
    expect(errorOf(await call(`${t.org}/invites/${created.id}/resend`, t.owner, { method: 'POST', key: randomUUID() }))).toMatchObject({ code: 'not_found' });
    expect(errorOf(await call(`${t.org}/invites/${created.id}`, t.owner, { method: 'DELETE' }))).toMatchObject({ code: 'not_found' });
    const [entry] = await audit(t.company, 'orgs.invites.resend');
    expect(JSON.stringify(entry?.diff)).not.toMatch(/@example\.invalid|dz_inv_|hash/);
  });

  it('revoke: 204, gone from the list, the link answers like an unknown one; another company cannot see it', async () => {
    const t = await team();
    const other = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    expect(errorOf(await call(`${other.org}/invites/${created.id}`, other.owner, { method: 'DELETE' }))).toMatchObject({ code: 'not_found' });
    expect(errorOf(await call(`${t.org}/invites/${created.id}`, t.engineer, { method: 'DELETE' }))).toMatchObject({ code: 'forbidden' });
    expect((await call(`${t.org}/invites/${created.id}`, t.admin, { method: 'DELETE' })).status).toBe(204);
    expect((await listOf(t, t.admin)).body).toEqual([]);
    await expect(accept(t.company, tokenOf(created.id))).rejects.toMatchObject({ code: 'token_invalid' });
    const entries = [...(await audit(t.company, 'orgs.invites.create')), ...(await audit(t.company, 'orgs.invites.revoke'))];
    expect(entries).toHaveLength(2);
    expect(JSON.stringify(entries.map((e) => e.diff))).not.toContain('@example.invalid');
  });

  // ---- T-158: the accept route on the real sign-in ----

  const acceptCall = async (token: string, init: { body?: unknown; cookie?: string; bearer?: string; client?: string } = {}) => {
    // The refused tries of these tests come from one address: forgotten before each call (the lock itself is in orgs.test.ts).
    signin.get<LoginThrottle>(ACCEPT_THROTTLE).succeed('invite-accept:127.0.0.1');
    const headers: Record<string, string> = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': randomUUID() };
    if (init.cookie !== undefined) headers['cookie'] = init.cookie;
    if (init.bearer !== undefined) headers['authorization'] = `Bearer ${init.bearer}`;
    if (init.client !== undefined) headers['x-dozor-client'] = init.client;
    const response = await fetch(`${signinBase}/api/v1/invites/${encodeURIComponent(token)}/accept`, { method: 'POST', headers, body: JSON.stringify(init.body ?? {}) });
    const text = await response.text();
    return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>), cookies: response.headers.getSetCookie() };
  };
  const PASSWORD = 'correct horse battery staple';
  const sessionFor = async (userId: string, client: 'web' | 'ios'): Promise<{ cookie?: string; bearer?: string }> => {
    const started = await db.user(userId, (scope) =>
      signin.get(SessionService).start(scope, { userId, client, remember: false, ip: null, userAgent: null, device: null, now: new Date() }),
    );
    if (started.cookie !== null) return { cookie: `dozor_session=${started.cookie.value}` };
    if (started.tokens !== null) return { bearer: started.tokens.access_token };
    throw new Error('no session');
  };

  it('new account on the web: confirmed, member with the scope, session cookie, audited; the link is single-use', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'engineer', env_scope: [t.staging] })).body);
    const token = tokenOf(created.id).token.expose();
    const answer = await acceptCall(token, { body: { name: 'Новый', password: PASSWORD } });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ user: { email: created.email, name: 'Новый' } });
    expect(answer.body).not.toHaveProperty('tokens');
    expect(answer.cookies.some((c) => c.startsWith('dozor_session='))).toBe(true);
    const userId = (answer.body as { user: { id: string } }).user.id;
    expect(await roleOf(t.company, userId)).toBe('engineer');
    const verified = await db.user(userId, async ({ models, transaction }) => (await models.User.findOne({ where: { id: userId }, transaction }))?.emailVerifiedAt);
    expect(verified).toBeInstanceOf(Date);
    expect((await audit(t.company, 'invites.accept')).map((e) => e.objectId)).toEqual([userId]);
    const again = await acceptCall(token, { body: { name: 'Новый', password: PASSWORD } });
    expect(again.status).toBe(errorStatus.status);
    expect(again.body).toEqual(errorStatus.body);
  });

  // The answer of an unknown token, the reference for every unusable one.
  const errorStatus = { status: 0, body: {} as Record<string, unknown> };
  beforeAll(async () => {
    const unknown = await acceptCall(`dz_inv_${randomBytes(32).toString('base64url')}`, { body: { name: 'X', password: PASSWORD } });
    errorStatus.status = unknown.status;
    errorStatus.body = unknown.body;
  });

  it('expired, revoked, replaced and unknown tokens answer exactly alike', async () => {
    expect(errorStatus.body).toMatchObject({ error: { code: 'token_invalid' } });
    const t = await team();
    const expired = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: expired.id }, transaction }));
    const revoked = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    await call(`${t.org}/invites/${revoked.id}`, t.admin, { method: 'DELETE' });
    const address = email();
    const replaced = Invite.parse((await invite(t, t.admin, { email: address, role: 'viewer' })).body);
    later();
    await invite(t, t.admin, { email: address, role: 'viewer' });
    for (const id of [expired.id, revoked.id, replaced.id]) {
      const answer = await acceptCall(tokenOf(id).token.expose(), { body: { name: 'X', password: PASSWORD } });
      expect({ status: answer.status, body: answer.body }).toEqual(errorStatus);
    }
  });

  it('an app gets tokens in the body; a confirmed address must sign in (409, before the password check); missing fields are named', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    const token = tokenOf(created.id).token.expose();
    expect((await acceptCall(token, { body: { name: 'X' } })).body).toMatchObject({ error: { code: 'validation_failed', field: 'body.password' } });
    const answer = await acceptCall(token, { body: { name: 'App', password: PASSWORD }, client: 'ios/1.0' });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ tokens: { access_token: expect.stringMatching(/^dz_at_/) as unknown } });
    // An unconfirmed account is taken over (T-254, accept.integration.ts); a confirmed one is not.
    const person = await createPerson(db);
    await db.user(person.userId, ({ models, transaction }) => models.User.update({ emailVerifiedAt: new Date() }, { where: { id: person.userId }, transaction }));
    const existing = Invite.parse((await invite(t, t.admin, { email: person.email, role: 'viewer' })).body);
    const existingToken = tokenOf(existing.id).token.expose();
    expect((await acceptCall(existingToken, { body: { name: 'X', password: PASSWORD } })).body).toMatchObject({ error: { code: 'conflict' } });
    // The address is checked before the password: a weak one (long enough for the contract) still answers 409.
    expect((await acceptCall(existingToken, { body: { name: 'X', password: 'password1234' } })).body).toMatchObject({ error: { code: 'conflict' } });
    expect(await roleOf(t.company, person.userId)).toBeNull();
  });

  it('signed in as the invited address (cookie or app token): joins that account; another address is refused and nothing changes', async () => {
    const t = await team();
    const person = await createPerson(db);
    const byCookie = Invite.parse((await invite(t, t.admin, { email: person.email, role: 'viewer' })).body);
    const web = await sessionFor(person.userId, 'web');
    expect((await acceptCall(tokenOf(byCookie.id).token.expose(), { ...web, body: { name: 'X' } })).body).toMatchObject({ error: { code: 'validation_failed' } });
    const stranger = await createPerson(db);
    const strangerSession = await sessionFor(stranger.userId, 'web');
    expect((await acceptCall(tokenOf(byCookie.id).token.expose(), strangerSession)).body).toMatchObject({ error: { code: 'forbidden' } });
    expect(await roleOf(t.company, stranger.userId)).toBeNull();
    const joined = await acceptCall(tokenOf(byCookie.id).token.expose(), web);
    expect(joined.status).toBe(200);
    expect(joined.body).toEqual({ user: expect.objectContaining({ id: person.userId }) as unknown });
    expect(await roleOf(t.company, person.userId)).toBe('viewer');

    const other = await team();
    const app = await sessionFor(person.userId, 'ios');
    const byBearer = Invite.parse((await invite(other, other.admin, { email: person.email, role: 'engineer' })).body);
    expect((await acceptCall(tokenOf(byBearer.id).token.expose(), app)).status).toBe(200);
    expect(await roleOf(other.company, person.userId)).toBe('engineer');
    // A stale cookie with a usable invite: 401 and the cookie is cleared.
    const fresh = Invite.parse((await invite(other, other.admin, { email: email(), role: 'viewer' })).body);
    const stale = await acceptCall(tokenOf(fresh.id).token.expose(), { cookie: 'dozor_session=dz_ses_stale' });
    expect(stale.status).toBe(401);
    expect(stale.cookies.some((c) => c.startsWith('dozor_session=;'))).toBe(true);
  });

  // ---- T-158: locks (T-032 review) ----

  /** Holds the company row NO KEY UPDATE in a transaction of its own until `release` is called; `run` runs inside before releasing. */
  async function holdCompanyRow(company: Company, run: (scope: TenantScope<ApiModels>) => Promise<void> = () => Promise.resolve()) {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const taken = new Promise<void>((resolve) => (locked = resolve));
    const done = db.tenant(company.orgId, async (scope) => {
      await scope.models.Org.findOne({ where: { id: company.orgId }, lock: scope.transaction.LOCK.NO_KEY_UPDATE, transaction: scope.transaction });
      locked();
      await gate;
      await run(scope);
    });
    await taken;
    return { release, done };
  }
  const settledWithin = async (promise: Promise<unknown>, ms: number): Promise<boolean> => {
    let settled = false;
    void promise.then(() => (settled = true), () => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, ms));
    return settled;
  };

  it('an acceptance and an environment archive serialise on the company row: the acceptance sees the committed archive', async () => {
    const t = await team();
    const extra = await addEnv(t.company, 'extra');
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer', env_scope: [t.staging, extra] })).body);
    // The archive: company row first, then the environment (the order of the environments module).
    const archive = await holdCompanyRow(t.company, async ({ models, transaction }) => {
      await models.Environment.destroy({ where: { id: extra }, transaction });
    });
    const accepting = accept(t.company, tokenOf(created.id));
    expect(await settledWithin(accepting, 400)).toBe(false);
    archive.release();
    await archive.done;
    expect(await accepting).toMatchObject({ envScope: [t.staging] });
  });

  it('removal and leaving take the company row before the membership (no deadlock with invite FOR UPDATE, then inviter FOR SHARE)', async () => {
    const t = await team();
    const held = await holdCompanyRow(t.company);
    const removing = call(`${t.org}/members/${t.engineer.userId}`, t.owner, { method: 'DELETE' });
    const leaving = call(`${t.org}/leave`, t.viewer, { method: 'POST', key: randomUUID() });
    expect(await settledWithin(Promise.all([removing, leaving]), 400)).toBe(false);
    held.release();
    await held.done;
    expect((await removing).status).toBe(204);
    expect((await leaving).status).toBe(204);
  });

  it('accept racing the removal of the inviter: never a deadlock, the outcome is one of the two orders', async () => {
    for (let round = 0; round < 6; round += 1) {
      const t = await team();
      const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
      const [accepted, removed] = await Promise.allSettled([
        accept(t.company, tokenOf(created.id)),
        call(`${t.org}/members/${t.admin.userId}`, t.owner, { method: 'DELETE' }),
      ]);
      expect(removed.status === 'fulfilled' && removed.value.status).toBe(204);
      if (accepted.status === 'rejected') expect(accepted.reason).toMatchObject({ code: 'invalid_state' });
      const row = await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.findOne({ where: { id: created.id }, transaction }));
      expect(row?.invitedBy).toBeNull();
      expect(row?.acceptedAt !== null).toBe(accepted.status === 'fulfilled');
    }
  });

  it('a limited member may leave (org.leave, Q-39 16); the members list stays company-level (Q-57 open)', async () => {
    const t = await team();
    expect(errorOf(await call(`${t.org}/members`, t.limited))).toMatchObject({ code: 'env_scope_denied' });
    expect((await call(`${t.org}/leave`, t.limited, { method: 'POST', key: randomUUID() })).status).toBe(204);
    expect(await roleOf(t.company, t.limited.userId)).toBeNull();
  });
// ---- T-158 review round 1 ----

  it('a request that matched the old link before a resend cannot accept the resent row (hash checked again under the lock)', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    const old = tokenOf(created.id);
    const parsed = parseToken(old.token.expose(), 'invite');
    if (parsed === null) throw new Error('not an invite token');
    const found = await findInviteByHash(db, parsed.hash);
    expect(found?.inviteId).toBe(created.id);
    later();
    expect((await call(`${t.org}/invites/${created.id}/resend`, t.owner, { method: 'POST', key: randomUUID() })).status).toBe(200);
    const userId = uuidv7();
    await expect(
      db.tenant(t.company.orgId, { userId }, async (scope) => {
        await scope.models.User.create({ id: userId, email: created.email, locale: 'ru', timezone: 'Europe/Moscow', name: 'Late' }, { transaction: scope.transaction });
        return acceptInvite(scope, userId, created.id, parsed.hash, new Date(), record);
      }),
    ).rejects.toMatchObject({ code: 'token_invalid' });
    expect(await roleOf(t.company, userId)).toBeNull();
  });

  const rawAccept = async (token: string, headers: Record<string, string>, body: unknown = { name: 'X', password: PASSWORD }) => {
    const response = await fetch(`${signinBase}/api/v1/invites/${encodeURIComponent(token)}/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': randomUUID(), ...headers },
      body: JSON.stringify(body),
    });
    const parsedBody = (await response.json()) as { error?: { code: string } };
    return { status: response.status, code: parsedBody.error?.code, retryAfter: response.headers.get('retry-after') };
  };
  const junk = (): string => `dz_inv_${randomBytes(32).toString('base64url')}`;

  it('refused tries count per client address behind a trusted proxy: one client locked, another and the proxy itself not', async () => {
    const a = { 'x-forwarded-for': '203.0.113.7' };
    for (let i = 0; i < 5; i += 1) expect((await rawAccept(junk(), a)).code).toBe('token_invalid');
    const locked = await rawAccept(junk(), a);
    expect(locked).toMatchObject({ status: 429, code: 'rate_limited' });
    expect(Number(locked.retryAfter)).toBeGreaterThan(0);
    expect((await rawAccept(junk(), { 'x-forwarded-for': '203.0.113.8' })).code).toBe('token_invalid');
    signin.get<LoginThrottle>(ACCEPT_THROTTLE).succeed('invite-accept:127.0.0.1');
    expect((await rawAccept(junk(), {})).code).toBe('token_invalid');
  });

  it('a signed-in account of another address counts as a refused try', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    const stranger = await createPerson(db);
    const session = await sessionFor(stranger.userId, 'web');
    const headers = { 'x-forwarded-for': '198.51.100.9', cookie: session.cookie ?? '' };
    for (let i = 0; i < 5; i += 1) expect((await rawAccept(tokenOf(created.id).token.expose(), headers, {})).code).toBe('forbidden');
    expect(await rawAccept(tokenOf(created.id).token.expose(), headers, {})).toMatchObject({ status: 429, code: 'rate_limited' });
    expect(await roleOf(t.company, stranger.userId)).toBeNull();
  });

  it('invite mail limits: one letter per address per minute (create and resend), 429 with Retry-After; nothing kept', async () => {
    const t = await team();
    const address = email();
    const created = Invite.parse((await invite(t, t.admin, { email: address, role: 'viewer' })).body);
    const again = await call(`${t.org}/invites/${created.id}/resend`, t.admin, { method: 'POST', key: randomUUID() });
    expect(errorOf(again)).toMatchObject({ code: 'rate_limited' });
    expect(errorOf(await invite(t, t.owner, { email: address.toUpperCase(), role: 'viewer' }))).toMatchObject({ code: 'rate_limited' });
    // Inside the minute (the clock of the test also runs in real time; the exact boundary is in orgs.test.ts).
    later(45_000);
    expect(errorOf(await invite(t, t.owner, { email: address, role: 'viewer' }))).toMatchObject({ code: 'rate_limited' });
    later(15_000);
    expect((await call(`${t.org}/invites/${created.id}/resend`, t.admin, { method: 'POST', key: randomUUID() })).status).toBe(200);
    // The refused tries changed nothing: one invite, the resent one.
    const rows = await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.findAll({ where: { email: address }, transaction }));
    expect(rows.map((row) => row.id)).toEqual([created.id]);
  });

  it('invite mail limits (T-258): the cooldown is per company: company A neither blocks company B nor shows its invite in the 429', async () => {
    const a = await team();
    const b = await team();
    const address = email();
    expect((await invite(a, a.admin, { email: address, role: 'viewer' })).status).toBe(201);
    const second = await invite(b, b.admin, { email: address, role: 'viewer' });
    expect(second.status).toBe(201);
    // Company A still waits for itself; the refusal has no hint of company B.
    const refused = await invite(a, a.admin, { email: address, role: 'viewer' });
    expect(errorOf(refused)).toMatchObject({ code: 'rate_limited' });
    expect(JSON.stringify(refused.body)).toContain('just sent'); // the cooldown message, not the cap's
  });

  it('invite mail limits (T-258): a cap of distinct companies per address (TEST_LIMITS 3), 429 with Retry-After; another address is free', async () => {
    const address = email();
    for (let i = 0; i < TEST_LIMITS.dailyPerAddress; i += 1) {
      const t = await team();
      expect((await invite(t, t.admin, { email: address, role: 'viewer' })).status).toBe(201);
    }
    const last = await team();
    const refused = await invite(last, last.admin, { email: address, role: 'viewer' });
    expect(errorOf(refused)).toMatchObject({ code: 'rate_limited' });
    expect((await invite(last, last.admin, { email: email(), role: 'viewer' })).status).toBe(201);
  });

  it('invite mail limits (T-258): a create or resend that fails and rolls back burns neither the cooldown nor the address cap; repeats of one company count once', async () => {
    const t = await team();
    const address = email();
    failDelivery = true;
    try {
      expect((await invite(t, t.admin, { email: address, role: 'viewer' })).status).toBe(500);
    } finally {
      failDelivery = false;
    }
    const created = Invite.parse((await invite(t, t.admin, { email: address, role: 'viewer' })).body);
    later();
    failDelivery = true;
    try {
      expect((await call(`${t.org}/invites/${created.id}/resend`, t.admin, { method: 'POST', key: randomUUID() })).status).toBe(500);
    } finally {
      failDelivery = false;
    }
    expect((await call(`${t.org}/invites/${created.id}/resend`, t.admin, { method: 'POST', key: randomUUID() })).status).toBe(200);
    // The failed tries left the cap alone and one company counts once: `t` (two letters) plus two more companies fill the cap of 3.
    for (let i = 0; i < TEST_LIMITS.dailyPerAddress - 1; i += 1) {
      const other = await team();
      expect((await invite(other, other.admin, { email: address, role: 'viewer' })).status).toBe(201);
    }
    const over = await team();
    expect(errorOf(await invite(over, over.admin, { email: address, role: 'viewer' }))).toMatchObject({ code: 'rate_limited' });
  });

  it('invite mail limits: the company budget of the day (TEST_LIMITS 6): the 6th letter goes, the 7th and a resend are 429', async () => {
    const t = await team();
    const sent: string[] = [];
    for (let i = 0; i < TEST_LIMITS.dailyPerCompany - 1; i += 1) sent.push(Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body).id);
    later();
    const [first] = sent;
    if (first === undefined) throw new Error('no invite');
    expect((await call(`${t.org}/invites/${first}/resend`, t.admin, { method: 'POST', key: randomUUID() })).status).toBe(200);
    const over = await invite(t, t.admin, { email: email(), role: 'viewer' });
    expect(errorOf(over)).toMatchObject({ code: 'rate_limited' });
    later();
    expect(errorOf(await call(`${t.org}/invites/${first}/resend`, t.admin, { method: 'POST', key: randomUUID() }))).toMatchObject({ code: 'rate_limited' });
    const count = await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.count({ transaction }));
    expect(count).toBe(TEST_LIMITS.dailyPerCompany - 1);
    // Another company has its own budget.
    const other = await team();
    expect((await invite(other, other.admin, { email: email(), role: 'viewer' })).status).toBe(201);
  });

  // ---- T-250: GET /invites/{token}, the preview of web A5 ----

  /** Every token a preview test presented: none of them may reach a log line. */
  const presented: string[] = [];
  /** A preview on `at` (default: the app with the captured log); `fresh` forgets the refused tries of 127.0.0.1 first. */
  const previewCall = async (token: string, init: { at?: 'app' | 'signin'; headers?: Record<string, string>; fresh?: boolean } = {}) => {
    presented.push(token);
    const target = init.at === 'signin' ? { server: signin, url: signinBase } : { server: app, url: base };
    if (init.fresh !== false) target.server.get<LoginThrottle>(ACCEPT_THROTTLE).succeed('invite-accept:127.0.0.1');
    const response = await fetch(`${target.url}/api/v1/invites/${encodeURIComponent(token)}`, { headers: init.headers ?? {} });
    return { status: response.status, text: await response.text(), headers: response.headers };
  };
  const named = async (t: Awaited<ReturnType<typeof team>>, company: string, sender: string): Promise<void> => {
    await db.tenant(t.company.orgId, ({ models, transaction }) => models.Org.update({ name: company }, { where: { id: t.company.orgId }, transaction }));
    await db.user(t.admin.userId, ({ models, transaction }) => models.User.update({ name: sender }, { where: { id: t.admin.userId }, transaction }));
  };

  it('preview: company, address, role, names of the scope, sender, expiry; no ids, token or hash; not cached, nothing written, not single-use', async () => {
    const t = await team();
    await named(t, 'Компания Клуб', 'Аня Ковалёва');
    const address = email();
    const created = Invite.parse((await invite(t, t.admin, { email: address, role: 'engineer', env_scope: [t.staging], teams: ['Платформа', 'SRE'] })).body);
    const token = tokenOf(created.id).token.expose();
    const auditBefore = await db.tenant(t.company.orgId, ({ models, transaction }) => models.AuditLog.count({ transaction }));

    const answer = await previewCall(token);
    expect(answer.status).toBe(200);
    expect(answer.headers.get('cache-control')).toBe('no-store');
    const body: unknown = JSON.parse(answer.text);
    expect(InvitePreview.parse(body)).toEqual(body);
    // T-249: the teams as stored, in their order
    expect(body).toEqual({
      org_name: 'Компания Клуб',
      email: address,
      role: 'engineer',
      env_scope: ['staging'],
      inviter_name: 'Аня Ковалёва',
      teams: ['Платформа', 'SRE'],
      expires_at: created.expires_at,
    });
    for (const hidden of [created.id, t.company.orgId, t.admin.userId, t.admin.email, t.staging, 'dz_inv_', 'hash']) expect(answer.text).not.toContain(hidden);

    // A read: no audit entry, the invite unchanged; a second look answers the same; the link is still accepted afterwards.
    expect(await db.tenant(t.company.orgId, ({ models, transaction }) => models.AuditLog.count({ transaction }))).toBe(auditBefore);
    expect((await previewCall(token)).text).toBe(answer.text);
    expect(await accept(t.company, tokenOf(created.id))).toMatchObject({ role: 'engineer', envScope: [t.staging] });

    // Without a limit: every environment, null; a sender whose account has no name: null.
    await db.user(t.owner.userId, ({ models, transaction }) => models.User.update({ name: null }, { where: { id: t.owner.userId }, transaction }));
    const all = Invite.parse((await invite(t, t.owner, { email: email(), role: 'viewer' })).body);
    expect(JSON.parse((await previewCall(tokenOf(all.id).token.expose())).text)).toMatchObject({ env_scope: null, role: 'viewer', inviter_name: null, teams: [] });
  });

  it('preview: the scope shows the environments acceptance would keep, in their order; an archived one is not shown', async () => {
    const t = await team();
    const extra = await addEnv(t.company, 'extra');
    const gone = await addEnv(t.company, 'gone');
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer', env_scope: [extra, t.company.envId, gone, t.staging] })).body);
    const token = tokenOf(created.id).token.expose();
    expect(JSON.parse((await previewCall(token)).text)).toMatchObject({ env_scope: ['extra', 'Production', 'gone', 'staging'] });
    await db.tenant(t.company.orgId, async ({ models, transaction }) => {
      await models.Environment.update({ archivedAt: new Date() }, { where: { id: extra }, transaction });
      await models.Environment.destroy({ where: { id: gone }, transaction });
    });
    expect(JSON.parse((await previewCall(token)).text)).toMatchObject({ env_scope: ['Production', 'staging'] });
  });

  it('preview: unknown, malformed, expired, used, revoked, replaced and resent-old links answer byte for byte alike, as accept does', async () => {
    const reference = await previewCall(junk());
    expect(reference.status).toBe(401);
    expect(JSON.parse(reference.text)).toEqual(errorStatus.body);
    expect(reference.status).toBe(errorStatus.status);

    const t = await team();
    const expired = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.update({ expiresAt: new Date(clock().getTime() - 1000) }, { where: { id: expired.id }, transaction }));
    const used = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    await accept(t.company, tokenOf(used.id));
    const revoked = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    expect((await call(`${t.org}/invites/${revoked.id}`, t.admin, { method: 'DELETE' })).status).toBe(204);
    // A second company for the rest: TEST_LIMITS allows 6 letters a company a day.
    const u = await team();
    const address = email();
    const replaced = Invite.parse((await invite(u, u.admin, { email: address, role: 'viewer' })).body);
    const resent = Invite.parse((await invite(u, u.admin, { email: email(), role: 'viewer' })).body);
    const oldLink = tokenOf(resent.id).token.expose();
    later();
    expect((await invite(u, u.admin, { email: address, role: 'viewer' })).status).toBe(201);
    expect((await call(`${u.org}/invites/${resent.id}/resend`, u.admin, { method: 'POST', key: randomUUID() })).status).toBe(200);

    const unusable = ['nope', `dz_inv_${'A'.repeat(500)}`, tokenOf(expired.id).token.expose(), tokenOf(used.id).token.expose(), tokenOf(revoked.id).token.expose(), tokenOf(replaced.id).token.expose(), oldLink];
    for (const token of unusable) {
      const answer = await previewCall(token);
      expect({ status: answer.status, text: answer.text }).toEqual({ status: reference.status, text: reference.text });
      expect(answer.headers.get('cache-control')).toBe('no-store');
    }
    // The new link of the resent invite works.
    const fresh = letters.filter((l) => l.inviteId === resent.id).at(-1);
    expect(fresh?.token.expose()).not.toBe(oldLink);
    expect((await previewCall(fresh?.token.expose() ?? '')).status).toBe(200);
  });

  it('preview: an invite the acceptance would refuse for its sender (Q-51) or its environments (Q-62 2) answers like the acceptance', async () => {
    const t = await team();
    const demoted = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    const onlyStaging = Invite.parse((await invite(t, t.owner, { email: email(), role: 'viewer', env_scope: [t.staging] })).body);
    expect((await call(`${t.org}/members/${t.admin.userId}`, t.owner, { method: 'PATCH', body: { role: 'viewer' } })).status).toBe(200);
    await db.tenant(t.company.orgId, ({ models, transaction }) => models.Environment.destroy({ where: { id: t.staging }, transaction }));
    for (const id of [demoted.id, onlyStaging.id]) {
      const answer = await previewCall(tokenOf(id).token.expose());
      expect(answer.status).toBe(409);
      expect(JSON.parse(answer.text)).toMatchObject({ error: { code: 'invalid_state' } });
      await expect(accept(t.company, tokenOf(id))).rejects.toMatchObject({ code: 'invalid_state' });
    }
  });

  it('preview: each link shows its own company only; a company never sees through another one', async () => {
    const a = await team();
    const b = await team();
    await named(a, 'Company A', 'Sender A');
    await named(b, 'Company B', 'Sender B');
    const inA = Invite.parse((await invite(a, a.admin, { email: email(), role: 'viewer', env_scope: [a.staging] })).body);
    const inB = Invite.parse((await invite(b, b.admin, { email: email(), role: 'engineer' })).body);
    const shownA = await previewCall(tokenOf(inA.id).token.expose());
    const shownB = await previewCall(tokenOf(inB.id).token.expose());
    expect(JSON.parse(shownA.text)).toMatchObject({ org_name: 'Company A', inviter_name: 'Sender A', email: inA.email, env_scope: ['staging'] });
    expect(JSON.parse(shownB.text)).toMatchObject({ org_name: 'Company B', inviter_name: 'Sender B', email: inB.email, env_scope: null });
    for (const leak of ['Company B', 'Sender B', inB.email, b.company.orgId]) expect(shownA.text).not.toContain(leak);
    for (const leak of ['Company A', 'Sender A', inA.email, a.company.orgId]) expect(shownB.text).not.toContain(leak);
  });

  it('preview and accept share one budget of refused tries per client address: 429 with Retry-After on both, other clients not', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    const good = tokenOf(created.id).token.expose();
    const client = { 'x-forwarded-for': '203.0.113.50' };
    for (let i = 0; i < 3; i += 1) expect((await previewCall(junk(), { at: 'signin', headers: client, fresh: false })).status).toBe(401);
    for (let i = 0; i < 2; i += 1) expect((await rawAccept(junk(), client)).code).toBe('token_invalid');
    const locked = await previewCall(good, { at: 'signin', headers: client, fresh: false });
    expect(locked.status).toBe(429);
    expect(JSON.parse(locked.text)).toMatchObject({ error: { code: 'rate_limited' } });
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(locked.headers.get('cache-control')).toBe('no-store');
    expect(await rawAccept(junk(), client)).toMatchObject({ status: 429, code: 'rate_limited' });
    // Another client is not locked, and the good link still answers it.
    expect((await previewCall(good, { at: 'signin', headers: { 'x-forwarded-for': '203.0.113.51' }, fresh: false })).status).toBe(200);
  });

  it('a successful preview does not forget the refused tries (one good link cannot reset the count between guesses)', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    const good = tokenOf(created.id).token.expose();
    const client = { 'x-forwarded-for': '203.0.113.60' };
    for (let i = 0; i < 4; i += 1) expect((await previewCall(junk(), { at: 'signin', headers: client, fresh: false })).status).toBe(401);
    expect((await previewCall(good, { at: 'signin', headers: client, fresh: false })).status).toBe(200);
    expect((await previewCall(junk(), { at: 'signin', headers: client, fresh: false })).status).toBe(401);
    expect((await previewCall(good, { at: 'signin', headers: client, fresh: false })).status).toBe(429);
  });

  it('cross-site previews are refused before the counter: five junk images of another site lock nobody out', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    const good = tokenOf(created.id).token.expose();
    const client = { 'x-forwarded-for': '203.0.113.70' };
    for (const site of [{ 'sec-fetch-site': 'cross-site' }, { origin: 'https://evil.example' }]) {
      for (let i = 0; i < 5; i += 1) {
        const refused = await previewCall(junk(), { at: 'signin', headers: { ...client, ...site }, fresh: false });
        expect(refused.status).toBe(403);
        expect(JSON.parse(refused.text)).toMatchObject({ error: { code: 'forbidden' } });
      }
    }
    // A good link from another site is refused the same way: the refusal says nothing about the token.
    expect((await previewCall(good, { at: 'signin', headers: { ...client, 'sec-fetch-site': 'cross-site' }, fresh: false })).status).toBe(403);
    expect((await previewCall(good, { at: 'signin', headers: { ...client, 'sec-fetch-site': 'same-origin' }, fresh: false })).status).toBe(200);
  });

  it('cross-site acceptances are refused before the counter as well: the address can still preview and accept', async () => {
    const t = await team();
    const created = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    const good = tokenOf(created.id).token.expose();
    const client = { 'x-forwarded-for': '203.0.113.71' };
    for (let i = 0; i < 5; i += 1) expect(await rawAccept(junk(), { ...client, 'sec-fetch-site': 'cross-site' })).toMatchObject({ status: 403, code: 'forbidden' });
    for (let i = 0; i < 5; i += 1) expect(await rawAccept(junk(), { ...client, 'sec-fetch-site': 'same-site' })).toMatchObject({ status: 403, code: 'forbidden' });
    expect((await previewCall(good, { at: 'signin', headers: client, fresh: false })).status).toBe(200);
    expect((await rawAccept(good, client, { name: 'Новый', password: PASSWORD })).status).toBe(200);
  });

  it('no presented token and no invited address of a preview reaches the log', async () => {
    const t = await team();
    const address = email();
    const created = Invite.parse((await invite(t, t.admin, { email: address, role: 'viewer' })).body);
    expect((await previewCall(tokenOf(created.id).token.expose())).status).toBe(200);
    expect(presented.length).toBeGreaterThan(10);
    const logged = logs.join('\n');
    for (const token of presented) expect(logged).not.toContain(token);
    expect(logged).not.toContain(address);
    expect(logged).not.toContain('dz_inv_');
  });
});

describe('company-required second factor (T-382)', () => {
  /** The person's TOTP switched on, as /me/mfa/enable leaves it (a sealed secret and the time). */
  async function withSecondFactor(person: Person): Promise<void> {
    const totp = enrolTotp(parseKeyring(KEY), { userId: person.userId, issuer: TOTP.issuer, accountName: person.email, digits: TOTP.digits, periodSeconds: TOTP.periodSeconds });
    await db.user(person.userId, ({ models, transaction }) => models.UserCredential.create({ userId: person.userId, totpSecretEnc: totp.envelope, totpEnabledAt: new Date() }, { transaction }));
  }

  const settingsOf = (company: Company) =>
    db.tenant(company.orgId, ({ models, transaction }) => models.OrgSettings.findAll({ attributes: ['orgId', 'mfaRequired'], transaction }));

  /** The second factor as the session authenticator reads it: in the person's account scope (sessions.ts). */
  const secondFactor = (person: Person) => db.user(person.userId, (scope) => hasSecondFactor(scope, person.userId));
  /** The check as the pipeline runs it: the second factor read first (one scope at a time), then the tenant scope without a person. */
  const checked = async (company: Company, member: Person, role: string) => {
    const has = await secondFactor(member);
    return db.tenant(company.orgId, async (scope) => ((await companySecondFactorMissing(scope, { role }, SHIPPED_COMPANY_MFA, has)) ? 'refused' : 'passes'));
  };

  it('every member reads it; a company without a settings row is not required', async () => {
    const t = await team();
    expect(await settingsOf(t.company)).toEqual([]);
    expect(Org.parse((await call(t.org, t.viewer)).body).mfa_required).toBe(false);
  });

  it('the owner with a second factor switches it on and off: answered, stored (the missing row is made), audited with before and after', async () => {
    const t = await team();
    await withSecondFactor(t.owner);
    const on = await call(t.org, t.owner, { method: 'PATCH', body: { mfa_required: true } });
    expect(on.status).toBe(200);
    expect(Org.parse(on.body).mfa_required).toBe(true);
    expect((await settingsOf(t.company)).map((row) => row.mfaRequired)).toEqual([true]);
    // The pipeline now refuses the engineer without TOTP (app/company-mfa.*); the owner reads it.
    expect(errorOf(await call(t.org, t.engineer)).code).toBe('mfa_required');
    expect(Org.parse((await call(t.org, t.owner)).body).mfa_required).toBe(true);
    const off = await call(t.org, t.owner, { method: 'PATCH', body: { mfa_required: false } });
    expect(Org.parse(off.body).mfa_required).toBe(false);
    const entries = await audit(t.company, 'orgs.update');
    expect(entries.map((entry) => entry.diff)).toEqual([
      { before: { mfaRequired: false }, after: { mfaRequired: true } },
      { before: { mfaRequired: true }, after: { mfaRequired: false } },
    ]);
    expect(entries.every((entry) => entry.actorId === t.owner.userId && entry.objectType === 'org')).toBe(true);
  });

  it('only the owner: an admin is refused on body.mfa_required, also with the stored value and beside other fields; nothing changes', async () => {
    const t = await team();
    await withSecondFactor(t.admin);
    for (const body of [{ mfa_required: true }, { mfa_required: false }, { name: 'Renamed', mfa_required: true }]) {
      expect(errorOf(await call(t.org, t.admin, { method: 'PATCH', body }))).toEqual({ code: 'forbidden', field: 'body.mfa_required' });
    }
    expect(errorOf(await call(t.org, t.engineer, { method: 'PATCH', body: { mfa_required: true } })).code).toBe('forbidden');
    expect(errorOf(await call(t.org, t.limited, { method: 'PATCH', body: { mfa_required: true } })).code).toBe('env_scope_denied');
    expect(Org.parse((await call(t.org, t.owner)).body)).toMatchObject({ name: 'IT', mfa_required: false });
    expect(await settingsOf(t.company)).toEqual([]);
    expect(await audit(t.company, 'orgs.update')).toEqual([]);
    // The admin keeps every other field.
    expect((await call(t.org, t.admin, { method: 'PATCH', body: { name: 'Renamed' } })).status).toBe(200);
  });

  it('own_second_factor: an owner without one cannot switch it on (409 on body.mfa_required, nothing written); off passes', async () => {
    const t = await team();
    expect(errorOf(await call(t.org, t.owner, { method: 'PATCH', body: { mfa_required: true, name: 'Renamed' } }))).toEqual({ code: 'invalid_state', field: 'body.mfa_required' });
    expect(Org.parse((await call(t.org, t.owner)).body)).toMatchObject({ name: 'IT', mfa_required: false });
    expect(await settingsOf(t.company)).toEqual([]);
    expect((await call(t.org, t.owner, { method: 'PATCH', body: { mfa_required: false } })).status).toBe(200);
    // Switched on by another owner who has one: the owner without one is now refused the company altogether (shipped policy: owners
    // included), switching it off too, until the other owner switches it off.
    const second = await createPerson(db);
    await makeOwner(t.company, second);
    await withSecondFactor(second);
    expect((await call(t.org, second, { method: 'PATCH', body: { mfa_required: true } })).status).toBe(200);
    expect(errorOf(await call(t.org, t.owner, { method: 'PATCH', body: { mfa_required: false } })).code).toBe('mfa_required');
    expect(Org.parse((await call(t.org, second, { method: 'PATCH', body: { mfa_required: false } })).body).mfa_required).toBe(false);
    expect((await call(t.org, t.owner)).status).toBe(200);
  });

  it('two owners switching it on at once in companies without a settings row: both answered, one row (serialised on the company row)', async () => {
    for (let round = 0; round < 5; round += 1) {
      const t = await team();
      const second = await createPerson(db);
      await makeOwner(t.company, second);
      await withSecondFactor(t.owner);
      await withSecondFactor(second);
      const answers = await Promise.all([t.owner, second].map((owner) => call(t.org, owner, { method: 'PATCH', body: { mfa_required: true } })));
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      expect((await settingsOf(t.company)).map((row) => row.mfaRequired)).toEqual([true]);
    }
  });

  it('the check of a request on the real policies: without TOTP refused (owners too), with it passes; the tenant scope sees no credentials, the account scope only the own row', async () => {
    const t = await team();
    await withSecondFactor(t.engineer);
    await withSecondFactor(t.owner);
    // Not required yet: everyone passes.
    expect(await checked(t.company, t.viewer, 'viewer')).toBe('passes');
    expect((await call(t.org, t.owner, { method: 'PATCH', body: { mfa_required: true } })).status).toBe(200);
    expect(await checked(t.company, t.viewer, 'viewer')).toBe('refused');
    expect(await checked(t.company, t.engineer, 'engineer')).toBe('passes');
    expect(await checked(t.company, t.owner, 'owner')).toBe('passes');
    const bareOwner = await createPerson(db);
    await makeOwner(t.company, bareOwner);
    expect(await checked(t.company, bareOwner, 'owner')).toBe('refused');
    // Why the credentials are read in an account scope: the tenant scope of the company (no app.user_id) sees none, not even of members.
    const fromTenant = await db.tenant(t.company.orgId, ({ models, transaction }) => models.UserCredential.findAll({ attributes: ['userId'], transaction }));
    expect(fromTenant).toEqual([]);
    // The account scope of a person sees their own row only.
    const seen = await db.user(t.viewer.userId, ({ models, transaction }) => models.UserCredential.findAll({ attributes: ['userId'], transaction }));
    expect(seen.every((row) => row.userId === t.viewer.userId)).toBe(true);
    expect(await secondFactor(t.engineer)).toBe(true);
    expect(await secondFactor(t.viewer)).toBe(false);
  });
});
