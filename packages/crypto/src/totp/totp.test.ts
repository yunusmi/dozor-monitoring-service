import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { HOTP, Secret as OtpSecret } from 'otpauth';
import { describe, expect, it } from 'vitest';
import { decrypt, DecryptError, encrypt } from '../envelope/index.ts';
import { parseKeyring } from '../keyring/index.ts';
import { Secret } from '../redact/index.ts';
import { enrolTotp, type TotpCheck, type TotpDigits, TotpError, type TotpErrorCode, verifyTotp } from './index.ts';

const key1 = randomBytes(32).toString('base64');
const key2 = randomBytes(32).toString('base64');
const keyring = parseKeyring(`k1:active:${key1}`);
const USER = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b';
const USER_2 = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7c';
// RFC 6238 appendix B: the ASCII secret "12345678901234567890".
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const rfcEnvelope = encrypt(keyring, { purpose: 'totp-secret', userId: USER }, new Secret(RFC_SECRET));

const base: TotpCheck = { userId: USER, digits: 6, periodSeconds: 30, window: 1, nowMs: 59_000, lastStep: null };
const codeAt = (step: number, digits: TotpDigits = 6, secret = RFC_SECRET): string =>
  HOTP.generate({ secret: OtpSecret.fromBase32(secret), algorithm: 'SHA1', digits, counter: step });

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected an exception');
}

describe('RFC 6238 test vectors (SHA1)', () => {
  it.each([
    [59, '94287082'],
    [1_111_111_109, '07081804'],
    [1_111_111_111, '14050471'],
    [1_234_567_890, '89005924'],
    [2_000_000_000, '69279037'],
    [20_000_000_000, '65353130'],
  ])('T = %i: %s', (seconds, code) => {
    const step = Math.floor(seconds / 30);
    const check = { ...base, nowMs: seconds * 1000, window: 0 };
    expect(verifyTotp(keyring, { ...check, digits: 8 }, rfcEnvelope, code)).toEqual({ ok: true, step });
    // Six digits are the last six of the same number (RFC 4226 5.3).
    expect(verifyTotp(keyring, check, rfcEnvelope, code.slice(2))).toEqual({ ok: true, step });
    expect(verifyTotp(keyring, { ...check, digits: 7 }, rfcEnvelope, code.slice(1))).toEqual({ ok: true, step });
    expect(verifyTotp(keyring, { ...check, digits: 8 }, rfcEnvelope, code.slice(2))).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('verifyTotp', () => {
  const now = 1_700_000_000_000;
  const current = Math.floor(now / 30_000);
  const at = (overrides: Partial<TotpCheck>): TotpCheck => ({ ...base, nowMs: now, ...overrides });

  it('the window decides how many neighbouring steps count', () => {
    for (const offset of [-2, -1, 0, 1, 2]) {
      const code = codeAt(current + offset);
      expect(verifyTotp(keyring, at({ window: 0 }), rfcEnvelope, code).ok).toBe(offset === 0);
      expect(verifyTotp(keyring, at({ window: 1 }), rfcEnvelope, code)).toEqual(
        Math.abs(offset) <= 1 ? { ok: true, step: current + offset } : { ok: false, reason: 'invalid' },
      );
      expect(verifyTotp(keyring, at({ window: 2 }), rfcEnvelope, code)).toEqual({ ok: true, step: current + offset });
    }
  });

  it('the time comes from the caller only, the step follows the period', () => {
    const code = codeAt(current);
    expect(verifyTotp(keyring, at({ window: 0, nowMs: current * 30_000 }), rfcEnvelope, code).ok).toBe(true);
    expect(verifyTotp(keyring, at({ window: 0, nowMs: current * 30_000 + 29_999 }), rfcEnvelope, code).ok).toBe(true);
    expect(verifyTotp(keyring, at({ window: 0, nowMs: current * 30_000 - 1 }), rfcEnvelope, code).ok).toBe(false);
    expect(verifyTotp(keyring, at({ window: 0, nowMs: current * 30_000 + 30_000 }), rfcEnvelope, code).ok).toBe(false);
    const step60 = Math.floor(now / 60_000);
    expect(verifyTotp(keyring, at({ window: 0, periodSeconds: 60 }), rfcEnvelope, codeAt(step60))).toEqual({ ok: true, step: step60 });
    expect(verifyTotp(keyring, at({ window: 0, nowMs: 0 }), rfcEnvelope, codeAt(0))).toEqual({ ok: true, step: 0 });
  });

  it('replay: a step at or before lastStep is refused, a later one accepted', () => {
    const code = codeAt(current);
    const first = verifyTotp(keyring, at({}), rfcEnvelope, code);
    expect(first).toEqual({ ok: true, step: current });
    expect(verifyTotp(keyring, at({ lastStep: current }), rfcEnvelope, code)).toEqual({ ok: false, reason: 'replayed' });
    expect(verifyTotp(keyring, at({ lastStep: current + 1 }), rfcEnvelope, code)).toEqual({ ok: false, reason: 'replayed' });
    expect(verifyTotp(keyring, at({ lastStep: current - 1 }), rfcEnvelope, code)).toEqual({ ok: true, step: current });
    // The previous step, still inside the window, cannot be used after a later one.
    expect(verifyTotp(keyring, at({ lastStep: current }), rfcEnvelope, codeAt(current - 1))).toEqual({ ok: false, reason: 'replayed' });
    expect(verifyTotp(keyring, at({ lastStep: current }), rfcEnvelope, codeAt(current + 1))).toEqual({ ok: true, step: current + 1 });
    expect(verifyTotp(keyring, at({ lastStep: 0 }), rfcEnvelope, code)).toEqual({ ok: true, step: current });
  });

  it('reads "123 456" and nothing looser', () => {
    const code = codeAt(current);
    const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
    expect(verifyTotp(keyring, at({}), rfcEnvelope, spaced).ok).toBe(true);
    expect(verifyTotp(keyring, at({}), rfcEnvelope, ` ${code} `).ok).toBe(true);
    const wrong: unknown[] = [
      `${code.slice(0, 3)}-${code.slice(3)}`, `${code}0`, code.slice(1), `+${code.slice(1)}`, Number(code),
      [code], null, undefined, {}, '', `${code}${' '.repeat(27)}`,
      [...code].map((digit) => String.fromCharCode(0x0660 + Number(digit))).join(''),
    ];
    for (const value of wrong) expect(verifyTotp(keyring, at({}), rfcEnvelope, value)).toEqual({ ok: false, reason: 'invalid' });
    expect(verifyTotp(keyring, at({}), rfcEnvelope, `${code}${' '.repeat(26)}`).ok).toBe(true);
  });

  it('NFKC and every white space: full-width digits, NBSP, tabs and line ends are accepted', () => {
    const code = codeAt(current);
    const fullWidth = [...code].map((digit) => String.fromCharCode(0xff10 + Number(digit))).join('');
    const accepted = [
      fullWidth,
      `${code.slice(0, 3)}\u00a0${code.slice(3)}`,
      `\t${code}\n`,
      `${code.slice(0, 3)}\u3000${code.slice(3)}`,
      `${fullWidth.slice(0, 3)} ${fullWidth.slice(3)}`,
    ];
    for (const value of accepted) expect(verifyTotp(keyring, at({}), rfcEnvelope, value)).toEqual({ ok: true, step: current });
    // the bound is checked before the normalisation: 33 UTF-16 units are refused although they would shrink to 6 digits
    expect(verifyTotp(keyring, at({}), rfcEnvelope, `${code}${'\u00a0'.repeat(27)}`)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('the envelope belongs to one user and one purpose', () => {
    const code = codeAt(current);
    expect(thrown(() => verifyTotp(keyring, at({ userId: USER_2 }), rfcEnvelope, code))).toBeInstanceOf(DecryptError);
    const other = encrypt(keyring, { purpose: 'heartbeat-token', orgId: USER, checkId: USER_2 }, new Secret(RFC_SECRET));
    expect(thrown(() => verifyTotp(keyring, at({}), other, code))).toBeInstanceOf(DecryptError);
    expect(thrown(() => verifyTotp(parseKeyring(`k1:active:${key2}`), at({}), rfcEnvelope, code))).toBeInstanceOf(DecryptError);
    const rotated = parseKeyring(`k1:decrypt:${key1},k2:active:${key2}`);
    expect(verifyTotp(rotated, at({}), rfcEnvelope, code).ok).toBe(true);
  });

  it('a stored value that is not a secret of ours is refused', () => {
    for (const text of ['', 'GEZDGNBVGY3TQOJQ', `${RFC_SECRET}A`, RFC_SECRET.toLowerCase(), `${RFC_SECRET.slice(0, -1)}1`]) {
      const envelope = encrypt(keyring, { purpose: 'totp-secret', userId: USER }, new Secret(text));
      const error = thrown(() => verifyTotp(keyring, at({}), envelope, '123456'));
      expect(error).toBeInstanceOf(TotpError);
      expect((error as TotpError).code).toBe('invalid_secret');
    }
  });

  it.each<[string, Partial<TotpCheck> | null, TotpErrorCode]>([
    ['no check', null, 'invalid_params'],
    ['5 digits', { digits: 5 as TotpDigits }, 'invalid_params'],
    ['9 digits', { digits: 9 as TotpDigits }, 'invalid_params'],
    ['digits as text', { digits: '6' as unknown as TotpDigits }, 'invalid_params'],
    ['a period of 14 s', { periodSeconds: 14 }, 'invalid_params'],
    ['a period of 121 s', { periodSeconds: 121 }, 'invalid_params'],
    ['a fractional period', { periodSeconds: 30.5 }, 'invalid_params'],
    ['a negative window', { window: -1 }, 'invalid_params'],
    ['a window of 11', { window: 11 }, 'invalid_params'],
    ['a fractional window', { window: 0.5 }, 'invalid_params'],
    ['no time', { nowMs: undefined as unknown as number }, 'invalid_time'],
    ['NaN', { nowMs: Number.NaN }, 'invalid_time'],
    ['a negative time', { nowMs: -1 }, 'invalid_time'],
    ['an endless time', { nowMs: Number.POSITIVE_INFINITY }, 'invalid_time'],
    ['a time as text', { nowMs: '1700000000000' as unknown as number }, 'invalid_time'],
    ['a negative last step', { lastStep: -1 }, 'invalid_last_step'],
    ['a fractional last step', { lastStep: 1.5 }, 'invalid_last_step'],
    ['a last step as text (pg bigint)', { lastStep: '56666666' as unknown as number }, 'invalid_last_step'],
  ])('refuses %s with a code', (_name, overrides, code) => {
    const check = overrides === null ? null : at(overrides);
    const error = thrown(() => Reflect.apply(verifyTotp, undefined, [keyring, check, rfcEnvelope, codeAt(current)]));
    expect(error).toBeInstanceOf(TotpError);
    expect((error as TotpError).code).toBe(code);
    expect((error as TotpError).message).toBe(`totp refused: ${code}`);
  });
});

describe('enrolTotp', () => {
  const input = { userId: USER, issuer: 'Dozor', accountName: 'user@example.com', digits: 6, periodSeconds: 30 } as const;

  it('a new secret, its envelope and the URI of the app', () => {
    const enrolment = enrolTotp(keyring, input);
    const secret = enrolment.secret.expose();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(enrolment.uri.expose()).toBe(
      `otpauth://totp/Dozor:user%40example.com?issuer=Dozor&secret=${secret}&algorithm=SHA1&digits=6&period=30`,
    );
    expect(decrypt(keyring, { purpose: 'totp-secret', userId: USER }, enrolment.envelope).expose()).toBe(secret);
    const now = 1_800_000_000_000;
    const step = Math.floor(now / 30_000);
    const check = { ...base, nowMs: now };
    expect(verifyTotp(keyring, check, enrolment.envelope, codeAt(step, 6, secret))).toEqual({ ok: true, step });
  });

  it('digits and period go into the URI', () => {
    const uri = enrolTotp(keyring, { ...input, digits: 8, periodSeconds: 60, issuer: 'Дозор', accountName: 'Анна' }).uri.expose();
    expect(uri).toMatch(/^otpauth:\/\/totp\/%D0%94%D0%BE%D0%B7%D0%BE%D1%80:%D0%90%D0%BD%D0%BD%D0%B0\?issuer=%D0%94%D0%BE%D0%B7%D0%BE%D1%80&secret=[A-Z2-7]{32}&algorithm=SHA1&digits=8&period=60$/);
  });

  it('every enrolment has another secret', () => {
    const secrets = new Set(Array.from({ length: 50 }, () => enrolTotp(keyring, input).secret.expose()));
    expect(secrets.size).toBe(50);
  });

  it('the secret is in no printable form of the result', () => {
    const enrolment = enrolTotp(keyring, input);
    const secret = enrolment.secret.expose();
    const printed = inspect(enrolment) + JSON.stringify(enrolment) + String(enrolment.uri) + enrolment.envelope.toString('latin1');
    expect(printed.includes(secret)).toBe(false);
    expect(printed.includes('user@example.com')).toBe(false);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['an empty issuer', { issuer: '' }, 'invalid_issuer'],
    ['an issuer with a colon', { issuer: 'Do:zor' }, 'invalid_issuer'],
    ['an issuer with spaces around', { issuer: ' Dozor' }, 'invalid_issuer'],
    ['an issuer of 65 characters', { issuer: 'D'.repeat(65) }, 'invalid_issuer'],
    ['an issuer with a line end', { issuer: 'Dozor\n' }, 'invalid_issuer'],
    ['no issuer', { issuer: undefined }, 'invalid_issuer'],
    ['an account with a colon', { accountName: 'a:b@example.com' }, 'invalid_account'],
    ['an account with a lone surrogate', { accountName: 'a\ud800@example.com' }, 'invalid_account'],
    ['an account of 321 characters', { accountName: 'a'.repeat(321) }, 'invalid_account'],
    ['an issuer with a right-to-left override', { issuer: 'Do\u202ezor' }, 'invalid_issuer'],
    ['an issuer with a zero-width space', { issuer: 'Do\u200bzor' }, 'invalid_issuer'],
    ['an account with a right-to-left override', { accountName: 'a\u202eb@example.com' }, 'invalid_account'],
    ['an account with a zero-width joiner', { accountName: 'a\u200db@example.com' }, 'invalid_account'],
    ['an account with a tab', { accountName: 'a\tb' }, 'invalid_account'],
    ['4 digits', { digits: 4 }, 'invalid_params'],
    ['a period of 10 s', { periodSeconds: 10 }, 'invalid_params'],
    ['no period', { periodSeconds: undefined }, 'invalid_params'],
  ])('refuses %s', (_name, overrides, code) => {
    const error = thrown(() => Reflect.apply(enrolTotp, undefined, [keyring, { ...input, ...overrides }]));
    expect(error).toBeInstanceOf(TotpError);
    expect((error as TotpError).code).toBe(code);
  });

  it('accepts the bounds of the labels', () => {
    expect(() => enrolTotp(keyring, { ...input, issuer: 'D'.repeat(64), accountName: `${'a'.repeat(308)}@example.com` })).not.toThrow();
  });

  it('refuses a user that is not a UUID through the envelope', () => {
    expect(thrown(() => enrolTotp(keyring, { ...input, userId: 'user-1' }))).toMatchObject({ name: 'EncryptError', code: 'invalid_context' });
  });
});
