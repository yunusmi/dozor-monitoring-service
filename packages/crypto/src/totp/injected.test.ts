// Randomness, the comparison and the generated codes replaced, for what a real secret cannot show deterministically.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { HOTP } from 'otpauth';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '../envelope/index.ts';
import { parseKeyring } from '../keyring/index.ts';
import { Secret } from '../redact/index.ts';
import { enrolTotp, type TotpCheck, verifyTotp } from './index.ts';

interface Real {
  readonly randomBytes: (size: number) => Buffer;
  readonly timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => boolean;
}

const real = await vi.importActual<Real>('node:crypto');
vi.mock('node:crypto', async (original) => ({ ...(await original<object>()), randomBytes: vi.fn(), timingSafeEqual: vi.fn() }));
const realGenerate = HOTP.generate.bind(HOTP);
const random = vi.mocked(randomBytes as (size: number) => Buffer);
const compare = vi.mocked(timingSafeEqual);
random.mockImplementation((size) => real.randomBytes(size));

const keyring = parseKeyring(`k1:active:${real.randomBytes(32).toString('base64')}`);
const USER = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b';
const envelope = encrypt(keyring, { purpose: 'totp-secret', userId: USER }, new Secret('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'));
const NOW = 1_700_000_000_000;
const CURRENT = Math.floor(NOW / 30_000);
const check: TotpCheck = { userId: USER, digits: 6, periodSeconds: 30, window: 2, nowMs: NOW, lastStep: null };

beforeEach(() => {
  vi.restoreAllMocks();
  random.mockReset();
  random.mockImplementation((size) => real.randomBytes(size));
  compare.mockReset();
  compare.mockImplementation((a, b) => real.timingSafeEqual(a, b));
});

describe('enrolment randomness', () => {
  it('20 bytes of the CSPRNG are the secret', () => {
    const bytes = Buffer.from('000102030405060708090a0b0c0d0e0f10111213', 'hex');
    random.mockImplementationOnce((size) => (size === 20 ? Buffer.from(bytes) : real.randomBytes(size)));
    const enrolment = enrolTotp(keyring, { userId: USER, issuer: 'Dozor', accountName: 'a@example.com', digits: 6, periodSeconds: 30 });
    expect(random).toHaveBeenNthCalledWith(1, 20);
    // Base32 of the bytes 00..13, checked with another encoder.
    expect(enrolment.secret.expose()).toBe('AAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQT');
    expect(enrolment.uri.expose()).toContain('&secret=AAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQT&');
  });
});

describe('constant time', () => {
  it.each([
    ['a code of the current step', (): string => realGenerate({ secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', counter: CURRENT })],
    ['a code of the first step of the window', (): string => realGenerate({ secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', counter: CURRENT - 2 })],
    ['a wrong code', (): string => '000000'],
    ['a malformed code', (): string => 'abc'],
  ])('%s: every step of the window is compared', (_name, code) => {
    verifyTotp(keyring, check, envelope, code());
    expect(compare).toHaveBeenCalledTimes(5);
    for (const [a, b] of compare.mock.calls) expect([a.byteLength, b.byteLength]).toEqual([6, 6]);
  });

  it('also the steps at or before lastStep', () => {
    verifyTotp(keyring, { ...check, lastStep: CURRENT }, envelope, '000000');
    expect(compare).toHaveBeenCalledTimes(5);
  });
});

describe('a code that matches several steps', () => {
  it('the latest fresh step is accepted, so the same code cannot come back', () => {
    const generate = vi.spyOn(HOTP, 'generate');
    generate.mockImplementation(({ counter }) => (counter === CURRENT - 1 || counter === CURRENT + 1 ? '424242' : '000001'));
    expect(verifyTotp(keyring, check, envelope, '424242')).toEqual({ ok: true, step: CURRENT + 1 });
    expect(verifyTotp(keyring, { ...check, lastStep: CURRENT + 1 }, envelope, '424242')).toEqual({ ok: false, reason: 'replayed' });
    expect(verifyTotp(keyring, { ...check, lastStep: CURRENT - 1 }, envelope, '424242')).toEqual({ ok: true, step: CURRENT + 1 });
    expect(verifyTotp(keyring, { ...check, lastStep: CURRENT }, envelope, '424242')).toEqual({ ok: true, step: CURRENT + 1 });
  });

  it('a malformed code never matches, also when it equals the stand-in', () => {
    const generate = vi.spyOn(HOTP, 'generate');
    generate.mockReturnValue('000000');
    expect(verifyTotp(keyring, check, envelope, 'abcdef')).toEqual({ ok: false, reason: 'invalid' });
    expect(verifyTotp(keyring, check, envelope, '000000')).toEqual({ ok: true, step: CURRENT + 2 });
  });
});
