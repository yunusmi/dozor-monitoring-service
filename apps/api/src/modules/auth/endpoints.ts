// Endpoints of sign-in that packages/contracts does not have yet, and two contract endpoints served with a small difference. Every one
// is a PROPOSAL for packages/contracts (not owned by T-030): when they land there, these descriptors are deleted and the routes import
// the contract ones; the shapes are what the clients already assume (T-036, T-100, T-110), see README.md "Requests".
import { z } from 'zod';
import { Accepted, authLogin, authPasswordForgot, LoginRequest } from '@dozor/contracts/auth';
import { defineEndpoint, Email, NONE, NoContent, PUBLIC, SessionResponse, text } from '@dozor/contracts/common';

/**
 * `auth.login` with the optional `remember` flag of O1 ("Запомнить на 30 дней", T-036 review): additive to the strict contract body.
 */
export const LoginRequestServed = LoginRequest.extend({ remember: z.boolean().optional() });
export const authLoginServed = { ...authLogin, body: LoginRequestServed } as const;

/**
 * `auth.passwordForgot` is marked audited in the contract, but an unknown address has no account whose audit log could take the
 * entry, and the answer must be the same 202 (no enumeration). Served with `audited: false`; a known address still writes
 * account_audit_log. Request for contracts: `audited: false` on this endpoint.
 */
export const authPasswordForgotServed = { ...authPasswordForgot, audited: false } as const;

/** T-036 assumption 1: a new email code for an address that is not confirmed yet (60 s apart). */
export const authVerifyEmailResend = defineEndpoint({
  ...NONE,
  id: 'auth.verifyEmailResend',
  method: 'POST',
  path: '/api/v1/auth/verify-email/resend',
  auth: PUBLIC,
  body: z.strictObject({ email: Email }),
  response: Accepted,
  status: 202,
  audited: false,
  summary: 'Send the email code again (always 202, no account enumeration)',
});

/** T-110 assumption 1: rotation of the refresh token of a mobile app. */
export const authRefresh = defineEndpoint({
  ...NONE,
  id: 'auth.refresh',
  storeResponse: false,
  method: 'POST',
  path: '/api/v1/auth/refresh',
  auth: PUBLIC,
  body: z.strictObject({ refresh_token: text(4096, 1) }),
  response: SessionResponse,
  status: 200,
  // A rotation every 15 minutes per app would flood the account log; sign-in, logout and a detected reuse are audited.
  audited: false,
  summary: 'New access and refresh tokens for a refresh token (mobile)',
});

/**
 * T-036 assumption 5 and T-110 assumption 2: ends the session of the cookie (web), or of the refresh token in the body (apps).
 * 204 also when there is nothing to end. Audited when a session ended.
 */
export const authLogout = defineEndpoint({
  ...NONE,
  id: 'auth.logout',
  method: 'POST',
  path: '/api/v1/auth/logout',
  auth: PUBLIC,
  body: z.strictObject({ refresh_token: text(4096, 1).optional() }).optional(),
  response: NoContent,
  status: 204,
  audited: false,
  summary: 'Sign out this session',
});

/** The other half of `me.pairingCode`: the app that scanned the QR code gets a session (single use, 10 minutes). */
export const authPairing = defineEndpoint({
  ...NONE,
  id: 'auth.pairing',
  storeResponse: false,
  method: 'POST',
  path: '/api/v1/auth/pairing',
  auth: PUBLIC,
  body: z.strictObject({ code: text(128, 1) }),
  response: SessionResponse,
  status: 200,
  summary: 'Sign the mobile app in with the code of the QR payload',
});
