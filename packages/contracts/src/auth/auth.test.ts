import { describe, expect, it } from 'vitest';
import { SessionResponse } from '../common/index.ts';
import {
  ATTEMPTS_LEFT_HEADER,
  authLogout,
  authMfa,
  authVerifyEmail,
  authOauthCallback,
  authPairing,
  authPasswordForgot,
  authRefresh,
  authVerifyEmailResend,
  endpoints,
  ForgotPasswordRequest,
  LoginRequest,
  MfaRequest,
  OAuthCallbackResponse,
  SignupRequest,
  VerifyEmailRequest,
  VerifyEmailResponse,
} from './index.ts';

const USER = { id: '0190a5b0-0000-7000-8000-000000000001', email: 'a@b.co', name: null, locale: 'ru', timezone: 'Europe/Moscow', mfa_enabled: false, created_at: '2026-01-01T00:00:00Z' };

describe('endpoints that were served before they were in the contract (T-162)', () => {
  it('login takes the remember flag, as a boolean only', () => {
    const ok = (body: Record<string, unknown>) => LoginRequest.safeParse({ email: 'a@b.co', password: 'x', ...body }).success;
    expect(ok({})).toBe(true);
    expect(ok({ remember: true })).toBe(true);
    expect(ok({ remember: 'yes' })).toBe(false);
    expect(ok({ other: 1 })).toBe(false);
  });
  it('forgot password, resend, refresh and logout are not audited; pairing is', () => {
    expect([authPasswordForgot, authVerifyEmailResend, authRefresh, authLogout].map((e) => e.audited)).toEqual([false, false, false, false]);
    expect(authPairing.audited).toBe(true);
  });
  it('logout takes no body, an empty one, or the refresh token of an app', () => {
    expect(authLogout.body.safeParse(undefined).success).toBe(true);
    expect(authLogout.body.safeParse({}).success).toBe(true);
    expect(authLogout.body.safeParse({ refresh_token: 'r' }).success).toBe(true);
    expect(authLogout.body.safeParse({ refresh_token: '' }).success).toBe(false);
    expect(authLogout.body.safeParse({ refresh_token: 'r', x: 1 }).success).toBe(false);
  });
  it('refresh, pairing and resend need their one field, bounded', () => {
    expect(authRefresh.body.safeParse({}).success).toBe(false);
    expect(authRefresh.body.safeParse({ refresh_token: 'x'.repeat(4096) }).success).toBe(true);
    expect(authRefresh.body.safeParse({ refresh_token: 'x'.repeat(4097) }).success).toBe(false);
    expect(authPairing.body.safeParse({ code: 'x'.repeat(128) }).success).toBe(true);
    expect(authPairing.body.safeParse({ code: 'x'.repeat(129) }).success).toBe(false);
    expect(authVerifyEmailResend.body.safeParse({ email: 'nope' }).success).toBe(false);
  });
  it('the OAuth callback answers with an optional path to go on to, in both answers', () => {
    expect(OAuthCallbackResponse.safeParse({ mfa_required: true, mfa_ticket: 't', next: '/incidents' }).success).toBe(true);
    expect(OAuthCallbackResponse.safeParse({ mfa_required: true, mfa_ticket: 't' }).success).toBe(true);
    expect(OAuthCallbackResponse.safeParse({ user: USER, next: '/incidents' }).success).toBe(true);
    expect(OAuthCallbackResponse.safeParse({ user: USER }).success).toBe(true);
    expect(OAuthCallbackResponse.safeParse({ user: USER, next: '' }).success).toBe(false);
    expect(OAuthCallbackResponse.safeParse({ user: USER, next: `/${'x'.repeat(2048)}` }).success).toBe(false);
    expect(authOauthCallback.response).toBe(OAuthCallbackResponse);
  });
  it('the header of the tries left is documented, in lower case', () => {
    expect(ATTEMPTS_LEFT_HEADER).toBe('x-dozor-attempts-left');
  });
  it('all of them are listed in the endpoints of the domain', () => {
    const ids = endpoints.map((e) => e.id);
    for (const id of ['auth.verifyEmailResend', 'auth.refresh', 'auth.logout', 'auth.pairing']) expect(ids).toContain(id);
  });
});

describe('auth requests', () => {
  it('password: at least 12 characters on sign-up, exactly at the boundary', () => {
    expect(SignupRequest.safeParse({ email: 'a@b.co', password: 'x'.repeat(11) }).success).toBe(false);
    expect(SignupRequest.safeParse({ email: 'a@b.co', password: 'x'.repeat(12) }).success).toBe(true);
    expect(SignupRequest.safeParse({ email: 'a@b.co', password: 'x'.repeat(256) }).success).toBe(true);
    expect(SignupRequest.safeParse({ email: 'a@b.co', password: 'x'.repeat(257) }).success).toBe(false);
  });
  it('login does not re-apply the length rule of new passwords', () => {
    expect(LoginRequest.safeParse({ email: 'a@b.co', password: 'short' }).success).toBe(true);
    expect(LoginRequest.safeParse({ email: 'a@b.co', password: '' }).success).toBe(false);
  });
  it('email is validated and bounded', () => {
    expect(ForgotPasswordRequest.safeParse({ email: 'not-an-email' }).success).toBe(false);
    expect(ForgotPasswordRequest.safeParse({ email: `${'a'.repeat(250)}@b.co` }).success).toBe(false);
  });
  it('email confirmation code is exactly six digits', () => {
    const mk = (code: string) => VerifyEmailRequest.safeParse({ email: 'a@b.co', code }).success;
    expect(mk('123456')).toBe(true);
    expect(mk('12345')).toBe(false);
    expect(mk('1234567')).toBe(false);
    expect(mk('12345a')).toBe(false);
  });
  it('email confirmation may carry the password of the sign-up (T-030 security review), nothing else', () => {
    const ok = (body: Record<string, unknown>) => VerifyEmailRequest.safeParse({ email: 'a@b.co', code: '123456', ...body }).success;
    expect(ok({})).toBe(true);
    expect(ok({ password: 'correct horse battery staple' })).toBe(true);
    expect(ok({ password: '' })).toBe(false);
    expect(ok({ remember: true })).toBe(false);
  });
  it('email confirmation answers the session and whether the stored password was kept (T-205), always as a boolean', () => {
    expect(authVerifyEmail.response).toBe(VerifyEmailResponse);
    expect(VerifyEmailResponse.safeParse({ user: USER, password_kept: true }).success).toBe(true);
    expect(VerifyEmailResponse.safeParse({ user: USER, password_kept: false }).success).toBe(true);
    expect(VerifyEmailResponse.safeParse({ user: USER }).success).toBe(false);
    for (const bad of [null, 'true', 0, 1]) expect(VerifyEmailResponse.safeParse({ user: USER, password_kept: bad }).success).toBe(false);
    // the other session answers do not carry it
    expect(authMfa.response).toBe(SessionResponse);
    expect(Object.keys(SessionResponse.shape)).not.toContain('password_kept');
  });
  it('second factor: a code or a backup code, not both and not neither', () => {
    const ticket = 'ticket-from-login';
    expect(MfaRequest.safeParse({ ticket, code: '123456' }).success).toBe(true);
    expect(MfaRequest.safeParse({ ticket, backup_code: 'abcd-efgh' }).success).toBe(true);
    expect(MfaRequest.safeParse({ ticket, code: '123456', backup_code: 'abcd-efgh' }).success).toBe(false);
    expect(MfaRequest.safeParse({ ticket }).success).toBe(false);
    expect(MfaRequest.safeParse({ code: '123456' }).success).toBe(false); // no ticket: the first factor is not proven
    expect(MfaRequest.safeParse({ ticket, code: '12' }).success).toBe(false);
  });
});
