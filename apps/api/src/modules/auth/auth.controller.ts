// Sign-in endpoints (API.md "Аутентификация"). All of them are public routes: the request owns its scopes (ctx.scopes), a lookup
// first (email, token hash or OAuth identity), then ONE scope of the account that commits only after the answer passed its checks.
// The exception is /auth/refresh: one transaction of its own (SessionService.refresh, T-282).
//
// No account enumeration (Q-73, T-036 review): sign-up, resend and forgot answer the same for every address; login answers
// invalid_credentials for a wrong password and for an unknown address alike, after the same argon2 work; email_not_verified only
// after a correct password; account_locked comes from a counter that counts unknown addresses too (throttle.ts), see README.md.
// Resend and forgot answer from in-memory checks only and do their lookup, write and mail after the answer (deferred.ts, T-434), so the
// answer also takes the same time for every address.
//
// Mail abuse (T-434, README "Mail abuse"): sign-up, resend and forgot of one client share windows per hour (429, the same for every
// address); every mail anybody can trigger is counted before its code or link is made, in the budget of unconfirmed addresses or in the
// cap of the confirmed account it goes to, and sent in the slots of its audience (mail-gate.ts).
//
// Exception to the foundation rules (app/README.md, T-434 review I3): resend and forgot inject DATABASE and open their own account scope
// after the answer (deferred.ts); the code or link and its audit entry commit in that one transaction. Only for this deferred mail.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Inject, Req, Res } from '@nestjs/common';
import { authLogin, authLogout, authMfa, authOauthCallback, authPairing, authPasswordForgot, authPasswordReset, authRefresh, authSignup, authVerifyEmail, authVerifyEmailResend } from '@dozor/contracts/auth';
import type { Keyring } from '@dozor/crypto/keyring';
import type { PasswordHasher } from '@dozor/crypto/password';
import { issueEmailCode, issueToken, parseToken, verifyEmailCode } from '@dozor/crypto/tokens';
import { type UserScope, uuidv7 } from '@dozor/database/client';
import {
  findPairingCodeByHash,
  findPasswordResetByHash,
  findRefreshTokenByHash,
  findSessionByTokenHash,
  findUserIdByEmail,
  findUserIdByIdentity,
} from '@dozor/database/models/core';
import { type ApiDatabase, type ApiModels, ApiError, CLOCK, type Clock, Ctx, DATABASE, KEYRING, type PublicScopes, readCookie, type RequestContext, Route } from '../../app/index.ts';
import { AttemptStore } from './attempts.ts';
import type { DeferredWork } from './deferred.ts';
import { afterSuccess, assertNotCrossSite, clientOf, oauthCookieName, serializeCookie, sessionCookieName, setCookieNow } from './http.ts';
import { mailerAccepts } from './mail.ts';
import type { AuthMailGate, ClientMailWindows } from './mail-gate.ts';
import { consumeTicket, findTicket, issueTicket, readTicket, useBackupCode, useTotpCode } from './mfa.ts';
import { decodeState, type OAuthClient, redirectUriOf, safeNextPath, sameText, UsedStates } from './oauth.ts';
import { assertNewPassword, hashPassword, verifyPassword } from './passwords.ts';
import { committedNow, SESSION_EVENTS, type SessionEvents } from './realtime.ts';
import {
  clearSessionCookie,
  deliverSession,
  invalidCode,
  invalidCredentials,
  localeOf,
  lockedError,
  sessionInput,
} from './respond.ts';
import { SessionService, sessionUser, voidPendingProofs } from './sessions.ts';
import { AUTH_LIMITS, type AuthSettings, type MailAudience } from './settings.ts';
import { emailKey, type LoginThrottle, type MailCooldown } from './throttle.ts';
import { AUTH_SETTINGS, DEFERRED_WORK, LOGIN_THROTTLE, MAIL_CLIENT_WINDOW, MAIL_COOLDOWN, MAIL_GATE, OAUTH_CLIENT, PASSWORD_HASHER } from './tokens.ts';

function scopesOf(ctx: RequestContext): PublicScopes {
  if (ctx.scopes === null) throw new ApiError('internal', 'a public route has request-owned scopes');
  return ctx.scopes;
}

const tokenInvalid = (field?: string): ApiError => new ApiError('token_invalid', 'the token is not valid', field === undefined ? {} : { field });
const after = (now: Date, ms: number): Date => new Date(now.getTime() + ms);
/** A confirmed address is an account; anything else counts with the mail anybody can send to strangers. */
const audienceOf = (emailVerifiedAt: Date | null): MailAudience => (emailVerifiedAt === null ? 'unconfirmed' : 'account');

@Controller()
export class AuthController {
  readonly #usedStates = new UsedStates();

  constructor(
    @Inject(AUTH_SETTINGS) private readonly settings: AuthSettings,
    @Inject(MAIL_GATE) private readonly mail: AuthMailGate,
    @Inject(MAIL_CLIENT_WINDOW) private readonly clientWindows: ClientMailWindows,
    @Inject(DEFERRED_WORK) private readonly deferred: DeferredWork,
    @Inject(DATABASE) private readonly database: ApiDatabase,
    @Inject(PASSWORD_HASHER) private readonly hasher: PasswordHasher,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(AttemptStore) private readonly attempts: AttemptStore,
    @Inject(LOGIN_THROTTLE) private readonly throttle: LoginThrottle,
    @Inject(MAIL_COOLDOWN) private readonly cooldown: MailCooldown,
    @Inject(OAUTH_CLIENT) private readonly oauth: OAuthClient,
    @Inject(SESSION_EVENTS) private readonly events: SessionEvents,
  ) {}

  // ---- sign-up and the email code ----

  @Route(authSignup, { action: null })
  async signup(@Ctx() ctx: RequestContext<typeof authSignup>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): Promise<unknown> {
    assertNotCrossSite(request.headers);
    const scopes = scopesOf(ctx);
    const { email, password } = ctx.body;
    // Q-61: an address the mailer refuses could never be confirmed.
    if (!mailerAccepts(email)) throw new ApiError('validation_failed', 'this address cannot receive mail', { field: 'body.email' });
    assertNewPassword(password, email);
    const now = ctx.now;
    // After the checks of the form (a person fixing a weak password does not use the window up), before the argon2 work.
    this.#countClient(request, now);
    // The hash is made for every address, also a taken one: the same work and time either way.
    const passwordHash = await hashPassword(this.hasher, password);
    const existing = await findUserIdByEmail(scopes, email);
    // A new code only goes with a mail: within the pause no code is made (a code nobody received would only add guesses).
    const mailAllowed = this.cooldown.take(emailKey(email), now.getTime()) === 0;
    if (existing === null) {
      const userId = uuidv7(now.getTime());
      const locale = localeOf(request);
      // Over the budget of unconfirmed addresses no code is made either, like within the pause; the answer is the same.
      const codeAllowed = mailAllowed && this.mail.admit('unconfirmed', userId, 'verify_code', now.getTime());
      const code = await scopes.user(userId, async (scope) => {
        const { models, transaction } = scope;
        await models.User.create({ id: userId, email, locale, timezone: 'Europe/Moscow' }, { transaction });
        await models.UserCredential.create({ userId, passwordHash, passwordChangedAt: now }, { transaction });
        const issued = codeAllowed ? await this.#newEmailCode(scope, email, now) : null;
        await ctx.audit.recordIn(scope, { action: 'auth.signup', objectType: 'user', objectId: userId, after: { locale, email_verified: false } });
        return issued;
      });
      if (code !== null) afterSuccess(response, () => this.mail.send('unconfirmed', { kind: 'verify_code', to: email, locale, code }));
      return { accepted: true };
    }
    const outcome = await scopes.user(existing, async (scope) => {
      const { models, transaction } = scope;
      const user = await models.User.findOne({ where: { id: existing }, attributes: ['id', 'email', 'locale', 'emailVerifiedAt'], transaction });
      if (user === null) throw new ApiError('internal', 'the account disappeared');
      // Taken, confirmed or not: nothing of the account changes (no code, no password; T-030 security review round 2). The mailbox
      // gets the "you already have an account" mail with the reset link: a reset proves the mailbox, sets the password and confirms.
      await ctx.audit.recordIn(scope, { action: 'auth.signup', objectType: 'user', objectId: existing, after: { attempt: user.emailVerifiedAt === null ? 'unconfirmed_address' : 'taken_address' } });
      return { to: user.email, locale: user.locale, audience: audienceOf(user.emailVerifiedAt) };
    });
    if (mailAllowed && this.mail.admit(outcome.audience, existing, 'signup_existing', now.getTime())) {
      const { to, locale, audience } = outcome;
      afterSuccess(response, () => this.mail.send(audience, { kind: 'signup_existing', to, locale, resetUrl: this.#link('/forgot-password') }));
    }
    return { accepted: true };
  }

  @Route(authVerifyEmailResend, { action: null })
  resend(@Ctx() ctx: RequestContext<typeof authVerifyEmailResend>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): unknown {
    assertNotCrossSite(request.headers);
    const now = ctx.now;
    this.#countClient(request, now);
    // The pause counts every address alike, so a 429 tells nothing about an account.
    const wait = this.cooldown.take(emailKey(ctx.body.email), now.getTime());
    if (wait > 0) throw new ApiError('rate_limited', 'wait before asking for another code', { headers: { 'retry-after': String(wait) } });
    // Nothing is read before the answer (deferred.ts): the same answer in the same time for every address.
    const { email } = ctx.body;
    const audit = ctx.audit;
    afterSuccess(response, () => this.deferred.defer('resend', () => this.#resendLater(audit, email, now)));
    return { accepted: true };
  }

  @Route(authVerifyEmail, { action: null })
  async verifyEmail(@Ctx() ctx: RequestContext<typeof authVerifyEmail>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): Promise<unknown> {
    assertNotCrossSite(request.headers);
    const scopes = scopesOf(ctx);
    const now = ctx.now;
    const { email, code } = ctx.body;
    // Every wrong try of every address is counted here too (per process): unknown, unconfirmed and confirmed addresses give the same
    // answers, invalid_code five times and then account_locked (no enumeration, T-030 security review round 2).
    const key = `${emailKey(email)}:verify-email`;
    const lock = this.throttle.lockedFor(key, now.getTime());
    if (lock > 0) throw lockedError(lock);
    const wrongTry = (): ApiError => {
      this.throttle.fail(key, now.getTime());
      return invalidCode();
    };
    const userId = await findUserIdByEmail(scopes, email);
    if (userId === null) throw wrongTry();
    // Counted before the check, per person across codes (a new code gives no new tries).
    const reserved = await this.attempts.reserveEmailCode(userId);
    if (!reserved.ok) throw lockedError(reserved.lockedMs);
    const outcome = await scopes.user(userId, async (scope) => {
      const { models, transaction } = scope;
      const user = await models.User.findOne({ where: { id: userId }, attributes: ['emailVerifiedAt'], transaction });
      // A confirmed address has nothing to confirm: a left-over code never signs in (it would skip the second factor).
      if (user === null || user.emailVerifiedAt !== null) return { kind: 'invalid' as const };
      const row = await models.EmailCode.findOne({ where: { userId, purpose: 'verify-email', consumedAt: null }, attributes: ['id', 'email', 'codeMac', 'expiresAt'], transaction });
      if (row === null || row.email.toLowerCase() !== email.toLowerCase()) return { kind: 'invalid' as const };
      // The code first, its age after: "expired" is said only to someone who knows the code.
      if (!verifyEmailCode(this.keyring, { purpose: 'verify-email', userId, email: row.email }, code, row.codeMac)) return { kind: 'wrong' as const, codeId: row.id };
      if (now >= row.expiresAt) return { kind: 'expired' as const };
      const [used] = await models.EmailCode.update({ consumedAt: now }, { where: { id: row.id, userId, consumedAt: null }, transaction });
      if (used !== 1) return { kind: 'invalid' as const };
      // The code proves the mailbox, not who chose the stored password (whoever typed the address first). It stays only when this
      // request carries it; otherwise it is cleared, with every link, code and ticket, and a reset link goes to the mailbox.
      const credentials = await models.UserCredential.findOne({ where: { userId }, attributes: ['passwordHash'], transaction });
      const given = ctx.body.password;
      const kept = given !== undefined && credentials?.passwordHash != null && (await verifyPassword(this.hasher, credentials.passwordHash, given)).ok;
      await models.User.update({ emailVerifiedAt: now }, { where: { id: userId, emailVerifiedAt: null }, transaction });
      let resetToken: string | null = null;
      if (!kept) {
        await models.UserCredential.update({ passwordHash: null, passwordChangedAt: now, failedPasswordAttempts: 0, passwordLockedUntil: null }, { where: { userId }, transaction });
        await voidPendingProofs(scope, now);
        await this.sessions.revokeAll(scope, now, null);
        const token = issueToken('passwordReset');
        await models.PasswordResetToken.create({ userId, tokenHash: token.hash, expiresAt: after(now, AUTH_LIMITS.passwordResetMs) }, { transaction });
        resetToken = token.token.expose();
      }
      const started = await this.sessions.start(scope, sessionInput(request, userId, false, now));
      await ctx.audit.recordIn(scope, { action: 'auth.verifyEmail', objectType: 'user', objectId: userId, after: { email_verified: true, session_id: started.sessionId, password_kept: kept } });
      const contact = await models.User.findOne({ where: { id: userId }, attributes: ['email', 'locale'], transaction });
      const reset = resetToken === null || contact === null ? null : { to: contact.email, locale: contact.locale, token: resetToken };
      return { kind: 'ok' as const, started, user: await sessionUser(scope, userId), reset, kept };
    });
    if (outcome.kind === 'wrong') {
      await this.attempts.emailCodeFailed(userId, outcome.codeId, now);
      throw wrongTry();
    }
    if (outcome.kind === 'expired') throw new ApiError('code_expired', 'the code has expired, ask for a new one', { field: 'body.code' });
    if (outcome.kind === 'invalid') throw wrongTry();
    this.throttle.succeed(key);
    const reset = outcome.reset;
    if (reset !== null) {
      // "Set your password": the session of the mailbox owner, and the link to choose a password.
      const resetUrl = this.#link(`/reset-password#token=${encodeURIComponent(reset.token)}`);
      // The code proved the mailbox: the slots of accounts, outside the budgets (nobody can make this mail without the code).
      afterSuccess(response, () => this.mail.send('account', { kind: 'password_reset', to: reset.to, locale: reset.locale, resetUrl, token: reset.token }));
    }
    // T-205: the client is told, not left to guess, whether the password typed at sign-up still signs in. Only someone who proved
    // the code gets here, and a password that did not match is gone either way, so this reveals nothing about the stored one.
    return { ...deliverSession(response, this.settings, outcome.started, outcome.user), password_kept: outcome.kept };
  }

  // ---- login and the second factor ----

  @Route(authLogin, { action: null })
  async login(@Ctx() ctx: RequestContext<typeof authLogin>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): Promise<unknown> {
    assertNotCrossSite(request.headers);
    const scopes = scopesOf(ctx);
    const now = ctx.now;
    const { email, password } = ctx.body;
    const remember = ctx.body.remember === true;
    const key = emailKey(email);
    const addressLock = this.throttle.lockedFor(key, now.getTime());
    const userId = await findUserIdByEmail(scopes, email);
    // While locked nothing is checked and nothing is revealed, not even whether the password was right; the same for both kinds of
    // address (no argon2 work either way).
    if (addressLock > 0) throw lockedError(addressLock);
    if (userId === null) {
      await verifyPassword(this.hasher, null, password);
      this.throttle.fail(key, now.getTime());
      throw invalidCredentials();
    }
    // Counted before the check (its own committed transaction): parallel guesses get at most 5 evaluated.
    const reserved = await this.attempts.reserve(userId, 'password', now);
    if (!reserved.ok) throw lockedError(reserved.lockedMs);
    const outcome = await scopes.user(userId, async (scope) => {
      const { models, transaction } = scope;
      const credentials = await models.UserCredential.findOne({ where: { userId }, transaction });
      const checked = await verifyPassword(this.hasher, credentials?.passwordHash ?? null, password);
      if (!checked.ok || credentials === null) return { kind: 'wrong' as const };
      const user = await models.User.findOne({ where: { id: userId }, attributes: ['email', 'emailVerifiedAt'], transaction });
      if (user === null) return { kind: 'wrong' as const };
      if (user.emailVerifiedAt === null) return { kind: 'unverified' as const };
      const reset: { failedPasswordAttempts: number; passwordLockedUntil: null; passwordHash?: string } = { failedPasswordAttempts: 0, passwordLockedUntil: null };
      if (checked.rehash) reset.passwordHash = await hashPassword(this.hasher, password);
      await models.UserCredential.update(reset, { where: { userId }, transaction });
      if (credentials.totpEnabledAt !== null) {
        const ticket = await issueTicket(scope, user.email, remember, now);
        await ctx.audit.recordIn(scope, { action: 'auth.login', objectType: 'user', objectId: userId, after: { step: 'mfa_required' } });
        return { kind: 'mfa' as const, ticket };
      }
      const started = await this.sessions.start(scope, sessionInput(request, userId, remember, now));
      await ctx.audit.recordIn(scope, { action: 'auth.login', objectType: 'session', objectId: started.sessionId, after: { client: clientOf(request.headers), remember } });
      return { kind: 'session' as const, started, user: await sessionUser(scope, userId) };
    });
    switch (outcome.kind) {
      case 'wrong':
        // The reservation counted it (the fifth locks the account, in every process); this answer stays the same as for any failure,
        // and as for an unknown address (whose failures only the throttle counts).
        this.throttle.fail(key, now.getTime());
        throw invalidCredentials();
      case 'unverified':
        // A correct password: the counter starts again (the scope of this request rolls back with the error).
        await this.attempts.reset(userId, 'password');
        this.throttle.succeed(key);
        throw new ApiError('email_not_verified', 'confirm the email address first');
      case 'mfa':
        this.throttle.succeed(key);
        return { mfa_required: true, mfa_ticket: outcome.ticket };
      default:
        this.throttle.succeed(key);
        return deliverSession(response, this.settings, outcome.started, outcome.user);
    }
  }

  @Route(authMfa, { action: null })
  async mfa(@Ctx() ctx: RequestContext<typeof authMfa>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): Promise<unknown> {
    assertNotCrossSite(request.headers);
    const scopes = scopesOf(ctx);
    const now = ctx.now;
    const body = ctx.body;
    const claims = readTicket(body.ticket);
    if (claims === null) throw tokenInvalid('body.ticket');
    const usingTotp = 'code' in body;
    // Counted before the check, in a transaction of its own that first reads the ticket: someone without a live ticket cannot use up
    // the tries of the person. Before the scope of the request, so that a request holds one connection at a time.
    const reserved = await this.attempts.reserveIf(claims.userId, 'mfa', now, async (scope) => (await findTicket(scope, body.ticket, now)) !== null);
    if (reserved === null) throw tokenInvalid('body.ticket');
    if (!reserved.ok) throw lockedError(reserved.lockedMs);
    const outcome = await scopes.user(claims.userId, async (scope) => {
      const { models, transaction } = scope;
      const ticketId = await findTicket(scope, body.ticket, now);
      if (ticketId === null) return { kind: 'invalid' as const };
      const credentials = await models.UserCredential.findOne({ where: { userId: claims.userId }, transaction });
      if (credentials === null || credentials.totpEnabledAt === null || credentials.totpSecretEnc === null) return { kind: 'invalid' as const };
      const ok = 'code' in body
        ? await useTotpCode(scope, this.keyring, credentials.totpSecretEnc, credentials.totpLastStep, body.code, now)
        : await useBackupCode(scope, this.keyring, body.backup_code, now);
      if (!ok) return { kind: 'wrong' as const, attemptsLeft: reserved.attemptsLeft };
      if (!(await consumeTicket(scope, ticketId, now))) return { kind: 'invalid' as const };
      await models.UserCredential.update({ failedMfaAttempts: 0, mfaLockedUntil: null }, { where: { userId: claims.userId }, transaction });
      const started = await this.sessions.start(scope, sessionInput(request, claims.userId, claims.remember, now));
      await ctx.audit.recordIn(scope, { action: 'auth.mfa', objectType: 'session', objectId: started.sessionId, after: { factor: usingTotp ? 'totp' : 'backup_code' } });
      return { kind: 'ok' as const, started, user: await sessionUser(scope, claims.userId) };
    });
    switch (outcome.kind) {
      case 'invalid':
        throw tokenInvalid('body.ticket');
      case 'wrong': {
        // The fifth reserved try set the lock already.
        if (outcome.attemptsLeft === 0) throw lockedError(AUTH_LIMITS.lockMs);
        const error = invalidCode(outcome.attemptsLeft);
        throw usingTotp ? error : new ApiError('invalid_code', error.message, { field: 'body.backup_code', headers: error.headers });
      }
      default:
        return deliverSession(response, this.settings, outcome.started, outcome.user);
    }
  }

  // ---- password reset ----

  @Route(authPasswordForgot, { action: null })
  forgot(@Ctx() ctx: RequestContext<typeof authPasswordForgot>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): unknown {
    assertNotCrossSite(request.headers);
    const now = ctx.now;
    this.#countClient(request, now);
    // One mail a minute per address, for every address; the answer never changes. Nothing is read before the answer (deferred.ts):
    // the lookup, the link and the mail come after it, so it takes the same time for every address.
    if (this.cooldown.take(emailKey(ctx.body.email), now.getTime()) > 0) return { accepted: true };
    const { email } = ctx.body;
    const audit = ctx.audit;
    afterSuccess(response, () => this.deferred.defer('forgot', () => this.#forgotLater(audit, email, now)));
    return { accepted: true };
  }

  @Route(authPasswordReset, { action: null })
  async reset(@Ctx() ctx: RequestContext<typeof authPasswordReset>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): Promise<unknown> {
    assertNotCrossSite(request.headers);
    const scopes = scopesOf(ctx);
    const now = ctx.now;
    const parsed = parseToken(ctx.body.token, 'passwordReset');
    if (parsed === null) throw tokenInvalid('body.token');
    const hit = await findPasswordResetByHash(scopes, parsed.hash);
    if (hit === null) throw tokenInvalid('body.token');
    const notice = await scopes.user(hit.userId, async (scope) => {
      const { models, transaction, userId } = scope;
      const row = await models.PasswordResetToken.findOne({ where: { id: hit.resetTokenId, userId }, attributes: ['id', 'tokenHash', 'expiresAt', 'usedAt'], transaction });
      if (row === null || row.usedAt !== null || !row.tokenHash.equals(parsed.hash)) throw tokenInvalid('body.token');
      if (now >= row.expiresAt) throw new ApiError('token_expired', 'the link has expired, ask for a new one', { field: 'body.token' });
      const user = await models.User.findOne({ where: { id: userId }, attributes: ['email', 'locale', 'emailVerifiedAt'], transaction });
      if (user === null) throw tokenInvalid('body.token');
      assertNewPassword(ctx.body.password, user.email);
      const [used] = await models.PasswordResetToken.update({ usedAt: now }, { where: { id: row.id, userId, usedAt: null }, transaction });
      if (used !== 1) throw tokenInvalid('body.token');
      const passwordHash = await hashPassword(this.hasher, ctx.body.password);
      await this.#setPassword(scope, passwordHash, now);
      // Other reset links, email codes and MFA tickets die with the old password (a left-over code could sign in without the second factor).
      await voidPendingProofs(scope, now);
      // The link proved the mailbox.
      if (user.emailVerifiedAt === null) await models.User.update({ emailVerifiedAt: now }, { where: { id: userId }, transaction });
      const ended = await this.sessions.revokeAll(scope, now, null);
      await ctx.audit.recordIn(scope, { action: 'auth.passwordReset', objectType: 'user', objectId: userId, after: { password_changed: true, sessions_ended: ended } });
      return { to: user.email, locale: user.locale, userId };
    });
    this.events.sessionEnded(ctx, notice.userId);
    afterSuccess(response, () => this.mail.send('account', { kind: 'password_changed', to: notice.to, locale: notice.locale }));
    return undefined;
  }

  // ---- tokens of the apps, logout, pairing ----

  @Route(authRefresh, { action: null })
  async refresh(@Ctx() ctx: RequestContext<typeof authRefresh>): Promise<unknown> {
    const scopes = scopesOf(ctx);
    const now = ctx.now;
    const parsed = parseToken(ctx.body.refresh_token, 'refresh');
    if (parsed === null) throw tokenInvalid('body.refresh_token');
    const hit = await findRefreshTokenByHash(scopes, parsed.hash);
    if (hit === null) throw tokenInvalid('body.refresh_token');
    // No request-owned scope here: the rotation is one transaction of its own, which also ends the session of a reused token (the
    // answer is an error, the end must stay). One connection at a time per request (T-282, see SessionService.refresh).
    const outcome = await this.sessions.refresh(hit.userId, hit.refreshTokenId, parsed.hash, now);
    switch (outcome.kind) {
      case 'reused':
        // A used refresh token again: it was copied. The session ended (committed) for both copies.
        this.events.sessionEnded(committedNow, hit.userId);
        throw tokenInvalid('body.refresh_token');
      case 'expired':
        throw new ApiError('token_expired', 'the refresh token has expired', { field: 'body.refresh_token' });
      case 'invalid':
        throw tokenInvalid('body.refresh_token');
      default:
        return { user: outcome.user, tokens: outcome.tokens };
    }
  }

  @Route(authLogout, { action: null })
  async logout(@Ctx() ctx: RequestContext<typeof authLogout>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): Promise<unknown> {
    const scopes = scopesOf(ctx);
    const now = ctx.now;
    // The cookie is cleared whatever happens next.
    clearSessionCookie(response, this.settings);
    const refreshToken = ctx.body?.refresh_token;
    // One writing scope per public request: the session is found from the lookup, read and ended in the same scope of the account.
    let target: { userId: string; sessionOf: (scope: UserScope<ApiModels>) => Promise<string | null> } | null = null;
    if (refreshToken !== undefined) {
      const parsed = parseToken(refreshToken, 'refresh');
      const hit = parsed === null ? null : await findRefreshTokenByHash(scopes, parsed.hash);
      if (hit !== null && parsed !== null) {
        target = {
          userId: hit.userId,
          sessionOf: async ({ models, transaction }) => {
            const row = await models.RefreshToken.findOne({ where: { id: hit.refreshTokenId, userId: hit.userId }, attributes: ['sessionId', 'tokenHash'], transaction });
            return row !== null && row.tokenHash.equals(parsed.hash) ? row.sessionId : null;
          },
        };
      }
    } else {
      const value = readCookie(request.headers.cookie, sessionCookieName(this.settings));
      if (value !== undefined) {
        // Logout CSRF: a page of another site cannot sign the visitor out.
        assertNotCrossSite(request.headers);
        const parsed = parseToken(value, 'session');
        const hit = parsed === null ? null : await findSessionByTokenHash(scopes, parsed.hash);
        if (hit !== null) target = { userId: hit.userId, sessionOf: () => Promise.resolve(hit.sessionId) };
      }
    }
    if (target === null) return undefined;
    const { userId, sessionOf } = target;
    const ended = await scopes.user(userId, async (scope) => {
      const sessionId = await sessionOf(scope);
      if (sessionId === null || !(await this.sessions.revoke(scope, sessionId, now))) return false;
      await ctx.audit.recordIn(scope, { action: 'auth.logout', objectType: 'session', objectId: sessionId, after: { revoked: true } });
      return true;
    });
    if (ended) this.events.sessionEnded(ctx, userId);
    return undefined;
  }

  @Route(authPairing, { action: null })
  async pairing(@Ctx() ctx: RequestContext<typeof authPairing>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): Promise<unknown> {
    const scopes = scopesOf(ctx);
    const now = ctx.now;
    if (clientOf(request.headers) === 'web') throw new ApiError('validation_failed', 'pairing signs in the mobile app', { field: `header.x-dozor-client` });
    const parsed = parseToken(ctx.body.code, 'pairing');
    if (parsed === null) throw tokenInvalid('body.code');
    const hit = await findPairingCodeByHash(scopes, parsed.hash);
    if (hit === null) throw tokenInvalid('body.code');
    const outcome = await scopes.user(hit.userId, async (scope) => {
      const { models, transaction, userId } = scope;
      const row = await models.PairingCode.findOne({ where: { id: hit.pairingCodeId, userId }, attributes: ['id', 'tokenHash', 'expiresAt', 'usedAt'], transaction });
      if (row === null || row.usedAt !== null || !row.tokenHash.equals(parsed.hash)) throw tokenInvalid('body.code');
      if (now >= row.expiresAt) throw new ApiError('token_expired', 'the code has expired, show a new one', { field: 'body.code' });
      const [used] = await models.PairingCode.update({ usedAt: now }, { where: { id: row.id, userId, usedAt: null }, transaction });
      if (used !== 1) throw tokenInvalid('body.code');
      const started = await this.sessions.start(scope, sessionInput(request, userId, false, now));
      await ctx.audit.recordIn(scope, { action: 'auth.pairing', objectType: 'session', objectId: started.sessionId, after: { pairing_code_id: row.id, client: clientOf(request.headers) } });
      return { started, user: await sessionUser(scope, userId) };
    });
    return deliverSession(response, this.settings, outcome.started, outcome.user);
  }

  // ---- OAuth ----

  @Route(authOauthCallback, { action: null })
  async oauthCallback(@Ctx() ctx: RequestContext<typeof authOauthCallback>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): Promise<unknown> {
    assertNotCrossSite(request.headers);
    const scopes = scopesOf(ctx);
    const now = ctx.now;
    const provider = ctx.params.provider;
    const cookieName = oauthCookieName(this.settings);
    const state = decodeState(readCookie(request.headers.cookie, cookieName));
    // The state cookie works once: cleared on every answer of the callback.
    setCookieNow(response, serializeCookie(cookieName, '', this.settings, { maxAgeSeconds: 0 }));
    if (state === null || state.provider !== provider || !sameText(state.state, ctx.body.state)) throw tokenInvalid('body.state');
    if (!this.#usedStates.use(state.state, now.getTime())) throw tokenInvalid('body.state');
    const credentials = this.settings.oauth[provider];
    if (credentials === undefined) throw new ApiError('not_found', 'this sign-in is not available');
    const identity = await this.oauth.exchange(provider, { ...credentials, code: ctx.body.code, redirectUri: redirectUriOf(this.settings, provider), codeVerifier: state.verifier });
    if (identity.subject.length > 255) throw new ApiError('unavailable', 'the provider answered something unexpected');
    const known = await findUserIdByIdentity(scopes, { provider, subject: identity.subject });
    let userId = known;
    let mode: 'known' | 'link' | 'create' = 'known';
    if (userId === null) {
      // A new identity needs an address the provider vouches for; an account with that address is linked to it.
      if (identity.email === null || !identity.emailVerified) throw new ApiError('email_not_verified', 'the provider has no confirmed email for this account');
      if (!mailerAccepts(identity.email)) throw new ApiError('validation_failed', 'this address cannot receive mail', { field: 'body.code' });
      userId = await findUserIdByEmail(scopes, identity.email);
      mode = userId === null ? 'create' : 'link';
      userId ??= uuidv7(now.getTime());
    }
    const accountId = userId;
    const email = identity.email;
    const outcome = await scopes.user(accountId, async (scope) => {
      const { models, transaction } = scope;
      if (mode === 'create' && email !== null) {
        await models.User.create({ id: accountId, email, emailVerifiedAt: now, name: identity.name?.slice(0, 120) ?? null, locale: localeOf(request), timezone: 'Europe/Moscow' }, { transaction });
        await models.UserCredential.create({ userId: accountId }, { transaction });
      }
      if (mode === 'link') {
        const current = await models.User.findOne({ where: { id: accountId }, attributes: ['emailVerifiedAt'], transaction });
        if (current !== null && current.emailVerifiedAt === null) {
          // An unconfirmed account was made by whoever typed the address, maybe not its owner (pre-hijack): the provider proves the
          // owner, so everything that sign-up set up goes. Its password, its codes and links, and any session.
          await models.UserCredential.update({ passwordHash: null, passwordChangedAt: now, failedPasswordAttempts: 0, passwordLockedUntil: null }, { where: { userId: accountId }, transaction });
          await voidPendingProofs(scope, now);
          await this.sessions.revokeAll(scope, now, null);
        }
      }
      if (mode !== 'known') {
        await models.UserIdentity.create({ userId: accountId, provider, subject: identity.subject }, { transaction });
        await models.User.update({ emailVerifiedAt: now }, { where: { id: accountId, emailVerifiedAt: null }, transaction });
      }
      const user = await models.User.findOne({ where: { id: accountId }, attributes: ['email'], transaction });
      if (user === null) throw new ApiError('internal', 'the account disappeared');
      const credentials = await models.UserCredential.findOne({ where: { userId: accountId }, attributes: ['totpEnabledAt'], transaction });
      await ctx.audit.recordIn(scope, { action: 'auth.oauthCallback', objectType: 'user', objectId: accountId, after: { provider, account: mode } });
      if (credentials?.totpEnabledAt != null) return { kind: 'mfa' as const, ticket: await issueTicket(scope, user.email, false, now) };
      const started = await this.sessions.start(scope, sessionInput(request, accountId, false, now));
      return { kind: 'session' as const, started, user: await sessionUser(scope, accountId) };
    });
    // `next` was checked with safeNextPath when the sign-in started; the cookie is the person's own, so it is checked again here.
    const next = state.next === null || this.settings.publicUrl === null ? null : safeNextPath(state.next, this.settings.publicUrl);
    const where = next === null ? {} : { next };
    if (outcome.kind === 'mfa') return { mfa_required: true, mfa_ticket: outcome.ticket, ...where };
    return { ...deliverSession(response, this.settings, outcome.started, outcome.user), ...where };
  }

  // ---- helpers ----

  /**
   * T-434: sign-up, resend and forgot of one client (its address as the address limit of the foundation sees it, IPv6 by its /64, and
   * its IPv6 /48) share windows per hour. Over one: 429 rate_limited with Retry-After, whatever the address, before anything about it
   * is read.
   */
  #countClient(request: IncomingMessage, now: Date): void {
    this.clientWindows.check(request, now.getTime());
  }

  /**
   * After the answer of resend: a new code for an unconfirmed account within the budget of unconfirmed addresses, its audit entry in the
   * same transaction, and the mail after the COMMIT. An unknown or confirmed address: nothing.
   */
  async #resendLater(audit: RequestContext['audit'], email: string, now: Date): Promise<void> {
    const userId = await findUserIdByEmail(this.database, email);
    if (userId === null) return;
    const outcome = await this.database.user(userId, async (scope) => {
      const user = await scope.models.User.findOne({ where: { id: userId }, attributes: ['email', 'locale', 'emailVerifiedAt'], transaction: scope.transaction });
      if (user === null || user.emailVerifiedAt !== null) return null;
      if (!this.mail.admit('unconfirmed', userId, 'verify_code', now.getTime())) return null;
      const code = await this.#newEmailCode(scope, user.email, now);
      await audit.recordIn(scope, { action: 'auth.verifyEmailResend', objectType: 'email_code', objectId: userId, after: { purpose: 'verify-email' } });
      return { to: user.email, locale: user.locale, code };
    });
    if (outcome !== null) this.mail.send('unconfirmed', { kind: 'verify_code', ...outcome });
  }

  /**
   * After the answer of forgot: a reset link for an account within the cap of the account (an unconfirmed account counts with the
   * unconfirmed addresses), its audit entry in the same transaction, and the mail after the COMMIT. An unknown address: nothing.
   */
  async #forgotLater(audit: RequestContext['audit'], email: string, now: Date): Promise<void> {
    const userId = await findUserIdByEmail(this.database, email);
    if (userId === null) return;
    const outcome = await this.database.user(userId, async (scope) => {
      const { models, transaction } = scope;
      const user = await models.User.findOne({ where: { id: userId }, attributes: ['email', 'locale', 'emailVerifiedAt'], transaction });
      if (user === null) return null;
      const audience = audienceOf(user.emailVerifiedAt);
      if (!this.mail.admit(audience, userId, 'password_reset', now.getTime())) return null;
      const token = issueToken('passwordReset');
      const row = await models.PasswordResetToken.create({ userId, tokenHash: token.hash, expiresAt: after(now, AUTH_LIMITS.passwordResetMs) }, { transaction });
      await audit.recordIn(scope, { action: 'auth.passwordForgot', objectType: 'password_reset', objectId: row.id, after: { expires_at: row.expiresAt } });
      return { audience, to: user.email, locale: user.locale, token: token.token.expose() };
    });
    if (outcome === null) return;
    // In the fragment: never sent to a server, so not in access logs or a Referer (web follow-up T-164).
    const resetUrl = this.#link(`/reset-password#token=${encodeURIComponent(outcome.token)}`);
    this.mail.send(outcome.audience, { kind: 'password_reset', to: outcome.to, locale: outcome.locale, resetUrl, token: outcome.token });
  }

  /** A new email code of purpose verify-email; the previous live one stops working. Returns the code for the mail. */
  async #newEmailCode(scope: UserScope<ApiModels>, email: string, now: Date): Promise<string> {
    const { models, transaction, userId } = scope;
    await models.EmailCode.update({ consumedAt: now }, { where: { userId, purpose: 'verify-email', consumedAt: null }, transaction });
    const issued = issueEmailCode(this.keyring, { purpose: 'verify-email', userId, email });
    await models.EmailCode.create({ userId, purpose: 'verify-email', email, codeMac: issued.stored, expiresAt: after(now, AUTH_LIMITS.emailCodeMs) }, { transaction });
    return issued.code.expose();
  }

  async #setPassword(scope: UserScope<ApiModels>, passwordHash: string, now: Date): Promise<void> {
    const { models, transaction, userId } = scope;
    const values = { passwordHash, passwordChangedAt: now, failedPasswordAttempts: 0, passwordLockedUntil: null };
    const [updated] = await models.UserCredential.update(values, { where: { userId }, transaction });
    if (updated === 0) await models.UserCredential.create({ userId, ...values }, { transaction });
  }

  #link(path: string): string | null {
    return this.settings.publicUrl === null ? null : `${this.settings.publicUrl}${path}`;
  }
}

