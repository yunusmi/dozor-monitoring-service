// Shared steps of the flows that end in a session, and small readers of the request.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ApiError } from '../../app/index.ts';
import { clientOf, deviceOf, ipOf, serializeCookie, sessionCookieName, setCookieOnSuccess, userAgentOf } from './http.ts';
import type { SessionStart, SessionUserView, StartedSession } from './sessions.ts';
import type { AuthSettings } from './settings.ts';

export type SessionBody = { user: SessionUserView; tokens?: { access_token: string; refresh_token: string; expires_in: number } };

/** Who and where, for a new session row. */
export function sessionInput(request: IncomingMessage, userId: string, remember: boolean, now: Date): SessionStart {
  return {
    userId,
    client: clientOf(request.headers),
    remember,
    ip: ipOf(request),
    userAgent: userAgentOf(request.headers),
    device: deviceOf(request.headers),
    now,
  };
}

/** The web client gets the cookie (only with a 2xx answer), an app gets the tokens in the body. */
export function deliverSession(response: ServerResponse, settings: AuthSettings, started: StartedSession, user: SessionUserView): SessionBody {
  if (started.cookie !== null) {
    setCookieOnSuccess(response, serializeCookie(sessionCookieName(settings), started.cookie.value, settings, { maxAgeSeconds: started.cookie.maxAgeSeconds }));
  }
  return started.tokens === null ? { user } : { user, tokens: started.tokens };
}

/** Clears the session cookie on this answer, whatever its status. */
export function clearSessionCookie(response: ServerResponse, settings: AuthSettings): void {
  const cookie = serializeCookie(sessionCookieName(settings), '', settings, { maxAgeSeconds: 0 });
  const existing = response.getHeader('set-cookie');
  const list = existing === undefined ? [] : Array.isArray(existing) ? existing.map(String) : [String(existing)];
  response.setHeader('set-cookie', [...list, cookie]);
}

/** `ru` unless the browser's first language is English (Q-62 answer 7: language from the browser at sign-up, default ru). */
export function localeOf(request: IncomingMessage): 'ru' | 'en' {
  const header = request.headers['accept-language'];
  if (typeof header !== 'string') return 'ru';
  const first = header.split(',')[0]?.trim().toLowerCase() ?? '';
  return first.startsWith('en') ? 'en' : 'ru';
}

/** account_locked with the seconds of the lock left. */
export function lockedError(ms: number): ApiError {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  return new ApiError('account_locked', 'too many failed attempts, try again later', { headers: { 'retry-after': String(seconds) } });
}

export const invalidCredentials = (): ApiError => new ApiError('invalid_credentials', 'the email or the password is wrong');

/** Header of the tries left after a wrong second factor, until the error body has a field for it (request for contracts). */
export const ATTEMPTS_LEFT_HEADER = 'x-dozor-attempts-left';

export function invalidCode(attemptsLeft?: number): ApiError {
  return new ApiError('invalid_code', 'the code is not valid', {
    field: 'body.code',
    ...(attemptsLeft === undefined ? {} : { headers: { [ATTEMPTS_LEFT_HEADER]: String(attemptsLeft) } }),
  });
}
