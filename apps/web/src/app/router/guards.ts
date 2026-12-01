import { redirect } from '@tanstack/react-router';
import type { AppServices } from '../services';
import type { RouteAccess } from '../features/contract';
import { canAccess } from '../session/access';

export class ForbiddenError extends Error {
  constructor() {
    super('forbidden');
    this.name = 'ForbiddenError';
  }
}

/** No session and the app has no sign-in route to send the user to: the built-in "sign in required" screen is shown. */
export class SignedOutError extends Error {
  constructor() {
    super('signed out');
    this.name = 'SignedOutError';
  }
}

export class SessionLoadError extends Error {
  constructor(cause: unknown) {
    super('session could not be loaded', { cause });
    this.name = 'SessionLoadError';
  }
}

/** Only a same-origin absolute path may be a return address: `//evil.test` and `https://...` are not. */
export function safeNextPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  return value.length > 2000 ? null : value;
}

export interface GuardOptions {
  /** Path of the public sign-in route, when a feature provides one. */
  loginPath: string | null;
}

/** The session gate of the whole shell: waits for the bootstrap; no session -> sign-in route (with a return address) or SignedOutError. */
export async function requireSession(services: AppServices, location: { href: string }, options: GuardOptions): Promise<void> {
  const state = await services.session.ready();
  if (state.status === 'authenticated') return;
  if (state.status === 'error') throw new SessionLoadError(state.error);
  if (options.loginPath !== null) {
    const next = safeNextPath(location.href);
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- redirect() is thrown by design of the router
    throw redirect({ href: next === null || next === options.loginPath ? options.loginPath : `${options.loginPath}?next=${encodeURIComponent(next)}` });
  }
  throw new SignedOutError();
}

/** Role check of one route. Runs before the lazy screen is fetched, so a forbidden screen's code is not even downloaded. */
export async function requireAccess(services: AppServices, access: RouteAccess): Promise<void> {
  if (access.kind === 'public') return;
  const state = await services.session.ready();
  if (!canAccess(access, state)) throw new ForbiddenError();
}
