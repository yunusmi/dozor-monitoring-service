import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Secret, secret } from './secret.ts';

const VALUE = 'hunter2-very-secret';

describe('Secret', () => {
  it('never prints its value in any form', () => {
    const s = secret(VALUE);
    const forms = [
      String(s),
      s.toString(),
      s.toJSON(),
      Object.prototype.toString.call(s),
      [s].join(""),
      s[Symbol.toPrimitive](),
      JSON.stringify(s),
      JSON.stringify({ nested: { s } }),
      inspect(s),
      inspect({ a: [s] }, { depth: 10 }),
      Object.keys(s).join(','),
      JSON.stringify(Object.getOwnPropertyNames(s)),
    ];
    for (const form of forms) expect(form).not.toContain(VALUE);
  });

  it('gives the value only to reveal()', () => {
    expect(secret(VALUE).reveal()).toBe(VALUE);
    expect(new Secret('x').reveal()).toBe('x');
  });

  it('cannot be mutated or given another value', () => {
    const s = secret(VALUE);
    expect(() => Object.assign(s, { value: 'other' })).toThrow();
    expect(s.reveal()).toBe(VALUE);
  });

  it('refuses a value that is not a string', () => {
    expect(() => new Secret(1 as unknown as string)).toThrow(TypeError);
  });
});
