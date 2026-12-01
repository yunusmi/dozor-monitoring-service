import { z } from 'zod';
import { NoContent, Email, NONE, PASSWORD_MAX_LENGTH, PUBLIC, NewPassword, SixDigitCode, SessionResponse, defineEndpoint, text } from '../common/index.ts';

/** Existing password at login: not length-checked beyond the bound, so an old account is not locked out by a rule change. */
export const LoginPassword = text(PASSWORD_MAX_LENGTH, 1);
export const BackupCode = text(32, 6);

export const OAUTH_PROVIDERS = ['github', 'google'] as const;
export const OAuthProvider = z.enum(OAUTH_PROVIDERS);

export const SignupRequest = z.strictObject({ email: Email, password: NewPassword });
export const VerifyEmailRequest = z.strictObject({ email: Email, code: SixDigitCode });
export const LoginRequest = z.strictObject({ email: Email, password: LoginPassword });
/** `{code | backup_code}`: exactly one of the two. */
export const MfaRequest = z.union([z.strictObject({ code: SixDigitCode }), z.strictObject({ backup_code: BackupCode })]);
export const ForgotPasswordRequest = z.strictObject({ email: Email });
export const ResetPasswordRequest = z.strictObject({ token: text(512, 1), password: NewPassword });
/** Callback of the OAuth redirect: API.md lists the path only; `code` and `state` are the standard parameters. */
export const OAuthCallbackRequest = z.strictObject({ code: text(2048, 1), state: text(512, 1) });

export const MfaRequiredResponse = z.object({ mfa_required: z.literal(true) });
/** `{mfa_required}` | session (API.md). */
export const LoginResponse = z.union([MfaRequiredResponse, SessionResponse]);

export const Accepted = z.object({ accepted: z.literal(true) });

export const endpoints = [
  defineEndpoint({ ...NONE, id: 'auth.signup', method: 'POST', path: '/api/v1/auth/signup', auth: PUBLIC, body: SignupRequest, response: Accepted, summary: 'Sign up; a confirmation code is sent by email' }),
  defineEndpoint({ ...NONE, id: 'auth.verifyEmail', method: 'POST', path: '/api/v1/auth/verify-email', auth: PUBLIC, body: VerifyEmailRequest, response: SessionResponse, status: 200, summary: 'Confirm the email with the 6-digit code' }),
  defineEndpoint({ ...NONE, id: 'auth.login', method: 'POST', path: '/api/v1/auth/login', auth: PUBLIC, body: LoginRequest, response: LoginResponse, status: 200, summary: 'Log in; asks for the second factor when enabled' }),
  defineEndpoint({ ...NONE, id: 'auth.mfa', method: 'POST', path: '/api/v1/auth/mfa', auth: PUBLIC, body: MfaRequest, response: SessionResponse, status: 200, summary: 'Second factor: TOTP code or backup code' }),
  defineEndpoint({ ...NONE, id: 'auth.passwordForgot', method: 'POST', path: '/api/v1/auth/password/forgot', auth: PUBLIC, body: ForgotPasswordRequest, response: Accepted, status: 202, summary: 'Request a reset link (always 202, no account enumeration)' }),
  defineEndpoint({ ...NONE, id: 'auth.passwordReset', method: 'POST', path: '/api/v1/auth/password/reset', auth: PUBLIC, body: ResetPasswordRequest, response: NoContent, status: 204, summary: 'Set a new password with the token from the email' }),
  defineEndpoint({
    ...NONE,
    id: 'auth.oauthCallback',
    method: 'POST',
    path: '/api/v1/auth/oauth/{provider}/callback',
    auth: PUBLIC,
    params: z.strictObject({ provider: OAuthProvider }),
    body: OAuthCallbackRequest,
    response: SessionResponse,
    status: 200,
    summary: 'Finish the GitHub or Google sign-in',
  }),
] as const;
