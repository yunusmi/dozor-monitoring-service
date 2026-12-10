import { describe, expect, it, vi } from 'vitest';
import { ApiError, type useApi } from '../../app/public';
import { createFakeAuthSource } from './fake';
import { createHttpAuthSource } from './source';

const USER = { id: '11111111-1111-4111-8111-111111111111', email: 'you@padelapp.club', name: 'Аня', locale: 'ru', timezone: 'Europe/Moscow' };

interface Call { method?: string; path: string; body?: unknown; idempotencyKey?: string; skipUnauthenticatedHandler?: boolean }

/** A stand-in of the ApiClient that records the request and runs the parser of the source over a canned answer. */
function stubApi(answer: unknown) {
  const calls: Call[] = [];
  const api = {
    request: vi.fn((options: Call & { parse: (raw: unknown) => unknown }) => {
      calls.push(options);
      try { return Promise.resolve(options.parse(answer)); } catch (error) { return Promise.reject(error instanceof Error ? error : new Error('parse failed')); }
    }),
  };
  return { calls, source: createHttpAuthSource(api as unknown as ReturnType<typeof useApi>) };
}

describe('HTTP source', () => {
  it('sign-in: a session answer and an MFA answer, on a public call with its Idempotency-Key', async () => {
    const ok = stubApi({ user: USER });
    await expect(ok.source.login({ email: 'you@padelapp.club', password: 'pw' }, 'key-00001')).resolves.toEqual({ kind: 'session', user: USER });
    expect(ok.calls[0]).toMatchObject({ method: 'POST', path: '/auth/login', idempotencyKey: 'key-00001', skipUnauthenticatedHandler: true });

    const mfa = stubApi({ mfa_required: true, mfa_ticket: 'tkt' });
    await expect(mfa.source.login({ email: 'a@b.ru', password: 'pw' }, 'key-00002')).resolves.toEqual({ kind: 'mfa', mfaTicket: 'tkt' });
  });

  it('refuses an answer that is neither a session nor an MFA request', async () => {
    const bad = stubApi({ hello: 'world' });
    await expect(bad.source.login({ email: 'a@b.ru', password: 'pw' }, 'key-00003')).rejects.toBeDefined();
    await expect(bad.source.verifyEmail({ email: 'a@b.ru', code: '123456' }, 'key-00004')).rejects.toBeDefined();
  });

  it('sends the second factor, the reset and the forgot request to the contract paths', async () => {
    const s = stubApi({ user: USER });
    await s.source.submitMfa({ ticket: 't', backup_code: '7KQ2-91XA' }, 'key-00005');
    expect(s.calls[0]).toMatchObject({ path: '/auth/mfa', body: { ticket: 't', backup_code: '7KQ2-91XA' } });
    const accepted = stubApi({ accepted: true });
    await accepted.source.forgotPassword('a@b.ru', 'key-00006');
    await accepted.source.signup({ email: 'a@b.ru', password: 'x'.repeat(12) }, 'key-00007');
    expect(accepted.calls.map((c) => c.path)).toEqual(['/auth/password/forgot', '/auth/signup']);
    const reset = stubApi(undefined);
    await expect(reset.source.resetPassword({ token: 't', password: 'x'.repeat(12) }, 'key-00008')).resolves.toBeUndefined();
    expect(reset.calls[0]?.path).toBe('/auth/password/reset');
  });

  it('OAuth: the authorize URL carries only a path, encoded; the callback is a POST', async () => {
    const { source, calls } = stubApi({ user: USER });
    expect(source.oauthAuthorizeUrl('github', null)).toBe('/api/v1/auth/oauth/github');
    expect(source.oauthAuthorizeUrl('google', '/incidents?a=1&b=2')).toBe('/api/v1/auth/oauth/google?next=%2Fincidents%3Fa%3D1%26b%3D2');
    await source.oauthCallback('github', { code: 'c', state: 's' }, 'key-00009');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/auth/oauth/github/callback' });
  });

  it('sign-in sends remember in the body of /auth/login', async () => {
    const s = stubApi({ user: USER });
    await s.source.login({ email: 'a@b.ru', password: 'pw', remember: true }, 'key-00011');
    expect(s.calls[0]).toMatchObject({ path: '/auth/login', body: { email: 'a@b.ru', password: 'pw', remember: true } });
  });

  it('OAuth callback: next of a session answer and of an MFA answer is kept; no next stays absent', async () => {
    const session = stubApi({ user: USER, next: '/incidents?tab=open' });
    await expect(session.source.oauthCallback('github', { code: 'c', state: 's' }, 'key-00012')).resolves.toEqual({ kind: 'session', user: USER, next: '/incidents?tab=open' });
    const mfa = stubApi({ mfa_required: true, mfa_ticket: 'tkt', next: '/services' });
    await expect(mfa.source.oauthCallback('github', { code: 'c', state: 's' }, 'key-00013')).resolves.toEqual({ kind: 'mfa', mfaTicket: 'tkt', next: '/services' });
    const none = stubApi({ user: USER });
    const outcome = await none.source.oauthCallback('github', { code: 'c', state: 's' }, 'key-00014');
    expect(outcome).toEqual({ kind: 'session', user: USER });
    expect('next' in outcome).toBe(false);
  });

  it('OAuth callback: a next longer than the contract allows is dropped, the sign-in still succeeds; other fields are still checked', async () => {
    const long = `/${'a'.repeat(2048)}`;
    const session = stubApi({ user: USER, next: long });
    const outcome = await session.source.oauthCallback('github', { code: 'c', state: 's' }, 'key-00015');
    expect(outcome).toEqual({ kind: 'session', user: USER });
    expect('next' in outcome).toBe(false);
    const mfa = stubApi({ mfa_required: true, mfa_ticket: 'tkt', next: long });
    await expect(mfa.source.oauthCallback('github', { code: 'c', state: 's' }, 'key-00016')).resolves.toEqual({ kind: 'mfa', mfaTicket: 'tkt' });
    await expect(stubApi({ hello: 'x', next: '/a' }).source.oauthCallback('github', { code: 'c', state: 's' }, 'key-00017')).rejects.toBeDefined();
    // exactly at the limit is kept
    const edge = `/${'a'.repeat(2047)}`;
    await expect(stubApi({ user: USER, next: edge }).source.oauthCallback('github', { code: 'c', state: 's' }, 'key-00018')).resolves.toMatchObject({ next: edge });
  });

  it('reads the assumed invite preview defensively', async () => {
    const good = stubApi({ org_name: 'PadelApp', email: 'd@p.club', role: 'engineer', env_scope: ['production', 7], teams: ['Backend'], member_count: 6, service_count: -1, expires_at: '2026-12-09T14:00:00Z' });
    await expect(good.source.getInvitePreview('tok')).resolves.toEqual({
      orgName: 'PadelApp', email: 'd@p.club', role: 'engineer', envScope: ['production'], inviterName: null, teams: ['Backend'], memberCount: 6, serviceCount: null, expiresAt: '2026-12-09T14:00:00Z',
    });
    expect(good.calls[0]?.path).toBe('/invites/tok');
    const named = stubApi({ org_name: 'x', email: 'e@e.ru', role: 'viewer', env_scope: [], inviter_name: 'Аня', expires_at: 'z' });
    await expect(named.source.getInvitePreview('t')).resolves.toMatchObject({ inviterName: 'Аня', envScope: [] });
    await expect(stubApi({ org_name: 'x', email: 'e@e.ru', role: 'god', expires_at: 'z' }).source.getInvitePreview('t')).rejects.toBeDefined();
    await expect(stubApi('nope').source.getInvitePreview('t')).rejects.toBeDefined();
    // a token with path characters cannot escape its segment
    const odd = stubApi({ org_name: 'x', email: 'e@e.ru', role: 'viewer', expires_at: 'z' });
    await odd.source.getInvitePreview('../me');
    expect(odd.calls[0]?.path).toBe('/invites/..%2Fme');
  });

  it('verify-email reads password_kept of the answer (T-205); an answer without it, or with something else, says null', async () => {
    for (const kept of [true, false]) {
      const s = stubApi({ user: USER, password_kept: kept });
      await expect(s.source.verifyEmail({ email: 'a@b.ru', code: '123456', password: 'pw' }, 'key-00019')).resolves.toEqual({ user: USER, passwordKept: kept });
      expect(s.calls[0]).toMatchObject({ method: 'POST', path: '/auth/verify-email', body: { email: 'a@b.ru', code: '123456', password: 'pw' }, skipUnauthenticatedHandler: true });
    }
    for (const answer of [{ user: USER }, { user: USER, password_kept: 'true' }, { user: USER, password_kept: null }, { user: USER, password_kept: 1 }]) {
      await expect(stubApi(answer).source.verifyEmail({ email: 'a@b.ru', code: '123456' }, 'key-00020')).resolves.toEqual({ user: USER, passwordKept: null });
    }
    // the session itself is still checked
    await expect(stubApi({ password_kept: true }).source.verifyEmail({ email: 'a@b.ru', code: '123456' }, 'key-00021')).rejects.toBeDefined();
  });

  it('MFA setup, sessions and revoke use the /me contract paths', async () => {
    const setup = stubApi({ otpauth_url: 'otpauth://totp/Dozor:a?secret=ABC', secret: 'ABC' });
    await expect(setup.source.setupMfa('key-00010')).resolves.toMatchObject({ secret: 'ABC' });
    expect(setup.calls[0]?.path).toBe('/me/mfa/setup');
    const del = stubApi(undefined);
    await del.source.revokeSession('a/b');
    expect(del.calls[0]).toMatchObject({ method: 'DELETE', path: '/me/sessions/a%2Fb' });
  });
});

describe('fake source', () => {
  it('checks the codes and records the calls without their secrets', async () => {
    const fake = createFakeAuthSource();
    await expect(fake.verifyEmail({ email: 'a@b.ru', code: '000000' }, 'k')).rejects.toMatchObject({ code: 'invalid_code' });
    await expect(fake.verifyEmail({ email: 'a@b.ru', code: '482913' }, 'k')).resolves.toMatchObject({ user: { email: 'a@b.ru' }, passwordKept: false });
    await expect(fake.verifyEmail({ email: 'a@b.ru', code: '482913', password: 'super-secret-pass' }, 'k')).resolves.toMatchObject({ passwordKept: true });
    const other = createFakeAuthSource({ signupPasswordMatches: false });
    await expect(other.verifyEmail({ email: 'a@b.ru', code: '482913', password: 'super-secret-pass' }, 'k')).resolves.toMatchObject({ passwordKept: false });
    await fake.login({ email: 'a@b.ru', password: 'super-secret-pass' }, 'k');
    await fake.resetPassword({ token: 'demo', password: 'super-secret-pass' }, 'k');
    expect(JSON.stringify(fake.state.calls)).not.toContain('super-secret-pass');
    expect(JSON.stringify(fake.state.calls)).not.toContain('482913');
  });

  it('asks for the second factor and locks after five wrong codes', async () => {
    const fake = createFakeAuthSource({ mfaRequired: true });
    await expect(fake.login({ email: 'a@b.ru', password: 'pw' }, 'k')).resolves.toMatchObject({ kind: 'mfa' });
    await expect(fake.submitMfa({ ticket: 't', backup_code: '7kq2-91xa' }, 'k')).resolves.toBeDefined();
    for (let i = 0; i < 4; i += 1) await expect(fake.submitMfa({ ticket: 't', code: '111111' }, 'k')).rejects.toMatchObject({ code: 'invalid_code' });
    await expect(fake.submitMfa({ ticket: 't', code: '111111' }, 'k')).rejects.toMatchObject({ code: 'account_locked' });
  });

  it('carries the demo marker of the production build guard, without making it visible', () => {
    const fake = createFakeAuthSource();
    expect(Object.getOwnPropertyDescriptor(fake, 'marker')?.value).toBe('__dozor_demo_marker_v1__');
    expect(Object.keys(fake)).not.toContain('marker');
  });

  it('revokes a session, fails on demand and honours an abort', async () => {
    const fake = createFakeAuthSource();
    const before = await fake.listSessions();
    const other = before.find((s) => !s.current);
    await fake.revokeSession(other?.id ?? '');
    expect(await fake.listSessions()).toHaveLength(before.length - 1);
    const failing = createFakeAuthSource({ failWith: () => new ApiError({ code: 'internal', status: 500, message: 'x' }) });
    await expect(failing.listSessions()).rejects.toMatchObject({ code: 'internal' });
    const controller = new AbortController();
    controller.abort();
    await expect(fake.listSessions(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
