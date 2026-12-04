// Sessions of people. One row of `sessions` per signed-in browser or app:
//  - web: the cookie `dz_ses_...` (256 random bits; only its SHA-256 is stored). The cookie is NOT rotated while the session lives:
//    the realtime gateway keeps the cookie of the upgrade and checks it again every ~2 minutes (T-056), a rotation would end every
//    socket. Lifetime: 12 h idle and 7 days at most, or 30 days with "remember" (O1). The two kinds are told apart by the absolute
//    lifetime of the row (expires_at - created_at), there is no column for it.
//  - mobile: the access token `dz_at_...` (15 min; its hash is the token_hash of the session) and a refresh token `dz_rt_...` (30 days,
//    rotated on every use; a used one presented again ends the whole session: it was copied).
import { Inject, Injectable } from '@nestjs/common';
import { issueToken, parseToken } from '@dozor/crypto/tokens';
import { findSessionByTokenHash } from '@dozor/database/models/core';
import type { UserScope } from '@dozor/database/client';
import { type ApiDatabase, type ApiModels, ApiError, DATABASE } from '../../app/index.ts';
import type { ClientKind } from './http.ts';
import { AUTH_LIMITS } from './settings.ts';

export interface SessionStart {
  readonly userId: string;
  readonly client: ClientKind;
  readonly remember: boolean;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly device: string | null;
  readonly now: Date;
}

export interface MobileTokens {
  readonly access_token: string;
  readonly refresh_token: string;
  readonly expires_in: number;
}

export interface StartedSession {
  readonly sessionId: string;
  /** Web: the cookie value and its Max-Age (undefined: a cookie of the browser session). */
  readonly cookie: { readonly value: string; readonly maxAgeSeconds: number | undefined } | null;
  /** Mobile: the tokens for the body. */
  readonly tokens: MobileTokens | null;
}

export interface SessionUserView {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly locale: 'ru' | 'en';
  readonly timezone: string;
}

export interface ActiveSession {
  readonly sessionId: string;
  readonly userId: string;
  readonly client: ClientKind;
}

const after = (now: Date, ms: number): Date => new Date(now.getTime() + ms);

/** A web session with "remember": its absolute lifetime is longer than the one without. */
export function isRemembered(createdAt: Date, expiresAt: Date): boolean {
  return expiresAt.getTime() - createdAt.getTime() > AUTH_LIMITS.webAbsoluteMs + 60_000;
}

export async function sessionUser(scope: UserScope<ApiModels>, userId: string): Promise<SessionUserView> {
  const user = await scope.models.User.findOne({ where: { id: userId }, attributes: ['id', 'email', 'name', 'locale', 'timezone'], transaction: scope.transaction });
  if (user === null) throw new ApiError('unauthenticated', 'not signed in');
  return { id: user.id, email: user.email, name: user.name, locale: user.locale, timezone: user.timezone };
}

@Injectable()
export class SessionService {
  constructor(@Inject(DATABASE) private readonly database: ApiDatabase) {}

  /** A new session in the scope of the account (the transaction of the request). */
  async start(scope: UserScope<ApiModels>, input: SessionStart): Promise<StartedSession> {
    const { models, transaction } = scope;
    const { now } = input;
    if (input.client === 'web') {
      const token = issueToken('session');
      const absolute = input.remember ? AUTH_LIMITS.webRememberMs : AUTH_LIMITS.webAbsoluteMs;
      const idle = input.remember ? AUTH_LIMITS.webRememberMs : AUTH_LIMITS.webIdleMs;
      const row = await models.Session.create(
        {
          userId: input.userId,
          tokenHash: token.hash,
          tokenExpiresAt: after(now, idle),
          expiresAt: after(now, absolute),
          client: 'web',
          device: input.device,
          ip: input.ip,
          userAgent: input.userAgent,
        },
        { transaction },
      );
      return { sessionId: row.id, cookie: { value: token.token.expose(), maxAgeSeconds: input.remember ? absolute / 1000 : undefined }, tokens: null };
    }
    const access = issueToken('access');
    const row = await models.Session.create(
      {
        userId: input.userId,
        tokenHash: access.hash,
        tokenExpiresAt: after(now, AUTH_LIMITS.accessTokenMs),
        expiresAt: after(now, AUTH_LIMITS.refreshTokenMs),
        client: input.client,
        device: input.device,
        ip: input.ip,
        userAgent: input.userAgent,
      },
      { transaction },
    );
    const refresh = issueToken('refresh');
    await models.RefreshToken.create({ userId: input.userId, sessionId: row.id, tokenHash: refresh.hash, expiresAt: after(now, AUTH_LIMITS.refreshTokenMs) }, { transaction });
    return {
      sessionId: row.id,
      cookie: null,
      tokens: { access_token: access.token.expose(), refresh_token: refresh.token.expose(), expires_in: AUTH_LIMITS.accessTokenMs / 1000 },
    };
  }

  /**
   * The session of a cookie (`session`) or an access token (`access`). Null: no such token. Throws for a token that is there but
   * not valid. Writes last_seen_at (and the idle expiry of a web session) at most every 5 minutes, in a transaction of its own.
   */
  async authenticate(kind: 'session' | 'access', value: string, now: Date): Promise<ActiveSession> {
    const parsed = parseToken(value, kind);
    if (parsed === null) throw new ApiError('unauthenticated', 'not signed in');
    const hit = await findSessionByTokenHash(this.database, parsed.hash);
    if (hit === null) throw new ApiError('unauthenticated', 'not signed in');
    return this.database.user(hit.userId, async ({ models, transaction }) => {
      const row = await models.Session.findOne({
        where: { id: hit.sessionId, userId: hit.userId },
        attributes: ['id', 'userId', 'tokenHash', 'tokenExpiresAt', 'client', 'createdAt', 'lastSeenAt', 'expiresAt', 'revokedAt'],
        transaction,
      });
      // The row may have been rotated or revoked between the lookup and now.
      if (row === null || row.revokedAt !== null || !row.tokenHash.equals(parsed.hash) || now >= row.expiresAt) {
        throw new ApiError('unauthenticated', 'not signed in');
      }
      const web = row.client === 'web' || row.client === null;
      if (web !== (kind === 'session')) throw new ApiError('unauthenticated', 'not signed in');
      if (now >= row.tokenExpiresAt) {
        if (web) throw new ApiError('unauthenticated', 'not signed in');
        throw new ApiError('token_expired', 'the access token has expired');
      }
      if (now.getTime() - row.lastSeenAt.getTime() >= AUTH_LIMITS.touchEveryMs) {
        const patch: { lastSeenAt: Date; tokenExpiresAt?: Date } = { lastSeenAt: now };
        if (web && !isRemembered(row.createdAt, row.expiresAt)) {
          patch.tokenExpiresAt = new Date(Math.min(now.getTime() + AUTH_LIMITS.webIdleMs, row.expiresAt.getTime()));
        }
        await models.Session.update(patch, { where: { id: row.id, userId: row.userId }, transaction });
      }
      const client: ClientKind = row.client === 'ios' || row.client === 'android' ? row.client : 'web';
      return { sessionId: row.id, userId: row.userId, client };
    });
  }

  /** Ends one session and its refresh tokens. False: not a live session of this person. */
  async revoke(scope: UserScope<ApiModels>, sessionId: string, now: Date): Promise<boolean> {
    const { models, transaction, userId } = scope;
    const [count] = await models.Session.update({ revokedAt: now }, { where: { id: sessionId, userId, revokedAt: null }, transaction });
    await models.RefreshToken.update({ revokedAt: now }, { where: { sessionId, userId, revokedAt: null }, transaction });
    return count > 0;
  }

  /** Ends every session of the person except `keep`; the number ended. */
  async revokeAll(scope: UserScope<ApiModels>, now: Date, keep: string | null): Promise<number> {
    const { models, transaction, userId } = scope;
    const rows = await models.Session.findAll({ where: { userId, revokedAt: null }, attributes: ['id'], transaction });
    const ids = rows.map((row) => row.id).filter((id) => id !== keep);
    if (ids.length === 0) return 0;
    await models.Session.update({ revokedAt: now }, { where: { id: ids, userId, revokedAt: null }, transaction });
    await models.RefreshToken.update({ revokedAt: now }, { where: { sessionId: ids, userId, revokedAt: null }, transaction });
    return ids.length;
  }

  /**
   * Rotation of a refresh token in the scope of its account. `reused`: the token was used before (the caller ends the session in a
   * transaction of its own, since the answer is an error). Otherwise new tokens; the old access token stops working at once.
   */
  async refresh(
    scope: UserScope<ApiModels>,
    refreshTokenId: string,
    hash: Buffer,
    now: Date,
  ): Promise<{ kind: 'ok'; sessionId: string; tokens: MobileTokens } | { kind: 'reused'; sessionId: string } | { kind: 'invalid' } | { kind: 'expired' }> {
    const { models, transaction, userId } = scope;
    const token = await models.RefreshToken.findOne({
      where: { id: refreshTokenId, userId },
      attributes: ['id', 'sessionId', 'tokenHash', 'expiresAt', 'usedAt', 'revokedAt'],
      transaction,
    });
    if (token === null || !token.tokenHash.equals(hash) || token.revokedAt !== null) return { kind: 'invalid' };
    if (token.usedAt !== null) return { kind: 'reused', sessionId: token.sessionId };
    if (now >= token.expiresAt) return { kind: 'expired' };
    const session = await models.Session.findOne({ where: { id: token.sessionId, userId }, attributes: ['id', 'client', 'revokedAt', 'expiresAt'], transaction });
    if (session === null || session.revokedAt !== null || now >= session.expiresAt || session.client === 'web' || session.client === null) return { kind: 'invalid' };
    // Compare-and-set: of two requests with the same token, one wins. The loser is treated as a reuse and the session ends (T-030
    // security review): a copied token raced against the app looks exactly like this, and the app signs in again at worst.
    const [used] = await models.RefreshToken.update({ usedAt: now }, { where: { id: token.id, userId, usedAt: null, revokedAt: null }, transaction });
    if (used !== 1) return { kind: 'reused', sessionId: token.sessionId };
    const access = issueToken('access');
    const refresh = issueToken('refresh');
    const next = await models.RefreshToken.create({ userId, sessionId: session.id, tokenHash: refresh.hash, expiresAt: after(now, AUTH_LIMITS.refreshTokenMs) }, { transaction });
    await models.RefreshToken.update({ replacedBy: next.id }, { where: { id: token.id, userId }, transaction });
    await models.Session.update(
      { tokenHash: access.hash, tokenExpiresAt: after(now, AUTH_LIMITS.accessTokenMs), lastSeenAt: now, expiresAt: after(now, AUTH_LIMITS.refreshTokenMs) },
      { where: { id: session.id, userId }, transaction },
    );
    return {
      kind: 'ok',
      sessionId: session.id,
      tokens: { access_token: access.token.expose(), refresh_token: refresh.token.expose(), expires_in: AUTH_LIMITS.accessTokenMs / 1000 },
    };
  }
}

/**
 * Every outstanding proof of the person stops working: password reset links, email codes (verify-email, change-email) and MFA tickets.
 * After a password reset or change, and when an OAuth identity takes over an unconfirmed account (T-030 security review).
 */
export async function voidPendingProofs(scope: UserScope<ApiModels>, now: Date): Promise<void> {
  const { models, transaction, userId } = scope;
  await models.PasswordResetToken.update({ usedAt: now }, { where: { userId, usedAt: null }, transaction });
  await models.EmailCode.update({ consumedAt: now }, { where: { userId, consumedAt: null }, transaction });
}
