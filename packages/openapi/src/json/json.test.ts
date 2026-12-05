import { describe, expect, it } from 'vitest';
import { canonicalJson, shortHash, sortKeys, toJson } from './index.ts';

describe('json helpers', () => {
  it('sorts keys at every depth and keeps array order', () => {
    expect(JSON.stringify(sortKeys({ b: 1, a: { d: [3, 1], c: null } }))).toBe('{"a":{"c":null,"d":[3,1]},"b":1}');
  });
  it('canonical text ends with one newline and does not depend on key order', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ a: 1 }).endsWith('}\n')).toBe(true);
  });
  it('the hash follows the content, not the key order', () => {
    expect(shortHash({ a: 1, b: 2 })).toBe(shortHash({ b: 2, a: 1 }));
    expect(shortHash({ a: 1 })).not.toBe(shortHash({ a: 2 }));
    expect(shortHash({ a: 1 })).toMatch(/^[0-9a-f]{8}$/);
  });
  it('toJson drops undefined members and refuses what is not JSON', () => {
    expect(toJson({ a: undefined, b: [1, 'x', null] })).toEqual({ b: [1, 'x', null] });
    expect(() => toJson({ a: NaN })).toThrow(/non-finite/);
    expect(() => toJson({ a: Infinity })).toThrow();
    expect(() => toJson({ a: () => 1 })).toThrow(/not JSON/);
    expect(() => toJson({ a: 1n })).toThrow(/not JSON/);
    expect(() => toJson([undefined])).toThrow();
  });
});
