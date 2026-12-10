// Sign-in on the real database of a slot (test/vitest.integration.config.ts of the API).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase } from '../../../test/support.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { decodeState, encodeState } from './oauth.ts';
import {
  call,
  cookieOf,
  newEmail,
  PASSWORD,
  settle,
  signedUp,
  startAuthApi,
  type TestAuthApi,
  totpAt,
  waitForMail,
} from './integration-support.ts';

let database: ApiDatabase;
let api: TestAuthApi;

beforeAll(async () => {
  database = appDatabase();
  api = await startAuthApi(database);
});

afterAll(async () => {
  await api.close();
  await database.close();
});

const post = (path: string, body: unknown, extra: Parameters<typeof call>[2] = {}) => call(api, path, { method: 'POST', body, ...extra });

describe('sign-up and email code', () => {
  it('creates an unconfirmed account, sends a code, and the code gives a web session with a cookie', async () => {
    const email = newEmail();
    const signup = await post('/api/v1/auth/signup', { email, password: PASSWORD });
    expect(signup.status).toBe(201);
    expect(signup.body).toEqual({ accepted: true });
    expect(signup.cookies).toEqual([]);
    const mail = await waitForMail(api, email, 'verify_code');
    if (mail.kind !== 'verify_code') throw new Error('kind');
    // Not confirmed yet: the correct password says so, nothing else does.
    const early = await post('/api/v1/auth/login', { email, password: PASSWORD });
    expect(early.body.error?.code).toBe('email_not_verified');
    const wrong = await post('/api/v1/auth/verify-email', { email, code: mail.code === '000000' ? '111111' : '000000' });
    expect(wrong.body.error?.code).toBe('invalid_code');
    const verified = await post('/api/v1/auth/verify-email', { email, code: mail.code, password: PASSWORD });
    expect(verified.status).toBe(200);
    expect(verified.body['tokens']).toBeUndefined();
    expect(verified.body['password_kept']).toBe(true);
    const set = verified.cookies.find((c) => c.startsWith('dozor_session='));
    expect(set).toMatch(/^dozor_session=dz_ses_[0-9A-Za-z]+; Path=\/; HttpOnly; SameSite=Lax$/);
    const again = await post('/api/v1/auth/verify-email', { email, code: mail.code });
    expect(again.body.error?.code).toBe('invalid_code');
    const me = await call(api, '/api/v1/me', { cookie: cookieOf(verified, 'dozor_session') });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ email, mfa_enabled: false, locale: 'ru' });
  });

  it('answers a taken address exactly like a new one and mails its owner instead (Q-73)', async () => {
    const { email } = await signedUp(api);
    // The sign-up mail used the minute of this address.
    api.advance(61_000);
    const before = api.mails.length;
    const taken = await post('/api/v1/auth/signup', { email: email.toUpperCase(), password: 'another long password 1' });
    expect(taken.status).toBe(201);
    expect(taken.body).toEqual({ accepted: true });
    const notice = await waitForMail(api, email, 'signup_existing');
    expect(api.mails.length).toBe(before + 1);
    expect(notice.kind).toBe('signup_existing');
    // The old password still works, the new one does not.
    expect((await post('/api/v1/auth/login', { email, password: 'another long password 1' })).body.error?.code).toBe('invalid_credentials');
    expect((await post('/api/v1/auth/login', { email, password: PASSWORD })).status).toBe(200);
  });

  it('refuses an address the mailer would refuse (Q-61) and a weak password', async () => {
    const odd = await post('/api/v1/auth/signup', { email: "o'brien@example.com", password: PASSWORD });
    expect(odd.status).toBe(400);
    expect(odd.body.error).toMatchObject({ code: 'validation_failed', field: 'body.email' });
    const email = newEmail();
    const weak = await post('/api/v1/auth/signup', { email, password: email });
    expect(weak.body.error).toMatchObject({ code: 'password_weak', field: 'body.password' });
  });

  it('resend answers 202 for unknown and known addresses, then 429 within a minute for both', async () => {
    const unknown = newEmail();
    expect((await post('/api/v1/auth/verify-email/resend', { email: unknown })).status).toBe(202);
    const again = await post('/api/v1/auth/verify-email/resend', { email: unknown });
    expect(again.status).toBe(429);
    expect(again.headers.get('retry-after')).not.toBeNull();
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: PASSWORD });
    // The sign-up mail used the minute of this address.
    expect((await post('/api/v1/auth/verify-email/resend', { email })).status).toBe(429);
  });
});

describe('login', () => {
  it('answers unknown addresses and wrong passwords alike, and locks after 5 failures for both (Q-73)', async () => {
    const { email } = await signedUp(api);
    const unknown = newEmail();
    for (let i = 0; i < 5; i += 1) {
      const a = await post('/api/v1/auth/login', { email, password: `wrong password ${i}!` });
      const b = await post('/api/v1/auth/login', { email: unknown, password: `wrong password ${i}!` });
      expect(a.status).toBe(401);
      expect(b.status).toBe(401);
      expect(a.body.error).toEqual(b.body.error);
    }
    const lockedKnown = await post('/api/v1/auth/login', { email, password: PASSWORD });
    const lockedUnknown = await post('/api/v1/auth/login', { email: unknown, password: PASSWORD });
    expect(lockedKnown.status).toBe(423);
    expect(lockedKnown.body.error?.code).toBe('account_locked');
    expect(lockedUnknown.body.error).toEqual(lockedKnown.body.error);
    // The lock of the account is stored with the account: it holds also when the address counter of this process is gone.
    const row = await database.user(await userIdOf(email), ({ models, transaction }) => models.UserCredential.findOne({ where: {}, transaction }));
    expect(row?.passwordLockedUntil).not.toBeNull();
    api.advance(15 * 60_000 + 1_000);
    expect((await post('/api/v1/auth/login', { email, password: PASSWORD })).status).toBe(200);
  });

  it('remember gives a cookie of 30 days, without it a cookie of the browser session', async () => {
    const { email } = await signedUp(api);
    const plain = await post('/api/v1/auth/login', { email, password: PASSWORD });
    expect(plain.cookies.find((c) => c.startsWith('dozor_session='))).not.toMatch(/Max-Age/);
    const remembered = await post('/api/v1/auth/login', { email, password: PASSWORD, remember: true });
    expect(remembered.cookies.find((c) => c.startsWith('dozor_session='))).toMatch(/Max-Age=2592000/);
  });

  it('refuses a cross-site login (login CSRF) and a cross-site request with the cookie (CSRF)', async () => {
    const { email, cookie } = await signedUp(api);
    expect((await post('/api/v1/auth/login', { email, password: PASSWORD }, { site: 'cross' })).status).toBe(403);
    const crossOrigin = await call(api, '/api/v1/me', { method: 'PATCH', body: { name: 'X' }, cookie, site: 'none', headers: { origin: 'https://evil.example' } });
    expect(crossOrigin.status).toBe(403);
    // A bodyless DELETE with the cookie and no Origin at all is refused too.
    const bare = await call(api, '/api/v1/me/sessions', { method: 'DELETE', cookie, site: 'none' });
    expect(bare.status).toBe(403);
    const sameOrigin = await call(api, '/api/v1/me', { method: 'PATCH', body: { name: 'Same' }, cookie, site: 'none', headers: { origin: `http://${api.host}` } });
    expect(sameOrigin.status).toBe(200);
    // Reading needs no origin.
    expect((await call(api, '/api/v1/me', { cookie, site: 'none' })).status).toBe(200);
  });

  it('gives the apps tokens in the body and no cookie; the bearer works, refresh rotates, a reused refresh token ends the session', async () => {
    const { email } = await signedUp(api);
    const login = await post('/api/v1/auth/login', { email, password: PASSWORD }, { client: 'android/1.0', site: 'none' });
    expect(login.status).toBe(200);
    expect(login.cookies).toEqual([]);
    const tokens = login.body['tokens'] as { access_token: string; refresh_token: string; expires_in: number };
    expect(tokens.access_token).toMatch(/^dz_at_/);
    expect(tokens.expires_in).toBe(900);
    expect((await call(api, '/api/v1/me', { bearer: tokens.access_token, site: 'none' })).status).toBe(200);
    // An API token goes past this authenticator (none is installed here, so: 401).
    expect((await call(api, '/api/v1/me', { bearer: 'dz_ci_notatoken', site: 'none' })).status).toBe(401);
    const rotated = await post('/api/v1/auth/refresh', { refresh_token: tokens.refresh_token }, { site: 'none' });
    expect(rotated.status).toBe(200);
    const next = rotated.body['tokens'] as { access_token: string; refresh_token: string };
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect((await call(api, '/api/v1/me', { bearer: tokens.access_token, site: 'none' })).status).toBe(401);
    expect((await call(api, '/api/v1/me', { bearer: next.access_token, site: 'none' })).status).toBe(200);
    const reused = await post('/api/v1/auth/refresh', { refresh_token: tokens.refresh_token }, { site: 'none' });
    expect(reused.body.error?.code).toBe('token_invalid');
    await settle();
    // The theft is answered by ending the session: the new tokens die too.
    expect((await call(api, '/api/v1/me', { bearer: next.access_token, site: 'none' })).status).toBe(401);
    expect((await post('/api/v1/auth/refresh', { refresh_token: next.refresh_token }, { site: 'none' })).body.error?.code).toBe('token_invalid');
    api.advance(16 * 60_000);
    const other = await post('/api/v1/auth/login', { email, password: PASSWORD }, { client: 'ios', site: 'none' });
    const t = other.body['tokens'] as { access_token: string };
    api.advance(16 * 60_000);
    expect((await call(api, '/api/v1/me', { bearer: t.access_token, site: 'none' })).body.error?.code).toBe('token_expired');
  });

  it('logout ends the session of the cookie (web) and of the refresh token (apps), and tells the realtime gateway', async () => {
    const { email, cookie, userId } = await signedUp(api);
    const out = await post('/api/v1/auth/logout', undefined, { cookie });
    expect(out.status).toBe(204);
    expect(out.cookies.some((c) => c.startsWith('dozor_session=;') && c.includes('Max-Age=0'))).toBe(true);
    expect((await call(api, '/api/v1/me', { cookie })).status).toBe(401);
    await settle();
    expect(api.ended).toContain(userId);
    const app = await post('/api/v1/auth/login', { email, password: PASSWORD }, { client: 'ios', site: 'none' });
    const tokens = app.body['tokens'] as { access_token: string; refresh_token: string };
    expect((await post('/api/v1/auth/logout', { refresh_token: tokens.refresh_token }, { site: 'none' })).status).toBe(204);
    expect((await call(api, '/api/v1/me', { bearer: tokens.access_token, site: 'none' })).status).toBe(401);
    // Nothing to end: still 204.
    expect((await post('/api/v1/auth/logout', undefined, { site: 'none' })).status).toBe(204);
  });
});

describe('second factor', () => {
  it('setup, enable with backup codes, login asks for it, TOTP works once, backup codes once, 5 failures lock', async () => {
    const { email, cookie } = await signedUp(api);
    const setup = await post('/api/v1/me/mfa/setup', undefined, { cookie });
    expect(setup.status).toBe(200);
    const secret = String(setup.body['secret']);
    expect(String(setup.body['otpauth_url'])).toMatch(/^otpauth:\/\/totp\//);
    const enable = await post('/api/v1/me/mfa/enable', { code: totpAt(secret, api.now() - 30_000) }, { cookie });
    expect(enable.status).toBe(200);
    const codes = enable.body['backup_codes'] as string[];
    expect(codes).toHaveLength(10);

    const login = await post('/api/v1/auth/login', { email, password: PASSWORD });
    expect(login.body).toMatchObject({ mfa_required: true });
    expect(login.cookies).toEqual([]);
    const ticket = String(login.body['mfa_ticket']);
    // The step used by enable cannot be used again (replay).
    const replay = await post('/api/v1/auth/mfa', { ticket, code: totpAt(secret, api.now() - 30_000) });
    expect(replay.body.error?.code).toBe('invalid_code');
    expect(replay.headers.get('x-dozor-attempts-left')).toBe('4');
    const ok = await post('/api/v1/auth/mfa', { ticket, code: totpAt(secret, api.now()) });
    expect(ok.status).toBe(200);
    expect(cookieOf(ok, 'dozor_session')).toBeDefined();
    // The ticket is single use.
    expect((await post('/api/v1/auth/mfa', { ticket, code: totpAt(secret, api.now() + 30_000) })).body.error?.code).toBe('token_invalid');

    const second = String((await post('/api/v1/auth/login', { email, password: PASSWORD })).body['mfa_ticket']);
    const backup = codes[0] ?? '';
    expect((await post('/api/v1/auth/mfa', { ticket: second, backup_code: backup.toLowerCase() })).status).toBe(200);
    const third = String((await post('/api/v1/auth/login', { email, password: PASSWORD })).body['mfa_ticket']);
    expect((await post('/api/v1/auth/mfa', { ticket: third, backup_code: backup })).body.error).toMatchObject({ code: 'invalid_code', field: 'body.backup_code' });
    for (let i = 0; i < 3; i += 1) await post('/api/v1/auth/mfa', { ticket: third, code: '000000' });
    const locked = await post('/api/v1/auth/mfa', { ticket: third, code: '000000' });
    expect(locked.body.error?.code).toBe('account_locked');
    expect((await post('/api/v1/auth/mfa', { ticket: third, code: totpAt(secret, api.now() + 30_000) })).body.error?.code).toBe('account_locked');
  });

  it('regenerates backup codes one at a time (never more than one set of unused codes)', async () => {
    const { cookie, userId } = await signedUp(api);
    const secret = String((await post('/api/v1/me/mfa/setup', undefined, { cookie })).body['secret']);
    const codes = (await post('/api/v1/me/mfa/enable', { code: totpAt(secret, api.now()) }, { cookie })).body['backup_codes'] as string[];
    const [a, b] = await Promise.all([
      post('/api/v1/me/mfa/backup-codes', { backup_code: codes[1] }, { cookie }),
      post('/api/v1/me/mfa/backup-codes', { backup_code: codes[2] }, { cookie }),
    ]);
    // Serialised on the credentials row: the second request either ran after the first (200, its code was still unused) or its
    // code was deleted by the new set of the first (400 invalid_code). Never a deadlock or a conflict, never two sets.
    const answers = [a, b].sort((x, y) => x.status - y.status);
    expect([[200, 200], [200, 400]]).toContainEqual(answers.map((x) => x.status));
    if (answers[1]?.status === 400) expect(answers[1].body.error?.code).toBe('invalid_code');
    const unused = await database.user(userId, ({ models, transaction }) => models.BackupCode.count({ where: { userId, usedAt: null }, transaction }));
    expect(unused).toBe(10);
    const winner = answers[1]?.status === 400 ? answers[0] : a;
    const disabled = await post('/api/v1/me/mfa/disable', { backup_code: (winner?.body['backup_codes'] as string[])[0] ?? '' }, { cookie });
    // With one 400 the set of the 200 is the live one; with two 200s one of the sets survived and the other's codes no longer work.
    if (answers[1]?.status === 400) expect(disabled.status).toBe(204);
    else expect([204, 400]).toContain(disabled.status);
  });
});

describe('password reset', () => {
  it('forgot answers 202 for every address; the link sets a new password once and ends every session', async () => {
    const { email, cookie, userId } = await signedUp(api);
    // The sign-up mail used the minute of this address.
    api.advance(61_000);
    expect((await post('/api/v1/auth/password/forgot', { email: newEmail() })).status).toBe(202);
    expect((await post('/api/v1/auth/password/forgot', { email })).status).toBe(202);
    const mail = await waitForMail(api, email, 'password_reset');
    if (mail.kind !== 'password_reset') throw new Error('kind');
    expect(mail.resetUrl).toMatch(/^http:\/\/127\.0\.0\.1:5173\/reset-password#token=dz_rst_/);
    const password = 'a brand new long password';
    expect((await post('/api/v1/auth/password/reset', { token: mail.token, password })).status).toBe(204);
    expect((await post('/api/v1/auth/password/reset', { token: mail.token, password: 'yet another long password' })).body.error?.code).toBe('token_invalid');
    expect((await call(api, '/api/v1/me', { cookie })).status).toBe(401);
    await settle();
    expect(api.ended).toContain(userId);
    expect((await post('/api/v1/auth/login', { email, password })).status).toBe(200);
  });
});

describe('pairing of the mobile app', () => {
  it('a pairing code signs the app in once, within its lifetime', async () => {
    const { cookie } = await signedUp(api);
    const pairing = await post('/api/v1/me/pairing-code', undefined, { cookie });
    expect(pairing.status).toBe(200);
    expect(Math.abs(Date.parse(String(pairing.body['expires_at'])) - api.now() - 10 * 60_000)).toBeLessThan(5_000);
    const payload = new URL(String(pairing.body['qr_payload']));
    const code = payload.searchParams.get('code') ?? '';
    expect(code).toMatch(/^dz_pair_/);
    expect((await post('/api/v1/auth/pairing', { code }, { site: 'none' })).status).toBe(400);
    const app = await post('/api/v1/auth/pairing', { code }, { client: 'ios', site: 'none' });
    expect(app.status).toBe(200);
    expect((app.body['tokens'] as { access_token: string }).access_token).toMatch(/^dz_at_/);
    expect((await post('/api/v1/auth/pairing', { code }, { client: 'ios', site: 'none' })).body.error?.code).toBe('token_invalid');
    const late = new URL(String((await post('/api/v1/me/pairing-code', undefined, { cookie })).body['qr_payload'])).searchParams.get('code') ?? '';
    api.advance(11 * 60_000);
    expect((await post('/api/v1/auth/pairing', { code: late }, { client: 'android', site: 'none' })).body.error?.code).toBe('token_expired');
  });
});

describe('OAuth', () => {
  it('authorize sets a single-use state cookie; the callback checks it and creates or links the account', async () => {
    const start = await call(api, '/api/v1/auth/oauth/github?next=%2Fincidents%3Fx%3D1', { site: 'none' });
    expect(start.status).toBe(302);
    const location = new URL(start.headers.get('location') ?? '');
    const state = location.searchParams.get('state') ?? '';
    const set = start.cookies.find((c) => c.startsWith('dozor_oauth=')) ?? '';
    expect(set).toMatch(/HttpOnly; SameSite=Lax; Max-Age=600$/);
    const oauthCookie = set.split(';')[0] ?? '';
    expect((await call(api, '/api/v1/auth/oauth/github?next=%2F%2Fevil.example', { site: 'none' })).body.error?.field).toBe('query.next');
    expect((await call(api, '/api/v1/auth/oauth/google', { site: 'none' })).status).toBe(404);

    const email = newEmail();
    api.identity = { subject: `gh-${email}`, email, emailVerified: true, name: 'Octo Cat' };
    const wrongState = await post('/api/v1/auth/oauth/github/callback', { code: 'good', state: 'x'.repeat(43) }, { cookie: oauthCookie });
    expect(wrongState.body.error?.code).toBe('token_invalid');
    const ok = await post('/api/v1/auth/oauth/github/callback', { code: 'good', state }, { cookie: oauthCookie });
    expect(ok.status).toBe(200);
    expect(ok.body['user']).toMatchObject({ email, name: 'Octo Cat' });
    expect(ok.body['next']).toBe('/incidents?x=1');
    expect(ok.cookies.some((c) => c.startsWith('dozor_oauth=;'))).toBe(true);
    // The same state again: refused.
    expect((await post('/api/v1/auth/oauth/github/callback', { code: 'good', state }, { cookie: oauthCookie })).body.error?.code).toBe('token_invalid');
    // Without the cookie: refused.
    expect((await post('/api/v1/auth/oauth/github/callback', { code: 'good', state })).body.error?.code).toBe('token_invalid');
  });

  it('links an existing account with the same confirmed address, and refuses an unconfirmed provider address', async () => {
    const { email, userId } = await signedUp(api);
    const begin = async (): Promise<{ cookie: string; state: string }> => {
      const start = await call(api, '/api/v1/auth/oauth/github', { site: 'none' });
      return { cookie: start.cookies[0]?.split(';')[0] ?? '', state: new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '' };
    };
    api.identity = { subject: `gh-link-${email}`, email, emailVerified: true, name: null };
    const first = await begin();
    const linked = await post('/api/v1/auth/oauth/github/callback', { code: 'good', state: first.state }, { cookie: first.cookie });
    expect((linked.body['user'] as { id: string }).id).toBe(userId);
    expect(linked.body['next']).toBeUndefined();
    api.identity = { subject: 'gh-unconfirmed', email: newEmail(), emailVerified: false, name: null };
    const second = await begin();
    expect((await post('/api/v1/auth/oauth/github/callback', { code: 'good', state: second.state }, { cookie: second.cookie })).body.error?.code).toBe('email_not_verified');
  });

  it('an account with a second factor answers mfa_required, with `next` beside the ticket', async () => {
    const { email, cookie } = await signedUp(api);
    const secret = String((await post('/api/v1/me/mfa/setup', undefined, { cookie })).body['secret']);
    expect((await post('/api/v1/me/mfa/enable', { code: totpAt(secret, api.now()) }, { cookie })).status).toBe(200);
    const start = await call(api, '/api/v1/auth/oauth/github?next=%2Fincidents', { site: 'none' });
    const oauthCookie = start.cookies[0]?.split(';')[0] ?? '';
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
    api.identity = { subject: `gh-mfa-${email}`, email, emailVerified: true, name: null };
    const answer = await post('/api/v1/auth/oauth/github/callback', { code: 'good', state }, { cookie: oauthCookie });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ mfa_required: true, next: '/incidents' });
    expect(String(answer.body['mfa_ticket'])).not.toBe('');
    expect(answer.body['user']).toBeUndefined();
  });

  it('an unsafe `next` in a forged state cookie is dropped', async () => {
    const start = await call(api, '/api/v1/auth/oauth/github', { site: 'none' });
    const raw = (start.cookies[0]?.split(';')[0] ?? '').slice('dozor_oauth='.length);
    const decoded = decodeState(raw);
    expect(decoded).not.toBeNull();
    if (decoded === null) return;
    const forged = `dozor_oauth=${encodeState({ ...decoded, next: '//evil.example' })}`;
    const email = newEmail();
    api.identity = { subject: `gh-forged-${email}`, email, emailVerified: true, name: null };
    const answer = await post('/api/v1/auth/oauth/github/callback', { code: 'good', state: decoded.state }, { cookie: forged });
    expect(answer.status).toBe(200);
    expect(answer.body['user']).toMatchObject({ email });
    expect(answer.body['next']).toBeUndefined();
  });
});

describe('logs', () => {
  it('no address, code or token of these tests reached a log line', () => {
    const text = api.logs.join('\n');
    expect(api.logs.filter((l) => l.includes('"level":"error"'))).toEqual([]);
    expect(text).not.toMatch(/@example\.com|dz_(ses|at|rt|rst|pair)_|correct horse/);
  });
});

async function userIdOf(email: string): Promise<string> {
  const id = await database.lookup('email', email, async ({ models, transaction }) => {
    const row = await models.User.findOne({ where: { email }, attributes: ['id'], transaction });
    return row?.id ?? null;
  });
  if (id === null) throw new Error('no user');
  return id;
}
