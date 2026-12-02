import { isDeepStrictEqual, format, inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { redact, REDACTED, Secret } from './index.ts';
import { exposeText } from './secret.ts';

const MARKER = 'marker-of-a-secret';
const secret = new Secret(MARKER);
const box = new Secret({ inner: MARKER });

/** An ordinary holder of the same value: every view below must show it, otherwise the view would prove nothing. */
class Leaky {
  readonly value = MARKER;
  toString(): string {
    return this.value;
  }
}

/** Template literals call toString with the hint "string": the lint rule rightly forbids them for objects in product code. */
function template(value: unknown): string {
  // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
  return `${value}`;
}

describe('Secret', () => {
  it('expose is the only way to the value', () => {
    expect(secret.expose() === MARKER).toBe(true);
    expect(new Secret(undefined).expose()).toBeUndefined();
  });

  it.each<[string, (value: unknown) => string]>([
    ['String', (value) => String(value)],
    ['template literal', template],
    ['array join', (value) => [value].join()],
    ['JSON', (value) => JSON.stringify(value)],
    ['nested JSON', (value) => JSON.stringify({ a: [{ value }] })],
    ['inspect', (value) => inspect(value)],
    ['inspect with everything', (value) => inspect({ a: [value] }, { showHidden: true, depth: 20, showProxy: true, getters: true })],
    ['inspect without custom inspectors', (value) => inspect(value, { customInspect: false, showHidden: true, depth: 20, getters: true })],
    ['format', (value) => format('%s %o %O %j', value, value, value, value)],
    ['error message', (value) => inspect(new Error(template(value)))],
    ['error cause', (value) => inspect(new Error('x', { cause: value }))],
    ['error cause object', (value) => inspect(new Error('x', { cause: { value } }), { depth: 20, showHidden: true })],
    ['aggregate error', (value) => inspect(new AggregateError([value], 'x'), { depth: 20 })],
    ['map and set', (value) => inspect([new Map([[value, value]]), new Set([value])], { depth: 20 })],
    ['spread', (value) => JSON.stringify({ ...(typeof value === 'object' ? value : {}) })],
    ['structured clone', (value) => inspect(structuredClone({ ...(typeof value === 'object' ? value : {}) }))],
    ['redact', (value) => JSON.stringify(redact({ a: value }))],
  ])('is not visible in %s', (_name, view) => {
    expect(view(new Leaky()).includes(MARKER)).toBe(true);
    expect(view(secret).includes(MARKER)).toBe(false);
    expect(view(box).includes(MARKER)).toBe(false);
  });

  it('prints the marker', () => {
    expect(String(secret)).toBe(REDACTED);
    expect(template(secret)).toBe(REDACTED);
    expect(JSON.stringify({ secret })).toBe('{"secret":"[redacted]"}');
    expect(inspect({ secret })).toBe('{ secret: [redacted] }');
    expect(inspect(new Error('x', { cause: secret }))).toContain('[cause]: [redacted]');
    expect(Object.prototype.toString.call(secret)).toBe('[object Secret]');
  });

  it('is frozen and empty from outside', () => {
    expect(Object.isFrozen(secret)).toBe(true);
    expect(Reflect.ownKeys(secret)).toEqual([]);
    expect(Reflect.set(secret, 'toJSON', () => MARKER)).toBe(false);
  });

  // The documented trap: deep equality cannot tell two secrets apart, so nobody may compare the objects.
  it('deep equality calls any two secrets equal', () => {
    expect(isDeepStrictEqual(new Secret('a'), new Secret('b'))).toBe(true);
    expect(new Secret('a').expose() === new Secret('b').expose()).toBe(false);
  });

  it('is: only real secrets', () => {
    expect(Secret.is(secret)).toBe(true);
    const fakes = [undefined, null, '', 1, {}, MARKER, Object.create(Secret.prototype), { expose: () => MARKER }, new Proxy(secret, {})];
    expect(fakes.map((fake) => Secret.is(fake))).toEqual(fakes.map(() => false));
  });

  it('exposeText: only a secret with a string', () => {
    expect(exposeText(secret) === MARKER).toBe(true);
    expect([MARKER, box, new Secret(1), undefined, { expose: () => MARKER }].map(exposeText)).toEqual([null, null, null, null, null]);
  });
});
