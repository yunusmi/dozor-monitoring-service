// POST /orgs/{org}/transfer-ownership (T-383) against the real database of the slot: the owner hands the company to an admin in one
// transaction, both rows audited; exactly one owner before, after and under concurrent transfers, role changes and removals.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type INestApplication, Module, type Type } from '@nestjs/common';
import { ErrorResponse } from '@dozor/contracts/common';
import { TransferOwnershipResponse } from '@dozor/contracts/orgs';
import { parseKeyring } from '@dozor/crypto/keyring';
import { enrolTotp } from '@dozor/crypto/totp';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthRequest, Authenticator, Principal } from '../../app/auth.ts';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import { type ApiDatabase, DATABASE } from '../../app/tokens.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { hasSecondFactor } from '../auth/company-mfa.ts';
import { defineAuthCore } from '../auth/core.ts';
import { PASSWORD, SETTINGS, totpAt } from '../auth/integration-support.ts';
import { replaceBackupCodes } from '../auth/mfa.ts';
import { createHasher, hashPassword } from '../auth/passwords.ts';
import { TOTP } from '../auth/settings.ts';
import { defineOrgsModule } from './module.ts';
import type { OwnershipLetter, OwnershipMail } from './ownership-mail.ts';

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

/**
 * T-420: the letters as the transfer hands them over, with the owners read IN the scope it passes: the roles are already swapped there,
 * so the letters are written in the transaction of the transfer. `mail.fail` makes the delivery throw (the transfer must roll back).
 */
const mail = { fail: false, sent: [] as { orgId: string; letters: OwnershipLetter[]; ownersInTransaction: string[] }[] };
const recordingMail: OwnershipMail = {
  async deliver(scope, letters) {
    if (mail.fail) throw new Error('the outbox refused the row');
    const owners = await scope.models.Membership.findAll({ where: { role: 'owner' }, transaction: scope.transaction });
    mail.sent.push({ orgId: scope.orgId, letters: [...letters], ownersInTransaction: owners.map((m) => m.userId) });
  },
};
const lettersOf = (company: Company) => mail.sent.filter((m) => m.orgId === company.orgId);

const testCore = defineAuthCore({ settings: SETTINGS, mailer: { send: () => undefined } });
const Orgs = withHeaderAuth(
  defineOrgsModule(testCore, { delivery: { deliver: () => Promise.resolve() }, ownershipMail: recordingMail, previewEmail: 'full', mfaSwitch: 'own_second_factor' }),
);
const keyring = parseKeyring(KEY);
/** One argon2 hash of PASSWORD for every person of these tests (hashing per person would make the races slow). */
let passwordHash = '';

let db: ApiDatabase;
let app: INestApplication;
let base = '';

beforeAll(async () => {
  db = appDatabase();
  app = await createApi({
    database: db,
    keyring,
    logger: createLogger(() => undefined),
    modules: [{ name: 'orgs', module: Orgs, authenticators: [HeaderAuthenticator] }],
    limits: { address: { limit: 100_000, windowMs: 60_000 }, caller: { limit: 100_000, windowMs: 60_000 } },
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  passwordHash = await hashPassword(createHasher(SETTINGS), PASSWORD);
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

/** The password PASSWORD for a person (an account without a credentials row has no password at all, like one of OAuth only). */
const withPassword = (person: Person): Promise<unknown> =>
  db.user(person.userId, ({ models, transaction }) => models.UserCredential.create({ userId: person.userId, passwordHash, passwordChangedAt: new Date() }, { transaction }));

/** The second factor on (TOTP and a set of backup codes); answers the base32 secret and the backup codes. */
async function withTotp(person: Person): Promise<{ secret: string; backupCodes: string[] }> {
  const enrolment = enrolTotp(keyring, { userId: person.userId, issuer: TOTP.issuer, accountName: person.email, digits: TOTP.digits, periodSeconds: TOTP.periodSeconds });
  const backupCodes = await db.user(person.userId, async (scope) => {
    const values = { totpSecretEnc: enrolment.envelope, totpEnabledAt: new Date(), totpLastStep: null };
    const [updated] = await scope.models.UserCredential.update(values, { where: { userId: person.userId }, transaction: scope.transaction });
    if (updated === 0) await scope.models.UserCredential.create({ userId: person.userId, ...values }, { transaction: scope.transaction });
    return replaceBackupCodes(scope, keyring);
  });
  return { secret: enrolment.secret.expose(), backupCodes };
}

const setLocale = (person: Person, locale: 'ru' | 'en') => db.user(person.userId, ({ models, transaction }) => models.User.update({ locale }, { where: { id: person.userId }, transaction }));

const requireMfa = (company: Company) =>
  db.tenant(company.orgId, ({ models, transaction }) => models.OrgSettings.create({ orgId: company.orgId, mfaRequired: true }, { transaction }));

const unusedBackupCodes = (person: Person) =>
  db.user(person.userId, ({ models, transaction }) => models.BackupCode.count({ where: { userId: person.userId, usedAt: null }, transaction }));

const failedTries = (person: Person) =>
  db.user(person.userId, async ({ models, transaction }) => {
    const row = await models.UserCredential.findOne({ where: { userId: person.userId }, transaction });
    return { password: row?.failedPasswordAttempts ?? null, mfa: row?.failedMfaAttempts ?? null };
  });

/** owner, two admins, an engineer, a viewer, an admin limited to production; everybody has the password PASSWORD. */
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
  for (const person of [owner, admin, admin2, engineer, viewer, limited]) await withPassword(person);
  return { company, owner, admin, admin2, engineer, viewer, limited, path: `/orgs/${company.slug}/transfer-ownership` };
}

type Proof = { current_password: string } | { code: string } | { backup_code: string } | Record<string, never>;

const transfer = (path: string, by: Person, to: string, key = randomUUID(), proof: Proof = { current_password: PASSWORD }): Promise<Answer> =>
  call(path, by, { method: 'POST', body: { user_id: to, ...proof }, key });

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

describe('hardening of the transfer (T-420)', () => {
  const unchanged = async (t: Awaited<ReturnType<typeof team>>) => {
    expect(await ownerIds(t.company)).toEqual([t.owner.userId]);
    expect(await roleOf(t.company, t.admin.userId)).toBe('admin');
    expect(await audit(t.company, 'orgs.transferOwnership')).toEqual([]);
    expect(lettersOf(t.company)).toEqual([]);
  };

  it('both owners get a letter in the transaction of the transfer, each in their language; nothing else in the payload', async () => {
    const t = await team();
    await setLocale(t.owner, 'en');
    expect((await transfer(t.path, t.owner, t.admin.userId)).status).toBe(200);
    const sent = lettersOf(t.company);
    expect(sent).toHaveLength(1);
    // Read in the scope the mail was given: the new owner is already the owner there (the same transaction, after the writes).
    expect(sent[0]?.ownersInTransaction).toEqual([t.admin.userId]);
    expect(sent[0]?.letters).toEqual([
      { recipient: 'previous_owner', previousOwnerId: t.owner.userId, newOwnerId: t.admin.userId, locale: 'en' },
      { recipient: 'new_owner', previousOwnerId: t.owner.userId, newOwnerId: t.admin.userId, locale: 'ru' },
    ]);
  });

  it('a delivery that fails rolls the transfer back: no new owner, no audit', async () => {
    const t = await team();
    mail.fail = true;
    try {
      expect((await transfer(t.path, t.owner, t.admin.userId)).status).toBe(500);
    } finally {
      mail.fail = false;
    }
    await unchanged(t);
  });

  it('the password: required, a wrong one is 403 on body.current_password and changes nothing; the right one transfers', async () => {
    const t = await team();
    expect(errorOf(await transfer(t.path, t.owner, t.admin.userId, randomUUID(), {}))).toMatchObject({ code: 'validation_failed' });
    const wrong = await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { current_password: `${PASSWORD}!` });
    expect(wrong.status).toBe(403);
    expect(errorOf(wrong)).toEqual({ code: 'invalid_credentials', field: 'body.current_password' });
    await unchanged(t);
    expect((await failedTries(t.owner)).password).toBe(1);
    expect((await transfer(t.path, t.owner, t.admin.userId)).status).toBe(200);
    // A success starts the count again.
    expect((await failedTries(t.owner)).password).toBe(0);
  });

  it('5 wrong passwords lock the password for 15 minutes (423, also for the right one), the counter of sign-in', async () => {
    const t = await team();
    for (let i = 0; i < 5; i += 1) {
      expect(errorOf(await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { current_password: `wrong ${i}` })).code).toBe('invalid_credentials');
    }
    const locked = await transfer(t.path, t.owner, t.admin.userId);
    expect(locked.status).toBe(423);
    expect(errorOf(locked).code).toBe('account_locked');
    await unchanged(t);
  });

  it('refusals about the member come first and cost no try (a wrong password with a non-admin target is about the target)', async () => {
    const t = await team();
    expect(errorOf(await transfer(t.path, t.owner, t.engineer.userId, randomUUID(), { current_password: 'wrong' }))).toEqual({ code: 'invalid_state', field: 'body.user_id' });
    expect((await failedTries(t.owner)).password).toBe(0);
  });

  it('an account without a password (OAuth only, 2FA off) cannot confirm: 403 on body.current_password', async () => {
    const t = await team();
    await db.user(t.owner.userId, ({ models, transaction }) => models.UserCredential.update({ passwordHash: null }, { where: { userId: t.owner.userId }, transaction }));
    expect(errorOf(await transfer(t.path, t.owner, t.admin.userId))).toEqual({ code: 'invalid_credentials', field: 'body.current_password' });
    await unchanged(t);
  });

  it('2FA off: a code is refused (409 on its own field), nothing counted', async () => {
    const t = await team();
    expect(errorOf(await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { code: '123456' }))).toEqual({ code: 'invalid_state', field: 'body.code' });
    expect(errorOf(await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { backup_code: 'abcd-efgh' }))).toEqual({ code: 'invalid_state', field: 'body.backup_code' });
    await unchanged(t);
  });

  it('2FA on: the password is refused (409 on body.code, not counted), a wrong code is 400, the app code transfers', async () => {
    const t = await team();
    const { secret } = await withTotp(t.owner);
    expect(errorOf(await transfer(t.path, t.owner, t.admin.userId))).toEqual({ code: 'invalid_state', field: 'body.code' });
    expect(await failedTries(t.owner)).toEqual({ password: 0, mfa: 0 });
    const good = totpAt(secret, Date.now());
    const wrong = good === '000000' ? '111111' : '000000';
    const refused = await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { code: wrong });
    expect(refused.status).toBe(400);
    expect(errorOf(refused)).toEqual({ code: 'invalid_code', field: 'body.code' });
    expect((await failedTries(t.owner)).mfa).toBe(1);
    await unchanged(t);
    expect((await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { code: good })).status).toBe(200);
    expect(await ownerIds(t.company)).toEqual([t.admin.userId]);
    expect((await failedTries(t.owner)).mfa).toBe(0);
  });

  it('2FA on: the use of a code rolls back with a transfer that failed after it; a code that transferred does not work twice', async () => {
    const t = await team();
    const { secret } = await withTotp(t.owner);
    const code = totpAt(secret, Date.now());
    // The code is checked and used, then the delivery fails: the whole transaction, the use of the code too, rolls back.
    mail.fail = true;
    try {
      expect((await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { code })).status).toBe(500);
    } finally {
      mail.fail = false;
    }
    await unchanged(t);
    expect((await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { code })).status).toBe(200);
    // Back to the former owner (the new owner confirms with their own code), then the old code once more: spent.
    const admin = await withTotp(t.admin);
    expect((await transfer(t.path, t.admin, t.owner.userId, randomUUID(), { code: totpAt(admin.secret, Date.now()) })).status).toBe(200);
    expect(errorOf(await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { code }))).toEqual({ code: 'invalid_code', field: 'body.code' });
    expect(await ownerIds(t.company)).toEqual([t.owner.userId]);
  });

  it('2FA on: a backup code transfers and is used up', async () => {
    const t = await team();
    const { backupCodes } = await withTotp(t.owner);
    const [backup] = backupCodes;
    if (backup === undefined) throw new Error('no backup code');
    const before = await unusedBackupCodes(t.owner);
    expect(errorOf(await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { backup_code: 'zzzz-zzzz-zzzz' }))).toEqual({ code: 'invalid_code', field: 'body.backup_code' });
    expect((await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { backup_code: backup })).status).toBe(200);
    expect(await unusedBackupCodes(t.owner)).toBe(before - 1);
  });

  it('a company that requires 2FA: an admin without it is refused with 409 mfa_required on body.user_id, nothing counted; with it, done', async () => {
    const t = await team();
    const { secret } = await withTotp(t.owner);
    await requireMfa(t.company);
    const refused = await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { code: totpAt(secret, Date.now()) });
    expect(refused.status).toBe(409);
    expect(errorOf(refused)).toEqual({ code: 'mfa_required', field: 'body.user_id' });
    expect(await failedTries(t.owner)).toEqual({ password: 0, mfa: 0 });
    await unchanged(t);
    await withTotp(t.admin);
    expect((await transfer(t.path, t.owner, t.admin.userId, randomUUID(), { code: totpAt(secret, Date.now()) })).status).toBe(200);
    expect(await ownerIds(t.company)).toEqual([t.admin.userId]);
    expect(lettersOf(t.company)).toHaveLength(1);
  });

  it('a company without the requirement: an admin without 2FA may take it', async () => {
    const t = await team();
    expect((await transfer(t.path, t.owner, t.admin.userId)).status).toBe(200);
    expect(await ownerIds(t.company)).toEqual([t.admin.userId]);
  });
});
