import { evaluateJsonPath } from '@dozor/core/checks';
import { describe, expect, it } from 'vitest';
import { MAX_DEPTH, MAX_STRINGS, MAX_STRING_BYTES, TEXT_MARK, bodyForPath, markJson, parseMarkedJson } from './json.ts';

const parse = (text: string) => parseMarkedJson(Buffer.from(text));
const at = (text: string, path: string) => {
  const body = bodyForPath(parse(text), path);
  return body.valid ? evaluateJsonPath(body.value, path) : 'not json';
};

describe('marking', () => {
  it('no key and no string of the server reaches the parser as it was sent', () => {
    const parsed = parse('{"1":"2","12345":["123456789"],"constructor":{"__proto__":"x"}}');
    if (!parsed.valid) throw new Error('not parsed');
    const keys = (value: unknown): string[] =>
      typeof value === 'object' && value !== null ? Object.entries(value).flatMap(([key, inner]) => [key, ...keys(inner)]) : [];
    const texts = (value: unknown): unknown[] => (typeof value === 'object' && value !== null ? Object.values(value).flatMap(texts) : [value]);
    expect(keys(parsed.value).every((key) => key.startsWith(TEXT_MARK) || /^\d$/.test(key))).toBe(true);
    expect(texts(parsed.value).every((text) => typeof text === 'string' && text.startsWith(TEXT_MARK))).toBe(true);
    // integer-like keys of arrays are the indexes, not the server's strings
    expect(Object.keys(parsed.value ?? {})).toEqual([`${TEXT_MARK}1`, `${TEXT_MARK}12345`, `${TEXT_MARK}constructor`]);
  });

  it('escaped quotes and backslashes stay inside their string', () => {
    expect(at('{"a\\"b":"c\\\\","d":"e\\"f\\\\\\""}', "$['d']")).toEqual({ found: true, value: 'e"f\\"' });
  });

  it('a byte order mark is not an error', () => {
    expect(at('﻿{"a":1}', '$.a')).toEqual({ found: true, value: 1 });
  });
});

describe('answers of a path', () => {
  const doc = '{"status":"ok","n":7,"t":true,"z":null,"list":[{"v":"a"},{"v":"b"}],"o":{"x":1},"123":"num","constructor":"c","e":""}';
  it.each<readonly [string, unknown]>([
    ['$.status', { found: true, value: 'ok' }],
    ['body.status', { found: true, value: 'ok' }],
    ['$.n', { found: true, value: 7 }],
    ['$.t', { found: true, value: true }],
    ['$.z', { found: true, value: null }],
    ['$.e', { found: true, value: '' }],
    ['$.list[1].v', { found: true, value: 'b' }],
    ["$['123']", { found: true, value: 'num' }],
    ['$.constructor', { found: true, value: 'c' }],
    ['$.missing', { found: false }],
    ['$.list[2].v', { found: false }],
    ['$.status.inner', { found: false }],
    ['$.list.v', { found: false }],
    ['$.o[0]', { found: false }],
  ])('%s', (path, expected) => {
    expect(at(doc, path)).toEqual(expected);
  });

  it('a container is described by its shape only', () => {
    const valueAt = (path: string): unknown => {
      const found = at(doc, path);
      return typeof found === 'object' && found !== null && found.found ? found.value : 'missing';
    };
    const list = valueAt('$.list');
    expect(Array.isArray(list) ? list.length : null).toBe(2);
    expect(typeof valueAt('$.o')).toBe('object');
  });

  it('an object without its own member, not one from a prototype', () => {
    expect(at('{}', '$.constructor')).toEqual({ found: false });
    expect(at('[]', '$.length')).toEqual({ found: false });
  });

  it('an invalid document is no document', () => {
    expect(at('{"a":', '$.a')).toBe('not json');
  });
});

describe('bounds', () => {
  it('strings: the number', () => {
    const strings = (n: number): string => `[${Array.from({ length: n }, () => '"a"').join(',')}]`;
    expect(parse(strings(MAX_STRINGS)).valid).toBe(true);
    expect(parse(strings(MAX_STRINGS + 1)).valid).toBe(false);
  });

  it('strings: the length, so that none is long enough to be hashed by its length', () => {
    expect(parse(`["${'a'.repeat(MAX_STRING_BYTES)}"]`).valid).toBe(true);
    expect(parse(`["${'a'.repeat(MAX_STRING_BYTES + 1)}"]`).valid).toBe(false);
    expect(parse(`{"${'k'.repeat(16_384)}":1}`).valid).toBe(false);
  });

  it('depth', () => {
    expect(parse(`${'['.repeat(MAX_DEPTH)}${']'.repeat(MAX_DEPTH)}`).valid).toBe(true);
    expect(parse(`${'['.repeat(MAX_DEPTH + 1)}${']'.repeat(MAX_DEPTH + 1)}`).valid).toBe(false);
  });

  it('bare tokens', () => {
    expect(parse(`[${'1'.repeat(400)}]`).valid).toBe(true);
    expect(parse(`[${'1'.repeat(401)}]`).valid).toBe(false);
  });

  it.each(['"open', '{"a":"b', ']', '[]]', '{"a":1}}'])('broken: %s', (text) => {
    expect(parse(text).valid).toBe(false);
  });

  it('the pass is linear: twice the text, twice the work', () => {
    // work is the length of what was produced, the pass never goes back
    const one = markJson(Buffer.from(`[${'"12",'.repeat(20_000)}1]`));
    const two = markJson(Buffer.from(`[${'"12",'.repeat(40_000)}1]`));
    expect(one).not.toBeNull();
    expect((two?.length ?? 0) / (one?.length ?? 1)).toBeLessThan(2.1);
  });
});
