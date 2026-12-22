// The two ways a person is recognised (contracts `USER`): the cookie session of the web app and the bearer access token of the apps.
// Both answer null when their credential is not in the request, so that the next way of the descriptor is asked; a credential that
// is there but not valid throws (the guard never falls through to another way then).
import { Inject, Injectable } from '@nestjs/common';
import { type AuthRequest, type Authenticator, CLOCK, type Clock, type Principal } from '../../app/index.ts';
import { assertCookieRequestAllowed, sessionCookieName } from './http.ts';
import { AUTH_SETTINGS } from './tokens.ts';
import { SessionService } from './sessions.ts';
import type { AuthSettings } from './settings.ts';

const BEARER = /^Bearer[ \t]+(\S+)[ \t]*$/i;
const ACCESS_PREFIX = 'dz_at_';

/** The value of `Authorization: Bearer <value>`, or null. */
export function bearerValue(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') return null;
  return BEARER.exec(header)?.[1] ?? null;
}

@Injectable()
export class SessionAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  readonly #cookie: string;

  constructor(
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUTH_SETTINGS) settings: AuthSettings,
  ) {
    this.#cookie = sessionCookieName(settings);
  }

  async authenticate(request: AuthRequest): Promise<Principal | null> {
    // An Authorization header decides alone (the apps; API tokens): a stale cookie in the same request can neither hide nor replace it.
    if (request.headers.authorization !== undefined) return null;
    const value = request.cookie(this.#cookie);
    if (value === undefined || value === '') return null;
    // CSRF before the database: the same answer for a valid and a forged cookie.
    assertCookieRequestAllowed(request.method, request.headers);
    const session = await this.sessions.authenticate('session', value, this.clock());
    return { kind: 'user', userId: session.userId, via: 'session', sessionId: session.sessionId, source: 'web', secondFactor: session.secondFactor };
  }
}

@Injectable()
export class BearerAuthenticator implements Authenticator {
  readonly kind = 'bearer' as const;

  constructor(
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async authenticate(request: AuthRequest): Promise<Principal | null> {
    const value = bearerValue(request.headers.authorization);
    // Only access tokens of the apps; API tokens (dz_ci_, dz_tf_, dz_rd_) and agents go to their own authenticators (T-150).
    if (value === null || !value.startsWith(ACCESS_PREFIX)) return null;
    const session = await this.sessions.authenticate('access', value, this.clock());
    return { kind: 'user', userId: session.userId, via: 'bearer', sessionId: session.sessionId, source: session.client, secondFactor: session.secondFactor };
  }
}
