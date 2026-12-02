import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseKeyring } from '../keyring/index.ts';
import {
  BackupCodeError,
  type BackupCodeErrorCode,
  issueBackupCodes,
  matchBackupCode,
  MAX_BACKUP_CODES,
  normaliseBackupCode,
} from './index.ts';

interface Real {
  readonly randomBytes: (size: number) => Buffer;
  readonly timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => boolean;
}

const real = await vi.importActual<Real>('node:crypto');
vi.mock('node:crypto', async (original) => ({ ...(await original<object>()), randomBytes: vi.fn(), timingSafeEqual: vi.fn() }));
const random = vi.mocked(randomBytes as (size: number) => Buffer);
const compare = vi.mocked(timingSafeEqual);

const key1 = real.randomBytes(32).toString('base64');
const key2 = real.randomBytes(32).toString('base64');
const keyring = parseKeyring(`k1:active:${key1}`);
const USER = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b';
const USER_2 = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7c';
const DISPLAY = /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/;
// The CHECK of backup_codes.code_hash (packages/database, T-022).
const DATABASE_CHECK = /^v1[.][a-z0-9][a-z0-9_-]{0,31}[.][A-Za-z0-9_-]{43}$/;

const bytesOf = (...values: number[]): Buffer => Buffer.from(values);

beforeEach(() => {
  random.mockReset();
  random.mockImplementation((size) => real.randomBytes(size));
  compare.mockReset();
  compare.mockImplementation((a, b) => real.timingSafeEqual(a, b));
});

function thrown(run: () => unknown): BackupCodeError {
  try {
    run();
  } catch (error) {
    if (error instanceof BackupCodeError) return error;
    throw error;
  }
  throw new Error('expected a BackupCodeError');
}

describe('issueBackupCodes', () => {
  it.each([1, 8, 10, 20])('issues exactly %i distinct codes in the display form', (count) => {
    const { codes, stored } = issueBackupCodes(keyring, { userId: USER, count });
    expect(codes).toHaveLength(count);
    expect(stored).toHaveLength(count);
    expect(new Set(codes.map((code) => code.expose())).size).toBe(count);
    for (const code of codes) expect(code.expose()).toMatch(DISPLAY);
    for (const value of stored) expect(value).toMatch(DATABASE_CHECK);
    expect(random.mock.calls).toEqual(Array.from({ length: count }, () => [10]));
  });

  it.each<[string, unknown]>([
    ['no count', undefined],
    ['zero', 0],
    ['21', 21],
    ['a negative count', -1],
    ['a fraction', 9.5],
    ['text', '10'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('refuses %s as the count, there is no default (Q-08)', (_name, count) => {
    expect(thrown(() => Reflect.apply(issueBackupCodes, undefined, [keyring, { userId: USER, count }])).code).toBe('invalid_count');
  });

  it.each<[string, unknown]>([
    ['no user', undefined],
    ['a user that is not a UUID', 'user-1'],
    ['the nil UUID', '00000000-0000-0000-0000-000000000000'],
  ])('refuses %s', (_name, userId) => {
    expect(thrown(() => Reflect.apply(issueBackupCodes, undefined, [keyring, { userId, count: 10 }])).code).toBe('invalid_user');
    expect(thrown(() => matchBackupCode(keyring, userId as string, '0123456789', [])).code).toBe('invalid_user');
  });

  it('maps every byte to the alphabet modulo 32, which is unbiased for bytes', () => {
    random.mockImplementationOnce(() => bytesOf(0, 1, 2, 3, 4, 5, 6, 7, 8, 9));
    random.mockImplementationOnce(() => bytesOf(42, 43, 44, 45, 46, 47, 48, 49, 50, 51));
    random.mockImplementationOnce(() => bytesOf(20, 21, 22, 23, 24, 25, 26, 27, 28, 31));
    random.mockImplementationOnce(() => bytesOf(255, 224, 223, 192, 160, 128, 96, 64, 32, 0));
    const { codes } = issueBackupCodes(keyring, { userId: USER, count: 4 });
    expect(codes.map((code) => code.expose())).toEqual(['01234-56789', 'ABCDE-FGHJK', 'MNPQR-STVWZ', 'Z0Z00-00000']);
  });

  it('the symbols are uniform', () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 250; i += 1) {
      for (const code of issueBackupCodes(keyring, { userId: USER, count: 20 }).codes) {
        for (const symbol of code.expose().replace('-', '')) counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
      }
    }
    // 50,000 symbols, 1562.5 expected per symbol, sigma about 39: 6 sigma on both sides.
    expect(counts.size).toBe(32);
    expect([...counts.values()].every((count) => count > 1330 && count < 1800)).toBe(true);
  });

  it('draws again for a repeated code and gives up after a bounded number of draws', () => {
    random.mockImplementationOnce(() => bytesOf(1, 1, 1, 1, 1, 1, 1, 1, 1, 1));
    random.mockImplementationOnce(() => bytesOf(1, 1, 1, 1, 1, 1, 1, 1, 1, 1));
    random.mockImplementationOnce(() => bytesOf(2, 2, 2, 2, 2, 2, 2, 2, 2, 2));
    expect(issueBackupCodes(keyring, { userId: USER, count: 2 }).codes.map((code) => code.expose())).toEqual(['11111-11111', '22222-22222']);
    random.mockImplementation(() => bytesOf(3, 3, 3, 3, 3, 3, 3, 3, 3, 3));
    expect(thrown(() => issueBackupCodes(keyring, { userId: USER, count: 2 })).code).toBe('generation_failed');
    expect(random).toHaveBeenCalledTimes(3 + 8);
  });

  it('no code is in the stored form or in a printable form of the result', () => {
    const issued = issueBackupCodes(keyring, { userId: USER, count: 10 });
    const printed = inspect(issued) + JSON.stringify(issued) + issued.stored.join();
    for (const code of issued.codes) {
      expect(printed.includes(code.expose())).toBe(false);
      expect(printed.includes(code.expose().replace('-', ''))).toBe(false);
    }
  });
});

describe('the stored form is fixed', () => {
  // Computed with node:crypto outside this package: HKDF-SHA256(master, salt "dozor/crypto/v1", info "dozor/v1/mac/backup-code"),
  // then HMAC-SHA256 over the length-prefixed fields "dozor/backup-code/v1", the 16 bytes of the user, the code without the dash.
  const fixed = parseKeyring(`k1:active:${createHash('sha256').update('dozor test fixture').digest('base64')}`);

  it.each([
    [bytesOf(0, 1, 2, 3, 4, 5, 6, 7, 8, 9), '01234-56789', 'hedGLAAtzaQWNeqryPDJWYCTqgsOppLHa8HqTZ225bE'],
    [bytesOf(10, 11, 12, 13, 14, 15, 16, 17, 18, 19), 'ABCDE-FGHJK', 'Sbs2wQews6UVkKc5UGwYIlLRS7Nrkm4QcUAQlugmEeg'],
  ])('%#', (bytes, code, mac) => {
    random.mockImplementationOnce(() => Buffer.from(bytes));
    const issued = issueBackupCodes(fixed, { userId: USER, count: 1 });
    expect(issued.codes[0]?.expose()).toBe(code);
    expect(issued.stored).toEqual([`v1.k1.${mac}`]);
    expect(matchBackupCode(fixed, USER, code, [`v1.k1.${mac}`])).toBe(0);
  });
});

describe('normaliseBackupCode', () => {
  it.each([
    ['01234-56789', '0123456789'],
    ['0123456789', '0123456789'],
    ['abcde-fghjk', 'ABCDEFGHJK'],
    ['  AbCdE fGhJk ', 'ABCDEFGHJK'],
    ['abc de-fg hjk', 'ABCDEFGHJK'],
    ['O1234-5678O', '0123456780'],
    ['oIlLi-00000', '0111100000'],
    ['01234–56789', '0123456789'],
    ['01234−56789', '0123456789'],
    ['01234 56789', '0123456789'],
    ['０１２３４－５６７８９', '0123456789'],
    ['ＡＢＣＤＥ　ＦＧＨＪＫ', 'ABCDEFGHJK'],
    ['0-1-2-3-4-5-6-7-8-9', '0123456789'],
  ])('%j is %s', (input, normalised) => {
    expect(normaliseBackupCode(input)).toBe(normalised);
  });

  it.each<[string, unknown]>([
    ['9 symbols', '01234-5678'],
    ['11 symbols', '01234-567890'],
    ['a U (not in the alphabet)', '01234-5678U'],
    ['a dot', '01234.56789'],
    ['an underscore', '01234_56789'],
    ['a Cyrillic letter', '01234-5678А'],
    ['an Arabic-Indic digit', '01234-5678٩'],
    ['65 characters', `${'0123456789'}${' '.repeat(55)}`],
    ['an empty string', ''],
    ['a number', 123_456_789],
    ['null', null],
    ['an array', ['0123456789']],
  ])('refuses %s', (_name, input) => {
    expect(normaliseBackupCode(input)).toBeNull();
  });

  it('accepts 64 characters', () => {
    expect(normaliseBackupCode(`0123456789${' '.repeat(54)}`)).toBe('0123456789');
  });
});

describe('matchBackupCode', () => {
  it('finds the code in any typed form, for its user only', () => {
    const { codes, stored } = issueBackupCodes(keyring, { userId: USER, count: 10 });
    for (const [index, secret] of codes.entries()) {
      const code = secret.expose();
      expect(matchBackupCode(keyring, USER, code, stored)).toBe(index);
      expect(matchBackupCode(keyring, USER, code.toLowerCase().replace('-', ' '), stored)).toBe(index);
      expect(matchBackupCode(keyring, USER_2, code, stored)).toBeNull();
    }
  });

  it('a used code is gone once the caller leaves its row out', () => {
    const { codes, stored } = issueBackupCodes(keyring, { userId: USER, count: 3 });
    const code = codes[1]?.expose();
    expect(matchBackupCode(keyring, USER, code, stored)).toBe(1);
    expect(matchBackupCode(keyring, USER, code, [stored[0] ?? '', stored[2] ?? ''])).toBeNull();
    expect(matchBackupCode(keyring, USER, codes[2]?.expose(), [stored[0] ?? '', stored[2] ?? ''])).toBe(1);
  });

  it('refuses wrong and malformed codes', () => {
    random.mockImplementationOnce(() => bytesOf(0, 1, 2, 3, 4, 5, 6, 7, 8, 9));
    const { stored } = issueBackupCodes(keyring, { userId: USER, count: 1 });
    expect(matchBackupCode(keyring, USER, '01234-56789', stored)).toBe(0);
    const wrong: unknown[] = ['01234-56788', '12345-67890', '01234-5678', '01234-567890', '', null, undefined, 123_456_789, {}, ['01234-56789']];
    expect(wrong.map((code) => matchBackupCode(keyring, USER, code, stored))).toEqual(wrong.map(() => null));
  });

  it('a malformed input never matches, also not the code it is replaced with for the timing', () => {
    random.mockImplementationOnce(() => Buffer.alloc(10));
    const { codes, stored } = issueBackupCodes(keyring, { userId: USER, count: 1 });
    expect(codes[0]?.expose()).toBe('00000-00000');
    expect(['not a code', '', 'U'.repeat(10), null].map((input) => matchBackupCode(keyring, USER, input, stored))).toEqual([
      null, null, null, null,
    ]);
    expect(matchBackupCode(keyring, USER, 'OOOOO-OOOOO', stored)).toBe(0);
  });

  it('two equal stored values: the first one is named', () => {
    random.mockImplementationOnce(() => bytesOf(0, 1, 2, 3, 4, 5, 6, 7, 8, 9));
    const [value = ''] = issueBackupCodes(keyring, { userId: USER, count: 1 }).stored;
    expect(matchBackupCode(keyring, USER, '01234-56789', ['v1.k1.x', value, value])).toBe(1);
  });

  it('skips malformed stored values and values of unknown keys', () => {
    random.mockImplementationOnce(() => bytesOf(0, 1, 2, 3, 4, 5, 6, 7, 8, 9));
    const [value = ''] = issueBackupCodes(keyring, { userId: USER, count: 1 }).stored;
    const mac = value.slice(6);
    const broken: unknown[] = [
      '', 'v1', `v2.k1.${mac}`, `v1.k2.${mac}`, `v1.__proto__.${mac}`, `v1.k1.${mac.slice(1)}`, `${value}=`, `${value}\n`,
      `v1.k1.${'A'.repeat(43)}`, '$argon2id$v=19$m=65536,t=3,p=1$x$y', 5, null, `v1.${'k'.repeat(200)}.${mac}`,
    ];
    expect(matchBackupCode(keyring, USER, '01234-56789', broken as string[])).toBeNull();
    expect(matchBackupCode(keyring, USER, '01234-56789', [...(broken as string[]), value])).toBe(broken.length);
  });

  it('works after a rotation while the old key is kept, not with another key of the same id', () => {
    const { codes, stored } = issueBackupCodes(keyring, { userId: USER, count: 2 });
    const rotated = parseKeyring(`k1:decrypt:${key1},k2:active:${key2}`);
    expect(matchBackupCode(rotated, USER, codes[1]?.expose(), stored)).toBe(1);
    const fresh = issueBackupCodes(rotated, { userId: USER, count: 1 });
    expect(fresh.stored[0]?.startsWith('v1.k2.')).toBe(true);
    // Mixed keys in one list.
    expect(matchBackupCode(rotated, USER, fresh.codes[0]?.expose(), [...stored, ...fresh.stored])).toBe(2);
    expect(matchBackupCode(parseKeyring(`k2:active:${key2}`), USER, codes[1]?.expose(), stored)).toBeNull();
    expect(matchBackupCode(parseKeyring(`k1:active:${key2}`), USER, codes[1]?.expose(), stored)).toBeNull();
  });

  it(`refuses more than ${MAX_BACKUP_CODES} stored values or a value that is not a list`, () => {
    const { stored } = issueBackupCodes(keyring, { userId: USER, count: 20 });
    expect(() => matchBackupCode(keyring, USER, '01234-56789', stored)).not.toThrow();
    const cases: [unknown, BackupCodeErrorCode][] = [
      [[...stored, stored[0]], 'too_many_codes'],
      ['v1.k1.x', 'invalid_stored'],
      [null, 'invalid_stored'],
    ];
    for (const [list, code] of cases) {
      expect(thrown(() => Reflect.apply(matchBackupCode, undefined, [keyring, USER, '01234-56789', list])).code).toBe(code);
    }
  });

  it.each([
    ['the first code', 0],
    ['the last code', 9],
    ['a wrong code', null],
    ['a malformed code', null],
  ] as const)('constant time: %s is compared with every stored value', (name, index) => {
    const { codes, stored } = issueBackupCodes(keyring, { userId: USER, count: 10 });
    const input = index === null ? (name === 'a wrong code' ? '00000-00000' : 'not a code') : codes[index]?.expose();
    compare.mockClear();
    expect(matchBackupCode(keyring, USER, input, stored)).toBe(index);
    expect(compare).toHaveBeenCalledTimes(10);
  });

  it('the error carries no value', () => {
    const error = thrown(() => matchBackupCode(keyring, 'secret-user-id', '01234-56789', []));
    expect(`${error.message}${inspect(error)}`.includes('secret-user-id')).toBe(false);
    expect(error.message).toBe('backup codes refused: invalid_user');
  });
});
