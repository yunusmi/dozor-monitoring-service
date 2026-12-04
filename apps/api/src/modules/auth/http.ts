// What sign-in reads from and writes to the HTTP exchange itself, beyond the contract: the kind of client, the origin of a browser
// request (CSRF), cookies, and the address and agent stored with a session. Nothing here logs or returns a value of the request.
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { ApiError } from '../../app/index.ts';
import type { AuthSettings } from './settings.ts';

export type ClientKind = 'web' | 'ios' | 'android';

/** Session cookie of the web app. `__Host-`: Secure, Path=/, no Domain, so a sibling host cannot plant or shadow it. */
export function sessionCookieName(settings: Pick<AuthSettings, 'secureCookies'>): string {
  return settings.secureCookies ? '__Host-dozor_session' : 'dozor_session';
}

/** State of a running OAuth sign-in (state, PKCE verifier, next). */
export function oauthCookieName(settings: Pick<AuthSettings, 'secureCookies'>): string {
  return settings.secureCookies ? '__Host-dozor_oauth' : 'dozor_oauth';
}

export const CLIENT_HEADER = 'x-dozor-client';
const MOBILE_CLIENT = /^(ios|android)(?:\/[0-9A-Za-z._-]{1,32})?$/;

/**
 * The mobile apps send `X-Dozor-Client: ios[/version]` or `android[/version]` (T-100, T-110): they get tokens in the body and no
 * cookie. Anything else is the web app: a cookie and no tokens.
 */
export function clientOf(headers: IncomingHttpHeaders): ClientKind {
  const value = headers[CLIENT_HEADER];
  if (typeof value !== 'string') return 'web';
  const match = MOBILE_CLIENT.exec(value.trim());
  return match?.[1] === 'ios' ? 'ios' : match?.[1] === 'android' ? 'android' : 'web';
}

/** A short device label for the list of sessions: the client header of a mobile app, nothing for a browser. */
export function deviceOf(headers: IncomingHttpHeaders): string | null {
  const value = headers[CLIENT_HEADER];
  return typeof value === 'string' && MOBILE_CLIENT.test(value.trim()) ? value.trim() : null;
}

export function userAgentOf(headers: IncomingHttpHeaders): string | null {
  const value = headers['user-agent'];
  if (typeof value !== 'string' || value === '') return null;
  // Printable text only, bounded by the CHECK of sessions.user_agent.
  const clean = value.replace(/[^\x20-\x7e]/g, '').slice(0, 512);
  return clean === '' ? null : clean;
}

/** The peer address (a proxy is not trusted until T-146), or null. IPv4-mapped IPv6 is stored as IPv4. */
export function ipOf(request: Pick<IncomingMessage, 'socket'>): string | null {
  const remote = request.socket.remoteAddress;
  if (remote === undefined) return null;
  const plain = remote.startsWith('::ffff:') && isIP(remote.slice(7)) === 4 ? remote.slice(7) : remote.split('%')[0] ?? '';
  return isIP(plain) === 0 ? null : plain;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The Origin of a browser request names this host: exactly `https://<Host>`, or `http://<Host>` on a loopback host (local stands),
 * the rule of the realtime gateway (T-056).
 */
export function originMatchesHost(origin: string, host: string | undefined): boolean {
  if (host === undefined || origin === 'null') return false;
  let page: URL;
  let expected: URL;
  try {
    page = new URL(origin);
    expected = new URL(`https://${host}`);
  } catch {
    return false;
  }
  if (expected.host !== host.toLowerCase()) return false;
  if (page.origin === expected.origin) return true;
  return page.protocol === 'http:' && LOOPBACK.has(page.hostname) && page.host === expected.host;
}

export type OriginVerdict = 'same' | 'cross' | 'none';

/**
 * Where a request comes from, by the headers browsers set and pages cannot: `Sec-Fetch-Site` first, then `Origin`. `none`: neither
 * header (a mobile app, curl). A browser sends Origin on every POST, PUT, PATCH and DELETE, also to its own origin.
 */
export function originOf(headers: IncomingHttpHeaders): OriginVerdict {
  const site = headers['sec-fetch-site'];
  if (typeof site === 'string') return site === 'same-origin' ? 'same' : 'cross';
  const origin = headers.origin;
  if (typeof origin === 'string') return originMatchesHost(origin, headers.host) ? 'same' : 'cross';
  return 'none';
}

const crossSite = (): ApiError => new ApiError('forbidden', 'a cross-site request is refused');

/**
 * CSRF of the cookie session (T-025 security review): a request that changes something and carries the cookie must come from a
 * page of this origin; SameSite=Lax alone lets a top-level POST of a sibling site through. Also for requests without a body.
 * A request with neither header cannot be a browser page of another site, but a cookie without them is refused anyway: only
 * browsers hold the cookie, and they always send one of the two (fail closed).
 */
export function assertCookieRequestAllowed(method: string, headers: IncomingHttpHeaders): void {
  if (SAFE_METHODS.has(method.toUpperCase())) return;
  if (originOf(headers) !== 'same') throw crossSite();
}

/** Public sign-in calls (login CSRF): a browser request must come from this origin; a request with neither header is an app. */
export function assertNotCrossSite(headers: IncomingHttpHeaders): void {
  if (originOf(headers) === 'cross') throw crossSite();
}

export interface CookieOptions {
  /** Seconds; undefined: a cookie of the browser session; 0: delete. */
  readonly maxAgeSeconds?: number;
}

export function serializeCookie(name: string, value: string, settings: Pick<AuthSettings, 'secureCookies'>, options: CookieOptions = {}): string {
  // Path=/: the cookie must reach GET /ws too (T-056), not only /api/v1.
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (settings.secureCookies) parts.push('Secure');
  if (options.maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
  return parts.join('; ');
}

const PENDING = new WeakMap<ServerResponse, string[]>();

/**
 * A cookie that goes out only with a successful answer. The answer is committed before it is sent (pipeline), but a failure after
 * the handler (contract check, audit count, COMMIT) becomes an error answer that must not carry a new session: the cookie is added
 * when the head is written, and only for a 2xx status.
 */
export function setCookieOnSuccess(response: ServerResponse, cookie: string): void {
  let pending = PENDING.get(response);
  if (pending === undefined) {
    const list: string[] = [];
    pending = list;
    PENDING.set(response, list);
    const writeHead = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse;
    // Node writes the head through writeHead, explicitly or from _implicitHeader with this.statusCode.
    response.writeHead = ((...args: unknown[]): ServerResponse => {
      const status = typeof args[0] === 'number' ? args[0] : response.statusCode;
      if (status >= 200 && status < 300 && !response.headersSent) appendSetCookie(response, list);
      return writeHead(...args);
    }) as ServerResponse['writeHead'];
  }
  pending.push(cookie);
}

/** A cookie for every answer, also an error (clearing a used OAuth state, or a cookie that is not valid). */
export function setCookieNow(response: ServerResponse, cookie: string): void {
  appendSetCookie(response, [cookie]);
}

function appendSetCookie(response: ServerResponse, cookies: readonly string[]): void {
  if (cookies.length === 0) return;
  const existing = response.getHeader('set-cookie');
  const list = existing === undefined ? [] : Array.isArray(existing) ? existing.map(String) : [String(existing)];
  response.setHeader('set-cookie', [...list, ...cookies]);
}

/** Runs `callback` after the answer was sent with a 2xx status: the scope of the request committed before that (pipeline). */
export function afterSuccess(response: ServerResponse, callback: () => void): void {
  response.once('finish', () => {
    if (response.statusCode >= 200 && response.statusCode < 300) callback();
  });
}
