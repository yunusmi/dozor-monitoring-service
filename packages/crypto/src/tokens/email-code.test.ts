import { createHash, randomBytes, randomInt } from 'node:crypto';
import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseKeyring } from '../keyring/index.ts';
import { EMAIL_CODE_PURPOSES, type EmailCodeContext, type EmailCodePurpose, issueEmailCode, verifyEmailCode } from './index.ts';

interface RandomInt {
  readonly randomInt: (min: number, max: number) => number;
}

const real = await vi.importActual<RandomInt>('node:crypto');
vi.mock('node:crypto', async (original) => ({ ...(await original<object>()), randomInt: vi.fn() }));
const draw = vi.mocked<RandomInt['randomInt']>(randomInt);

const key1 = randomBytes(32).toString('base64');
const key2 = randomBytes(32).toString('base64');
const keyring = parseKeyring(`k1:active:${key1}`);
const context: EmailCodeContext = {
  purpose: 'verify-email', userId: '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b', email: 'user@example.com',
};
const USER_2 = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7c';

beforeEach(() => {
  draw.mockReset();
  draw.mockImplementation((min, max) => real.randomInt(min, max));
});

describe('issueEmailCode', () => {
  it('draws from the whole range with randomInt (no modulo) and keeps leading zeros', () => {
    for (const [drawn, code] of [[0, '000000'], [7, '000007'], [99_999, '099999'], [999_999, '999999']] as const) {
      draw.mockReturnValueOnce(drawn);
      expect(issueEmailCode(keyring, context).code.expose()).toBe(code);
    }
    expect(draw.mock.calls).toEqual(Array.from({ length: 4 }, () => [0, 1_000_000]));
  });

  it('digits are uniform', () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 5000; i += 1) {
      for (const [position, digit] of [...issueEmailCode(keyring, context).code.expose()].entries()) {
        counts.set(`${position}${digit}`, (counts.get(`${position}${digit}`) ?? 0) + 1);
      }
    }
    expect(counts.size).toBe(60);
    // 500 expected, sigma is 21: 7 sigma on both sides.
    expect([...counts.values()].every((count) => count > 350 && count < 650)).toBe(true);
  });

  it('the code is neither in the stored form nor in the output of the result', () => {
    draw.mockReturnValueOnce(424_242);
    const issued = issueEmailCode(keyring, context);
    expect(issued.stored).toMatch(/^v1\.k1\.[A-Za-z0-9_-]{43}$/);
    expect((issued.stored + inspect(issued) + JSON.stringify(issued)).includes('424242')).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ['no user', { ...context, userId: undefined }],
    ['a user that is not a UUID', { ...context, userId: '1' }],
    ['an unknown purpose', { ...context, purpose: 'other' }],
    ['no address', { ...context, email: undefined }],
    ['an empty address', { ...context, email: '' }],
    ['an address of 321 characters', { ...context, email: 'a'.repeat(321) }],
    ['a lone surrogate', { ...context, email: 'a\ud800@example.com' }],
  ])('refuses %s', (_name, wrong) => {
    expect((): unknown => Reflect.apply(issueEmailCode, undefined, [keyring, wrong])).toThrow(TypeError);
    expect(Reflect.apply(verifyEmailCode, undefined, [keyring, wrong, '123456', issueEmailCode(keyring, context).stored])).toBe(false);
  });
});

describe('the stored form is fixed', () => {
  // Computed outside this package: a change makes the codes already sent useless.
  it.each<[EmailCodePurpose, string]>([
    ['verify-email', '0KGy5P-VMfX3x-PtZB42sT488LGqgz123FBuX1qmzOA'],
    ['change-email', 'dB_Kb9dtoicg9zt0wh3iIEjhzaQofOuh1WOuvcZywKM'],
    ['login', '1-zvsUCE-V6vH2ECvJrIbpkFY_PC69MBtDcPXZvNsvc'],
  ])('%s', (purpose, mac) => {
    const fixed = parseKeyring(`k1:active:${createHash('sha256').update('dozor test fixture').digest('base64')}`);
    draw.mockReturnValueOnce(4217);
    expect(issueEmailCode(fixed, { ...context, purpose }).stored).toBe(`v1.k1.${mac}`);
    expect(verifyEmailCode(fixed, { ...context, purpose }, '004217', `v1.k1.${mac}`)).toBe(true);
  });
});

describe('verifyEmailCode', () => {
  it('accepts the code for the same user, purpose and address only', () => {
    for (const purpose of EMAIL_CODE_PURPOSES) {
      const place = { ...context, purpose };
      const { code, stored } = issueEmailCode(keyring, place);
      const check = (other: EmailCodeContext): boolean => verifyEmailCode(keyring, other, code.expose(), stored);
      expect(check(place)).toBe(true);
      expect(check({ ...place, email: 'User@Example.COM' })).toBe(true);
      expect(check({ ...place, userId: USER_2 })).toBe(false);
      expect(check({ ...place, email: 'user@example.org' })).toBe(false);
      for (const other of EMAIL_CODE_PURPOSES) expect(check({ ...place, purpose: other })).toBe(other === purpose);
    }
  });

  it('the same code of two users is stored differently', () => {
    draw.mockReturnValue(123_456);
    const [a, b] = [context, { ...context, userId: USER_2 }].map((place) => issueEmailCode(keyring, place).stored);
    expect(a === b).toBe(false);
  });

  it('refuses the neighbours and malformed codes', () => {
    draw.mockReturnValueOnce(1);
    const { stored } = issueEmailCode(keyring, context);
    expect(verifyEmailCode(keyring, context, '000001', stored)).toBe(true);
    const wrong = [
      '000002', '1', '00001', '0000001', '000001\n', ' 000001', '+00001', '0x0001', '٠٠٠٠٠١', 1, ['000001'], null, undefined, {}, '',
    ];
    expect(wrong.map((code) => verifyEmailCode(keyring, context, code, stored))).toEqual(wrong.map(() => false));
  });

  it('refuses malformed stored values without an exception', () => {
    draw.mockReturnValueOnce(1);
    const { stored } = issueEmailCode(keyring, context);
    const mac = stored.slice(6);
    const wrong = [
      undefined, null, '', 'v1', 'v1..', `v2.k1.${mac}`, `v1.k2.${mac}`, `v1.__proto__.${mac}`, `v1.k1.${mac.slice(1)}`, `${stored}=`,
      `${stored}\n`, `v1.k1.${'A'.repeat(43)}`, 5, {}, '000001',
    ];
    expect(wrong.map((value) => verifyEmailCode(keyring, context, '000001', value))).toEqual(wrong.map(() => false));
  });

  it('works after a rotation while the old key is kept, and not with another key of the same id', () => {
    const { code, stored } = issueEmailCode(keyring, context);
    const rotated = parseKeyring(`k1:decrypt:${key1},k2:active:${key2}`);
    expect(verifyEmailCode(rotated, context, code.expose(), stored)).toBe(true);
    expect(issueEmailCode(rotated, context).stored.startsWith('v1.k2.')).toBe(true);
    expect(verifyEmailCode(parseKeyring(`k2:active:${key2}`), context, code.expose(), stored)).toBe(false);
    expect(verifyEmailCode(parseKeyring(`k1:active:${key2}`), context, code.expose(), stored)).toBe(false);
  });
});
