import { describe, expect, it } from 'vitest';
import { base62, encodeFields, equalBytes, utf8Bytes, uuidBytes } from './bytes.ts';

const ID = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b';

describe('encodeFields', () => {
  it('is unambiguous: moving a border changes the result', () => {
    const encode = (...parts: string[]): string => encodeFields(parts.map((part) => Buffer.from(part))).toString('hex');
    expect(new Set([encode('ab', 'c'), encode('a', 'bc'), encode('abc'), encode('abc', ''), encode('', 'abc')]).size).toBe(5);
    expect(encode('ab', 'c')).toBe('000000026162' + '0000000163');
  });
});

describe('uuidBytes', () => {
  it('takes a UUID in any letter case as 16 bytes', () => {
    expect(uuidBytes(ID)?.toString('hex')).toBe(ID.replaceAll('-', ''));
    expect(uuidBytes(ID.toUpperCase())).toEqual(uuidBytes(ID));
  });

  it.each([
    undefined, null, 1, '', 'x', '00000000-0000-0000-0000-000000000000', ID.replaceAll('-', ''), `${ID} `, `${ID}\n`,
    `\n${ID}`, `{${ID}}`, [ID], { toString: () => ID },
  ])('refuses input %#', (value) => {
    expect(uuidBytes(value)).toBeNull();
  });
});

it('utf8Bytes refuses lone surrogates and keeps everything else', () => {
  expect(utf8Bytes('\ud800')).toBeNull();
  expect(utf8Bytes('a\udc00b')).toBeNull();
  expect(utf8Bytes('пароль \u{1f511}')?.toString()).toBe('пароль \u{1f511}');
  expect(utf8Bytes('﻿x')?.length).toBe(4);
});

it('equalBytes: content and length', () => {
  expect(equalBytes(Buffer.from('ab'), Buffer.from('ab'))).toBe(true);
  expect(equalBytes(Buffer.from('ab'), Buffer.from('ac'))).toBe(false);
  expect(equalBytes(Buffer.from('ab'), Buffer.from('abc'))).toBe(false);
});

it('base62 is fixed width, 43 characters hold 256 bits', () => {
  expect(base62(Buffer.alloc(32), 43)).toBe('0'.repeat(43));
  expect(base62(Buffer.from([61]), 2)).toBe('0z');
  expect(base62(Buffer.from([62]), 2)).toBe('10');
  expect(base62(Buffer.alloc(32, 0xff), 43)).toHaveLength(43);
  expect(base62(Buffer.alloc(4, 0xff), 6)).toBe('4gfFC3');
});
