// The orgs module against the real database of the slot (vitest.integration.config.ts here): roles from core, env_scope, owners counted in
// the writing transaction, invites checked against the sender's rights of the moment, conditional accepted_at, audit of every change.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { ErrorResponse } from '@dozor/contracts/common';
import { Invite, Member, Org } from '@dozor/contracts/orgs';
import { parseKeyring } from '@dozor/crypto/keyring';
import { parseToken } from '@dozor/crypto/tokens';
import { uuidv7 } from '@dozor/database/client';
import { findInviteByHash } from '@dozor/database/models/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditRecorder } from '../../app/audit.ts';
import type { AuthRequest, Authenticator, Principal } from '../../app/auth.ts';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { acceptInvite } from './accept.ts';
import { ACCESS_CHANGES, NoAccessChanges } from './access-changes.ts';
import { INVITE_DELIVERY, type InviteLetter } from './invite-delivery.ts';
import { ORGS_CONTROLLERS, ORGS_PROVIDERS } from './module.ts';

/** The stub of T-030: `x-test-user` is the signed-in person. */
@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

const letters: InviteLetter[] = [];
const capture = { deliver: (_scope: unknown, letter: InviteLetter): Promise<void> => (letters.push(letter), Promise.resolve()) };

@Module({
  controllers: ORGS_CONTROLLERS,
  providers: [HeaderAuthenticator, { provide: INVITE_DELIVERY, useValue: capture }, { provide: ACCESS_CHANGES, useClass: NoAccessChanges }],
  exports: [HeaderAuthenticator],
})
class CapturingOrgs {}

/** The module as shipped (no mail delivery) with the stub authenticator. */
@Module({ controllers: ORGS_CONTROLLERS, providers: [HeaderAuthenticator, ...ORGS_PROVIDERS], exports: [HeaderAuthenticator] })
class ShippedOrgs {}

let db: ApiDatabase;
let app: INestApplication;
let shipped: INestApplication;
let base = '';
let shippedBase = '';

async function start(module: typeof CapturingOrgs): Promise<{ app: INestApplication; base: string }> {
  const started = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [{ name: 'orgs', module, authenticators: [HeaderAuthenticator] }],
    limits: { address: { limit: 100_000, windowMs: 60_000 }, caller: { limit: 100_000, windowMs: 60_000 } },
  });
  await started.listen(0, '127.0.0.1');
  return { app: started, base: (await started.getUrl()).replace('[::1]', '127.0.0.1') };
}

beforeAll(async () => {
  db = appDatabase();
  ({ app, base } = await start(CapturingOrgs));
  ({ app: shipped, base: shippedBase } = await start(ShippedOrgs));
});
afterAll(async () => {
  await app.close();
  await shipped.close();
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
  const body = { name: 'Падел Клуб', region: 'eu', timezone: 'Europe/Moscow', environments: [{ name: 'Production', key: 'production' }, { name: 'Staging', key: 'staging' }] };

  it('creates the company, its environments and the creator as owner, all audited', async () => {
    const person = await createPerson(db);
    const answer = await call('/orgs', person, { method: 'POST', body, key: randomUUID() });
    expect(answer.status).toBe(201);
    const org = Org.parse(answer.body);
    expect(org).toMatchObject({ name: body.name, region: 'eu', timezone: 'Europe/Moscow', ai_enabled: true });
    expect(org.slug).toMatch(/^padel-klub(-\d+)?$/);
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
    expect(second.slug.startsWith('padel-klub')).toBe(true);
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

  it('a member limited to some environments cannot leave yet (no viewer action that is not company-wide; see README)', async () => {
    const t = await team();
    expect(errorOf(await call(`${t.org}/leave`, t.limited, { method: 'POST', key: randomUUID() }))).toMatchObject({ code: 'env_scope_denied' });
  });
});

describe('invites', () => {
  async function invite(t: Awaited<ReturnType<typeof team>>, by: Person, body: Record<string, unknown>): Promise<Answer> {
    return call(`${t.org}/invites`, by, { method: 'POST', body, key: randomUUID() });
  }
  const tokenOf = (inviteId: string): InviteLetter => {
    const letter = letters.find((l) => l.inviteId === inviteId);
    if (letter === undefined) throw new Error('no letter');
    return letter;
  };
  const record = (scope: Parameters<AuditRecorder['recordIn']>[0], entry: Parameters<AuditRecorder['recordIn']>[1]) =>
    new AuditRecorder('invites.accept', { type: 'system', id: null, source: 'api' }, null).recordIn(scope, entry);

  /** The account of the invited address, then the company part of the acceptance in one tenant scope with its user id. */
  async function accept(company: Company, letter: InviteLetter, email = letter.email, existing?: string): Promise<unknown> {
    const parsed = parseToken(letter.token.expose(), 'invite');
    if (parsed === null) throw new Error('not an invite token');
    const found = await findInviteByHash(db, parsed.hash);
    if (found === null) throw new Error('no invite');
    expect(found.orgId).toBe(company.orgId);
    const userId = existing ?? uuidv7();
    return db.tenant(company.orgId, { userId }, async (scope) => {
      if (existing === undefined) await scope.models.User.create({ id: userId, email, locale: 'ru', timezone: 'Europe/Moscow', name: 'New' }, { transaction: scope.transaction });
      return acceptInvite(scope, userId, found.inviteId, new Date(), record);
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
    const second = Invite.parse((await invite(t, t.owner, { email: address, role: 'engineer' })).body);
    await expect(accept(t.company, tokenOf(first.id))).rejects.toMatchObject({ code: 'token_expired' });
    expect(await accept(t.company, tokenOf(second.id))).toMatchObject({ role: 'engineer', envScope: null });
  });

  it('two invites to the same new address at once: one pending invite stays', async () => {
    const t = await team();
    const address = email();
    const answers = await Promise.all([invite(t, t.admin, { email: address, role: 'viewer' }), invite(t, t.owner, { email: address, role: 'engineer' })]);
    expect(answers.map((a) => a.status)).toEqual([201, 201]);
    const pending = await db.tenant(t.company.orgId, async ({ models, transaction }) =>
      (await models.Invite.findAll({ where: { email: address, acceptedAt: null }, transaction })).filter((row) => row.expiresAt.getTime() > Date.now()),
    );
    expect(pending).toHaveLength(1);
  });

  it('without a mail delivery the invite is refused and nothing is kept', async () => {
    const t = await team();
    const address = email();
    const answer = await call(`${t.org}/invites`, t.admin, { method: 'POST', body: { email: address, role: 'viewer' }, key: randomUUID(), at: shippedBase });
    expect(errorOf(answer)).toMatchObject({ code: 'unavailable' });
    const kept = await db.tenant(t.company.orgId, ({ models, transaction }) => models.Invite.count({ where: { email: address }, transaction }));
    expect(kept).toBe(0);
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
    await expect(accept(t.company, tokenOf(expired.id))).rejects.toMatchObject({ code: 'token_expired' });
    const wrong = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer' })).body);
    await expect(accept(t.company, tokenOf(wrong.id), email())).rejects.toMatchObject({ code: 'token_invalid' });

    const extra = await addEnv(t.company, 'extra');
    const narrowed = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer', env_scope: [t.staging, extra] })).body);
    const gone = Invite.parse((await invite(t, t.admin, { email: email(), role: 'viewer', env_scope: [extra] })).body);
    await db.tenant(t.company.orgId, ({ models, transaction }) => models.Environment.destroy({ where: { id: extra }, transaction }));
    expect(await accept(t.company, tokenOf(narrowed.id))).toMatchObject({ envScope: [t.staging] });
    await expect(accept(t.company, tokenOf(gone.id))).rejects.toMatchObject({ code: 'invalid_state' });
  });
});
