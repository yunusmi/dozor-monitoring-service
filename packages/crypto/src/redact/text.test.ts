import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { parseKeyring } from '../keyring/index.ts';
import { issueToken, TOKEN_PREFIXES, type TokenKind } from '../tokens/index.ts';
import { generateTelegramSecretToken, generateWebhookSecret } from '../hmac/index.ts';
import { MAX_TEXT_LENGTH, redactText } from './index.ts';
import { isHarmlessCode, keyRule } from './keys.ts';

const S = 'Zq7sEcReT';
const pem = (label: string): string => [`-----BEGIN ${label}-----`, 'MIIB' + S, S.repeat(3), `-----END ${label}-----`].join('\n');

describe('tokens of this service', () => {
  it.each(Object.keys(TOKEN_PREFIXES))('%s', (name) => {
    const kind = Object.keys(TOKEN_PREFIXES).find((key): key is TokenKind => key === name);
    if (kind === undefined) throw new Error('unknown kind');
    const text = issueToken(kind).token.expose();
    for (const line of [text, `GET /hb/${text}/start failed`, `x${text}`, `[${text}]`, `${text},${text}`, `x ${text.slice(0, -10)}`]) {
      expect(redactText(line).includes(text.slice(-49, -20))).toBe(false);
    }
    expect(redactText(`before ${text} after`)).toBe('before [redacted] after');
  });

  it('webhook and Telegram secrets, entries of ENCRYPTION_KEY', () => {
    const key = `k1:active:${Buffer.from(Array.from({ length: 32 }, (_, i) => (i * i * 5 + 1) % 256)).toString('base64')}`;
    expect(parseKeyring(key).activeKeyId).toBe('k1');
    for (const text of [generateWebhookSecret().expose(), generateTelegramSecretToken().expose(), key]) {
      expect(redactText(`bad value ${text} given`).includes(text.slice(-20))).toBe(false);
    }
  });

  it('a mask stays readable', () => {
    expect(redactText('dz_ci_••••••••7f2a')).toBe('dz_ci_••••••••7f2a');
  });
});

describe('hides the value', () => {
  it.each([
    // Connection strings.
    `postgres://app:${S}@db.local:5432/main`,
    `postgres://app:a/b?c#d${S}@db/main`,
    `postgres://app:p@ss${S}@db/main`,
    `postgres://app:"q'${S}@db/main`,
    `postgres://app:;token=x${S}@db/main`,
    `postgres://app:${S};token=x@db/main`,
    `amqps://u:${S}@h/v`,
    `redis://:${S}@h:6379/0`,
    `mongodb+srv://u:${S}@h/db`,
    `jdbc:postgresql://h/db?user=x&password=${S}`,
    `HTTPS://u:${S}@h/`,
    `two: redis://h/0 and redis://u:${S}@h/0`,
    `redis://h,redis://u:${S}@h/0`,
    `host=db user=app password=${S} dbname=x`,
    `host=db password='${S} with spaces' x`,
    `password='it''s ${S}' x`,
    `password='it\\'s ${S}' x`,
    `Server=db;User Id=sa;Password=${S};`,
    // Headers.
    `Authorization: Bearer ${S}`,
    `authorization: Basic ${S}=`,
    `Authorization: Digest username="u", response="${S}", uri="/"`,
    `Proxy-Authorization: X ${S}`,
    `sent Bearer ${S} to the server`,
    `BEARER\t${S}`,
    `Cookie: a=1; b=2; c="${S}"`,
    `Set-Cookie: sid=${S}; HttpOnly`,
    `set-cookie: theme=dark; other=${S}`,
    `X-Api-Key: ${S}`,
    `Cookie: "a"; other=${S}`,
    `Authorization: x Bearer abcdefgh, then ${S}`,
    `x-telegram-bot-api-secret-token: ${S}`,
    `curl -H "Authorization: Bearer ${S}" -d x`,
    `curl -u user --password ${S} http://h`,
    `psql --password "${S} x" h`,
    `cmd --api-key=${S}`,
    // Named values.
    `password=${S}`,
    `password = ${S}`,
    `password: ${S} and more ${S}`,
    `password:\n  ${S}`,
    `PGPASSWORD=${S} psql`,
    `DATABASE_URL=${S}`,
    `ENCRYPTION_KEY=${S}`,
    `db_password="${S} x"`,
    `{"password":"${S}"}`,
    `{"password": "a\\"${S}"}`,
    `{"password": "a\\\\\\"${S}"}`,
    `{\\"password\\":\\"${S} x\\"}`,
    `{'clientSecret': '${S}'}`,
    `{"secret":{"a":1,"value":"${S}"}}`,
    `{"tokens":["a", "${S}"]}`,
    `{ token => "${S} x" }`,
    `token:=${S}`,
    `user[password]=${S}`,
    `?access_token=${S}&x=1`,
    `https://h/cb?code=${S}12345678901&state=1`,
    `{"code":"123456${''}", "x":"1"}`.replace('123456', S),
    `private_key: |\n  abc\n  ${S}`,
    `<password>${S}</password>`,
    `<wsse:Password Type="x">${S} y`,
    `пароль: ${S}`,
    `refresh_token=x,${S}`,
    `password=[redacted]${S}`,
    // Keys and tokens of other services.
    pem('PRIVATE KEY'),
    pem('RSA PRIVATE KEY'),
    pem('EC PRIVATE KEY'),
    pem('OPENSSH PRIVATE KEY'),
    pem('ENCRYPTED PRIVATE KEY'),
    pem('PGP PRIVATE KEY BLOCK'),
    pem('PRIVATE KEY').replaceAll('\n', '\\n'),
    pem('PRIVATE KEY').slice(0, -30),
    pem('PRIVATE KEY').slice(10),
    `${pem('CERTIFICATE')}`.replace(S, '').replaceAll(S, '') + pem('PRIVATE KEY'),
    `bot12345678:AAE${S}${'a'.repeat(30)} x`,
    `https://api.telegram.org/bot12345678:AAE${'a'.repeat(30)}${S}/sendMessage`,
    `ghp_${S}abcdef`,
    `glpat-${S}abcdef`,
    `xoxb-1234567890-${S}`,
    `file redis://h and file:${S}@x.com`,
    `?email=${S}%40x@example.com`,
    `jwt eyJhbGciOi${S}.eyJzdWIiOi${S}.${S}-sig x`,
    `mail to ${S}@example.com failed`,
    `mail to ${S}@пример.рф failed`,
  ])('%s', (text) => {
    expect(text.includes(S)).toBe(true);
    const out = redactText(text);
    expect(out.includes(S)).toBe(false);
    expect(out).toContain('[redacted]');
    expect(redactText(out).includes(S)).toBe(false);
  });

  it('a six-digit code by its name', () => {
    for (const text of ['{"code":"004217"}', 'code=004217', 'code: 004217', 'verification_code=004217', '{"email_code": 4217}']) {
      expect(redactText(text)).not.toMatch(/4217/);
    }
  });
});

describe('keeps what is needed to understand an error', () => {
  it.each([
    'connect ECONNREFUSED 10.0.0.5:5432',
    'check INC-147 failed: HTTP 503 in 1204 ms',
    '{"error":{"code":"not_found","message":"no such check"}}',
    'error code=23505, table=checks',
    'code: 42P01 relation does not exist',
    'GET https://api.example.com/health?x=1 -> 500',
    'at run (file:///app/src/modules/secrets/secrets.service.ts:12:5)',
    'at run (/app/src/tokens.js:12:5)',
    'bypass=1 compass: ok ping: 5 ms monkey=1 keyboard: ru',
    'key=production',
    'at file:///app/node_modules/.pnpm/vitest@5.1.2_@types+node@22.20.7/dist/run.js:1695:35',
    'ssh root@host-1 failed, npm i left-pad@1.2.3',
    'the password of the user was changed',
    'Секунды: 5',
    '',
  ])('%s', (text) => {
    expect(redactText(text)).toBe(text);
  });

  it('cuts only the value', () => {
    expect(redactText(`postgres://app:${S}@db.local:5432/main`)).toBe('postgres://[redacted]@db.local:5432/main');
    expect(redactText(`a password=${S} b`)).toBe('a password=[redacted] b');
    expect(redactText(`{"password":"${S}","b":1}`)).toBe('{"password":"[redacted]","b":1}');
    expect(redactText(`a\nCookie: x=${S}\nb`)).toBe('a\nCookie: [redacted]\nb');
    expect(redactText(`{ token => "${S} x", b => 1 }`)).toBe('{ token => "[redacted]", b => 1 }');
    expect(redactText(`{"cookie":"a=${S}; b","c":1}`)).toBe('{"cookie":"[redacted]","c":1}');
    expect(redactText('a password=[redacted] b')).toBe('a password=[redacted] b');
    expect(redactText(`--password ${S} --host h`)).toBe('--password [redacted] --host h');
    expect(redactText(`<password>${S}</password>`)).toBe('<password>[redacted]</password>');
    expect(redactText(`${pem('PRIVATE KEY')}\nend`)).toBe('[redacted]\nend');
    expect(redactText(pem('CERTIFICATE'))).toBe(pem('CERTIFICATE'));
  });
});

describe('bounds', () => {
  it('cuts long text at a word and never in the middle of a secret', () => {
    const head = 'word '.repeat(Math.floor((MAX_TEXT_LENGTH - 20) / 5));
    const out = redactText(`${head}postgres://app:${S}${'x'.repeat(40)}@db/main tail`);
    expect(out.endsWith('word [truncated]')).toBe(true);
    expect(out.includes(S)).toBe(false);
    expect(redactText('x'.repeat(MAX_TEXT_LENGTH + 1))).toBe('[truncated]');
    expect(redactText('x'.repeat(MAX_TEXT_LENGTH))).toHaveLength(MAX_TEXT_LENGTH);
  });

  it('a wrong type is not returned', () => {
    for (const value of [undefined, null, 5, {}, Buffer.from(S)]) expect(Reflect.apply(redactText, undefined, [value])).toBe('[redacted]');
  });

  // Patterns that make a backtracking or rescanning implementation quadratic. The limit is generous: the suite runs in parallel.
  it.each([
    'a', ' ', '\n', '\\', '"', "'", ':', '=', '@', '-', '<', '.', '0', '_', 'eyJ', '://', 'a://', '://\t', 'code=', 'code=a&', 'code:"a',
    'password=', 'password: ', 'password:"', "password='", 'password:\\"', 'password=\\', 'token={', '--token ', '--token " ', '--a', 'dz_ci_',
    'dz_a', 'Bearer ', 'bearer a', 'a@', '@a', 'a.b@', '123456:', '1234567890', '-----BEGIN ', '-----BEGIN PRIVATE KEY-----',
    '-----END PRIVATE KEY-----', '-----BEGIN A A A A', '<a', '<token>', '<a ', 'gh', 'ghp_', 'xoxa-', ':active:', 'eyJ.', 'eyJaaaaaaaa.', 'a:', 'я:',
    '"password":"a","x":', 'авторизация', 'authorization:', 'cookie=', 'x.ts:1:', 'token.ts:1 ',
  ])('is fast on a repeated %j', (unit) => {
    const text = unit.repeat(Math.floor(MAX_TEXT_LENGTH / unit.length));
    const started = performance.now();
    redactText(text);
    redactText(`${text.slice(0, MAX_TEXT_LENGTH - 2)} !`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('names', () => {
  it.each([
    'password', 'PASSWORD', 'passwordHash', 'password_hash', 'new-password', 'userPwd', 'secret', 'clientSecret', 'totp_secret_enc', 'token',
    'push_token', 'tokenHash', 'x-api-key', 'apiKey', 'API_KEY', 'authorization', 'Proxy-Authorization', 'cookie', 'set-cookie', 'privateKey',
    'ENCRYPTION_KEY', 'DATABASE_URL', 'connectionString', 'value_enc', 'hmac', 'otp', 'totp', 'otpauth_url', 'qr_payload', 'backup_codes',
    'sid', 'session_id', 'dsn', 'SENTRY_DSN', 'pin', 'auth', 'smtpPass', 'PGPASSWORD', 'email', 'userEmail', 'phone', 'jwt', 'пароль', 'a'.repeat(257),
  ])('secret: %s', (key) => {
    expect(keyRule(key)).toBe('secret');
  });

  it.each(['id', 'orgId', 'name', 'key', 'env', 'status', 'bypass', 'ping', 'compass', 'author', 'inside', 'message', 'url', 'host', 'latency_ms', ''])(
    'plain: %s',
    (key) => {
      expect(keyRule(key)).toBe('plain');
    },
  );

  it('code depends on the value', () => {
    expect(['code', 'CODE', 'codes'].map(keyRule)).toEqual(['code', 'code', 'code']);
    for (const value of ['not_found', 'ECONNREFUSED', 'ERR_INVALID_ARG_TYPE', '23505', '42P01', '1', '503']) expect(isHarmlessCode(value)).toBe(true);
    for (const value of ['004217', '123456', '12345678', 'a1b2c3d4e5', 'ABCD-1234', '', ' ', '42p01', '503\n']) expect(isHarmlessCode(value)).toBe(false);
  });
});
