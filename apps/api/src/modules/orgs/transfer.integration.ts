// POST /orgs/{org}/transfer-ownership (T-383) against the real database of the slot: the owner hands the company to an admin in one
// transaction, both rows audited; exactly one owner before, after and under concurrent transfers, role changes and removals.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type INestApplication, Module, type Type } from '@nestjs/common';
import { ErrorResponse } from '@dozor/contracts/common';
import { TransferOwnershipResponse } from '@dozor/contracts/orgs';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthRequest, Authenticator, Principal } from '../../app/auth.ts';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import { type ApiDatabase, DATABASE } from '../../app/tokens.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { hasSecondFactor } from '../auth/company-mfa.ts';
import { defineAuthCore } from '../auth/core.ts';
import { SETTINGS } from '../auth/integration-support.ts';
import { defineOrgsModule } from './module.ts';

/** The stub of T-030: `x-test-user` is the signed-in person (second factor read as the session authenticator does, T-382). */
@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  constructor(@Inject(DATABASE) private readonly database: ApiDatabase) {}
  async authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    if (typeof user !== 'string') return null;
    const secondFactor = await this.database.user(user, (scope) => hasSecondFactor(scope, user));
    return { kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web', secondFactor };
  }
}

function withHeaderAuth(orgs: Type<unknown>): Type<unknown> {
  class HeaderOrgs {}
  Module({ imports: [orgs], providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })(HeaderOrgs);
  return HeaderOrgs;
}

const testCore = defineAuthCore({ settings: SETTINGS, mailer: { send: () => undefined } });
const Orgs = withHeaderAuth(defineOrgsModule(testCore, { delivery: { deliver: () => Promise.resolve() }, previewEmail: 'full', mfaSwitch: 'own_second_factor' }));

let db: ApiDatabase;
let app: INestApplication;
let base = '';

beforeAll(async () => {
  db = appDatabase();
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [{ name: 'orgs', module: Orgs, authenticators: [HeaderAuthenticator] }],
    limits: { address: { limit: 100_000, windowMs: 60_000 }, caller: { limit: 100_000, windowMs: 60_000 } },
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});
afterAll(async () => {
  await app.close();
  await db.close();
});

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function call(path: string, user: Person, init: { method?: string; body?: unknown; key?: string } = {}): Promise<Answer> {
  const headers: Record<string, string> = { 'x-test-user': user.userId };
  if (init.key !== undefined) headers['idempotency-key'] = init.key;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method: init.method ?? 'GET', headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

const errorOf = (answer: Answer): { code: string; field?: string | undefined } => {
  const { code, field } = ErrorResponse.parse(answer.body).error;
  return { code, field };
};

const roleOf = (company: Company, userId: string): Promise<string | null> =>
  db.tenant(company.orgId, async ({ models, transaction }) => (await models.Membership.findOne({ where: { userId }, transaction }))?.role ?? null);

const ownerIds = (company: Company): Promise<string[]> =>
  db.tenant(company.orgId, async ({ models, transaction }) => (await models.Membership.findAll({ where: { role: 'owner' }, transaction })).map((m) => m.userId));

const audit = (company: Company, action: string) =>
  db.tenant(company.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { action }, order: [['at', 'ASC'], ['id', 'ASC']], transaction }));

/** owner, two admins, an engineer, a viewer, an admin limited to production. */
async function team() {
  const owner = await createPerson(db);
  const company = await createCompany(db, owner);
  const [admin, admin2, engineer, viewer, limited] = await Promise.all([1, 2, 3, 4, 5].map(() => createPerson(db)));
  if (admin === undefined || admin2 === undefined || engineer === undefined || viewer === undefined || limited === undefined) throw new Error('people');
  await addMember(db, company, admin, 'admin');
  await addMember(db, company, admin2, 'admin');
  await addMember(db, company, engineer, 'engineer');
  await addMember(db, company, viewer, 'viewer');
  await addMember(db, company, limited, 'admin', [company.envId]);
  return { company, owner, admin, admin2, engineer, viewer, limited, path: `/orgs/${company.slug}/transfer-ownership` };
}

const transfer = (path: string, by: Person, to: string, key = randomUUID()): Promise<Answer> => call(path, by, { method: 'POST', body: { user_id: to }, key });

describe('POST /orgs/{org}/transfer-ownership', () => {
  it('the owner hands the company to an admin: roles swapped in one answer, both rows audited, exactly one owner', async () => {
    const t = await team();
    const answer = await transfer(t.path, t.owner, t.admin.userId);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const body = TransferOwnershipResponse.parse(answer.body);
    expect(body.previous_owner).toMatchObject({ user_id: t.owner.userId, role: 'admin', env_scope: null });
    expect(body.owner).toMatchObject({ user_id: t.admin.userId, role: 'owner', env_scope: null, email: t.admin.email });
    expect(await ownerIds(t.company)).toEqual([t.admin.userId]);
    expect(await roleOf(t.company, t.owner.userId)).toBe('admin');
    const entries = await audit(t.company, 'orgs.transferOwnership');
    expect(entries.map((e) => [e.objectType, e.objectId, e.actorId, e.source])).toEqual([
      ['member', t.owner.userId, t.owner.userId, 'web'],
      ['member', t.admin.userId, t.owner.userId, 'web'],
    ]);
    expect(entries[0]?.diff).toMatchObject({ before: { role: 'owner' }, after: { role: 'admin' } });
    expect(entries[1]?.diff).toMatchObject({ before: { role: 'admin' }, after: { role: 'owner' } });
    // The former owner is an admin now and may not transfer; the new owner may, back to them.
    expect(errorOf(await transfer(t.path, t.owner, t.admin2.userId))).toMatchObject({ code: 'forbidden' });
    expect((await transfer(t.path, t.admin, t.owner.userId)).status).toBe(200);
    expect(await ownerIds(t.company)).toEqual([t.owner.userId]);
  });

  it('refusals: not the owner, self, not an admin, limited, not a member, another company; nothing changes and nothing is audited', async () => {
    const t = await team();
    const other = await team();
    const refused = { code: 'invalid_state', field: 'body.user_id' };
    expect(errorOf(await transfer(t.path, t.admin, t.admin2.userId))).toMatchObject({ code: 'forbidden' });
    expect(errorOf(await transfer(t.path, t.engineer, t.admin.userId))).toMatchObject({ code: 'forbidden' });
    // A limited admin is below the owner role of the route before its scope is looked at.
    expect(errorOf(await transfer(t.path, t.limited, t.admin.userId))).toMatchObject({ code: 'forbidden' });
    expect(errorOf(await transfer(t.path, t.owner, t.owner.userId))).toEqual(refused);
    expect(errorOf(await transfer(t.path, t.owner, t.owner.userId.toUpperCase()))).toEqual(refused);
    expect(errorOf(await transfer(t.path, t.owner, t.engineer.userId))).toEqual(refused);
    expect(errorOf(await transfer(t.path, t.owner, t.viewer.userId))).toEqual(refused);
    expect(errorOf(await transfer(t.path, t.owner, t.limited.userId))).toEqual(refused);
    expect(errorOf(await transfer(t.path, t.owner, uuidv7()))).toEqual({ code: 'not_found', field: 'body.user_id' });
    expect(errorOf(await transfer(t.path, t.owner, other.admin.userId))).toEqual({ code: 'not_found', field: 'body.user_id' });
    expect(errorOf(await transfer(t.path, t.owner, 'not-a-uuid'))).toMatchObject({ code: 'validation_failed' });
    expect(errorOf(await call(t.path, t.owner, { method: 'POST', body: { user_id: t.admin.userId, role: 'owner' }, key: randomUUID() }))).toMatchObject({ code: 'validation_failed' });
    expect(await ownerIds(t.company)).toEqual([t.owner.userId]);
    expect(await ownerIds(other.company)).toEqual([other.owner.userId]);
    expect(await audit(t.company, 'orgs.transferOwnership')).toEqual([]);
  });

  it('an id in capitals is the same member', async () => {
    const t = await team();
    expect((await transfer(t.path, t.owner, t.admin.userId.toUpperCase())).status).toBe(200);
    expect(await ownerIds(t.company)).toEqual([t.admin.userId]);
  });

  it('a repeat after the transfer (same Idempotency-Key) is refused: the rights are checked before a stored answer; nothing changes', async () => {
    const t = await team();
    const key = randomUUID();
    const first = await transfer(t.path, t.owner, t.admin.userId, key);
    const again = await transfer(t.path, t.owner, t.admin.userId, key);
    expect(first.status).toBe(200);
    // The former owner is an admin now: the pipeline refuses the route before it would replay (the web reloads to learn the outcome).
    expect(errorOf(again)).toMatchObject({ code: 'forbidden' });
    expect(await ownerIds(t.company)).toEqual([t.admin.userId]);
    expect(await audit(t.company, 'orgs.transferOwnership')).toHaveLength(2);
  });

  it('the decision reads the target after its lock: a demotion committed while the transfer waited is seen and refused', async () => {
    const t = await team();
    let release: () => void = () => undefined;
    let locked: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => (locked = resolve));
    const held = db.tenant(t.company.orgId, async ({ models, transaction }) => {
      await models.Membership.findOne({ where: { userId: t.admin.userId }, lock: transaction.LOCK.NO_KEY_UPDATE, transaction });
      locked();
      await new Promise<void>((resolve) => (release = resolve));
      await models.Membership.update({ role: 'engineer' }, { where: { userId: t.admin.userId }, transaction });
    });
    await ready;
    const pending = transfer(t.path, t.owner, t.admin.userId);
    const waited = await Promise.race([pending.then(() => 'answered' as const), new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 500))]);
    release();
    await held;
    expect(waited).toBe('waiting');
    expect(errorOf(await pending)).toEqual({ code: 'invalid_state', field: 'body.user_id' });
    expect(await ownerIds(t.company)).toEqual([t.owner.userId]);
  });

  it('race: two transfers of one owner to two admins at once: never two owners, exactly one wins', async () => {
    for (let round = 0; round < 4; round += 1) {
      const t = await team();
      const answers = await Promise.all([transfer(t.path, t.owner, t.admin.userId), transfer(t.path, t.owner, t.admin2.userId)]);
      const statuses = answers.map((a) => a.status);
      expect(statuses.filter((s) => s === 200), JSON.stringify(answers)).toHaveLength(1);
      // The loser: a deadlock ended by Postgres (409 conflict), or it waited and found the owner an admin (403).
      for (const answer of answers.filter((a) => a.status !== 200)) expect(['conflict', 'forbidden']).toContain(errorOf(answer).code);
      const owners = await ownerIds(t.company);
      expect(owners).toHaveLength(1);
      expect([t.admin.userId, t.admin2.userId]).toContain(owners[0]);
      expect(await roleOf(t.company, t.owner.userId)).toBe('admin');
      expect(await audit(t.company, 'orgs.transferOwnership')).toHaveLength(2);
    }
  });

  it('race: a transfer and a demotion of its target by another admin at once: one order or the other, one owner', async () => {
    for (let round = 0; round < 4; round += 1) {
      const t = await team();
      const [moved, demoted] = await Promise.all([
        transfer(t.path, t.owner, t.admin.userId),
        call(`/orgs/${t.company.slug}/members/${t.admin.userId}`, t.admin2, { method: 'PATCH', body: { role: 'engineer' } }),
      ]);
      const owners = await ownerIds(t.company);
      expect(owners).toHaveLength(1);
      if (moved.status === 200) {
        // The transfer first: the admin is the owner, whom another admin may not change.
        expect(owners).toEqual([t.admin.userId]);
        expect(errorOf(demoted).code).toBe('forbidden');
      } else {
        // The demotion first: the target is an engineer, the transfer is refused.
        expect(demoted.status).toBe(200);
        expect(errorOf(moved)).toEqual({ code: 'invalid_state', field: 'body.user_id' });
        expect(owners).toEqual([t.owner.userId]);
      }
    }
  });

  it('race: a transfer and the removal of its target by another admin at once: one order or the other, one owner', async () => {
    for (let round = 0; round < 4; round += 1) {
      const t = await team();
      const [moved, removed] = await Promise.all([
        transfer(t.path, t.owner, t.admin.userId),
        call(`/orgs/${t.company.slug}/members/${t.admin.userId}`, t.admin2, { method: 'DELETE' }),
      ]);
      const owners = await ownerIds(t.company);
      expect(owners).toHaveLength(1);
      if (moved.status === 200) {
        expect(owners).toEqual([t.admin.userId]);
        expect(errorOf(removed).code).toBe('forbidden');
      } else {
        expect(removed.status).toBe(204);
        expect(errorOf(moved)).toEqual({ code: 'not_found', field: 'body.user_id' });
        expect(owners).toEqual([t.owner.userId]);
      }
    }
  });

  it('race: a transfer and the target leaving at once: one order or the other, one owner', async () => {
    for (let round = 0; round < 4; round += 1) {
      const t = await team();
      const [moved, left] = await Promise.all([
        transfer(t.path, t.owner, t.admin.userId),
        call(`/orgs/${t.company.slug}/leave`, t.admin, { method: 'POST', key: randomUUID() }),
      ]);
      const owners = await ownerIds(t.company);
      expect(owners).toHaveLength(1);
      // The leaver holds its own row FOR SHARE from the pipeline, so Postgres may also end one of the two with a deadlock (409).
      if (moved.status === 200) {
        // The new owner is the last one and may not leave.
        expect(owners).toEqual([t.admin.userId]);
        expect(errorOf(left).code).toBe('conflict');
      } else {
        expect(left.status).toBe(204);
        expect(['not_found', 'conflict']).toContain(errorOf(moved).code);
        expect(owners).toEqual([t.owner.userId]);
      }
    }
  });
});
