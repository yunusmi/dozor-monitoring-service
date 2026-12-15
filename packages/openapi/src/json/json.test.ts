import { describe, expect, it } from 'vitest';
import { canonicalJson, canonicalKey, shortHash, sortKeys, toJson } from './index.ts';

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
  // T-325: a cyclic value (an object that contains itself) is refused with a message instead of overflowing the stack.
  it('toJson refuses a cyclic value and accepts the same object reused in two places', () => {
    const loop: Record<string, unknown> = { a: 1 };
    loop['self'] = { inner: loop };
    expect(() => toJson(loop)).toThrow(/cyclic value at \$\.self\.inner/);
    const list: unknown[] = [];
    list.push(list);
    expect(() => toJson(list)).toThrow(/cyclic value at \$\[0\]/);
    const shared = { x: 1 };
    expect(toJson({ a: shared, b: [shared, shared] })).toEqual({ a: { x: 1 }, b: [{ x: 1 }, { x: 1 }] });
  });
  it('canonicalKey ignores the key order and keeps every value', () => {
    expect(canonicalKey({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalKey({ a: { c: 3, d: 2 }, b: 1 }));
    expect(canonicalKey({ a: 'x' })).not.toBe(canonicalKey({ a: 'y' }));
  });
});
