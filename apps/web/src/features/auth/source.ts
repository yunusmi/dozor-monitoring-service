import {
  CLIENT_ACCEPTED,
  CLIENT_LOGIN,
  CLIENT_ME,
  CLIENT_MFA_ENABLE,
  CLIENT_MFA_REQUIRED,
  CLIENT_MFA_SETUP,
  CLIENT_OAUTH_CALLBACK,
  CLIENT_SESSION,
  CLIENT_SESSIONS,
  CLIENT_VERIFY_EMAIL,
  OAuthNext,
  type AcceptInvitePayload,
  type AuthProvider,
  type AuthSessionDevice,
  type AuthUser,
  type LoginPayload,
  type MeProfile,
  type MfaEnableData,
  type MfaPayload,
  type MfaSetupData,
  type OAuthCallbackPayload,
  type ResetPasswordPayload,
  type SignupPayload,
  type VerifyEmailPayload,
} from './contract';
import type { useApi } from '../../app/public';

export type {
  AcceptInvitePayload,
  AuthProvider,
  AuthSessionDevice,
  AuthUser,
  LoginPayload,
  MeProfile,
  MfaEnableData,
  MfaPayload,
  MfaSetupData,
  OAuthCallbackPayload,
  ResetPasswordPayload,
  SignupPayload,
  VerifyEmailPayload,
};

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
 *    `next` comes back in the answer of the callback (OAuthCallbackResponse); the client runs safeNextPath on it anyway and falls
 *    back to the `?next=` of the callback address.
 *
 * 3. Invite preview before accepting (A5):
 *    GET /invites/{token}
 *    Response: 200 { org_name, email, role, env_scope, inviter_name (string|null), teams?, member_count?, service_count?, expires_at }
 *    (contracts/orgs only defines POST /invites/{token}/accept without a GET preview endpoint.)
 *
 * 4. Sign out current session (A6 / profile): POST /auth/logout -> 204 (contracts/auth authLogout).
 *
 * 5. Password reset (A2):
 *    POST /auth/password/reset returns 204 NoContent (not SessionResponse), so after reset the UI prompts the user
 *    to sign in instead of silently creating a session.
 * 6. Backup codes are shown once, by the answer of POST /me/mfa/enable. If that answer is lost while the server applied it, 2FA is on and
 *    the codes are gone, and the contract has no way to issue new ones. GAP for T-030: an endpoint to regenerate the backup codes.
 *    The security screen then says so (securityCodesLost).
 */

/**
 * The answer of a proven email code (T-205). `passwordKept`: true = the password typed at sign-up still signs in; false = the server
 * cleared it (none was sent, or it was not the stored one) and mailed a link to choose a new one; null = the answer did not say (a
 * server before T-205): the page then cannot tell and says so.
 */
export interface VerifyEmailOutcome {
  readonly user: AuthUser;
  readonly passwordKept: boolean | null;
}

/** `next`: the path the server kept for an OAuth callback (not yet checked here: the page runs safeNextPath on it). */
export type LoginOutcome =
  | { readonly kind: 'session'; readonly user: AuthUser; readonly next?: string }
  | { readonly kind: 'mfa'; readonly mfaTicket: string; readonly next?: string };

export interface InvitePreview {
  readonly orgName: string;
  readonly email: string;
  readonly role: 'owner' | 'admin' | 'engineer' | 'viewer';
  /** null = every environment; [] = limited to environments that no longer exist (archived); a list = those environments. */
  readonly envScope: readonly string[] | null;
  /** The name of the person who invited; null when the server has none (the inviter was removed). */
  readonly inviterName: string | null;
  readonly teams: readonly string[];
  readonly memberCount: number | null;
  readonly serviceCount: number | null;
  readonly expiresAt: string;
}

export interface AuthSource {
  signup(payload: SignupPayload, idempotencyKey: string, signal?: AbortSignal): Promise<void>;
  resendVerification(email: string, idempotencyKey: string, signal?: AbortSignal): Promise<void>;
  verifyEmail(payload: VerifyEmailPayload, idempotencyKey: string, signal?: AbortSignal): Promise<VerifyEmailOutcome>;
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

/**
 * The callback answer is the login answer plus an optional `next`. The server has already set the session cookie when it answers, so a
 * `next` that does not fit the contract (longer than OAuthNext) is DROPPED, not a reason to fail the sign-in; every other field is
 * still checked by parseLoginOutcome.
 */
function parseOAuthOutcome(raw: unknown): LoginOutcome {
  const outcome = parseLoginOutcome(raw);
  const next = CLIENT_OAUTH_CALLBACK.safeParse(raw);
  const strict = next.success ? OAuthNext.safeParse(next.data.next) : null;
  return strict?.success === true ? { ...outcome, next: strict.data } : outcome;
}

function parseSessionUser(raw: unknown): AuthUser {
  return CLIENT_SESSION.parse(raw).user;
}

/** The session is checked as every session answer; a missing or malformed `password_kept` is not a reason to fail (null, see above). */
function parseVerifyEmail(raw: unknown): VerifyEmailOutcome {
  const user = parseSessionUser(raw);
  const outcome = CLIENT_VERIFY_EMAIL.safeParse(raw);
  return { user, passwordKept: outcome.success ? outcome.data.password_kept : null };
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
    inviterName: typeof data['inviter_name'] === 'string' && data['inviter_name'].trim() !== '' ? data['inviter_name'].trim().slice(0, 120) : null,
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
        parse: parseVerifyEmail,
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
        parse: parseOAuthOutcome,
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
