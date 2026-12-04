// Sign-in with GitHub or Google (authorization code flow with PKCE S256).
//
//  1. GET /api/v1/auth/oauth/{provider}?next=/path  (the web app navigates there, T-036 `oauthAuthorizeUrl`): a fresh `state` and
//     PKCE verifier go into an httpOnly, SameSite=Lax, short-lived cookie, `next` is checked with the safeNextPath rules and kept in the
//     cookie too; 302 to the consent page of the provider with redirect_uri = <PUBLIC_URL>/auth/oauth/{provider}/callback (a page of
//     the web app).
//  2. POST /api/v1/auth/oauth/{provider}/callback {code, state} (the page posts what it got): the cookie must exist, name the same
//     provider and hold the same state (else token_invalid); it is cleared on every answer and its state is remembered as used until
//     it expires, so it works once. The code is exchanged at the provider with the verifier.
// A redirect is not an answer of the contract pipeline (2xx only), so step 1 is a middleware of this module (no database, no body).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { OAUTH_PROVIDERS } from '@dozor/contracts/auth';
import { ApiError } from '../../app/index.ts';
import { oauthCookieName, serializeCookie } from './http.ts';
import { AUTH_LIMITS, type AuthSettings, type OAuthClientSettings, type OAuthProviderName } from './settings.ts';

export interface OAuthIdentity {
  /** The stable id of the person at the provider. */
  readonly subject: string;
  /** The address the provider vouches for, or null. */
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly name: string | null;
}

export interface OAuthClient {
  authorizeUrl(provider: OAuthProviderName, input: { readonly clientId: string; readonly redirectUri: string; readonly state: string; readonly codeChallenge: string }): string;
  /** Throws ApiError: token_invalid for a code the provider refuses, unavailable when it cannot be reached. */
  exchange(
    provider: OAuthProviderName,
    input: OAuthClientSettings & { readonly code: string; readonly redirectUri: string; readonly codeVerifier: string },
  ): Promise<OAuthIdentity>;
}

const MAX_NEXT = 2048;
const UNSAFE = /[\u0000-\u001f\u007f\\]/;

/** The rules of the web client's safeNextPath (T-036): a path of this origin only, never `//host`. Null for anything else. */
export function safeNextPath(value: unknown, origin: string): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_NEXT) return null;
  if (UNSAFE.test(value) || !value.startsWith('/')) return null;
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  const result = `${url.pathname}${url.search}${url.hash}`;
  return result.startsWith('//') ? null : result;
}

export function isProvider(value: string): value is OAuthProviderName {
  return (OAUTH_PROVIDERS as readonly string[]).includes(value);
}

export function redirectUriOf(settings: AuthSettings, provider: OAuthProviderName): string {
  if (settings.publicUrl === null) throw new ApiError('not_found', 'this sign-in is not available');
  return `${settings.publicUrl}/auth/oauth/${provider}/callback`;
}

const B64URL = /^[A-Za-z0-9_-]{43}$/;

export interface OAuthState {
  readonly provider: OAuthProviderName;
  readonly state: string;
  readonly verifier: string;
  readonly next: string | null;
}

export function encodeState(value: OAuthState): string {
  const next = value.next === null ? '' : Buffer.from(value.next, 'utf8').toString('base64url');
  return `${value.provider}.${value.state}.${value.verifier}.${next}`;
}

export function decodeState(cookie: string | undefined): OAuthState | null {
  if (cookie === undefined || cookie.length > 4000) return null;
  const [provider = '', state = '', verifier = '', next = '', ...rest] = cookie.split('.');
  if (rest.length > 0 || !isProvider(provider) || !B64URL.test(state) || !B64URL.test(verifier) || !/^[A-Za-z0-9_-]*$/.test(next)) return null;
  return { provider, state, verifier, next: next === '' ? null : Buffer.from(next, 'base64url').toString('utf8') };
}

export function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** States already used, until their cookie would have expired: a copied cookie and state work once per process. */
export class UsedStates {
  readonly #used = new Map<string, number>();

  /** False when this state was used before. */
  use(state: string, now: number): boolean {
    for (const [key, until] of this.#used) {
      if (until > now) break;
      this.#used.delete(key);
    }
    if (this.#used.has(state)) return false;
    if (this.#used.size >= 100_000) {
      const oldest = this.#used.keys().next();
      if (oldest.done !== true) this.#used.delete(oldest.value);
    }
    this.#used.set(state, now + AUTH_LIMITS.oauthStateMs);
    return true;
  }
}

/** Step 1: the redirect to the provider with a new state cookie. Returns the Location. */
export function startOAuth(settings: AuthSettings, client: OAuthClient, provider: string, nextParam: string | null, response: ServerResponse): string {
  if (!isProvider(provider)) throw new ApiError('not_found', 'this sign-in is not available');
  const credentials = settings.oauth[provider];
  if (credentials === undefined || settings.publicUrl === null) throw new ApiError('not_found', 'this sign-in is not available');
  const next = nextParam === null ? null : safeNextPath(nextParam, settings.publicUrl);
  if (nextParam !== null && next === null) throw new ApiError('validation_failed', 'next is not a path of this site', { field: 'query.next' });
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
  const cookie = encodeState({ provider, state, verifier, next });
  response.setHeader('set-cookie', serializeCookie(oauthCookieName(settings), cookie, settings, { maxAgeSeconds: AUTH_LIMITS.oauthStateMs / 1000 }));
  return client.authorizeUrl(provider, { clientId: credentials.clientId, redirectUri: redirectUriOf(settings, provider), state, codeChallenge });
}

/** `GET /api/v1/auth/oauth/{provider}`: the path and the `next` parameter of the request, or null when it is not this route. */
export function readAuthorizeRequest(request: Pick<IncomingMessage, 'url' | 'method'>): { provider: string; next: string | null } | null {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  let url: URL;
  try {
    url = new URL(request.url ?? '', 'http://local');
  } catch {
    return null;
  }
  const match = /^\/api\/v1\/auth\/oauth\/([a-z]{1,20})$/.exec(url.pathname);
  if (match === null) return null;
  const nexts = url.searchParams.getAll('next');
  for (const key of url.searchParams.keys()) if (key !== 'next') throw new ApiError('validation_failed', 'unknown query parameter', { field: 'query' });
  if (nexts.length > 1) throw new ApiError('validation_failed', 'next is given twice', { field: 'query.next' });
  return { provider: match[1] ?? '', next: nexts[0] ?? null };
}

const MAX_PROVIDER_BYTES = 256 * 1024;
const PROVIDER_TIMEOUT_MS = 10_000;

/** The HTTP calls to the providers, with a time limit and a bounded answer. Nothing of an answer reaches an error or a log. */
export class HttpOAuthClient implements OAuthClient {
  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  authorizeUrl(provider: OAuthProviderName, input: { clientId: string; redirectUri: string; state: string; codeChallenge: string }): string {
    const params = new URLSearchParams({
      client_id: input.clientId,
      redirect_uri: input.redirectUri,
      state: input.state,
      code_challenge: input.codeChallenge,
      code_challenge_method: 'S256',
    });
    if (provider === 'github') {
      params.set('scope', 'read:user user:email');
      params.set('allow_signup', 'true');
      return `https://github.com/login/oauth/authorize?${params.toString()}`;
    }
    params.set('response_type', 'code');
    params.set('scope', 'openid email profile');
    params.set('prompt', 'select_account');
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async exchange(provider: OAuthProviderName, input: OAuthClientSettings & { code: string; redirectUri: string; codeVerifier: string }): Promise<OAuthIdentity> {
    const form = new URLSearchParams({
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    });
    if (provider === 'github') {
      const token = await this.#json('https://github.com/login/oauth/access_token', { method: 'POST', body: form, headers: { accept: 'application/json' } });
      const accessToken = stringField(token, 'access_token');
      if (accessToken === null) throw new ApiError('token_invalid', 'the provider refused the sign-in');
      const auth = { authorization: `Bearer ${accessToken}`, accept: 'application/vnd.github+json', 'user-agent': 'dozor' };
      const user = await this.#json('https://api.github.com/user', { headers: auth });
      const emails = await this.#json('https://api.github.com/user/emails', { headers: auth });
      const id: unknown = Reflect.get(user as object, 'id');
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new ApiError('unavailable', 'the provider answered something unexpected');
      const primary = Array.isArray(emails)
        ? (emails as unknown[]).find((e) => typeof e === 'object' && e !== null && Reflect.get(e, 'primary') === true)
        : undefined;
      const email = primary === undefined ? null : stringField(primary, 'email');
      return { subject: String(id), email, emailVerified: primary !== undefined && Reflect.get(primary as object, 'verified') === true, name: stringField(user, 'name') };
    }
    form.set('grant_type', 'authorization_code');
    const token = await this.#json('https://oauth2.googleapis.com/token', { method: 'POST', body: form, headers: { accept: 'application/json' } });
    const accessToken = stringField(token, 'access_token');
    if (accessToken === null) throw new ApiError('token_invalid', 'the provider refused the sign-in');
    const info = await this.#json('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${accessToken}` } });
    const subject = stringField(info, 'sub');
    if (subject === null) throw new ApiError('unavailable', 'the provider answered something unexpected');
    return { subject, email: stringField(info, 'email'), emailVerified: Reflect.get(info as object, 'email_verified') === true, name: stringField(info, 'name') };
  }

  async #json(url: string, init: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchFn(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
    } catch {
      throw new ApiError('unavailable', 'the provider cannot be reached, try again');
    }
    const length = Number(response.headers.get('content-length') ?? '0');
    if (length > MAX_PROVIDER_BYTES) throw new ApiError('unavailable', 'the provider answered something unexpected');
    const text = await response.text();
    if (text.length > MAX_PROVIDER_BYTES) throw new ApiError('unavailable', 'the provider answered something unexpected');
    if (response.status >= 400 && response.status < 500) throw new ApiError('token_invalid', 'the provider refused the sign-in');
    if (!response.ok) throw new ApiError('unavailable', 'the provider cannot be reached, try again');
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object');
      // GitHub answers a refused code with 200 and an `error` field.
      if (!Array.isArray(parsed) && typeof Reflect.get(parsed, 'error') === 'string') throw new ApiError('token_invalid', 'the provider refused the sign-in');
      return parsed;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('unavailable', 'the provider answered something unexpected');
    }
  }
}

function stringField(value: unknown, key: string): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const field: unknown = Reflect.get(value, key);
  return typeof field === 'string' && field.length > 0 && field.length <= 320 ? field : null;
}
