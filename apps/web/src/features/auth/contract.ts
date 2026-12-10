// The one place of the auth feature that imports @dozor/contracts (see app/api/contracts-boundary.test.ts): the tolerant client
// schemas and the payload types. Everything else in the feature imports from here and from app/public.
import {
  ATTEMPTS_LEFT_HEADER,
  Accepted,
  LoginResponse,
  MfaRequiredResponse,
  OAuthCallbackResponse,
  OAuthNext,
  type LoginRequest,
  type MfaRequest,
  type OAUTH_PROVIDERS,
  type OAuthCallbackRequest,
  type ResetPasswordRequest,
  type SignupRequest,
  type VerifyEmailRequest,
  VerifyEmailResponse,
} from '@dozor/contracts/auth';
import { SessionResponse, list, toClient } from '@dozor/contracts/common';
import { Me, MfaEnableResponse, MfaSetupResponse, SessionInfo } from '@dozor/contracts/me';
import { type AcceptInviteRequest } from '@dozor/contracts/orgs';

/** The output type of a contract schema (zod is not a dependency of the web app: `_output` is the same as `z.infer`). */
type Out<S extends { readonly _output: unknown }> = S['_output'];

/** The response header with the tries left after a wrong second factor. */
export { ATTEMPTS_LEFT_HEADER };

/** The strict `next` of an OAuth callback answer (the tolerant client schemas do not enforce its length). */
export { OAuthNext };

export type AuthProvider = (typeof OAUTH_PROVIDERS)[number];

export const CLIENT_ACCEPTED = toClient(Accepted);
export const CLIENT_LOGIN = toClient(LoginResponse);
export const CLIENT_OAUTH_CALLBACK = toClient(OAuthCallbackResponse);
export const CLIENT_MFA_REQUIRED = toClient(MfaRequiredResponse);
export const CLIENT_SESSION = toClient(SessionResponse);
export const CLIENT_VERIFY_EMAIL = toClient(VerifyEmailResponse);
export const CLIENT_ME = toClient(Me);
export const CLIENT_MFA_SETUP = toClient(MfaSetupResponse);
export const CLIENT_MFA_ENABLE = toClient(MfaEnableResponse);
export const CLIENT_SESSIONS = toClient(list(SessionInfo, 200));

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
