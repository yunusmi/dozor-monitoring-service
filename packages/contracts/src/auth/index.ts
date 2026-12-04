import { z } from 'zod';
import { NoContent, Email, NONE, PASSWORD_MAX_LENGTH, PUBLIC, NewPassword, SixDigitCode, SessionResponse, defineEndpoint, text } from '../common/index.ts';

/** Existing password at login: not length-checked beyond the bound, so an old account is not locked out by a rule change. */
export const LoginPassword = text(PASSWORD_MAX_LENGTH, 1);
export const BackupCode = text(32, 6);

export const OAUTH_PROVIDERS = ['github', 'google'] as const;
export const OAuthProvider = z.enum(OAUTH_PROVIDERS);

export const SignupRequest = z.strictObject({ email: Email, password: NewPassword });
/**
 * `password`: the one typed at sign-up (the web keeps it from the form, T-164). Without it, or when it is not the stored one, the address
 * is confirmed but the stored password is cleared and a reset link is mailed: only the mailbox owner chooses the password (T-030
 * security review, pre-registration takeover).
 */
export const VerifyEmailRequest = z.strictObject({ email: Email, code: SixDigitCode, password: LoginPassword.optional() });
export const LoginRequest = z.strictObject({ email: Email, password: LoginPassword });
/** `{code | backup_code}`: exactly one of the two. */
export const MFA_TICKET_MAX = 512;
/** Proves the first factor: issued by login or an OAuth callback that answered `mfa_required`. */
export const MfaTicket = text(MFA_TICKET_MAX, 1);
export const MfaRequest = z.union([
  z.strictObject({ ticket: MfaTicket, code: SixDigitCode }),
  z.strictObject({ ticket: MfaTicket, backup_code: BackupCode }),
]);
export const ForgotPasswordRequest = z.strictObject({ email: Email });
export const ResetPasswordRequest = z.strictObject({ token: text(512, 1), password: NewPassword });
/** Callback of the OAuth redirect: API.md lists the path only; `code` and `state` are the standard parameters. */
export const OAuthCallbackRequest = z.strictObject({ code: text(2048, 1), state: text(512, 1) });

export const MfaRequiredResponse = z.object({ mfa_required: z.literal(true), mfa_ticket: MfaTicket });
/** `{mfa_required}` | session (API.md). */
export const LoginResponse = z.union([MfaRequiredResponse, SessionResponse]);

export const Accepted = z.object({ accepted: z.literal(true) });

/** Sign up; a confirmation code is sent by email */
export const authSignup = defineEndpoint({ ...NONE, id: 'auth.signup', method: 'POST', path: '/api/v1/auth/signup', auth: PUBLIC, body: SignupRequest, response: Accepted, summary: 'Sign up; a confirmation code is sent by email' });

/** Confirm the email with the 6-digit code */
export const authVerifyEmail = defineEndpoint({ ...NONE, id: 'auth.verifyEmail', storeResponse: false, method: 'POST', path: '/api/v1/auth/verify-email', auth: PUBLIC, body: VerifyEmailRequest, response: SessionResponse, status: 200, summary: 'Confirm the email with the 6-digit code' });

/** Log in; asks for the second factor when enabled */
export const authLogin = defineEndpoint({ ...NONE, id: 'auth.login', storeResponse: false, method: 'POST', path: '/api/v1/auth/login', auth: PUBLIC, body: LoginRequest, response: LoginResponse, status: 200, summary: 'Log in; asks for the second factor when enabled' });

/** Second factor: TOTP code or backup code */
export const authMfa = defineEndpoint({ ...NONE, id: 'auth.mfa', storeResponse: false, method: 'POST', path: '/api/v1/auth/mfa', auth: PUBLIC, body: MfaRequest, response: SessionResponse, status: 200, summary: 'Second factor: TOTP code or backup code' });

/** Request a reset link (always 202, no account enumeration) */
export const authPasswordForgot = defineEndpoint({ ...NONE, id: 'auth.passwordForgot', method: 'POST', path: '/api/v1/auth/password/forgot', auth: PUBLIC, body: ForgotPasswordRequest, response: Accepted, status: 202, summary: 'Request a reset link (always 202, no account enumeration)' });

/** Set a new password with the token from the email */
export const authPasswordReset = defineEndpoint({ ...NONE, id: 'auth.passwordReset', method: 'POST', path: '/api/v1/auth/password/reset', auth: PUBLIC, body: ResetPasswordRequest, response: NoContent, status: 204, summary: 'Set a new password with the token from the email' });

/** Finish the GitHub or Google sign-in */
export const authOauthCallback = defineEndpoint({
    ...NONE,
    id: 'auth.oauthCallback', storeResponse: false,
    method: 'POST',
    path: '/api/v1/auth/oauth/{provider}/callback',
    auth: PUBLIC,
    params: z.strictObject({ provider: OAuthProvider }),
    body: OAuthCallbackRequest,
    response: LoginResponse,
    status: 200,
    summary: 'Finish the GitHub or Google sign-in',
  });

export const endpoints = [authSignup, authVerifyEmail, authLogin, authMfa, authPasswordForgot, authPasswordReset, authOauthCallback] as const;
