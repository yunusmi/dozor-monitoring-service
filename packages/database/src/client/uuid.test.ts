import { describe, expect, it } from 'vitest';
import { isUuid, uuidv7 } from './uuid.ts';

describe('uuidv7', () => {
  it('has the form, the version and the time', () => {
    const now = 1_780_000_000_123;
    const id = uuidv7(now);
    expect(isUuid(id)).toBe(true);
    expect(id[14]).toBe('7');
    expect('89ab').toContain(id[19]);
    expect(Number.parseInt(id.replace('-', '').slice(0, 12), 16)).toBe(now);
  });

  it('does not repeat and sorts by time', () => {
    expect(new Set(Array.from({ length: 10_000 }, () => uuidv7())).size).toBe(10_000);
    expect(uuidv7(1_000) < uuidv7(1_001)).toBe(true);
    expect(uuidv7(0) < uuidv7(2 ** 48 - 1)).toBe(true);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, 2 ** 48])('refuses the time %s', (now) => {
    expect(() => uuidv7(now)).toThrow(RangeError);
  });
});

describe('isUuid', () => {
  it.each(['', 'x', '0190a000-0000-7000-8000-00000000000', '0190a000-0000-7000-8000-0000000000000', '0190a000-0000-7000-8000-00000000000\n', '0190a0000000-7000-8000-000000000000-', '{0190a000-0000-7000-8000-00000000000}', null, undefined, 1, {}, ['0190a000-0000-7000-8000-000000000000']])('refuses %j', (value) => {
    expect(isUuid(value)).toBe(false);
  });

  it('accepts both cases', () => {
    expect(isUuid('0190A000-0000-7000-8000-00000000000F')).toBe(true);
    expect(isUuid('0190a000-0000-7000-8000-00000000000f')).toBe(true);
  });
});
