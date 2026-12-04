import {
  Accepted,
  LoginResponse,
  MfaRequiredResponse,
  type LoginRequest,
  type MfaRequest,
  type OAUTH_PROVIDERS,
  type OAuthCallbackRequest,
  type ResetPasswordRequest,
  type SignupRequest,
  type VerifyEmailRequest,
} from '@dozor/contracts/auth';
import { SessionResponse, list, toClient } from '@dozor/contracts/common';
import { Me, MfaEnableResponse, MfaSetupResponse, SessionInfo } from '@dozor/contracts/me';
import { type AcceptInviteRequest } from '@dozor/contracts/orgs';
import type { useApi } from '../../app/public';

/** The output type of a contract schema (zod is not a dependency of the web app: `_output` is the same as `z.infer`). */
type Out<S extends { readonly _output: unknown }> = S['_output'];

/**
 * Contract assumptions where packages/contracts currently lacks an endpoint or field needed by O1 / A1-A6:
 *
 * 1. Resend verification code (A1):
 *    POST /auth/verify-email/resend
 *    Request:  { email: string }
 *    Response: 202 { accepted: true }
 *
 * 2. OAuth authorize redirect (O1) and the login-CSRF defence:
 *    GET /api/v1/auth/oauth/{provider}?next=<safePath>
 *    Redirects the browser to the GitHub/Google consent page, which returns to /auth/oauth/{provider}/callback?code=...&state=...
 *    SERVER CONTRACT (for T-030):
 *      - the authorize call sets an httpOnly, SameSite=Lax, single-use, short-lived `state` cookie bound to the same `state` value
 *        that goes to the provider;
 *      - the callback POST must carry that cookie: a missing or different `state` answers 400 token_invalid, and the state is used up;
 *      - `next` is checked on the server with the same rules as the client safeNextPath (a same-origin absolute path, no `//`, no
 *        backslash, no control characters) and carried in the server-side state, not trusted from the callback URL.
 *    CLIENT DEFENCE: the client cannot see `state` (the redirect is made by the server), so before leaving it sets a sessionStorage
 *    marker `oauth_pending:<provider>` with a random nonce. The callback page exchanges the code automatically only when that marker is
 *    present, and clears it at once; without it the user is asked "Continue sign-in with <provider>?" and the exchange waits for a click.
 *
 * 3. Invite preview before accepting (A5):
 *    GET /invites/{token}
 *    Response: 200 { org_name, email, role, env_scope, teams?, member_count?, service_count?, expires_at }
 *    (contracts/orgs only defines POST /invites/{token}/accept without a GET preview endpoint.)
 *
 * 4. "Remember for 30 days" on O1 sign-in:
 *    Mockup O1 has a "Запомнить на 30 дней" checkbox. LoginRequest in contracts/auth is strict({ email, password }) with no
 *    remember_me field, so the checkbox is NOT shown until the contract adds it (a switch that does nothing would be a lie).
 *
 * 5. Sign out current session (A6 / profile):
 *    POST /auth/logout -> 204 NoContent (contracts/auth currently has no logout endpoint).
 *
 * 6. Password reset (A2):
 *    POST /auth/password/reset returns 204 NoContent (not SessionResponse), so after reset the UI prompts the user
 *    to sign in instead of silently creating a session.
 * 7. Attempts left on a wrong 2FA code: the contract has no field for it (only a message text, which is not data to parse), so the
 *    screen does not show "N attempts left". GAP for T-030: add `attempts_left` to the error body or the 400 of /auth/mfa.
 * 8. `next` after an OAuth sign-in: the server contract above keeps `next` in the server-side state, but this client reads `next`
 *    from the callback address (`/auth/oauth/{provider}/callback?...&next=`), as the login page and the guards use `?next=`.
 *    DISCREPANCY to settle in T-030: either the callback redirect re-adds a `next` the server has already checked with the safeNextPath
 *    rules, or the exchange answer returns it. The client runs safeNextPath on whatever it reads, either way.
 * 9. Backup codes are shown once, by the answer of POST /me/mfa/enable. If that answer is lost while the server applied it, 2FA is on and
 *    the codes are gone, and the contract has no way to issue new ones. GAP for T-030: an endpoint to regenerate the backup codes.
 *    The security screen then says so (securityCodesLost).
 */

export type AuthProvider = (typeof OAUTH_PROVIDERS)[number];
const CLIENT_ACCEPTED = toClient(Accepted);
const CLIENT_LOGIN = toClient(LoginResponse);
const CLIENT_MFA_REQUIRED = toClient(MfaRequiredResponse);
const CLIENT_SESSION = toClient(SessionResponse);
const CLIENT_ME = toClient(Me);
const CLIENT_MFA_SETUP = toClient(MfaSetupResponse);
const CLIENT_MFA_ENABLE = toClient(MfaEnableResponse);
const CLIENT_SESSIONS = toClient(list(SessionInfo, 200));

export type SignupPayload = Out<typeof SignupRequest>;
export type VerifyEmailPayload = Out<typeof VerifyEmailRequest>;
export type LoginPayload = Out<typeof LoginRequest>;
export type MfaPayload = Out<typeof MfaRequest>;
export type ResetPasswordPayload = Out<typeof ResetPasswordRequest>;
export type OAuthCallbackPayload = Out<typeof OAuthCallbackRequest>;
export type AcceptInvitePayload = Out<typeof AcceptInviteRequest>;

export type AuthUser = ReturnType<typeof CLIENT_SESSION.parse>['user'];
export type MeProfile = ReturnType<typeof CLIENT_ME.parse>;
export type MfaSetupData = ReturnType<typeof CLIENT_MFA_SETUP.parse>;
export type MfaEnableData = ReturnType<typeof CLIENT_MFA_ENABLE.parse>;
export type AuthSessionDevice = ReturnType<typeof CLIENT_SESSIONS.parse>[number];

export type LoginOutcome =
  | { readonly kind: 'session'; readonly user: AuthUser }
  | { readonly kind: 'mfa'; readonly mfaTicket: string };

export interface InvitePreview {
  readonly orgName: string;
  readonly email: string;
  readonly role: 'owner' | 'admin' | 'engineer' | 'viewer';
  readonly envScope: readonly string[] | null;
  readonly teams: readonly string[];
  readonly memberCount: number | null;
  readonly serviceCount: number | null;
  readonly expiresAt: string;
}

export interface AuthSource {
  signup(payload: SignupPayload, idempotencyKey: string, signal?: AbortSignal): Promise<void>;
  resendVerification(email: string, idempotencyKey: string, signal?: AbortSignal): Promise<void>;
  verifyEmail(payload: VerifyEmailPayload, idempotencyKey: string, signal?: AbortSignal): Promise<AuthUser>;
  login(payload: LoginPayload, idempotencyKey: string, signal?: AbortSignal): Promise<LoginOutcome>;
  submitMfa(payload: MfaPayload, idempotencyKey: string, signal?: AbortSignal): Promise<AuthUser>;
  oauthAuthorizeUrl(provider: AuthProvider, nextPath?: string | null): string;
  oauthCallback(provider: AuthProvider, payload: OAuthCallbackPayload, idempotencyKey: string, signal?: AbortSignal): Promise<LoginOutcome>;
  forgotPassword(email: string, idempotencyKey: string, signal?: AbortSignal): Promise<void>;
  resetPassword(payload: ResetPasswordPayload, idempotencyKey: string, signal?: AbortSignal): Promise<void>;
  getInvitePreview(token: string, signal?: AbortSignal): Promise<InvitePreview>;
  acceptInvite(token: string, payload: AcceptInvitePayload, idempotencyKey: string, signal?: AbortSignal): Promise<AuthUser>;
  getMe(signal?: AbortSignal): Promise<MeProfile>;
  setupMfa(idempotencyKey: string, signal?: AbortSignal): Promise<MfaSetupData>;
  enableMfa(code: string, idempotencyKey: string, signal?: AbortSignal): Promise<MfaEnableData>;
  listSessions(signal?: AbortSignal): Promise<readonly AuthSessionDevice[]>;
  revokeSession(sessionId: string, signal?: AbortSignal): Promise<void>;
  logout(idempotencyKey: string, signal?: AbortSignal): Promise<void>;
}

function parseLoginOutcome(raw: unknown): LoginOutcome {
  const parsed = CLIENT_LOGIN.parse(raw);
  const mfa = CLIENT_MFA_REQUIRED.safeParse(parsed);
  if (mfa.success) {
    return { kind: 'mfa', mfaTicket: mfa.data.mfa_ticket };
  }
  const session = CLIENT_SESSION.parse(parsed);
  return { kind: 'session', user: session.user };
}

function parseSessionUser(raw: unknown): AuthUser {
  return CLIENT_SESSION.parse(raw).user;
}

function parseAccepted(raw: unknown): void {
  CLIENT_ACCEPTED.parse(raw);
}

const INVITE_ROLES = ['owner', 'admin', 'engineer', 'viewer'] as const;

function rec(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new TypeError('invite: the answer is not an object');
  return v as Record<string, unknown>;
}
function str(v: unknown, max: number): string {
  if (typeof v !== 'string' || v === '' || v.length > max) throw new TypeError('invite: bad string field');
  return v;
}
function count(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100_000 ? v : null;
}

/** The invite preview is an ASSUMED endpoint (see 3 above), so it is read by hand: zod is not a dependency of the web app. */
function parseInvitePreview(raw: unknown): InvitePreview {
  const data = rec(raw);
  const role = INVITE_ROLES.find((r) => r === data['role']);
  if (role === undefined) throw new TypeError('invite: unknown role');
  const scope = data['env_scope'];
  const teams = data['teams'];
  return {
    orgName: str(data['org_name'], 120),
    email: str(data['email'], 254),
    role,
    envScope: Array.isArray(scope) ? (scope as unknown[]).slice(0, 100).filter((e): e is string => typeof e === 'string') : null,
    teams: Array.isArray(teams) ? (teams as unknown[]).slice(0, 20).filter((e): e is string => typeof e === 'string') : [],
    memberCount: count(data['member_count']),
    serviceCount: count(data['service_count']),
    expiresAt: str(data['expires_at'], 64),
  };
}

export function createHttpAuthSource(api: ReturnType<typeof useApi>, apiBase = '/api/v1'): AuthSource {
  return {
    signup: (payload, idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: '/auth/signup',
        body: payload,
        idempotencyKey,
        signal,
        skipUnauthenticatedHandler: true,
        parse: parseAccepted,
      }),
    resendVerification: (email, idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: '/auth/verify-email/resend',
        body: { email },
        idempotencyKey,
        signal,
        skipUnauthenticatedHandler: true,
        parse: parseAccepted,
      }),
    verifyEmail: (payload, idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: '/auth/verify-email',
        body: payload,
        idempotencyKey,
        signal,
        skipUnauthenticatedHandler: true,
        parse: parseSessionUser,
      }),
    login: (payload, idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: '/auth/login',
        body: payload,
        idempotencyKey,
        signal,
        skipUnauthenticatedHandler: true,
        parse: parseLoginOutcome,
      }),
    submitMfa: (payload, idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: '/auth/mfa',
        body: payload,
        idempotencyKey,
        signal,
        skipUnauthenticatedHandler: true,
        parse: parseSessionUser,
      }),
    oauthAuthorizeUrl: (provider, nextPath) => {
      const base = `${apiBase}/auth/oauth/${encodeURIComponent(provider)}`;
      if (nextPath !== undefined && nextPath !== null && nextPath !== '') {
        return `${base}?next=${encodeURIComponent(nextPath)}`;
      }
      return base;
    },
    oauthCallback: (provider, payload, idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: `/auth/oauth/${encodeURIComponent(provider)}/callback`,
        body: payload,
        idempotencyKey,
        signal,
        skipUnauthenticatedHandler: true,
        parse: parseLoginOutcome,
      }),
    forgotPassword: (email, idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: '/auth/password/forgot',
        body: { email },
        idempotencyKey,
        signal,
        skipUnauthenticatedHandler: true,
        parse: parseAccepted,
      }),
    resetPassword: (payload, idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: '/auth/password/reset',
        body: payload,
        idempotencyKey,
        signal,
        skipUnauthenticatedHandler: true,
        parse: () => undefined,
      }),
    getInvitePreview: (token, signal) =>
      api.request({
        method: 'GET',
        path: `/invites/${encodeURIComponent(token)}`,
        signal,
        skipUnauthenticatedHandler: true,
        parse: parseInvitePreview,
      }),
    acceptInvite: (token, payload, idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: `/invites/${encodeURIComponent(token)}/accept`,
        body: payload,
        idempotencyKey,
        signal,
        skipUnauthenticatedHandler: true,
        parse: parseSessionUser,
      }),
    getMe: (signal) =>
      api.request({
        method: 'GET',
        path: '/me',
        signal,
        parse: (raw) => CLIENT_ME.parse(raw),
      }),
    setupMfa: (idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: '/me/mfa/setup',
        idempotencyKey,
        signal,
        parse: (raw) => CLIENT_MFA_SETUP.parse(raw),
      }),
    enableMfa: (code, idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: '/me/mfa/enable',
        body: { code },
        idempotencyKey,
        signal,
        parse: (raw) => CLIENT_MFA_ENABLE.parse(raw),
      }),
    listSessions: (signal) =>
      api.request({
        method: 'GET',
        path: '/me/sessions',
        signal,
        parse: (raw) => CLIENT_SESSIONS.parse(raw),
      }),
    revokeSession: (sessionId, signal) =>
      api.request({
        method: 'DELETE',
        path: `/me/sessions/${encodeURIComponent(sessionId)}`,
        signal,
        parse: () => undefined,
      }),
    logout: (idempotencyKey, signal) =>
      api.request({
        method: 'POST',
        path: '/auth/logout',
        idempotencyKey,
        signal,
        skipUnauthenticatedHandler: true,
        parse: () => undefined,
      }),
  };
}
