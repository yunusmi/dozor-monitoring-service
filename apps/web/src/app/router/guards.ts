import { redirect } from '@tanstack/react-router';
import type { AppServices } from '../services';
import type { RouteAccess } from '../features/contract';
import { canAccess } from '../session/access';
import type { SessionState } from '../session/store';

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

/** C0 controls (browsers silently drop tab, LF and CR inside a URL), DEL and the backslash (read as a slash): none of them belongs in a return address. */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f\\]/;
const MAX_NEXT_LENGTH = 2000;

/**
 * A return address after sign-in must stay inside this app: a same-origin absolute path. The value is resolved against the own
 * origin the way a browser would, and only `path + search + hash` of the result is returned, so what is returned can never be
 * protocol-relative (`//host`) or carry a scheme. Anything doubtful is null, and the caller goes to the start page.
 */
export function safeNextPath(value: unknown, origin: string = window.location.origin): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_NEXT_LENGTH) return null;
  if (UNSAFE_CHARS.test(value) || !value.startsWith('/')) return null;
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  const result = `${url.pathname}${url.search}${url.hash}`;
  // dot segments (`/.//host`) can turn a path into `//host` only after resolving
  return result.startsWith('//') ? null : result;
}

/** The wizard where an account without a company creates or joins one (O2-O4), when a feature registers it (signed-in access). */
export const ONBOARDING_PATH = '/onboarding';

export interface GuardOptions {
  /** Path of the public sign-in route, when a feature provides one. */
  loginPath: string | null;
  /**
   * Path of the onboarding wizard, when a feature provides one (ONBOARDING_PATH with `signed-in` access): an account WITHOUT a company
   * that opens a page needing a role in one (a reload of `/`, a bookmark) is sent there by the guard instead of failing with
   * ForbiddenError (T-375 D4, T-374). A user with a company is never sent there: a role denial stays a denial.
   */
  onboardingPath: string | null;
}

/** No session: to the sign-in route (with a safe return address) or, without one, the built-in screen. A failed bootstrap: a retry screen. */
function noSession(state: SessionState, location: { href: string }, options: GuardOptions): never {
  if (state.status === 'error') throw new SessionLoadError(state.error);
  if (options.loginPath !== null) {
    const next = safeNextPath(location.href);
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- redirect() is thrown by design of the router
    throw redirect({ href: next === null || next === options.loginPath ? options.loginPath : `${options.loginPath}?next=${encodeURIComponent(next)}` });
  }
  throw new SignedOutError();
}

/** The session gate of the whole shell: waits for the bootstrap, then either lets the user in or goes to noSession. */
export async function requireSession(services: AppServices, location: { href: string }, options: GuardOptions): Promise<void> {
  const state = await services.session.ready();
  if (state.status === 'authenticated') return;
  noSession(state, location, options);
}

/**
 * Access check of one route. Runs before the lazy screen is fetched, so a forbidden screen's code is not even downloaded.
 * It also covers routes in the BARE layout (onboarding), which have no session gate of their own: no session is "sign in", a failed
 * bootstrap is "retry", and only an authenticated user without the right is "no access".
 */
export async function requireAccess(services: AppServices, access: RouteAccess, location: { href: string }, options: GuardOptions): Promise<void> {
  if (access.kind === 'public') return;
  const state = await services.session.ready();
  if (state.status !== 'authenticated') noSession(state, location, options);
  if (canAccess(access, state)) return;
  if (state.company === null && access.kind === 'role' && options.onboardingPath !== null) {
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- redirect() is thrown by design of the router
    throw redirect({ href: options.onboardingPath, replace: true });
  }
  throw new ForbiddenError();
}
