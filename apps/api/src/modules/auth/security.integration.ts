// The findings of the T-030 security review, each with a test that fails without its fix (real database of a slot,
// test/vitest.integration.config.ts of the API).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppDatabase, parseDatabaseUrl } from '@dozor/database/client';
import { url } from '../../../test/slots.ts';
import { appDatabase } from '../../../test/support.ts';
import { defineApiModels } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { call, cookieOf, newEmail, PASSWORD, signedUp, startAuthApi, type TestAuthApi, totpAt, waitForMail } from './integration-support.ts';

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

async function codeOf(email: string, after = 0): Promise<string> {
  const mail = await waitForMail(api, email, 'verify_code', after);
  if (mail.kind !== 'verify_code') throw new Error('kind');
  return mail.code;
}

const otherThan = (code: string): string => (code === '000000' ? '111111' : '000000');

async function mfaUser(): Promise<{ email: string; cookie: string; userId: string; secret: string; codes: string[] }> {
  const user = await signedUp(api);
  const secret = String((await post('/api/v1/me/mfa/setup', undefined, { cookie: user.cookie })).body['secret']);
  const enable = await post('/api/v1/me/mfa/enable', { code: totpAt(secret, api.now()) }, { cookie: user.cookie });
  if (enable.status !== 200) throw new Error(`enable ${enable.status}`);
  return { ...user, secret, codes: enable.body['backup_codes'] as string[] };
}

/** A 6-digit code that is none of the TOTP codes the server accepts now. */
function wrongTotp(secret: string): string {
  const live = new Set([-30_000, 0, 30_000].map((d) => totpAt(secret, api.now() + d)));
  for (const candidate of ['000000', '111111', '222222', '333333']) if (!live.has(candidate)) return candidate;
  throw new Error('no wrong code');
}

async function oauthWith(email: string, subject: string) {
  const start = await call(api, '/api/v1/auth/oauth/github', { site: 'none' });
  const cookie = start.cookies[0]?.split(';')[0] ?? '';
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
  api.identity = { subject, email, emailVerified: true, name: null };
  return post('/api/v1/auth/oauth/github/callback', { code: 'good', state }, { cookie });
}

describe('sign-up', () => {
  it('(1) an OAuth identity takes over an unconfirmed account: the password, the code and the sessions of that sign-up die', async () => {
    const email = newEmail();
    const attackerPassword = 'the attacker knows this one';
    expect((await post('/api/v1/auth/signup', { email, password: attackerPassword })).status).toBe(201);
    const attackerCode = await codeOf(email);
    const victim = await oauthWith(email, `gh-victim-${email}`);
    expect(victim.status).toBe(200);
    expect((await post('/api/v1/auth/login', { email, password: attackerPassword })).body.error?.code).toBe('invalid_credentials');
    expect((await post('/api/v1/auth/verify-email', { email, code: attackerCode })).body.error?.code).toBe('invalid_code');
  });

  it('(2a) within the pause no new code is made: the code that was mailed keeps working', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: PASSWORD });
    const code = await codeOf(email);
    expect((await post('/api/v1/auth/signup', { email, password: PASSWORD })).status).toBe(201);
    expect((await post('/api/v1/auth/verify-email', { email, code, password: PASSWORD })).status).toBe(200);
  });
});

describe('pre-registration takeover (round 2, item 1)', () => {
  const attacker = 'the attacker knows this one';
  const victim = 'only the victim knows this';

  it('the normal flow: sign-up, then verify with the password of the sign-up, gives a session and keeps the password', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: PASSWORD });
    const verified = await post('/api/v1/auth/verify-email', { email, code: await codeOf(email), password: PASSWORD });
    expect(verified.status).toBe(200);
    expect(verified.body['password_kept']).toBe(true);
    expect(cookieOf(verified, 'dozor_session')).toBeDefined();
    expect(api.mails.some((m) => m.to === email && m.kind === 'password_reset')).toBe(false);
    expect((await post('/api/v1/auth/login', { email, password: PASSWORD })).status).toBe(200);
  });

  it('verify without the password (or with another one) confirms, clears the stored password and mails a reset link', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: PASSWORD });
    const verified = await post('/api/v1/auth/verify-email', { email, code: await codeOf(email) });
    expect(verified.status).toBe(200);
    expect(verified.body['password_kept']).toBe(false);
    const reset = await waitForMail(api, email, 'password_reset');
    expect(reset.kind === 'password_reset' ? reset.resetUrl : '').toContain('#token=');
    expect((await post('/api/v1/auth/login', { email, password: PASSWORD })).body.error?.code).toBe('invalid_credentials');
  });

  it('verify with a password that is not the stored one answers password_kept: false, clears it and mails a reset link (T-205)', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: PASSWORD });
    const verified = await post('/api/v1/auth/verify-email', { email, code: await codeOf(email), password: 'another long password 2' });
    expect(verified.status).toBe(200);
    expect(verified.body['password_kept']).toBe(false);
    expect(cookieOf(verified, 'dozor_session')).toBeDefined();
    expect((await waitForMail(api, email, 'password_reset')).kind).toBe('password_reset');
    expect((await post('/api/v1/auth/login', { email, password: PASSWORD })).body.error?.code).toBe('invalid_credentials');
    expect((await post('/api/v1/auth/login', { email, password: 'another long password 2' })).body.error?.code).toBe('invalid_credentials');
  });

  it('the answer of an app carries password_kept next to its tokens (T-205)', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: PASSWORD });
    const verified = await post('/api/v1/auth/verify-email', { email, code: await codeOf(email), password: PASSWORD }, { client: 'ios', site: 'none' });
    expect(verified.status).toBe(200);
    expect(verified.body['password_kept']).toBe(true);
    const tokens = verified.body['tokens'] as { access_token?: unknown; refresh_token?: unknown } | undefined;
    expect(String(tokens?.access_token)).toMatch(/^dz_at_/);
    expect(typeof tokens?.refresh_token).toBe('string');
    expect(verified.cookies).toEqual([]);
  });

  it('a caller who did not prove the code learns nothing of the password: the same errors, no password_kept, nothing changes (T-205)', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: PASSWORD });
    const code = await codeOf(email);
    const wrong = [{ password: PASSWORD }, { password: 'not the stored password' }, {}];
    const answers = [];
    for (const extra of wrong) answers.push(await post('/api/v1/auth/verify-email', { email, code: otherThan(code), ...extra }));
    for (const answer of answers) {
      expect(answer.status).toBe(400);
      expect(answer.body).toEqual({ error: answers[2]?.body.error });
      expect(answer.body.error?.code).toBe('invalid_code');
      expect('password_kept' in answer.body).toBe(false);
      expect(answer.cookies).toEqual([]);
    }
    // An expired code (known to the caller) answers the same whatever password comes with it, and keeps the stored one.
    const late = newEmail();
    await post('/api/v1/auth/signup', { email: late, password: PASSWORD });
    const lateCode = await codeOf(late);
    api.advance(16 * 60_000);
    const expired = [
      await post('/api/v1/auth/verify-email', { email: late, code: lateCode, password: PASSWORD }),
      await post('/api/v1/auth/verify-email', { email: late, code: lateCode, password: 'not the stored password' }),
    ];
    for (const answer of expired) {
      expect(answer.status).toBe(expired[0]?.status);
      expect(answer.body).toEqual({ error: expired[0]?.body.error });
      expect(answer.body.error?.code).toBe('code_expired');
      expect('password_kept' in answer.body).toBe(false);
    }
    // Neither address lost its password or was confirmed by those tries.
    for (const address of [email, late]) expect((await post('/api/v1/auth/login', { email: address, password: PASSWORD })).body.error?.code).toBe('email_not_verified');
    expect(api.mails.some((m) => (m.to === email || m.to === late) && m.kind === 'password_reset')).toBe(false);
  });

  it('attacker first, then the victim with resend and verify: the password of the attacker never logs in', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: attacker });
    api.advance(61_000);
    const before = api.mails.length;
    const again = await post('/api/v1/auth/signup', { email, password: victim });
    expect(again.status).toBe(201);
    expect(again.body).toEqual({ accepted: true });
    await waitForMail(api, email, 'signup_existing');
    // No new code went out with the second sign-up: only the "you already have an account" mail.
    expect(api.mails.slice(before).map((m) => m.kind)).toEqual(['signup_existing']);
    api.advance(61_000);
    const sent = api.mails.length;
    expect((await post('/api/v1/auth/verify-email/resend', { email })).status).toBe(202);
    // T-434: the code is made after the answer.
    const code = await waitForMail(api, email, 'verify_code', sent);
    if (code.kind !== 'verify_code') throw new Error('no code');
    const verified = await post('/api/v1/auth/verify-email', { email, code: code.code, password: victim });
    expect(verified.status).toBe(200);
    // T-205: the victim typed a password that is not the stored one; the answer says so, the web shows "set a new password".
    expect(verified.body['password_kept']).toBe(false);
    expect((await post('/api/v1/auth/login', { email, password: attacker })).body.error?.code).toBe('invalid_credentials');
    const link = await waitForMail(api, email, 'password_reset');
    if (link.kind !== 'password_reset') throw new Error('kind');
    expect((await post('/api/v1/auth/password/reset', { token: link.token, password: victim })).status).toBe(204);
    expect((await post('/api/v1/auth/login', { email, password: victim })).status).toBe(200);
    expect((await post('/api/v1/auth/login', { email, password: attacker })).body.error?.code).toBe('invalid_credentials');
  });

  it('attacker first, then the victim with the reset link: the password of the attacker never logs in', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: attacker });
    const attackerCode = await codeOf(email);
    api.advance(61_000);
    await post('/api/v1/auth/signup', { email, password: victim });
    const notice = await waitForMail(api, email, 'signup_existing');
    expect(notice.kind).toBe('signup_existing');
    api.advance(61_000);
    await post('/api/v1/auth/password/forgot', { email });
    const link = await waitForMail(api, email, 'password_reset');
    if (link.kind !== 'password_reset') throw new Error('kind');
    expect((await post('/api/v1/auth/password/reset', { token: link.token, password: victim })).status).toBe(204);
    expect((await post('/api/v1/auth/login', { email, password: attacker })).body.error?.code).toBe('invalid_credentials');
    expect((await post('/api/v1/auth/login', { email, password: victim })).status).toBe(200);
    expect((await post('/api/v1/auth/verify-email', { email, code: attackerCode, password: attacker })).body.error?.code).toBe('invalid_code');
  });

  it('victim first, attacker second: the password of the victim works, the one of the attacker does not', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: victim });
    const code = await codeOf(email);
    api.advance(61_000);
    await post('/api/v1/auth/signup', { email, password: attacker });
    await waitForMail(api, email, 'signup_existing');
    // The second sign-up made no new code: the first one still works.
    expect([...api.mails].reverse().find((m) => m.to === email && m.kind === 'verify_code')).toMatchObject({ code });
    const verified = await post('/api/v1/auth/verify-email', { email, code, password: victim });
    expect(verified.status).toBe(200);
    expect(verified.body['password_kept']).toBe(true);
    expect((await post('/api/v1/auth/login', { email, password: victim })).status).toBe(200);
    expect((await post('/api/v1/auth/login', { email, password: attacker })).body.error?.code).toBe('invalid_credentials');
  });

  it('verify-email answers alike for unknown, unconfirmed and confirmed addresses over 7 tries (round 2, item 2)', async () => {
    const unconfirmed = newEmail();
    await post('/api/v1/auth/signup', { email: unconfirmed, password: PASSWORD });
    const code = await codeOf(unconfirmed);
    const { email: confirmed } = await signedUp(api);
    const tries = async (email: string) => {
      const out: unknown[] = [];
      for (let i = 0; i < 7; i += 1) out.push((await post('/api/v1/auth/verify-email', { email, code: otherThan(code) })).body.error);
      return out;
    };
    const a = await tries(newEmail());
    expect(a.map((e) => (e as { code: string }).code)).toEqual(['invalid_code', 'invalid_code', 'invalid_code', 'invalid_code', 'invalid_code', 'account_locked', 'account_locked']);
    expect(await tries(unconfirmed)).toEqual(a);
    expect(await tries(confirmed)).toEqual(a);
  });
});

describe('email codes', () => {
  it('(2b) email code tries count per person across codes: 5 wrong, then even the right new code is locked out', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: PASSWORD });
    const first = await codeOf(email);
    for (let i = 0; i < 3; i += 1) expect((await post('/api/v1/auth/verify-email', { email, code: otherThan(first) })).body.error?.code).toBe('invalid_code');
    api.advance(61_000);
    const sent = api.mails.length;
    expect((await post('/api/v1/auth/verify-email/resend', { email })).status).toBe(202);
    const second = await codeOf(email, sent);
    expect(second === first ? 'same' : 'new').toBe('new');
    for (let i = 0; i < 2; i += 1) expect((await post('/api/v1/auth/verify-email', { email, code: otherThan(second) })).body.error?.code).toBe('invalid_code');
    const locked = await post('/api/v1/auth/verify-email', { email, code: second });
    expect(locked.status).toBe(423);
    expect(locked.body.error?.code).toBe('account_locked');
    // An address without an account answers the same way after 5 tries.
    const unknown = newEmail();
    for (let i = 0; i < 5; i += 1) expect((await post('/api/v1/auth/verify-email', { email: unknown, code: '123456' })).body.error?.code).toBe('invalid_code');
    expect((await post('/api/v1/auth/verify-email', { email: unknown, code: '123456' })).body.error).toEqual(locked.body.error);
  });

  it('(5) a code of a confirmed address never signs in (a reset confirmed it and used the codes up)', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: PASSWORD });
    const code = await codeOf(email);
    api.advance(61_000);
    await post('/api/v1/auth/password/forgot', { email });
    const mail = await waitForMail(api, email, 'password_reset');
    if (mail.kind !== 'password_reset') throw new Error('kind');
    expect((await post('/api/v1/auth/password/reset', { token: mail.token, password: 'a brand new long password' })).status).toBe(204);
    const late = await post('/api/v1/auth/verify-email', { email, code });
    expect(late.body.error?.code).toBe('invalid_code');
    expect(late.cookies).toEqual([]);
  });

  it('(6) an expired code is reported only to someone who knows it', async () => {
    const email = newEmail();
    await post('/api/v1/auth/signup', { email, password: PASSWORD });
    const code = await codeOf(email);
    api.advance(16 * 60_000);
    expect((await post('/api/v1/auth/verify-email', { email, code: otherThan(code) })).body.error?.code).toBe('invalid_code');
    expect((await post('/api/v1/auth/verify-email', { email, code })).body.error?.code).toBe('code_expired');
  });
});

describe('parallel guesses (4)', () => {
  it('20 parallel wrong passwords: at most 5 are evaluated, the rest are refused by the lock', async () => {
    const { email } = await signedUp(api);
    const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => post('/api/v1/auth/login', { email, password: `wrong password number ${i}` })));
    const statuses = answers.map((a) => a.status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5);
    // 423: refused by the lock. 429: refused before auth by the in-flight cap of anonymous callers (T-146, 16 at a time). Both are
    // refusals; only a 401 was evaluated.
    expect(statuses.filter((s) => s !== 401 && s !== 423 && s !== 429)).toEqual([]);
    expect((await post('/api/v1/auth/login', { email, password: PASSWORD })).status).toBe(423);
  });

  it('20 parallel wrong TOTP codes: at most 5 are evaluated', async () => {
    const { email, secret } = await mfaUser();
    const ticket = String((await post('/api/v1/auth/login', { email, password: PASSWORD })).body['mfa_ticket']);
    const wrong = wrongTotp(secret);
    const answers = await Promise.all(Array.from({ length: 20 }, () => post('/api/v1/auth/mfa', { ticket, code: wrong })));
    const codes = answers.map((a) => a.body.error?.code);
    // Four answer invalid_code (attempts left 4..1); the fifth evaluated one and every refused one answer account_locked.
    expect(codes.filter((c) => c === 'invalid_code').length).toBeLessThanOrEqual(4);
    // account_locked: refused by the lock (or the fifth evaluated one). 429 rate_limited: refused before auth by the in-flight cap of
    // anonymous callers (T-146). Only invalid_code answers come from evaluated codes that left tries.
    expect(answers.filter((a) => a.status !== 429).map((a) => a.body.error?.code).filter((c) => c !== 'invalid_code' && c !== 'account_locked')).toEqual([]);
    expect((await post('/api/v1/auth/mfa', { ticket, code: totpAt(secret, api.now()) })).body.error?.code).toBe('account_locked');
  });

  it('one backup code twice in parallel on /auth/mfa: one session, the code used once', async () => {
    const { email, userId, codes } = await mfaUser();
    const ticket = String((await post('/api/v1/auth/login', { email, password: PASSWORD })).body['mfa_ticket']);
    const answers = await Promise.all([0, 1].map(() => post('/api/v1/auth/mfa', { ticket, backup_code: codes[3] ?? '' })));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 400]);
    const used = await database.user(userId, ({ models, transaction }) => models.BackupCode.count({ where: { userId }, transaction }));
    const unused = await database.user(userId, ({ models, transaction }) => models.BackupCode.count({ where: { userId, usedAt: null }, transaction }));
    expect(used - unused).toBe(1);
  });

  it('(9) the refresh race: the loser ends the session, so the tokens of the winner die too', async () => {
    const { email } = await signedUp(api);
    const login = await post('/api/v1/auth/login', { email, password: PASSWORD }, { client: 'ios', site: 'none' });
    const tokens = login.body['tokens'] as { refresh_token: string };
    const answers = await Promise.all([0, 1].map(() => post('/api/v1/auth/refresh', { refresh_token: tokens.refresh_token }, { site: 'none' })));
    const sorted = [...answers].sort((a, b) => a.status - b.status);
    expect(sorted.map((a) => a.status)).toEqual([200, 401]);
    expect(sorted[1]?.body.error?.code).toBe('token_invalid');
    const winner = sorted[0]?.body['tokens'] as { access_token: string; refresh_token: string };
    expect((await call(api, '/api/v1/me', { bearer: winner.access_token, site: 'none' })).status).toBe(401);
    expect((await post('/api/v1/auth/refresh', { refresh_token: winner.refresh_token }, { site: 'none' })).body.error?.code).toBe('token_invalid');
  });
});

/** An API on a pool of ONE connection; the pool is closed even when the API does not start. */
async function withTightPool<T>(acquireTimeoutMs: number, fn: (small: TestAuthApi, tight: ApiDatabase) => Promise<T>): Promise<T> {
  const tight = createAppDatabase(
    { ...parseDatabaseUrl(url('dozor_app')), tls: false, poolMax: 1, acquireTimeoutMs, connectTimeoutMs: 15_000, scopeTimeoutMs: 30_000, applicationName: 'dozor-api-it-t231' },
    defineApiModels,
  );
  try {
    const small = await startAuthApi(tight);
    try {
      return await fn(small, tight);
    } finally {
      await small.close();
    }
  } finally {
    await tight.close();
  }
}

async function mobileLogin(on: TestAuthApi): Promise<string> {
  const { email } = await signedUp(on);
  const login = await call(on, '/api/v1/auth/login', { method: 'POST', body: { email, password: PASSWORD }, client: 'ios', site: 'none' });
  return (login.body['tokens'] as { refresh_token: string }).refresh_token;
}

const refreshOn = (on: TestAuthApi, token: string) => call(on, '/api/v1/auth/refresh', { method: 'POST', body: { refresh_token: token }, site: 'none' });

/** Exactly one 200; every other answer 401 token_invalid; the session of the winner ended with them. */
async function expectOneWinner(on: TestAuthApi, answers: readonly Awaited<ReturnType<typeof call>>[]): Promise<void> {
  const won = answers.filter((a) => a.status === 200);
  expect(won.length).toBe(1);
  expect(answers.filter((a) => a.status !== 200).map((a) => [a.status, a.body.error?.code])).toEqual(answers.slice(1).map(() => [401, 'token_invalid']));
  const winner = won[0]?.body['tokens'] as { access_token: string; refresh_token: string };
  expect((await call(on, '/api/v1/me', { bearer: winner.access_token, site: 'none' })).status).toBe(401);
  expect((await refreshOn(on, winner.refresh_token)).body.error?.code).toBe('token_invalid');
}

describe('refresh under load (T-231, T-282)', () => {
  // The loser of a refresh race ends the session in the one transaction of its refresh (SessionService.refresh): a request never holds
  // two connections, so neither a full pool nor the lock of another racer makes it wait for itself (it used to: 30 s, then 503/500).
  it('12 parallel refreshes of one token on the pool of 8: exactly one 200, eleven 401 token_invalid, and the session ends', async () => {
    const token = await mobileLogin(api);
    const started = Date.now();
    const answers = await Promise.all(Array.from({ length: 12 }, () => refreshOn(api, token)));
    await expectOneWinner(api, answers);
    // Nobody waited for a lock or scope timeout (30 s) nor for a connection (15 s).
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('on a pool of ONE connection: two racers give 200 and 401 token_invalid, and a later reuse is 401 too (never 503)', async () => {
    await withTightPool(5_000, async (small) => {
      const token = await mobileLogin(small);
      await expectOneWinner(small, await Promise.all([0, 1].map(() => refreshOn(small, token))));
      expect((await refreshOn(small, token)).body.error?.code).toBe('token_invalid');
    });
  });

  it('on a pool of ONE connection: a used token presented again answers 401 token_invalid and ends the session', async () => {
    await withTightPool(5_000, async (small) => {
      const token = await mobileLogin(small);
      const first = await refreshOn(small, token);
      expect(first.status).toBe(200);
      await expectOneWinner(small, [first, await refreshOn(small, token)]);
    });
  });

  // A request that waits longer than acquireTimeoutMs for a connection gets 503 `unavailable` (DbError timeout, errors.ts): load, not a
  // race of the rotation. It does not consume the token. (Whether a 503 carries Retry-After is the foundation's, not asserted here.)
  it('a refresh that finds no free connection answers 503 unavailable, keeps the token, and the same token works once there is room', async () => {
    await withTightPool(1_500, async (small, tight) => {
      const token = await mobileLogin(small);
      const { userId } = await signedUp(small);
      // The only connection of the pool is held, so the lookup of the refresh cannot get one within the acquire time-out (1.5 s; long enough for the trailing work of the previous request to release the connection to the hold).
      const starved = await tight.user(userId, () => refreshOn(small, token));
      expect(starved.status).toBe(503);
      expect(starved.body.error?.code).toBe('unavailable');
      // The token was not used: a retry on a free pool rotates it, and only then it is spent.
      expect((await refreshOn(small, token)).status).toBe(200);
    });
  });
});

describe('outstanding proofs (10)', () => {
  it('a reset voids the other reset links; a password change voids reset links and MFA tickets', async () => {
    const { email, cookie, secret } = await mfaUser();
    api.advance(61_000);
    await post('/api/v1/auth/password/forgot', { email });
    const first = await waitForMail(api, email, 'password_reset');
    api.advance(61_000);
    const sent = api.mails.length;
    await post('/api/v1/auth/password/forgot', { email });
    const second = await waitForMail(api, email, 'password_reset', sent);
    if (first.kind !== 'password_reset' || second.kind !== 'password_reset' || first.token === second.token) throw new Error('two links');
    expect(second.resetUrl).toContain('#token=');
    const password = 'a brand new long password';
    expect((await post('/api/v1/auth/password/reset', { token: second.token, password })).status).toBe(204);
    expect((await post('/api/v1/auth/password/reset', { token: first.token, password: 'yet another long password' })).body.error?.code).toBe('token_invalid');

    // A new session (the reset ended the old one), a pending MFA ticket and a reset link; then the password changes.
    expect((await call(api, '/api/v1/me', { cookie })).status).toBe(401);
    const ticket = String((await post('/api/v1/auth/login', { email, password })).body['mfa_ticket']);
    const signedIn = await post('/api/v1/auth/mfa', { ticket, code: totpAt(secret, api.now() + 30_000) });
    const session = cookieOf(signedIn, 'dozor_session');
    if (session === undefined) throw new Error('no session');
    const pending = String((await post('/api/v1/auth/login', { email, password })).body['mfa_ticket']);
    api.advance(61_000);
    const before = api.mails.length;
    await post('/api/v1/auth/password/forgot', { email });
    const third = await waitForMail(api, email, 'password_reset', before);
    if (third.kind !== 'password_reset') throw new Error('kind');
    expect((await post('/api/v1/me/password', { current_password: password, password: 'the newest long password' }, { cookie: session })).status).toBe(204);
    expect((await post('/api/v1/auth/password/reset', { token: third.token, password: 'yet another long password' })).body.error?.code).toBe('token_invalid');
    expect((await post('/api/v1/auth/mfa', { ticket: pending, code: totpAt(secret, api.now() + 60_000) })).body.error?.code).toBe('token_invalid');
  });
});
