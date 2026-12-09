// `POST /invites/{token}/accept` (public): the binding of the company part (accept.ts) to the sign-in of T-030.
//   - Without a session: `name` and `password` make the account of the invited address, confirmed (the link came to that mailbox), and
//     a session starts: the cookie for the web, access and refresh tokens in the body for the apps (`X-Dozor-Client`), as at sign-in.
//     An address that already has a CONFIRMED account is refused (409): sign in first, or reset the password; nothing of that account
//     changes. An address whose account was never confirmed (T-254) is taken over by the invitee, by the rules of T-030 for a proof of
//     the mailbox (verify-email, OAuth link, reset): that sign-up was made by whoever typed the address, maybe not its owner
//     (pre-hijack). The invite link came to the mailbox, so it is such a proof: the account gets the name and the password of this
//     request and is confirmed; everything the sign-up set up goes (password, second factor, OAuth identities, reset links, email
//     and pairing codes, sessions, push devices and contacts). The answer is the same as for a new account; only a confirmed address answers 409, so the route
//     tells no more about an address than before (less: unconfirmed and no account now answer alike).
//   - Signed in (session cookie, or the access token of an app): the invite joins that account, which must have the invited address;
//     no name or password, no new session (the answer names the account).
// The token: only its SHA-256 is looked up (lookup scope `hash`), and compared again in constant time; it is never logged or stored.
// Unknown, expired, used, replaced, resent and revoked invites all answer token_invalid. Every refused try counts per client address
// (acceptThrottleKey: trusted proxies followed, IPv6 by /64) in this process (5 within 15 minutes lock that address for 15 minutes, 429): a token has 256 random bits, the count stops scripted noise and
// the argon2 work of wrong tries. The account, the membership, the session and the audit entries are ONE transaction (tenant scope of
// the invite's company with app.user_id of the account), committed after the answer passed its checks.
// An acceptance racing the sender leaving or being removed is serialised on the company row (accept.ts); should Postgres still end one
// of them with a deadlock, the answer is 409 conflict and nothing is kept.
// `GET /invites/{token}` (public, T-250): the preview of web A5 (preview.ts). The same token lookup, the same rules without locks, the
// same token_invalid for every unusable link and the SAME counter and key of refused tries as the acceptance; `Cache-Control: no-store`.
// On both routes a cross-site request is refused (403) before the counter, so another site cannot lock its visitors out.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Inject, Req, Res } from '@nestjs/common';
import { invitesAccept, invitesPreview } from '@dozor/contracts/orgs';
import type { PasswordHasher } from '@dozor/crypto/password';
import { parseToken } from '@dozor/crypto/tokens';
import { type TenantScope, type UserScope, uuidv7 } from '@dozor/database/client';
import { addressKey, ApiError, type ApiModels, Ctx, type PublicScopes, readCookie, type RequestContext, Route } from '../../app/index.ts';
import { bearerValue } from '../auth/authenticators.ts';
import { assertCookieRequestAllowed, assertNotCrossSite, sessionCookieName } from '../auth/http.ts';
import { assertNewPassword, hashPassword } from '../auth/passwords.ts';
import { SESSION_EVENTS, type SessionEvents } from '../auth/realtime.ts';
import { clearSessionCookie, deliverSession, localeOf, sessionInput } from '../auth/respond.ts';
import { SessionService, sessionUser, voidPendingProofs } from '../auth/sessions.ts';
import type { AuthSettings } from '../auth/settings.ts';
import type { LoginThrottle } from '../auth/throttle.ts';
import { AUTH_SETTINGS, PASSWORD_HASHER } from '../auth/tokens.ts';
import { acceptInvite, noInvite, sameHash } from './accept.ts';
import { ACCESS_CHANGES, type AccessChanges } from './access-changes.ts';
import { type PreviewEmail, previewInvite } from './preview.ts';

/** The counter of refused acceptances and previews (LoginThrottle of the sign-in module, an instance of its own). */
export const ACCEPT_THROTTLE = Symbol('dozor.orgs.accept-throttle');
/** How the preview shows the invited address (PreviewEmail of preview.ts); given to the module explicitly. */
export const PREVIEW_EMAIL = Symbol('dozor.orgs.preview-email');

/** The answers that count as a refused try: a token that is not usable, or a signed-in account of another address. */
const COUNTED = new Set(['token_invalid', 'forbidden']);

interface FoundInvite {
  readonly id: string;
  readonly hash: Buffer;
  readonly orgId: string;
  readonly email: string;
}

/**
 * The account of an invited address: none, one whose address was never confirmed (made by a sign-up, maybe not by the mailbox owner),
 * or a confirmed one. Only the last one is refused.
 */
export type AddressAccount = { readonly kind: 'none' } | { readonly kind: 'unconfirmed'; readonly userId: string } | { readonly kind: 'confirmed' };

/** What the invitee gives the account (the address is the invite's). */
interface NewOwner {
  /** The address of the invite: the locked row must still have it. */
  readonly email: string;
  readonly name: string;
  readonly locale: 'ru' | 'en';
  readonly passwordHash: string;
}

const addressTaken = (): ApiError => new ApiError('conflict', 'this address already has an account: sign in, then accept the invite');

/**
 * The account of the invited address, read before the writing scope (public-scopes.ts). The lookup scope `email` sees exactly the row
 * of that address (citext: case-insensitive).
 */
export async function addressAccount(scopes: PublicScopes, email: string): Promise<AddressAccount> {
  return scopes.lookup('email', email, async ({ models, transaction }): Promise<AddressAccount> => {
    const row = await models.User.findOne({ where: { email }, attributes: ['id', 'emailVerifiedAt'], transaction });
    if (row === null) return { kind: 'none' };
    return row.emailVerifiedAt === null ? { kind: 'unconfirmed', userId: row.id } : { kind: 'confirmed' };
  });
}

/**
 * The invitee takes over the unconfirmed account of the address (`scope.userId`), in the transaction of the acceptance. The row is
 * locked and read again: confirmed since the lookup (verify-email, a reset or an OAuth link of the mailbox owner won the race), it is
 * refused like any confirmed address and nothing changes; an address that is no longer the invite's (case-insensitive, as citext)
 * is refused the same way. Otherwise, as the OAuth link of T-030 does with an unconfirmed account: the name, the locale and the
 * password of this request, the address confirmed, and nothing of the sign-up survives (its password, any second factor and backup
 * codes, OAuth identities, reset links, email and pairing codes, sessions and refresh tokens, push devices and contacts). Returns
 * the number of sessions ended.
 * A reset or verify-email of the same account at the same moment takes its rows in another order: Postgres may end one of the two
 * with a deadlock (40P01), answered 409 conflict with nothing kept; the other one wins, and a retry sees its outcome.
 */
export async function takeOverUnconfirmed(scope: UserScope<ApiModels>, owner: NewOwner, sessions: SessionService, now: Date): Promise<number> {
  const { models, transaction, userId } = scope;
  const row = await models.User.findOne({ where: { id: userId }, attributes: ['id', 'email', 'emailVerifiedAt'], transaction, lock: transaction.LOCK.UPDATE });
  if (row === null || row.email.toLowerCase() !== owner.email.toLowerCase()) throw new ApiError('conflict', 'the account of this address changed meanwhile, try again');
  if (row.emailVerifiedAt !== null) throw addressTaken();
  const [confirmed] = await models.User.update(
    { name: owner.name, locale: owner.locale, timezone: 'Europe/Moscow', emailVerifiedAt: now },
    { where: { id: userId, emailVerifiedAt: null }, transaction },
  );
  if (confirmed !== 1) throw addressTaken();
  const credentials = {
    passwordHash: owner.passwordHash,
    passwordChangedAt: now,
    failedPasswordAttempts: 0,
    passwordLockedUntil: null,
    totpSecretEnc: null,
    totpEnabledAt: null,
    totpLastStep: null,
    failedMfaAttempts: 0,
    mfaLockedUntil: null,
  };
  const [updated] = await models.UserCredential.update(credentials, { where: { userId }, transaction });
  if (updated === 0) await models.UserCredential.create({ userId, passwordHash: owner.passwordHash, passwordChangedAt: now }, { transaction });
  await models.BackupCode.destroy({ where: { userId }, transaction });
  await models.UserIdentity.destroy({ where: { userId }, transaction });
  await models.PairingCode.update({ usedAt: now }, { where: { userId, usedAt: null }, transaction });
  // Push devices and contacts are tables of the ops models (not the API's): by statements of the scope, as /me/devices does.
  await scope.query('DELETE FROM devices WHERE user_id = $1', [userId]);
  await scope.query('DELETE FROM user_contacts WHERE user_id = $1', [userId]);
  await voidPendingProofs(scope, now);
  return sessions.revokeAll(scope, now, null);
}

function scopesOf(ctx: RequestContext): PublicScopes {
  if (ctx.scopes === null) throw new ApiError('internal', 'a public route has request-owned scopes');
  return ctx.scopes;
}

/** The tenant scope with app.user_id seen as the account scope of that user (sessions, credentials, account audit). */
export function accountScopeOf(scope: TenantScope<ApiModels>, userId: string): UserScope<ApiModels> {
  return { models: scope.models, transaction: scope.transaction, query: scope.query, savepoint: scope.savepoint, userId };
}

/**
 * The key of the refused tries: the client address as the address limit of the foundation sees it (Express `request.ip`, which
 * follows TRUSTED_PROXIES, else the socket), an IPv6 address by its /64 (one subscriber rotating inside its block is one key).
 */
export function acceptThrottleKey(request: IncomingMessage): string {
  const ip: unknown = Reflect.get(request, 'ip');
  return `invite-accept:${addressKey(typeof ip === 'string' ? ip : request.socket.remoteAddress)}`;
}

function rateLimited(ms: number): ApiError {
  return new ApiError('rate_limited', 'too many attempts, try again later', { headers: { 'retry-after': String(Math.max(1, Math.ceil(ms / 1000))) } });
}

@Controller()
export class AcceptInviteController {
  constructor(
    @Inject(AUTH_SETTINGS) private readonly settings: AuthSettings,
    @Inject(PASSWORD_HASHER) private readonly hasher: PasswordHasher,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(ACCEPT_THROTTLE) private readonly throttle: LoginThrottle,
    @Inject(ACCESS_CHANGES) private readonly access: AccessChanges,
    @Inject(PREVIEW_EMAIL) private readonly previewEmail: PreviewEmail,
    @Inject(SESSION_EVENTS) private readonly events: SessionEvents,
  ) {}

  @Route(invitesAccept)
  async accept(@Ctx() ctx: RequestContext<typeof invitesAccept>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): Promise<unknown> {
    // Before the counter (T-250 review): a cross-site request is refused and never counted (see `preview`).
    assertNotCrossSite(request.headers);
    return this.#counted(request, ctx.now, () => this.#accept(ctx, request, response));
  }

  /**
   * `GET /invites/{token}` (web A5): what the link offers. The same lookup, the same rules and the same refused-try counter as the
   * acceptance (one budget per client address for both routes), so the preview is no cheaper way to test tokens than accepting them.
   * A successful preview forgets nothing: the holder of one good link cannot reset the count between guesses.
   * A cross-site request (`Sec-Fetch-Site` or `Origin` of another site) is refused BEFORE the counter and before any lookup: a page of
   * another site with five `<img src=".../invites/junk">` would otherwise lock its visitor's address (or a whole NAT, or an IPv6 /64)
   * out of preview and acceptance. The refusal (403 forbidden) says nothing about the token. A script that sends no such header is
   * counted as before.
   */
  @Route(invitesPreview)
  async preview(@Ctx() ctx: RequestContext<typeof invitesPreview>, @Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse): Promise<unknown> {
    // The answer is about one link and its person: kept by no cache.
    response.setHeader('cache-control', 'no-store');
    assertNotCrossSite(request.headers);
    return this.#counted(request, ctx.now, async () => {
      const scopes = scopesOf(ctx);
      const invite = await this.#findInvite(scopes, ctx.params.token, ctx.now);
      return scopes.tenant(invite.orgId, {}, (scope) => previewInvite(scope, invite.id, invite.hash, ctx.now, this.previewEmail));
    });
  }

  /** A locked client address is 429 before any work; a refused try (COUNTED) counts against it. */
  async #counted(request: IncomingMessage, now: Date, run: () => Promise<unknown>): Promise<unknown> {
    const key = acceptThrottleKey(request);
    const locked = this.throttle.lockedFor(key, now.getTime());
    if (locked > 0) throw rateLimited(locked);
    try {
      return await run();
    } catch (error) {
      if (error instanceof ApiError && COUNTED.has(error.code)) this.throttle.fail(key, now.getTime());
      throw error;
    }
  }

  async #accept(ctx: RequestContext<typeof invitesAccept>, request: IncomingMessage, response: ServerResponse): Promise<unknown> {
    const scopes = scopesOf(ctx);
    const now = ctx.now;
    // Every read goes before the writing scope (public-scopes.ts): the invite, the caller's session, the address.
    const invite = await this.#findInvite(scopes, ctx.params.token, now);
    const signedIn = await this.#signedIn(request, response, now);
    const record = (scope: TenantScope<ApiModels>, entry: Parameters<typeof ctx.audit.recordIn>[1]): Promise<void> => ctx.audit.recordIn(scope, entry);
    const { name, password } = ctx.body;

    if (signedIn !== null) {
      if (name !== undefined || password !== undefined) {
        throw new ApiError('validation_failed', 'signed in: the invite joins this account, without a name or a password', { field: name === undefined ? 'body.password' : 'body.name' });
      }
      const user = await scopes.tenant(invite.orgId, { userId: signedIn }, async (scope) => {
        await acceptInvite(scope, signedIn, invite.id, invite.hash, now, record);
        return sessionUser(accountScopeOf(scope, signedIn), signedIn);
      });
      this.access.accessChanged(ctx, invite.orgId, signedIn);
      return { user };
    }

    if (name === undefined) throw new ApiError('validation_failed', 'a name is needed for the new account', { field: 'body.name' });
    if (password === undefined) throw new ApiError('validation_failed', 'a password is needed for the new account', { field: 'body.password' });
    assertNotCrossSite(request.headers);
    // The address of the invite is the address of the account (not editable). A confirmed account is not taken over (sign in first);
    // an unconfirmed one is (see the top). Checked before the password work: a confirmed address costs no argon2 hash.
    const existing = await addressAccount(scopes, invite.email);
    if (existing.kind === 'confirmed') throw addressTaken();
    assertNewPassword(password, invite.email);
    const passwordHash = await hashPassword(this.hasher, password);
    const userId = existing.kind === 'unconfirmed' ? existing.userId : uuidv7(now.getTime());
    const locale = localeOf(request);
    const outcome = await scopes.tenant(invite.orgId, { userId }, async (scope) => {
      const { models, transaction } = scope;
      const account = accountScopeOf(scope, userId);
      let ended = 0;
      if (existing.kind === 'unconfirmed') {
        ended = await takeOverUnconfirmed(account, { email: invite.email, name, locale, passwordHash }, this.sessions, now);
      } else {
        // A second acceptance of the same address at once fails on the unique address (409), and on the conditional accepted_at.
        await models.User.create({ id: userId, email: invite.email, name, locale, timezone: 'Europe/Moscow', emailVerifiedAt: now }, { transaction });
        await models.UserCredential.create({ userId, passwordHash, passwordChangedAt: now }, { transaction });
      }
      const after = existing.kind === 'unconfirmed' ? { took_over: 'unconfirmed_address', sessions_ended: ended } : {};
      await ctx.audit.recordIn(account, { action: 'auth.signup', objectType: 'user', objectId: userId, after: { locale, email_verified: true, via: 'invite', ...after } });
      await acceptInvite(scope, userId, invite.id, invite.hash, now, record);
      const started = await this.sessions.start(account, sessionInput(request, userId, false, now));
      return { started, user: await sessionUser(account, userId), ended };
    });
    // The sockets of the ended sign-up sessions check again after the COMMIT.
    if (outcome.ended > 0) this.events.sessionEnded(ctx, userId);
    this.access.accessChanged(ctx, invite.orgId, userId);
    return deliverSession(response, this.settings, outcome.started, outcome.user);
  }

  /** The invite of the token, usable now; anything else is token_invalid, the same for every reason. */
  async #findInvite(scopes: PublicScopes, token: string, now: Date): Promise<FoundInvite> {
    const parsed = parseToken(token, 'invite');
    if (parsed === null) throw noInvite();
    const hash = Buffer.from(parsed.hash);
    const found = await scopes.lookup('hash', parsed.hash, async ({ models, transaction }) => {
      const row = await models.Invite.findOne({ where: { tokenHash: hash }, attributes: ['id', 'orgId', 'email', 'tokenHash', 'expiresAt', 'acceptedAt'], transaction });
      if (row === null || !sameHash(row.tokenHash, hash)) return null;
      if (row.acceptedAt !== null || row.expiresAt.getTime() <= now.getTime()) return null;
      return { id: row.id, hash, orgId: row.orgId, email: row.email };
    });
    if (found === null) throw noInvite();
    return found;
  }

  /**
   * The account of the caller, or null for nobody. The rules of the authenticators: an Authorization header decides alone (only the
   * access token of an app), a cookie is checked against cross-site requests first; a credential that is there but not valid is 401
   * (and a stale cookie is cleared on that answer, so the next try is a plain one).
   */
  async #signedIn(request: IncomingMessage, response: ServerResponse, now: Date): Promise<string | null> {
    if (request.headers.authorization !== undefined) {
      const value = bearerValue(request.headers.authorization);
      if (value === null || !value.startsWith('dz_at_')) throw new ApiError('unauthenticated', 'not signed in');
      return (await this.sessions.authenticate('access', value, now)).userId;
    }
    const cookie = readCookie(request.headers.cookie, sessionCookieName(this.settings));
    if (cookie === undefined || cookie === '') return null;
    assertCookieRequestAllowed(request.method ?? 'POST', request.headers);
    try {
      return (await this.sessions.authenticate('session', cookie, now)).userId;
    } catch (error) {
      clearSessionCookie(response, this.settings);
      throw error;
    }
  }
}
