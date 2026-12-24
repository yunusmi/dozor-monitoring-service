// The pure parts of the module, without a database: CSRF and origin rules, cookies, the client header, OAuth state and `next`,
// throttles, settings from the environment, the rules of a new password, the ticket form and the bearer authenticator, and the
// answer of verify-email against its contract.
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { authMfa, authVerifyEmail } from '@dozor/contracts/auth';
import { ApiError, type AuthRequest, FoundationError } from '../../app/index.ts';
import { toOutcome } from '../../app/pipeline.ts';
import { BearerAuthenticator, bearerValue } from './authenticators.ts';
import { assertCookieRequestAllowed, assertNotCrossSite, clientOf, deviceOf, originMatchesHost, originOf, serializeCookie, sessionCookieName } from './http.ts';
import { readTicket } from './mfa.ts';
import { decodeState, encodeState, readAuthorizeRequest, safeNextPath, sameText, UsedStates } from './oauth.ts';
import { bundledLeakedList } from './leaked/leaked.ts';
import { assertNewPassword, newPasswordProblem } from './passwords.ts';
import type { SessionService } from './sessions.ts';
import { AUTH_LIMITS, authSettingsFromEnv, AuthSettingsError } from './settings.ts';
import { emailKey, LoginThrottle, MailCooldown } from './throttle.ts';

const B43 = 'a'.repeat(43);

describe('origin and CSRF', () => {
  it('matches an Origin to the Host: https, or http on loopback only', () => {
    expect(originMatchesHost('https://app.dozor.run', 'app.dozor.run')).toBe(true);
    expect(originMatchesHost('http://app.dozor.run', 'app.dozor.run')).toBe(false);
    expect(originMatchesHost('http://127.0.0.1:5173', '127.0.0.1:5173')).toBe(true);
    expect(originMatchesHost('http://localhost:3000', 'localhost:3000')).toBe(true);
    expect(originMatchesHost('https://evil.dev', 'app.dozor.run')).toBe(false);
    expect(originMatchesHost('https://app.dozor.run.evil.dev', 'app.dozor.run')).toBe(false);
    expect(originMatchesHost('null', 'app.dozor.run')).toBe(false);
    expect(originMatchesHost('https://app.dozor.run', undefined)).toBe(false);
    expect(originMatchesHost('not a url', 'app.dozor.run')).toBe(false);
    expect(originMatchesHost('https://app.dozor.run', 'app.dozor.run/x')).toBe(false);
  });

  it('reads Sec-Fetch-Site first, then Origin', () => {
    expect(originOf({ 'sec-fetch-site': 'same-origin' })).toBe('same');
    expect(originOf({ 'sec-fetch-site': 'same-site' })).toBe('cross');
    expect(originOf({ 'sec-fetch-site': 'cross-site', origin: 'https://a.dev', host: 'a.dev' })).toBe('cross');
    expect(originOf({ 'sec-fetch-site': 'none' })).toBe('cross');
    expect(originOf({ origin: 'https://a.dev', host: 'a.dev' })).toBe('same');
    expect(originOf({ origin: 'https://b.dev', host: 'a.dev' })).toBe('cross');
    expect(originOf({})).toBe('none');
  });

  it('a cookie request that changes something must come from this origin; safe methods pass', () => {
    expect(() => assertCookieRequestAllowed('GET', {})).not.toThrow();
    expect(() => assertCookieRequestAllowed('head', { 'sec-fetch-site': 'cross-site' })).not.toThrow();
    expect(() => assertCookieRequestAllowed('POST', { 'sec-fetch-site': 'same-origin' })).not.toThrow();
    for (const headers of [{}, { 'sec-fetch-site': 'same-site' }, { origin: 'https://evil.dev', host: 'a.dev' }]) {
      expect(() => assertCookieRequestAllowed('DELETE', headers)).toThrow(expect.objectContaining({ code: 'forbidden', status: 403 }));
    }
  });

  it('public sign-in refuses only a cross-site browser request', () => {
    expect(() => assertNotCrossSite({})).not.toThrow();
    expect(() => assertNotCrossSite({ 'sec-fetch-site': 'same-origin' })).not.toThrow();
    expect(() => assertNotCrossSite({ 'sec-fetch-site': 'cross-site' })).toThrow(expect.objectContaining({ code: 'forbidden' }));
  });
});

describe('cookies and clients', () => {
  it('session cookie: Path=/ (reaches /ws), HttpOnly, SameSite=Lax, Secure and __Host- in production', () => {
    expect(sessionCookieName({ secureCookies: true })).toBe('__Host-dozor_session');
    expect(sessionCookieName({ secureCookies: false })).toBe('dozor_session');
    expect(serializeCookie('__Host-dozor_session', 'dz_ses_x', { secureCookies: true })).toBe('__Host-dozor_session=dz_ses_x; Path=/; HttpOnly; SameSite=Lax; Secure');
    expect(serializeCookie('dozor_session', 'v', { secureCookies: false }, { maxAgeSeconds: 2_592_000.7 })).toBe('dozor_session=v; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000');
    expect(serializeCookie('dozor_session', '', { secureCookies: false }, { maxAgeSeconds: -5 })).toContain('Max-Age=0');
  });

  it('X-Dozor-Client names the mobile apps; anything else is the web app', () => {
    expect(clientOf({ 'x-dozor-client': 'ios' })).toBe('ios');
    expect(clientOf({ 'x-dozor-client': 'android/1.4.0' })).toBe('android');
    expect(clientOf({ 'x-dozor-client': 'ios/1 2' })).toBe('web');
    expect(clientOf({ 'x-dozor-client': 'windows' })).toBe('web');
    expect(clientOf({})).toBe('web');
    expect(deviceOf({ 'x-dozor-client': 'android/1.4.0' })).toBe('android/1.4.0');
    expect(deviceOf({ 'user-agent': 'Mozilla' })).toBeNull();
  });
});

describe('OAuth', () => {
  const origin = 'https://app.dozor.run';

  it('next: a path of this site only', () => {
    expect(safeNextPath('/incidents?x=1#a', origin)).toBe('/incidents?x=1#a');
    for (const bad of ['//evil.dev/x', '/\\evil.dev', 'https://evil.dev/', 'incidents', '', '/a\nb', 42, null, `/${'a'.repeat(2048)}`]) {
      expect(safeNextPath(bad, origin)).toBeNull();
    }
  });

  it('the state cookie round-trips and refuses anything else', () => {
    const value = { provider: 'github' as const, state: B43, verifier: 'b'.repeat(43), next: '/status?id=1' };
    expect(decodeState(encodeState(value))).toEqual(value);
    expect(decodeState(encodeState({ ...value, next: null }))).toEqual({ ...value, next: null });
    expect(decodeState(undefined)).toBeNull();
    expect(decodeState(`gitlab.${B43}.${B43}.`)).toBeNull();
    expect(decodeState(`github.short.${B43}.`)).toBeNull();
    expect(decodeState(`github.${B43}.${B43}..extra`)).toBeNull();
    expect(decodeState(`github.${B43}.${B43}.n+t`)).toBeNull();
  });

  it('a state works once', () => {
    const used = new UsedStates();
    expect(used.use('s1', 0)).toBe(true);
    expect(used.use('s1', 1000)).toBe(false);
    expect(used.use('s2', 1000)).toBe(true);
    // After the cookie would have expired the entry is forgotten (the cookie is gone by then).
    expect(used.use('s1', AUTH_LIMITS.oauthStateMs + 1)).toBe(true);
    expect(sameText('abc', 'abc')).toBe(true);
    expect(sameText('abc', 'abd')).toBe(false);
    expect(sameText('abc', 'abcd')).toBe(false);
  });

  it('reads the authorize route and its one optional parameter', () => {
    expect(readAuthorizeRequest({ method: 'GET', url: '/api/v1/auth/oauth/github' })).toEqual({ provider: 'github', next: null });
    expect(readAuthorizeRequest({ method: 'GET', url: '/api/v1/auth/oauth/google?next=%2Fa' })).toEqual({ provider: 'google', next: '/a' });
    expect(readAuthorizeRequest({ method: 'POST', url: '/api/v1/auth/oauth/github' })).toBeNull();
    expect(readAuthorizeRequest({ method: 'GET', url: '/api/v1/auth/oauth/github/callback' })).toBeNull();
    expect(() => readAuthorizeRequest({ method: 'GET', url: '/api/v1/auth/oauth/github?x=1' })).toThrow(expect.objectContaining({ code: 'validation_failed' }));
    expect(() => readAuthorizeRequest({ method: 'GET', url: '/api/v1/auth/oauth/github?next=/a&next=/b' })).toThrow(
      expect.objectContaining({ field: 'query.next' }),
    );
  });
});

describe('throttles', () => {
  it('the email key is a hash of the normalised address, never the address', () => {
    expect(emailKey(' A@Example.com ')).toBe(emailKey('a@example.com'));
    expect(emailKey('a@example.com')).not.toContain('example');
  });

  it('5 failures within 15 minutes lock for 15 minutes; older failures do not add up', () => {
    const throttle = new LoginThrottle();
    for (let i = 0; i < 4; i += 1) expect(throttle.fail('k', i * 1000)).toBe(false);
    expect(throttle.lockedFor('k', 4000)).toBe(0);
    expect(throttle.fail('k', 5000)).toBe(true);
    expect(throttle.lockedFor('k', 5000)).toBe(AUTH_LIMITS.lockMs);
    expect(throttle.lockedFor('k', 5000 + AUTH_LIMITS.lockMs)).toBe(0);

    const slow = new LoginThrottle();
    for (let i = 0; i < 8; i += 1) expect(slow.fail('k', i * (AUTH_LIMITS.failureWindowMs / 4 + 1))).toBe(false);
  });

  it('success forgets the failures but not a running lock', () => {
    const throttle = new LoginThrottle();
    for (let i = 0; i < 4; i += 1) throttle.fail('k', i);
    throttle.succeed('k');
    expect(throttle.fail('k', 10)).toBe(false);
    for (let i = 0; i < 4; i += 1) throttle.fail('k', 20 + i);
    throttle.succeed('k');
    expect(throttle.lockedFor('k', 30)).toBeGreaterThan(0);
  });

  it('one mail per address per minute', () => {
    const cooldown = new MailCooldown();
    expect(cooldown.take('k', 0)).toBe(0);
    expect(cooldown.take('k', 1000)).toBe(59);
    expect(cooldown.take('other', 1000)).toBe(0);
    expect(cooldown.take('k', AUTH_LIMITS.mailCooldownMs)).toBe(0);
  });
});

describe('settings from the environment', () => {
  it('secure cookies unless development, test or a plain-http loopback site', () => {
    expect(authSettingsFromEnv({}).secureCookies).toBe(true);
    expect(authSettingsFromEnv({ NODE_ENV: 'production', PUBLIC_URL: 'https://app.dozor.run' })).toMatchObject({ secureCookies: true, publicUrl: 'https://app.dozor.run' });
    expect(authSettingsFromEnv({ NODE_ENV: 'test' }).secureCookies).toBe(false);
    expect(authSettingsFromEnv({ PUBLIC_URL: 'http://127.0.0.1:5173' }).secureCookies).toBe(false);
  });

  it('refuses unsafe or half settings, naming the variable and never its value', () => {
    expect(() => authSettingsFromEnv({ PUBLIC_URL: 'http://app.dozor.run' })).toThrow(AuthSettingsError);
    expect(() => authSettingsFromEnv({ PUBLIC_URL: 'https://app.dozor.run/path' })).toThrow(AuthSettingsError);
    expect(() => authSettingsFromEnv({ PUBLIC_URL: 'https://app.dozor.run', OAUTH_GITHUB_CLIENT_ID: 'id' })).toThrow(/OAUTH_GITHUB_CLIENT_ID/);
    expect(() => authSettingsFromEnv({ OAUTH_GOOGLE_CLIENT_ID: 'id', OAUTH_GOOGLE_CLIENT_SECRET: 'sekrit-value' })).toThrow(/PUBLIC_URL/);
    try {
      authSettingsFromEnv({ SMTP_URL: 'http://user:sekrit-value@mail' });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain('sekrit-value');
    }
  });

  it('reads SMTP and OAuth', () => {
    const settings = authSettingsFromEnv({
      PUBLIC_URL: 'https://app.dozor.run',
      SMTP_URL: 'smtps://mailer:p%40ss@smtp.example.com',
      OAUTH_GITHUB_CLIENT_ID: 'id',
      OAUTH_GITHUB_CLIENT_SECRET: 'secret',
    });
    expect(settings.smtp).toMatchObject({ host: 'smtp.example.com', port: 465, tlsMode: 'tls', user: 'mailer', password: 'p@ss', from: 'no-reply@dozor.run' });
    expect(settings.oauth).toEqual({ github: { clientId: 'id', clientSecret: 'secret' } });
    expect(authSettingsFromEnv({ SMTP_URL: 'smtp://127.0.0.1:1025' }).smtp).toMatchObject({ port: 1025, tlsMode: 'plain-loopback' });
  });
});

describe('a new password', () => {
  it('not the address, not its local part, not a common or a monotonous one', () => {
    expect(newPasswordProblem('correct horse battery staple', 'a@example.com')).toBeNull();
    expect(newPasswordProblem('Someone.Long@Example.com', 'someone.long@example.com')).toBe('password_weak');
    expect(newPasswordProblem('someone.longname', 'Someone.LongName@example.com')).toBe('password_weak');
    expect(newPasswordProblem('Password1234', 'a@example.com')).toBe('password_weak');
    expect(newPasswordProblem('abababababab', 'a@example.com')).toBe('password_weak');
  });

  it('is refused as leaked when the offline list has it, whatever its case (Q-12)', () => {
    const [listed] = bundledLeakedList();
    expect(listed).toBeDefined();
    if (listed === undefined) return;
    expect(newPasswordProblem(listed, 'a@example.com')).toBe('password_leaked');
    expect(newPasswordProblem(listed.toUpperCase(), 'a@example.com')).toBe('password_leaked');
    // The list sees the password as typed; the weak rules come first and keep their code.
    const seen: string[] = [];
    const leakedAll = (password: string): boolean => {
      seen.push(password);
      return true;
    };
    expect(newPasswordProblem('Password1234', 'a@example.com', leakedAll)).toBe('password_weak');
    expect(newPasswordProblem('a@example.com', 'a@example.com', leakedAll)).toBe('password_weak');
    expect(seen).toEqual([]);
    expect(newPasswordProblem('Correct Horse Battery', 'a@example.com', leakedAll)).toBe('password_leaked');
    expect(seen).toEqual(['Correct Horse Battery']);
    expect(newPasswordProblem('Correct Horse Battery', 'a@example.com', () => false)).toBeNull();
  });

  it('assertNewPassword answers the code on body.password and never echoes the password', () => {
    const refused = (password: string, isLeaked: (p: string) => boolean): unknown => {
      try {
        assertNewPassword(password, 'a@example.com', isLeaked);
      } catch (error) {
        return error;
      }
      return null;
    };
    const leaked = refused('Correct Horse Battery', () => true);
    expect(leaked).toBeInstanceOf(ApiError);
    expect(leaked).toMatchObject({ code: 'password_leaked', status: 400, field: 'body.password' });
    expect(JSON.stringify(leaked) + String(leaked)).not.toContain('Correct Horse Battery');
    expect(refused('Correct Horse Battery', () => false)).toBeNull();
    expect(refused('Password1234', () => true)).toMatchObject({ code: 'password_weak', field: 'body.password' });
  });
});

describe('the MFA ticket form', () => {
  it('reads the account and the remember flag; anything else is null', () => {
    const id = '0b6f0d2a-5f0e-4a8e-9c4e-0123456789ab';
    expect(readTicket(`v1.${id}.1.${'Z'.repeat(43)}`)).toEqual({ userId: id, remember: true });
    expect(readTicket(`v1.${id}.0.${'Z'.repeat(43)}`)).toEqual({ userId: id, remember: false });
    expect(readTicket(`v1.${id}.2.${'Z'.repeat(43)}`)).toBeNull();
    expect(readTicket(`v1.${id}.1.${'Z'.repeat(42)}`)).toBeNull();
    expect(readTicket(`v2.${id}.1.${'Z'.repeat(43)}`)).toBeNull();
  });
});

describe('the bearer authenticator', () => {
  function request(authorization?: string): AuthRequest {
    return { method: 'GET', headers: authorization === undefined ? {} : { authorization }, params: {}, cookie: () => undefined };
  }

  it('answers null for no header and for bearer values that are not access tokens of the apps', async () => {
    const asked: string[] = [];
    const sessions = {
      authenticate: (_kind: string, value: string) => {
        asked.push(value);
        return Promise.resolve({ userId: 'u', sessionId: 's', client: 'ios' });
      },
    } as unknown as SessionService;
    const authenticator = new BearerAuthenticator(sessions, () => new Date(0));
    for (const header of [undefined, 'Bearer dz_ci_abc', 'Bearer dz_rt_abc', 'Bearer dz_ses_abc', 'Basic dz_at_abc', 'Bearer']) {
      expect(await authenticator.authenticate(request(header))).toBeNull();
    }
    expect(asked).toEqual([]);
    expect(await authenticator.authenticate(request('Bearer dz_at_abc'))).toMatchObject({ kind: 'user', userId: 'u', via: 'bearer', source: 'ios' });
    expect(asked).toEqual(['dz_at_abc']);
    expect(bearerValue('bearer   dz_at_x  ')).toBe('dz_at_x');
    expect(bearerValue(['Bearer a', 'Bearer b'])).toBeNull();
  });
});

describe('the answer of verify-email (T-205)', () => {
  const user = { id: '0190a5b0-0000-7000-8000-000000000001', email: 'a@b.co', name: null, locale: 'ru', timezone: 'Europe/Moscow' };

  it('password_kept goes out through the contract check, true or false, next to the session', () => {
    expect(toOutcome(authVerifyEmail, { user, password_kept: true }).json).toEqual({ user, password_kept: true });
    expect(toOutcome(authVerifyEmail, { user, password_kept: false }).json).toEqual({ user, password_kept: false });
  });

  it('an answer without it, or with something else, is refused instead of sent (the client never has to guess)', () => {
    expect(() => toOutcome(authVerifyEmail, { user })).toThrow(FoundationError);
    expect(() => toOutcome(authVerifyEmail, { user, password_kept: 'yes' })).toThrow(FoundationError);
    expect(() => toOutcome(authVerifyEmail, { user, password_kept: null })).toThrow(FoundationError);
  });

  it('the other session answers stay as they were', () => {
    expect(toOutcome(authMfa, { user, password_kept: true }).json).toEqual({ user });
  });
});
