import { createSecretKey, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { issueToken } from '../tokens/index.ts';
import { createRedactor, redact, Secret } from './index.ts';

const S = 'Zq7sEcReT';

function shows(value: unknown): boolean {
  const out = redact(value);
  return JSON.stringify(out).includes(S) || inspect(out, { depth: 30, showHidden: true }).includes(S);
}

describe('by name', () => {
  it('hides values of sensitive keys of any type and depth and keeps the rest', () => {
    expect(
      redact({
        user: 'anna', password: S, nested: { list: [{ apiKey: S, id: 7 }] }, token: { a: S }, secrets: [S], authorization: 12345, cookie: () => S,
      }),
    ).toEqual({
      user: 'anna', password: '[redacted]', nested: { list: [{ apiKey: '[redacted]', id: 7 }] }, token: '[redacted]', secrets: '[redacted]',
      authorization: '[redacted]', cookie: '[redacted]',
    });
  });

  it('empty values and flags stay: they say whether a secret is set', () => {
    expect(redact({ password: null, hasToken: true, secret: undefined, token: '' })).toEqual({
      password: null, hasToken: true, secret: undefined, token: '[redacted]',
    });
  });

  it('one-time codes go, error codes stay', () => {
    expect(redact({ code: '004217' })).toEqual({ code: '[redacted]' });
    expect(redact({ code: 123_456 })).toEqual({ code: '[redacted]' });
    expect(redact({ codes: ['abcd', 'efgh'], backup_codes: ['x'] })).toEqual({ codes: '[redacted]', backup_codes: '[redacted]' });
    expect(redact({ error: { code: 'not_found', message: 'no check' } })).toEqual({ error: { code: 'not_found', message: 'no check' } });
    expect(redact({ code: 'ECONNREFUSED', status: 503 })).toEqual({ code: 'ECONNREFUSED', status: 503 });
    expect(redact({ code: 503 })).toEqual({ code: 503 });
    expect(redact({ code: '23505' })).toEqual({ code: '23505' });
  });

  it('name and value pairs: headers of checks, raw headers, command lines, maps', () => {
    expect(shows([{ k: 'Authorization', v: S }, { name: 'X-Api-Key', value: S }, { key: 'cookie', value: [S] }, { header: 'token', values: [S] }])).toBe(false);
    expect(redact({ name: 'host', value: 'db' })).toEqual({ name: 'host', value: 'db' });
    expect(redact({ name: 'Telegram bot token', value: S, type: 'token' })).toEqual({ name: 'Telegram bot token', value: '[redacted]', type: 'token' });
    expect(redact(['Host', 'h', 'Cookie', S, 'Accept', 'x'])).toEqual(['Host', 'h', 'Cookie', '[redacted]', 'Accept', 'x']);
    expect(redact(['psql', '--password', S, '-h', 'db'])).toEqual(['psql', '--password', '[redacted]', '-h', 'db']);
    expect(redact([['authorization', S], ['host', 'h']])).toEqual([['authorization', '[redacted]'], ['host', 'h']]);
    expect(redact(new Map<unknown, unknown>([['password', S], ['a', 1]]))).toEqual([['password', '[redacted]'], ['a', 1]]);
    expect(redact(['password reset sent', { id: 1 }])).toEqual(['password reset sent', { id: 1 }]);
  });

  it('allowKeys: exact names, the values are still scanned', () => {
    const token = issueToken('ci').token.expose();
    const own = createRedactor({ allowKeys: ['secretId'] });
    expect(own({ secretId: 'abc', secretID: 'abc', nested: { secretId: 'x', token: 'y' } })).toEqual({
      secretId: 'abc', secretID: '[redacted]', nested: { secretId: 'x', token: '[redacted]' },
    });
    expect(JSON.stringify(own({ secretId: token })).includes(token.slice(-30))).toBe(false);
  });
});

describe('by value', () => {
  it('finds secrets in any string', () => {
    const token = issueToken('heartbeat').token.expose();
    const out = JSON.stringify(redact({ url: `https://h/hb/${token}`, list: [token], note: { text: `Bearer ${S}` }, db: `redis://:${S}@h` }));
    expect(out.includes(token.slice(-30)) || out.includes(S)).toBe(false);
  });

  it('finds secrets in keys', () => {
    const token = issueToken('ci').token.expose();
    const out = redact({ [token]: 1, [`Bearer ${S}`]: 2, [S.repeat(50)]: 3 });
    expect(JSON.stringify(out).includes(token.slice(-30)) || JSON.stringify(out).includes(S)).toBe(false);
  });

  it('errors: message, stack, cause, errors and own fields', () => {
    const cause = Object.assign(new TypeError(`connect redis://u:${S}@h failed`), { code: 'ECONNREFUSED', password: S });
    const error = new AggregateError([new Error(`token=${S}`), S.slice(0, 2)], `password=${S}`, { cause });
    expect(shows(error)).toBe(false);
    expect(redact(error)).toMatchObject({
      name: 'AggregateError', message: 'password=[redacted]', cause: { name: 'TypeError', code: 'ECONNREFUSED', password: '[redacted]' },
      errors: [{ name: 'Error', message: 'token=[redacted]' }, 'Zq'],
    });
    const stack: unknown = Reflect.get(Object(redact(new Error('plain message'))), 'stack');
    expect(typeof stack === 'string' && stack.includes('deep.test.ts:')).toBe(true);
  });

  it('a custom error class keeps its name', () => {
    class CheckError extends Error {
      override readonly name = 'CheckError';
      readonly clientSecret = S;
    }
    expect(redact(new CheckError('x'))).toMatchObject({ name: 'CheckError', message: 'x', clientSecret: '[redacted]' });
  });
});

describe('kinds of values', () => {
  it('primitives', () => {
    expect([1, 'a', true, null, undefined].map(redact)).toEqual([1, 'a', true, null, undefined]);
    expect([Number.NaN, Infinity, 10n].map(redact)).toEqual(['NaN', 'Infinity', '10']);
    expect([Symbol(S), () => S, class A {}].map(redact)).toEqual(['[symbol]', '[function]', '[function]']);
  });

  it('objects without readable properties', () => {
    const invalid = new Date(Number.NaN);
    expect([new Date(0), invalid, /x/, new URL(`https://u:${S}@h/`)].map(redact)).toEqual([
      '1970-01-01T00:00:00.000Z', '[invalid date]', '[regexp]', 'https://[redacted]@h/',
    ]);
    const bytes = Buffer.from(S);
    expect([bytes, new Uint8Array(3), new ArrayBuffer(4), new DataView(new ArrayBuffer(5))].map(redact)).toEqual([
      `[binary ${S.length} bytes]`, '[binary 3 bytes]', '[binary 4 bytes]', '[binary 5 bytes]',
    ]);
    expect([Object(S), Object(1), Object(Symbol(S))].map(redact)).toEqual(['[boxed]', '[boxed]', '[boxed]']);
    expect(redact(new Secret(S))).toBe('[redacted]');
    expect(shows(createSecretKey(randomBytes(32)))).toBe(false);
    expect(redact(new Set(['a', `Bearer ${S}`]))).toEqual(['a', '[redacted]']);
    expect(shows(new Headers({ authorization: S }))).toBe(false);
    expect(shows(new URLSearchParams({ token: S }))).toBe(false);
  });

  it('does not change the input and shares nothing with it', () => {
    const inner = { password: S, list: [1] };
    const input = Object.freeze({ inner });
    const out = redact(input);
    expect(inner.password === S).toBe(true);
    expect(out).toEqual({ inner: { password: '[redacted]', list: [1] } });
    expect(Reflect.get(Object(out), 'inner')).not.toBe(inner);
  });

  it('a key __proto__ is only a key', () => {
    const parsed: unknown = JSON.parse('{"__proto__":{"admin":true},"a":1}');
    const out = redact(parsed);
    expect(JSON.stringify(out)).toBe('{"__proto__":{"admin":true},"a":1}');
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });
});

describe('runs no code of the value', () => {
  it('getters, toJSON, toString, iterators, inspectors, proxies', () => {
    const run = vi.fn(() => S);
    const hostile = {
      get a() {
        return run();
      },
      toJSON: run,
      toString: run,
      valueOf: run,
      [Symbol.iterator]: run,
      [Symbol.toPrimitive]: run,
      [inspect.custom]: run,
      get [Symbol.toStringTag]() {
        return run();
      },
    };
    const trap = new Proxy({}, {
      get: run,
      has: () => run() === '',
      ownKeys: () => [run()],
      getPrototypeOf: () => [run()],
      getOwnPropertyDescriptor: () => ({ value: run(), configurable: true }),
    });
    const map = new Map([['a', 1]]);
    Object.defineProperty(map, Symbol.iterator, { value: run });
    Object.defineProperty(map, 'entries', { value: run });
    const list: unknown[] = [1];
    Object.defineProperty(list, 'map', { value: run });
    Object.defineProperty(list, '1', { get: run, enumerable: true });
    const error = new Error('x');
    Object.defineProperty(error, 'message', { get: run });
    Object.defineProperty(error, 'name', { get: run });
    Object.defineProperty(error, 'stack', { get: run });
    const url = new URL('https://h/');
    Object.defineProperty(url, 'href', { get: run });
    const date = new Date(0);
    Object.defineProperty(date, 'getTime', { value: run });
    const inherited: unknown = Object.create(trap);
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    const out = redact({ hostile, trap, map, list, error, url, date, inherited, revoked: revoked.proxy });
    expect(run).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      hostile: { a: '[getter]' }, trap: '[proxy]', map: [['a', 1]], list: [1, '[getter]'], url: 'https://h/', date: '1970-01-01T00:00:00.000Z',
      inherited: {}, revoked: '[proxy]', error: { name: 'Error', message: '[getter]' },
    });
  });
});

describe('bounds', () => {
  it('cycles, and the same object twice is not a cycle', () => {
    const a: Record<string, unknown> = { n: 1 };
    a['self'] = a;
    a['list'] = [a, new Map([['m', a]]), new Set([a])];
    expect(redact(a)).toEqual({ n: 1, self: '[circular]', list: ['[circular]', [['m', '[circular]']], ['[circular]']] });
    const shared = { x: 1 };
    expect(redact([shared, shared])).toEqual([{ x: 1 }, { x: 1 }]);
    const error = new Error('x');
    error.cause = error;
    expect(redact(error)).toMatchObject({ cause: '[circular]' });
  });

  it('depth: exactly the limit is shown, one more is not', () => {
    const own = createRedactor({ maxDepth: 2 });
    expect(own({ a: { b: 1 } })).toEqual({ a: { b: 1 } });
    expect(own({ a: { b: {} } })).toEqual({ a: { b: '[truncated]' } });
    let deep: unknown = S;
    for (let i = 0; i < 100_000; i += 1) deep = i % 2 ? [deep] : { deep };
    expect(shows(deep)).toBe(false);
  });

  it('entries: exactly the limit, one more', () => {
    const own = createRedactor({ maxEntries: 2 });
    expect(own([1, 2])).toEqual([1, 2]);
    expect(own([1, 2, 3])).toEqual([1, 2, '[truncated] 1']);
    expect(own({ a: 1, b: 2 })).toEqual({ a: 1, b: 2 });
    expect(own({ a: 1, b: 2, c: 3 })).toEqual({ a: 1, b: 2, '[truncated]': 1 });
    expect(own(new Set([1, 2, 3]))).toEqual([1, 2, '[truncated] 1']);
    expect(own(new Map([[1, 1], [2, 2], [3, 3]]))).toEqual([[1, 1], [2, 2], '[truncated] 1']);
  });

  it('nodes: a tree is cut, a shared tree does not explode', () => {
    expect(createRedactor({ maxNodes: 3 })([1, 2, 3])).toEqual([1, 2, '[truncated]']);
    let wide: unknown = 1;
    for (let i = 0; i < 30; i += 1) wide = [wide, wide];
    const started = performance.now();
    createRedactor({ maxDepth: 32 })(wide);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('strings: cut after the redaction, and the sum of all strings is bounded', () => {
    const own = createRedactor({ maxString: 12 });
    expect(own('x'.repeat(12))).toBe('x'.repeat(12));
    expect(own('x'.repeat(13))).toBe(`${'x'.repeat(12)}[truncated]`);
    expect(own(`postgres://u:${S}@h/db`)).toBe('postgres://[[truncated]');
    const started = performance.now();
    const out = redact(Array.from({ length: 100 }, () => 'a:'.repeat(30_000)));
    expect(performance.now() - started).toBeLessThan(5000);
    expect(Array.isArray(out) && out.at(-1)).toBe('[truncated]');
  });

  it('sparse and enormous arrays', () => {
    const sparse: unknown[] = [];
    sparse.length = 4_294_967_295;
    const out = redact(sparse);
    expect(Array.isArray(out) && out.length).toBe(101);
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity, 1_000_000_000])('wrong options are refused at start-up: %s', (value) => {
    for (const key of ['maxDepth', 'maxEntries', 'maxNodes', 'maxString']) {
      expect(() => createRedactor({ [key]: value })).toThrow(RangeError);
    }
  });

  it('never throws: an unexpected failure becomes a marker', () => {
    const broken = vi.spyOn(Object, 'keys').mockImplementation(() => {
      throw new Error(S);
    });
    const out = redact({ a: 1 });
    broken.mockRestore();
    expect(out).toBe('[unserializable]');
  });
});
