import { describe, expect, it } from 'vitest';
import { ForgotPasswordRequest, LoginRequest, MfaRequest, SignupRequest, VerifyEmailRequest } from './index.ts';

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
