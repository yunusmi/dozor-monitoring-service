import { z } from 'zod';
import { NoContent, Email, NONE, PUBLIC, LoginPassword, BackupCode, NewPassword, SixDigitCode, SessionResponse, defineEndpoint, text } from '../common/index.ts';

export const OAUTH_PROVIDERS = ['github', 'google'] as const;
export const OAuthProvider = z.enum(OAUTH_PROVIDERS);

export const SignupRequest = z.strictObject({ email: Email, password: NewPassword });
/**
 * `password`: the one typed at sign-up (the web keeps it from the form, T-164). Without it, or when it is not the stored one, the address
 * is confirmed but the stored password is cleared and a reset link is mailed: only the mailbox owner chooses the password (T-030
 * security review, pre-registration takeover).
 */
export const VerifyEmailRequest = z.strictObject({ email: Email, code: SixDigitCode, password: LoginPassword.optional() });
/**
 * The session of a proven code, plus what became of the stored password (T-205): `password_kept` true = the request carried the
 * stored password and it stays; false = none was sent or another one (someone else signed up with the address first), so it was
 * cleared and a reset link mailed. Only this success answer carries it: a wrong, expired or used code answers the same error as before.
 */
export const VerifyEmailResponse = SessionResponse.extend({ password_kept: z.boolean() });
/** `remember`: "Запомнить на 30 дней" of the web sign-in form (a longer session cookie); ignored by the apps. */
export const LoginRequest = z.strictObject({ email: Email, password: LoginPassword, remember: z.boolean().optional() });
/**
 * A wrong second factor answers 400 `invalid_code` with the tries that are left in this response header (the error body has no
 * field for it): `X-Dozor-Attempts-Left: 4`. A lock answers 423 `account_locked` with `Retry-After` instead.
 */
export const ATTEMPTS_LEFT_HEADER = 'x-dozor-attempts-left';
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

/** OAuth callback: the same answers as login, plus the path the person came from (`?next=` of the start, checked at the start and again here). */
export const OAuthNext = text(2048, 1);
export const OAuthCallbackResponse = z.union([
  MfaRequiredResponse.extend({ next: OAuthNext.optional() }),
  SessionResponse.extend({ next: OAuthNext.optional() }),
]);

export const Accepted = z.object({ accepted: z.literal(true) });

export const RefreshRequest = z.strictObject({ refresh_token: text(4096, 1) });
/** The refresh token of an app; the web ends the session of its cookie and sends no body. */
export const LogoutRequest = z.strictObject({ refresh_token: text(4096, 1).optional() }).optional();
export const PairingRequest = z.strictObject({ code: text(128, 1) });
export const ResendVerifyEmailRequest = z.strictObject({ email: Email });

/** Sign up; a confirmation code is sent by email */
export const authSignup = defineEndpoint({ ...NONE, id: 'auth.signup', method: 'POST', path: '/api/v1/auth/signup', auth: PUBLIC, body: SignupRequest, response: Accepted, summary: 'Sign up; a confirmation code is sent by email' });

/** Confirm the email with the 6-digit code */
export const authVerifyEmail = defineEndpoint({ ...NONE, id: 'auth.verifyEmail', storeResponse: false, method: 'POST', path: '/api/v1/auth/verify-email', auth: PUBLIC, body: VerifyEmailRequest, response: VerifyEmailResponse, status: 200, summary: 'Confirm the email with the 6-digit code' });

/** Log in; asks for the second factor when enabled */
export const authLogin = defineEndpoint({ ...NONE, id: 'auth.login', storeResponse: false, method: 'POST', path: '/api/v1/auth/login', auth: PUBLIC, body: LoginRequest, response: LoginResponse, status: 200, summary: 'Log in; asks for the second factor when enabled' });

/** Second factor: TOTP code or backup code */
export const authMfa = defineEndpoint({ ...NONE, id: 'auth.mfa', storeResponse: false, method: 'POST', path: '/api/v1/auth/mfa', auth: PUBLIC, body: MfaRequest, response: SessionResponse, status: 200, summary: 'Second factor: TOTP code or backup code' });

/**
 * Request a reset link: 202 for every address (no account enumeration); 429 `rate_limited` with Retry-After when the CLIENT asked
 * too often (T-434: the window of its address, never of the account).
 */
// Not audited: an unknown address has no account whose audit log could take the entry and the answer must be the same 202 (no
// enumeration); a known address still writes account_audit_log.
export const authPasswordForgot = defineEndpoint({ ...NONE, id: 'auth.passwordForgot', method: 'POST', path: '/api/v1/auth/password/forgot', auth: PUBLIC, body: ForgotPasswordRequest, response: Accepted, status: 202, audited: false, summary: 'Request a reset link (202 for every address, no account enumeration; 429 when the client asks too often)' });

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
    response: OAuthCallbackResponse,
    status: 200,
    summary: 'Finish the GitHub or Google sign-in',
  });

/**
 * A new email code for an address that is not confirmed yet: 202 for every address (no account enumeration); 429 `rate_limited`
 * with Retry-After within the 60 s pause of the address (every address alike) or when the CLIENT asked too often (T-434).
 */
export const authVerifyEmailResend = defineEndpoint({
  ...NONE,
  id: 'auth.verifyEmailResend',
  method: 'POST',
  path: '/api/v1/auth/verify-email/resend',
  auth: PUBLIC,
  body: ResendVerifyEmailRequest,
  response: Accepted,
  status: 202,
  audited: false,
  summary: 'Send the email code again (202 for every address, no account enumeration; 429 within the pause or when the client asks too often)',
});

/** Rotation of the refresh token of a mobile app. */
export const authRefresh = defineEndpoint({
  ...NONE,
  id: 'auth.refresh',
  storeResponse: false,
  method: 'POST',
  path: '/api/v1/auth/refresh',
  auth: PUBLIC,
  body: RefreshRequest,
  response: SessionResponse,
  status: 200,
  // A rotation every 15 minutes per app would flood the account log; sign-in, logout and a detected reuse are audited.
  audited: false,
  summary: 'New access and refresh tokens for a refresh token (mobile)',
});

/** Ends the session of the cookie (web), or of the refresh token in the body (apps). 204 also when there is nothing to end; audited when a session ended. */
export const authLogout = defineEndpoint({
  ...NONE,
  id: 'auth.logout',
  method: 'POST',
  path: '/api/v1/auth/logout',
  auth: PUBLIC,
  body: LogoutRequest,
  response: NoContent,
  status: 204,
  audited: false,
  summary: 'Sign out this session',
});

/** The other half of `me.pairingCode`: the app that scanned the QR code gets a session (single use, until `expires_at` of that answer). */
export const authPairing = defineEndpoint({
  ...NONE,
  id: 'auth.pairing',
  storeResponse: false,
  method: 'POST',
  path: '/api/v1/auth/pairing',
  auth: PUBLIC,
  body: PairingRequest,
  response: SessionResponse,
  status: 200,
  summary: 'Sign the mobile app in with the code of the QR payload',
});

export const endpoints = [
  authSignup, authVerifyEmail, authLogin, authMfa, authPasswordForgot, authPasswordReset, authOauthCallback,
  authVerifyEmailResend, authRefresh, authLogout, authPairing,
] as const;
