// The offline list of leaked passwords: comparison key, encoding, the bundled list and its generator (no database, no network).
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@dozor/core/config';
import { buildLeakedModule, DEFAULT_LIMIT, renderLeakedModule, selectLeakedEntries } from './build-list.ts';
import { bundledLeakedList, decodeLeakedList, encodeLeakedList, isLeakedPassword, leakedKey, LeakedListError } from './leaked.ts';
import { LEAKED_LIST } from './list.data.ts';

describe('the comparison key', () => {
  it('folds case and compatibility forms, keeps everything else', () => {
    expect(leakedKey('QazWsxEdcRfv')).toBe('qazwsxedcrfv');
    expect(leakedKey('ＱＡＺＷＳＸＥＤＣＲＦＶ')).toBe('qazwsxedcrfv');
    expect(leakedKey('ЙЦУКЕНГШЩЗХЪ')).toBe('йцукенгшщзхъ');
    expect(leakedKey(' qazwsxedcrfv ')).toBe(' qazwsxedcrfv ');
  });
});

describe('encoding of a list', () => {
  it('round-trips entries into a Set of keys', () => {
    const keys = decodeLeakedList(encodeLeakedList(['one leaked pw', 'two leaked pw', 'Пароль утёкший']), 3);
    expect([...keys]).toEqual(['one leaked pw', 'two leaked pw', 'пароль утёкший']);
  });

  it('refuses an empty list and entries with line breaks', () => {
    expect(() => encodeLeakedList([])).toThrow(LeakedListError);
    expect(() => encodeLeakedList(['a\nb'])).toThrow(LeakedListError);
    expect(() => encodeLeakedList(['a\rb'])).toThrow(LeakedListError);
    expect(() => encodeLeakedList([''])).toThrow(LeakedListError);
  });

  it('fails on anything but the declared list, never yields an empty or a partial Set', () => {
    const good = encodeLeakedList(['one leaked pw', 'two leaked pw']);
    expect(decodeLeakedList(good, 2).size).toBe(2);
    // count mismatch: truncated or padded data, a hand-edited count
    expect(() => decodeLeakedList(good, 3)).toThrow(/holds 2 entries, 3 declared/);
    expect(() => decodeLeakedList(good, 1)).toThrow(LeakedListError);
    for (const expected of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => decodeLeakedList(good, expected)).toThrow(/declares no entries/);
    }
    // not base64 (Buffer.from would silently skip the stray characters), not gzip, empty, truncated
    expect(() => decodeLeakedList(`${good.slice(0, 8)}!!!!${good.slice(12)}`, 2)).toThrow(/not base64/);
    expect(() => decodeLeakedList('', 2)).toThrow(/not base64/);
    expect(() => decodeLeakedList(Buffer.from('plain text here!').toString('base64'), 2)).toThrow(/not gzip/);
    expect(() => decodeLeakedList(good.slice(0, good.length - 8), 2)).toThrow(LeakedListError);
    // duplicates after normalisation count once
    const dup = gzipSync(Buffer.from('Same Leaked PW\nsame leaked pw\n\n', 'utf8')).toString('base64');
    expect(decodeLeakedList(dup, 1)).toEqual(new Set(['same leaked pw']));
  });
});

describe('the bundled list', () => {
  it('decodes once into well-formed keys of the declared count', () => {
    const keys = bundledLeakedList();
    expect(bundledLeakedList()).toBe(keys);
    expect(keys.size).toBe(LEAKED_LIST.entries);
    expect(LEAKED_LIST.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(LEAKED_LIST.source.trim()).not.toBe('');
    for (const key of keys) {
      expect(leakedKey(key)).toBe(key);
      const length = [...key].length;
      expect(length).toBeGreaterThanOrEqual(PASSWORD_MIN_LENGTH);
      expect(length).toBeLessThanOrEqual(PASSWORD_MAX_LENGTH);
    }
  });

  it('is the output of the generator, not edited by hand', () => {
    const file = readFileSync(new URL('./list.data.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    expect(file).toBe(renderLeakedModule(LEAKED_LIST));
  });

  it('matches a listed password whatever its case, and nothing else', () => {
    const [first] = bundledLeakedList();
    expect(first).toBeDefined();
    if (first === undefined) return;
    expect(isLeakedPassword(first)).toBe(true);
    expect(isLeakedPassword(first.toUpperCase())).toBe(true);
    expect(isLeakedPassword(`${first}x`)).toBe(false);
    expect(isLeakedPassword('correct horse battery staple')).toBe(false);
  });
});

describe('the generator', () => {
  it('keeps the input order, the first place of a duplicate, and only keys a new password can have', () => {
    const long = 'x'.repeat(PASSWORD_MAX_LENGTH + 1);
    const text = ['short one', 'First Leaked PW', 'first leaked pw', '            ', long, 'ＳＥＣＯＮＤ ＬＥＡＫＥＤ', 'third leaked pw\r', ''].join('\n');
    expect(selectLeakedEntries(text)).toEqual(['first leaked pw', 'second leaked', 'third leaked pw']);
    // exactly at the bounds
    const atMin = 'a'.repeat(PASSWORD_MIN_LENGTH - 1) + 'b';
    const atMax = 'a'.repeat(PASSWORD_MAX_LENGTH - 1) + 'b';
    expect(selectLeakedEntries(`${atMin.slice(1)}\n${atMin}\n${atMax}\n${atMax}c`)).toEqual([atMin, atMax]);
    // code points, not UTF-16 units: 12 emoji are 12 characters
    expect(selectLeakedEntries('😀'.repeat(PASSWORD_MIN_LENGTH))).toEqual(['😀'.repeat(PASSWORD_MIN_LENGTH)]);
    expect(selectLeakedEntries('😀'.repeat(PASSWORD_MIN_LENGTH / 2))).toEqual([]);
  });

  it('caps the result at the limit and refuses a bad limit', () => {
    const text = Array.from({ length: 5 }, (_, i) => `leaked password ${i}`).join('\n');
    expect(selectLeakedEntries(text, 2)).toEqual(['leaked password 0', 'leaked password 1']);
    expect(DEFAULT_LIMIT).toBe(100_000);
    for (const limit of [0, -1, Number.NaN, 2.5]) expect(() => selectLeakedEntries(text, limit)).toThrow(LeakedListError);
  });

  it('renders a module that records the source, the input hash and the count', () => {
    const input = Buffer.from('first leaked pw\nsecond leaked pw\n', 'utf8');
    const text = buildLeakedModule(input, { source: 'https://example.test/list.txt', placeholder: false });
    expect(text).toContain('placeholder: false,');
    expect(text).toContain('source: "https://example.test/list.txt",');
    expect(text).toContain('entries: 2,');
    expect(text).toMatch(/sha256: "[0-9a-f]{64}"/);
    const chunks = [...text.matchAll(/^ {4}'([A-Za-z0-9+/=]+)',$/gm)].map((m) => m[1] ?? '');
    expect(chunks.every((chunk) => chunk.length <= 100)).toBe(true);
    expect(decodeLeakedList(chunks.join(''), 2)).toEqual(new Set(['first leaked pw', 'second leaked pw']));
    expect(() => buildLeakedModule(input, { source: ' ', placeholder: false })).toThrow(/--source/);
    expect(() => buildLeakedModule(Buffer.from('short\n'), { source: 's', placeholder: false })).toThrow(/empty/);
  });
});
