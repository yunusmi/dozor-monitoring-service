// The own account (API.md: /me, /me/sessions, /me/mfa, /me/pairing-code). Routes of `minRole: 'user'`: the request runs in the scope
// of the account (app.user_id), every change writes account_audit_log in the same transaction.
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Inject, Req, Res } from '@nestjs/common';
import { MAX_ME_DEVICES, meDevicesDelete, meDevicesList, meDevicesRegister, meGet, meMfaBackupCodes, meMfaDisable, meMfaEnable, meMfaSetup, meOrgsList, mePairingCode, mePasswordChange, meSessionsList, meSessionsRevoke, meSessionsRevokeOthers, meUpdate } from '@dozor/contracts/me';
import type { Keyring } from '@dozor/crypto/keyring';
import type { PasswordHasher } from '@dozor/crypto/password';
import { issueToken } from '@dozor/crypto/tokens';
import { enrolTotp } from '@dozor/crypto/totp';
import { type UserScope, uuidv7 } from '@dozor/database/client';
import { type ApiModels, ApiError, auditSnapshot, Ctx, KEYRING, type RequestContext, Route } from '../../app/index.ts';
import { type AddressedRequest, MAX_TRACKED_KEYS, RateLimiter, requestAddressKey } from '../../app/rate-limit.ts';
import { AttemptStore } from '../auth/attempts.ts';
import { afterSuccess } from '../auth/http.ts';
import { type AuthMailGate, HOUR_MS } from '../auth/mail-gate.ts';
import { checkTotpCode, lockCredentials, markBackupUsed, matchBackupRow, op, replaceBackupCodes, storeTotpStep, useTotpCode } from '../auth/mfa.ts';
import { assertNewPassword, hashPassword, verifyPassword } from '../auth/passwords.ts';
import { SESSION_EVENTS, type SessionEvents } from '../auth/realtime.ts';
import { clearSessionCookie, invalidCode, lockedError } from '../auth/respond.ts';
import { SessionService, voidPendingProofs } from '../auth/sessions.ts';
import { AUTH_LIMITS, type AuthSettings, type PasswordChangeLimits, TOTP } from '../auth/settings.ts';
import { AUTH_SETTINGS, MAIL_GATE, PASSWORD_HASHER } from '../auth/tokens.ts';
import { deviceAnswer } from './devices.ts';
import { loadCompanies } from './orgs.ts';

function accountOf(ctx: RequestContext): { scope: UserScope<ApiModels>; sessionId: string | null; via: 'session' | 'bearer' } {
  const principal = ctx.principal;
  if (ctx.account === null || principal.kind !== 'user') throw new ApiError('internal', 'an account route runs in the scope of the account');
  return { scope: ctx.account, sessionId: principal.sessionId, via: principal.via };
}

/**
 * The token format per platform. KEEP IN STEP with the worker push sender: `ios` is apps/worker/src/notifier/push/apns.ts DEVICE_TOKEN,
 * `android` is apps/worker/src/notifier/push/fcm.ts REGISTRATION_TOKEN (web push has no sender yet, only the column bound of devices).
 * A token those would refuse as "invalid" is refused here, before it takes the device from another account.
 */
const PUSH_TOKEN: Readonly<Record<'ios' | 'android' | 'web', RegExp>> = {
  ios: /^[0-9A-Fa-f]{16,200}$/,
  android: /^[A-Za-z0-9_:\-.]{20,4096}$/,
  web: /^[!-~]{1,4096}$/,
};
/** The sender reads at most 20 devices of a member; older rows beyond this are dropped on a new registration. */
const DEVICES_KEPT = 20;

const USER_FIELDS = ['id', 'email', 'name', 'locale', 'timezone', 'createdAt'] as const;

/** While the client table is full, all NEW clients together get this many times the window of one client per hour (T-448). */
export const PASSWORD_CHANGE_OVERFLOW_FACTOR = 50;

/**
 * Successful password changes of /me per hour (T-448, `settings.passwordChanges`): per account id, and per client address as the address
 * limit of the foundation sees it (`requestAddressKey`, IPv6 by its /64). Every change sends a `password_changed` letter in the account
 * lane of the mail gate, which has 4 sends and a queue of 32: without this, one signed-in account alternating two passwords fills that
 * lane and the letters of other accounts are dropped as `busy`. The letter itself has no cap: every change that happens is told.
 * Only successful changes count. `assertOpen` refuses before any work when a window is already spent (also a wrong password then gets
 * 429, not invalid_credentials: only a holder of the session reaches the route); `count` looks and counts again in one synchronous step
 * once the current password was checked and the new one hashed, before the change is written, so requests that passed `assertOpen` at
 * the same time cannot together go past a window (the one refused there writes nothing, and its password try is given back, T-450).
 * The account table evicts its oldest window when full, like the account caps of the mail gate (a key needs a successful change of a
 * real account); the client table never evicts a live window and sends new clients to a shared overflow window instead (`WhenFull`).
 * In the memory of ONE process, like every limit of the API (app/rate-limit.ts).
 */
export class PasswordChangeWindows {
  readonly #accounts: RateLimiter;
  readonly #clients: RateLimiter;

  constructor(limits: PasswordChangeLimits, maxKeys: number = MAX_TRACKED_KEYS) {
    const positive = (value: number, what: string): number => {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${what}: a positive integer`);
      return value;
    };
    const perClient = positive(limits.perClientPerHour, 'password changes per client');
    this.#accounts = new RateLimiter({ limit: positive(limits.perAccountPerHour, 'password changes per account'), windowMs: HOUR_MS }, maxKeys);
    this.#clients = new RateLimiter({ limit: perClient, windowMs: HOUR_MS }, maxKeys, { overflowLimit: perClient * PASSWORD_CHANGE_OVERFLOW_FACTOR });
  }

  /** 429 `rate_limited` with Retry-After when the window of the account or of the client is spent; counts and stores nothing. */
  assertOpen(accountId: string, request: AddressedRequest, now: number): void {
    const wait = this.#accounts.peek(accountId, now) ?? this.#clients.peek(requestAddressKey(request), now);
    if (wait !== null) throw tooManyChanges(wait);
  }

  /** One successful change: refused like `assertOpen` (nothing counted) when a window was spent meanwhile, else counted in both. */
  count(accountId: string, request: AddressedRequest, now: number): void {
    this.assertOpen(accountId, request, now);
    const wait = this.#accounts.hit(accountId, now) ?? this.#clients.hit(requestAddressKey(request), now);
    if (wait !== null) throw tooManyChanges(wait);
  }
}

function tooManyChanges(retryAfter: number): ApiError {
  return new ApiError('rate_limited', 'too many password changes, try again later', { headers: { 'retry-after': String(retryAfter) } });
}

@Controller()
export class MeController {
  readonly #passwordChanges: PasswordChangeWindows;

  constructor(
    @Inject(AUTH_SETTINGS) private readonly settings: AuthSettings,
    @Inject(MAIL_GATE) private readonly mail: AuthMailGate,
    @Inject(PASSWORD_HASHER) private readonly hasher: PasswordHasher,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(AttemptStore) private readonly attempts: AttemptStore,
    @Inject(SESSION_EVENTS) private readonly events: SessionEvents,
  ) {
    this.#passwordChanges = new PasswordChangeWindows(settings.passwordChanges);
  }

  @Route(meGet, { action: null })
  async get(@Ctx() ctx: RequestContext<typeof meGet>): Promise<unknown> {
    const { scope } = accountOf(ctx);
    return this.#me(scope);
  }

  @Route(meUpdate, { action: null })
  async update(@Ctx() ctx: RequestContext<typeof meUpdate>): Promise<unknown> {
    const { scope } = accountOf(ctx);
    const { models, transaction, userId } = scope;
    const user = await models.User.findOne({ where: { id: userId }, attributes: [...USER_FIELDS], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
    if (user === null) throw new ApiError('unauthenticated', 'not signed in');
    const before = auditSnapshot(user, ['name', 'locale', 'timezone']);
    const patch: { name?: string; locale?: 'ru' | 'en'; timezone?: string } = {};
    if (ctx.body.name !== undefined) patch.name = ctx.body.name;
    if (ctx.body.locale !== undefined) patch.locale = ctx.body.locale;
    if (ctx.body.timezone !== undefined) patch.timezone = ctx.body.timezone;
    if (Object.keys(patch).length > 0) await models.User.update(patch, { where: { id: userId }, transaction });
    await ctx.audit.record({ objectType: 'user', objectId: userId, before, after: { ...before, ...patch } });
    return this.#me(scope);
  }

  /** The companies of the person (T-374, Q-46): read only, so nothing is audited (orgs.ts). */
  @Route(meOrgsList, { action: null })
  async orgs(@Ctx() ctx: RequestContext<typeof meOrgsList>): Promise<unknown> {
    const { scope } = accountOf(ctx);
    return loadCompanies(scope);
  }

  // ---- sessions ----

  @Route(meSessionsList, { action: null })
  async listSessions(@Ctx() ctx: RequestContext<typeof meSessionsList>): Promise<unknown> {
    const { scope, sessionId } = accountOf(ctx);
    const rows = await scope.models.Session.findAll({
      where: { userId: scope.userId, revokedAt: null, expiresAt: { [op.gt]: ctx.now } },
      attributes: ['id', 'device', 'ip', 'userAgent', 'lastSeenAt'],
      order: [['lastSeenAt', 'DESC'], ['id', 'DESC']],
      limit: 200,
      transaction: scope.transaction,
    });
    return rows.map((row) => ({
      id: row.id,
      device: row.device,
      ip: row.ip,
      user_agent: row.userAgent,
      last_seen_at: row.lastSeenAt.toISOString(),
      current: row.id === sessionId,
    }));
  }

  @Route(meSessionsRevoke, { action: null })
  async revokeSession(@Ctx() ctx: RequestContext<typeof meSessionsRevoke>, @Res({ passthrough: true }) response: ServerResponse): Promise<unknown> {
    const { scope, sessionId, via } = accountOf(ctx);
    const target = ctx.params.id.toLowerCase();
    // Another person's session and an ended one are the same "no such session".
    if (!(await this.sessions.revoke(scope, target, ctx.now))) throw new ApiError('not_found', 'no such session');
    await ctx.audit.record({ objectType: 'session', objectId: target, after: { revoked: true, current: target === sessionId } });
    if (target === sessionId && via === 'session') clearSessionCookie(response, this.settings);
    this.events.sessionEnded(ctx, scope.userId);
    return undefined;
  }

  @Route(meSessionsRevokeOthers, { action: null })
  async revokeOthers(@Ctx() ctx: RequestContext<typeof meSessionsRevokeOthers>): Promise<unknown> {
    const { scope, sessionId } = accountOf(ctx);
    const ended = await this.sessions.revokeAll(scope, ctx.now, sessionId);
    await ctx.audit.record({ objectType: 'session', objectId: null, after: { revoked_others: ended } });
    if (ended > 0) this.events.sessionEnded(ctx, scope.userId);
    return undefined;
  }

  // ---- password ----

  @Route(mePasswordChange, { action: null })
  async changePassword(
    @Ctx() ctx: RequestContext<typeof mePasswordChange>,
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<unknown> {
    const { scope, sessionId } = accountOf(ctx);
    const { models, transaction, userId } = scope;
    const now = ctx.now;
    // T-448: a spent window of successful changes refuses before the try is counted and before any argon2 work.
    this.#passwordChanges.assertOpen(userId, request, now.getTime());
    // Counted like a login, before the check and in its own transaction (this scope has not touched the credentials row yet).
    const reserved = await this.attempts.reserve(userId, 'password', now);
    if (!reserved.ok) throw lockedError(reserved.lockedMs);
    const credentials = await models.UserCredential.findOne({ where: { userId }, attributes: ['passwordHash'], transaction });
    const checked = await verifyPassword(this.hasher, credentials?.passwordHash ?? null, ctx.body.current_password);
    if (!checked.ok) throw new ApiError('invalid_credentials', 'the current password is wrong', { field: 'body.current_password' });
    const user = await models.User.findOne({ where: { id: userId }, attributes: ['email', 'locale'], transaction });
    if (user === null) throw new ApiError('unauthenticated', 'not signed in');
    const passwordHash = await this.#acceptNewPassword(userId, user.email, ctx.body.password, request, now);
    await models.UserCredential.update({ passwordHash, passwordChangedAt: now, failedPasswordAttempts: 0, passwordLockedUntil: null }, { where: { userId }, transaction });
    // Reset links, email codes and MFA tickets made for the old password stop working.
    await voidPendingProofs(scope, now);
    const ended = await this.sessions.revokeAll(scope, now, sessionId);
    await ctx.audit.record({ objectType: 'user', objectId: userId, after: { password_changed: true, sessions_ended: ended } });
    this.events.sessionEnded(ctx, userId);
    // T-447: through the account lane of the sign-in share of the mailer, like the notice after a reset (auth.controller.ts), never
    // straight through AUTH_MAIL: a send outside the shares could make the mailer refuse a code or a reset link as `busy`. No cap per
    // account (`admit`): only the owner of a session who knows the password triggers it, and a cap would let whoever holds both
    // withhold the notice of the next change. The changes themselves are limited (T-448, `PasswordChangeWindows`), so the lane is not
    // flooded through this route; every change that happens still sends its letter.
    afterSuccess(response, () => this.mail.send('account', { kind: 'password_changed', to: user.email, locale: user.locale }));
    return undefined;
  }

  /**
   * After the current password was found right: the rules of the new one, its hash, and the count of the change (T-448), the hash
   * returned. T-450: a refusal here (a weak or leaked new password, a busy hasher, a window of changes spent meanwhile) does not cost
   * a password try: the reservation committed on its own and the reset of the change would roll back with the error, so the counter
   * is reset in a transaction of its own first, as a right password at sign-in does (auth.controller.ts). That needs the scope of the
   * request not to hold the credentials row yet, so this runs before its UPDATE. The count is the last step that may refuse: a change
   * counted here that then fails (a database error before the COMMIT) keeps its count, the safe side of the limit.
   */
  async #acceptNewPassword(userId: string, email: string, password: string, request: AddressedRequest, now: Date): Promise<string> {
    try {
      assertNewPassword(password, email);
      const passwordHash = await hashPassword(this.hasher, password);
      this.#passwordChanges.count(userId, request, now.getTime());
      return passwordHash;
    } catch (error) {
      await this.attempts.reset(userId, 'password');
      throw error;
    }
  }

  // ---- second factor ----

  @Route(meMfaSetup, { action: null })
  async mfaSetup(@Ctx() ctx: RequestContext<typeof meMfaSetup>): Promise<unknown> {
    const { scope } = accountOf(ctx);
    const { models, transaction, userId } = scope;
    const credentials = await lockCredentials(scope);
    if (credentials?.totpEnabledAt != null) throw new ApiError('invalid_state', 'the second factor is already on');
    const user = await models.User.findOne({ where: { id: userId }, attributes: ['email'], transaction });
    if (user === null) throw new ApiError('unauthenticated', 'not signed in');
    const enrolment = enrolTotp(this.keyring, { userId, issuer: TOTP.issuer, accountName: user.email, digits: TOTP.digits, periodSeconds: TOTP.periodSeconds });
    const values = { totpSecretEnc: enrolment.envelope, totpEnabledAt: null, totpLastStep: null };
    if (credentials === null) await models.UserCredential.create({ userId, ...values }, { transaction });
    else await models.UserCredential.update(values, { where: { userId }, transaction });
    await ctx.audit.record({ objectType: 'mfa', objectId: userId, after: { totp: 'setup_started' } });
    return { otpauth_url: enrolment.uri.expose(), secret: enrolment.secret.expose() };
  }

  @Route(meMfaEnable, { action: null })
  async mfaEnable(@Ctx() ctx: RequestContext<typeof meMfaEnable>): Promise<unknown> {
    const { scope } = accountOf(ctx);
    const { models, transaction, userId } = scope;
    const now = ctx.now;
    const credentials = await models.UserCredential.findOne({ where: { userId }, transaction });
    if (credentials === null || credentials.totpSecretEnc === null || credentials.totpEnabledAt !== null) {
      throw new ApiError('invalid_state', 'start the setup of the second factor first');
    }
    const reserved = await this.#reserveMfa(userId, now);
    if (!(await useTotpCode(scope, this.keyring, credentials.totpSecretEnc, credentials.totpLastStep, ctx.body.code, now))) this.#wrongCode(reserved, 'body.code');
    await lockCredentials(scope);
    await models.UserCredential.update({ totpEnabledAt: now, failedMfaAttempts: 0, mfaLockedUntil: null }, { where: { userId }, transaction });
    const codes = await replaceBackupCodes(scope, this.keyring);
    await ctx.audit.record({ objectType: 'mfa', objectId: userId, after: { totp: 'enabled', backup_codes: codes.length } });
    return { backup_codes: codes };
  }

  @Route(meMfaBackupCodes, { action: null })
  async mfaBackupCodes(@Ctx() ctx: RequestContext<typeof meMfaBackupCodes>): Promise<unknown> {
    const { scope } = accountOf(ctx);
    await this.#proveSecondFactor(scope, ctx.body, ctx.now);
    // T-009 review m3: the row of the person is locked, two regenerations run one after the other.
    await lockCredentials(scope);
    const codes = await replaceBackupCodes(scope, this.keyring);
    await ctx.audit.record({ objectType: 'mfa', objectId: scope.userId, after: { backup_codes: codes.length } });
    return { backup_codes: codes };
  }

  @Route(meMfaDisable, { action: null })
  async mfaDisable(@Ctx() ctx: RequestContext<typeof meMfaDisable>): Promise<unknown> {
    const { scope } = accountOf(ctx);
    const { models, transaction, userId } = scope;
    await this.#proveSecondFactor(scope, ctx.body, ctx.now);
    await lockCredentials(scope);
    await models.UserCredential.update({ totpSecretEnc: null, totpEnabledAt: null, totpLastStep: null, failedMfaAttempts: 0, mfaLockedUntil: null }, { where: { userId }, transaction });
    await models.BackupCode.destroy({ where: { userId }, transaction });
    await ctx.audit.record({ objectType: 'mfa', objectId: userId, after: { totp: 'disabled' } });
    return undefined;
  }

  // ---- push devices ----

  /**
   * Upsert by (user_id, push_token) in the scope of the account; the token then belongs to the caller alone (T-314). When A signs out on
   * a phone and B signs in, B registers the same token: the rows of every other account with exactly this token are deleted in this
   * transaction, or A's pages would keep reaching a phone B holds. The right to do that is a claim (migration 0004-02): the SHA-256 of
   * the token in device_claims lets this transaction read and delete the devices rows of that token, and the claim is gone again before
   * the commit. The caller never learns whether somebody else held the token: the same statements run either way, the answer has no
   * trace of it, and the audit (the caller's own account_audit_log, which no route shows to the account) carries only a count.
   * The token is not echoed, audited or logged.
   *
   * Order (backend rules on locks):
   *  1. the account row FOR NO KEY UPDATE: two registrations of one person run one after the other, so the trim below never keeps 21 rows
   *     (advisory locks are refused by the SQL guard of @dozor/database);
   *  2. the claim: its primary key is the token hash alone, so two accounts registering the same token wait for each other (the last wins);
   *  3. the rows of other accounts with the token go, then the own row is upserted, the oldest beyond DEVICES_KEPT go, the claim goes.
   */
  @Route(meDevicesRegister, { action: null })
  async registerDevice(@Ctx() ctx: RequestContext<typeof meDevicesRegister>): Promise<unknown> {
    const { scope } = accountOf(ctx);
    const { models, transaction, userId } = scope;
    const { platform, push_token: pushToken, critical_allowed: criticalAllowed } = ctx.body;
    if (!PUSH_TOKEN[platform].test(pushToken)) throw new ApiError('validation_failed', `the push token is not valid for ${platform}`, { field: 'body.push_token' });
    const user = await models.User.findOne({ where: { id: userId }, attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
    if (user === null) throw new ApiError('unauthenticated', 'not signed in');
    const tokenHash = createHash('sha256').update(pushToken, 'utf8').digest();
    // The models of the API are the core ones, devices (ops) go by statements of the scope (sql-guard checked).
    const claimed = await scope.query('INSERT INTO device_claims (user_id, token_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING user_id', [userId, tokenHash]);
    // A claim outlives no transaction; one left behind would silently keep the token where it is, so this fails closed.
    if (claimed.length !== 1) throw new ApiError('internal', 'the push token could not be claimed');
    const [taken] = await scope.query(
      'WITH gone AS (DELETE FROM devices WHERE push_token = $1 AND user_id <> $2 RETURNING 1) SELECT count(*)::int AS n FROM gone',
      [pushToken, userId],
    );
    const takenFrom = taken?.['n'];
    if (typeof takenFrom !== 'number' || !Number.isSafeInteger(takenFrom)) throw new ApiError('internal', 'the count of the claimed devices is not a number');
    const [prior] = await scope.query('SELECT id, platform, critical_allowed FROM devices WHERE user_id = $1 AND push_token = $2 FOR UPDATE', [userId, pushToken]);
    // The platform cannot be changed (no grant); the same token on two platforms is a client bug.
    if (prior !== undefined && prior['platform'] !== platform) throw new ApiError('conflict', 'this push token is registered for another platform', { field: 'body.platform' });
    const before = prior === undefined ? null : { platform: prior['platform'], critical_allowed: prior['critical_allowed'] };
    const [saved] = await scope.query(
      `INSERT INTO devices (user_id, id, platform, push_token, critical_allowed, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, push_token) DO UPDATE SET critical_allowed = EXCLUDED.critical_allowed, last_seen_at = EXCLUDED.last_seen_at
       RETURNING id, platform, critical_allowed, last_seen_at`,
      [userId, uuidv7(), platform, pushToken, criticalAllowed, ctx.now],
    );
    if (saved === undefined) throw new ApiError('internal', 'the device was not saved');
    let dropped = 0;
    if (prior === undefined) {
      const old = await scope.query(
        `DELETE FROM devices WHERE user_id = $1 AND id IN (SELECT id FROM devices WHERE user_id = $1 AND id <> $2 ORDER BY last_seen_at DESC, created_at DESC, id DESC OFFSET $3) RETURNING id`,
        [userId, saved['id'], DEVICES_KEPT - 1],
      );
      dropped = old.length;
    }
    await scope.query('DELETE FROM device_claims WHERE user_id = $1 AND token_hash = $2', [userId, tokenHash]);
    await ctx.audit.record({
      objectType: 'device',
      objectId: String(saved['id']),
      before,
      after: {
        platform,
        critical_allowed: criticalAllowed,
        ...(dropped > 0 ? { dropped_old: dropped } : {}),
        // "claimed the device token from N other accounts": a count, never the token or the other ids.
        ...(takenFrom > 0 ? { claimed_from_accounts: takenFrom } : {}),
      },
    });
    return { id: saved['id'], platform: saved['platform'], critical_allowed: saved['critical_allowed'], last_seen_at: new Date(saved['last_seen_at'] as string | Date).toISOString() };
  }

  /**
   * The devices of the caller (T-392, X1 / M5), newest first, at most MAX_ME_DEVICES. Read only, nothing audited. The token is not
   * selected, so it cannot leak into the answer or a log.
   */
  @Route(meDevicesList, { action: null })
  async listDevices(@Ctx() ctx: RequestContext<typeof meDevicesList>): Promise<unknown> {
    const { scope } = accountOf(ctx);
    const rows = await scope.query(
      'SELECT id, platform, critical_allowed, last_seen_at FROM devices WHERE user_id = $1 ORDER BY last_seen_at DESC NULLS LAST, created_at DESC, id DESC LIMIT $2',
      [scope.userId, MAX_ME_DEVICES],
    );
    return rows.map(deviceAnswer);
  }

  /**
   * Removes one device of the caller (T-392). The DELETE locks the row it removes (backend rules: only a deleted row takes FOR UPDATE);
   * a registration of the same token waits for it and then inserts a new row, which is what that phone asked for. Another person's
   * device is out of the scope (RLS and `user_id = $1`), so it is the same 404 as one already removed: nothing tells whether it exists.
   */
  @Route(meDevicesDelete, { action: null })
  async deleteDevice(@Ctx() ctx: RequestContext<typeof meDevicesDelete>): Promise<unknown> {
    const { scope } = accountOf(ctx);
    const target = ctx.params.id.toLowerCase();
    const gone = await scope.query('DELETE FROM devices WHERE user_id = $1 AND id = $2 RETURNING platform, critical_allowed', [scope.userId, target]);
    const [row] = gone;
    if (row === undefined) throw new ApiError('not_found', 'no such device');
    await ctx.audit.record({ objectType: 'device', objectId: target, before: { platform: row['platform'], critical_allowed: row['critical_allowed'] }, after: null });
    return undefined;
  }

  // ---- pairing of the mobile app ----

  @Route(mePairingCode, { action: null })
  async pairingCode(@Ctx() ctx: RequestContext<typeof mePairingCode>): Promise<unknown> {
    const { scope } = accountOf(ctx);
    const { models, transaction, userId } = scope;
    const token = issueToken('pairing');
    const expiresAt = new Date(ctx.now.getTime() + AUTH_LIMITS.pairingMs);
    const row = await models.PairingCode.create({ userId, tokenHash: token.hash, expiresAt }, { transaction });
    await ctx.audit.record({ objectType: 'pairing_code', objectId: row.id, after: { expires_at: expiresAt } });
    const params = new URLSearchParams({ code: token.token.expose() });
    if (this.settings.publicUrl !== null) params.set('server', this.settings.publicUrl);
    return { qr_payload: `dozor://pair?${params.toString()}`, expires_at: expiresAt.toISOString() };
  }

  // ---- helpers ----

  async #me(scope: UserScope<ApiModels>): Promise<unknown> {
    const { models, transaction, userId } = scope;
    const user = await models.User.findOne({ where: { id: userId }, attributes: [...USER_FIELDS], transaction });
    if (user === null) throw new ApiError('unauthenticated', 'not signed in');
    const credentials = await models.UserCredential.findOne({ where: { userId }, attributes: ['totpEnabledAt'], transaction });
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      locale: user.locale,
      timezone: user.timezone,
      mfa_enabled: credentials?.totpEnabledAt != null,
      created_at: user.createdAt.toISOString(),
    };
  }

  /** One try of the second factor, counted before the check in its own transaction (the scope holds no lock on the row yet). */
  async #reserveMfa(userId: string, now: Date): Promise<number> {
    const reserved = await this.attempts.reserve(userId, 'mfa', now);
    if (!reserved.ok) throw lockedError(reserved.lockedMs);
    return reserved.attemptsLeft;
  }

  /** A wrong second factor: the try is counted already; the last one leaves the lock set by its reservation. */
  #wrongCode(attemptsLeft: number, field: string): never {
    if (attemptsLeft === 0) throw lockedError(AUTH_LIMITS.lockMs);
    const error = invalidCode(attemptsLeft);
    throw new ApiError('invalid_code', error.message, { field, headers: error.headers });
  }

  /**
   * A current TOTP code or an unused backup code; the second factor must be on. Order matters (backend rules on locks):
   *  1. the try is reserved (counted) in a transaction of its own (AttemptStore), then the code is checked without any row lock;
   *  2. then the credentials row is taken FOR NO KEY UPDATE, which serialises every change of the second factor of this person;
   *  3. only then the code is used by compare-and-set. A code that lost a race here (used, or deleted by a new set) is refused
   *     as invalid_code (its try was counted by the reservation).
   * Taking the lock after using a backup row would deadlock two regenerations (each holds a row the other's DELETE needs).
   * Returns with the credentials row locked.
   */
  async #proveSecondFactor(scope: UserScope<ApiModels>, body: { code: string } | { backup_code: string }, now: Date): Promise<void> {
    const { models, transaction, userId } = scope;
    const credentials = await models.UserCredential.findOne({ where: { userId }, transaction });
    if (credentials === null || credentials.totpEnabledAt === null || credentials.totpSecretEnc === null) throw new ApiError('invalid_state', 'the second factor is off');
    const reserved = await this.#reserveMfa(userId, now);
    const field = 'code' in body ? 'body.code' : 'body.backup_code';
    const step = 'code' in body ? checkTotpCode(this.keyring, userId, credentials.totpSecretEnc, credentials.totpLastStep, body.code, now) : null;
    const backupRow = 'code' in body ? null : await matchBackupRow(scope, this.keyring, body.backup_code);
    if (step === null && backupRow === null) this.#wrongCode(reserved, field);
    await lockCredentials(scope);
    const used = step !== null ? await storeTotpStep(scope, step) : backupRow !== null && (await markBackupUsed(scope, backupRow, now));
    if (!used) throw new ApiError('invalid_code', 'the code is not valid', { field });
    await models.UserCredential.update({ failedMfaAttempts: 0, mfaLockedUntil: null }, { where: { userId }, transaction });
  }
}
