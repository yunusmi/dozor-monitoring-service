import {
  Accepted,
  LoginResponse,
  MfaRequiredResponse,
  type LoginRequest,
  type MfaRequest,
  type OAuthCallbackRequest,
  type OAuthProvider,
  type ResetPasswordRequest,
  type SignupRequest,
  type VerifyEmailRequest,
} from '@dozor/contracts/auth';
import { AssignableRole, Email, EnvKey, Role, SessionResponse, Uuid, list, text, toClient } from '@dozor/contracts/common';
import { Me, MfaEnableResponse, MfaSetupResponse, SessionInfo } from '@dozor/contracts/me';
import { type AcceptInviteRequest } from '@dozor/contracts/orgs';
import { z } from 'zod';
import type { useApi } from '../../app/public';

/**
 * Contract assumptions where packages/contracts currently lacks an endpoint or field needed by O1 / A1-A6:
 *
 * 1. Resend verification code (A1):
 *    POST /auth/verify-email/resend
 *    Request:  { email: string }
 *    Response: 202 { accepted: true }
 *
 * 2. OAuth authorize redirect (O1):
 *    GET /api/v1/auth/oauth/{provider}?next=<safePath>
 *    Redirects browser to GitHub/Google OAuth consent page, returning to /auth/oauth/{provider}/callback?code=...&state=...
 *
 * 3. Invite preview before accepting (A5):
 *    GET /invites/{token}
 *    Response: 200 { org_name, email, role, env_scope, teams?, member_count?, service_count?, expires_at }
 *    (contracts/orgs only defines POST /invites/{token}/accept without a GET preview endpoint.)
 *
 * 4. "Remember for 30 days" on O1 sign-in:
 *    Mockup O1 includes a "Запомнить на 30 дней" checkbox. LoginRequest in contracts/auth is strict({ email, password })
 *    with no remember_me field, so the checkbox is UI-only and is not sent to /auth/login until the contract adds it.
 *
 * 5. Sign out current session (A6 / profile):
 *    POST /auth/logout -> 204 NoContent (contracts/auth currently has no logout endpoint).
 *
 * 6. Password reset (A2):
 *    POST /auth/password/reset returns 204 NoContent (not SessionResponse), so after reset the UI prompts the user
 *    to sign in instead of silently creating a session.
 */

export type AuthProvider = OAuthProvider;
export type SignupPayload = z.infer<typeof SignupRequest>;
export type VerifyEmailPayload = z.infer<typeof VerifyEmailRequest>;
export type LoginPayload = z.infer<typeof LoginRequest>;
export type MfaPayload = z.infer<typeof MfaRequest>;
export type ResetPasswordPayload = z.infer<typeof ResetPasswordRequest>;
export type OAuthCallbackPayload = z.infer<typeof OAuthCallbackRequest>;
export type AcceptInvitePayload = z.infer<typeof AcceptInviteRequest>;

export type AuthUser = z.infer<typeof SessionResponse>['user'];
export type MeProfile = z.infer<typeof Me>;
export type MfaSetupData = z.infer<typeof MfaSetupResponse>;
export type MfaEnableData = z.infer<typeof MfaEnableResponse>;
export type AuthSessionDevice = z.infer<typeof SessionInfo>;

export type LoginOutcome =
  | { readonly kind: 'session'; readonly user: AuthUser }
  | { readonly kind: 'mfa'; readonly mfaTicket: string };

export interface InvitePreview {
  readonly orgName: string;
  readonly email: string;
  readonly role: z.infer<typeof Role> | z.infer<typeof AssignableRole>;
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

const CLIENT_ACCEPTED = toClient(Accepted);
const CLIENT_LOGIN = toClient(LoginResponse);
const CLIENT_MFA_REQUIRED = toClient(MfaRequiredResponse);
const CLIENT_SESSION = toClient(SessionResponse);
const CLIENT_ME = toClient(Me);
const CLIENT_MFA_SETUP = toClient(MfaSetupResponse);
const CLIENT_MFA_ENABLE = toClient(MfaEnableResponse);
const CLIENT_SESSIONS = toClient(list(SessionInfo, 200));

const AssumedInvitePreviewSchema = toClient(
  z.object({
    org_name: text(120, 1),
    email: Email,
    role: Role,
    env_scope: z.array(z.union([Uuid, EnvKey])).max(100).nullable().optional(),
    teams: z.array(text(80, 1)).max(20).optional(),
    member_count: z.int().min(0).max(100_000).nullable().optional(),
    service_count: z.int().min(0).max(100_000).nullable().optional(),
    expires_at: text(64, 1),
  }),
);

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

function parseInvitePreview(raw: unknown): InvitePreview {
  const data = AssumedInvitePreviewSchema.parse(raw);
  return {
    orgName: data.org_name,
    email: data.email,
    role: data.role,
    envScope: data.env_scope ?? null,
    teams: data.teams ?? [],
    memberCount: data.member_count ?? null,
    serviceCount: data.service_count ?? null,
    expiresAt: data.expires_at,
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
