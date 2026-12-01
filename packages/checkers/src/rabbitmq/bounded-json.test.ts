// JSON of a hostile server must not stop the event loop: not by one large answer and not by many small ones.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { integerLike } from '../data-shared/testing/hostile-cases.ts';
import { rawServer, runChild } from '../data-shared/testing/harness.ts';
import { RABBIT_OPTIONS } from '../data-shared/testing/options.ts';
import { httpResponse } from '../data-shared/testing/hostile-cases.ts';
import { member, parseBoundedJson, TEXT_MARK, textOf, type JsonBounds, type JsonResult } from './bounded-json.ts';
import { runRabbit, type RabbitResult } from './index.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

const BOUNDS: JsonBounds = { strings: 4, values: 3, objects: 2, arrays: 2, depth: 3 };
const WIDE: JsonBounds = { strings: 5000, values: 5000, objects: 5000, arrays: 5000, depth: 50 };
const parse = (text: string, bounds: JsonBounds = WIDE): JsonResult => parseBoundedJson(Buffer.from(text), bounds);

// What the parsed value means: without the marks.
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [textOf(key), plain(item)]));
  return textOf(value) ?? value;
}

describe('the pause of one answer', () => {
  // the machine of the project is loaded: the bound is far above what it takes (under 40 ms) and far below the defect
  const LIMIT_MS = 350;
  const MIB = 1024 * 1024;

  it.each([
    ['health', 'strings', MIB / 2],
    ['health', 'names', MIB / 2],
    ['health', 'keys', MIB / 2],
    ['health', 'strings', 16_000],
    ['queues', 'strings', MIB / 4],
    ['queues', 'strings', 2 * MIB - 200],
    ['queues', 'strings in items', MIB / 4],
    ['queues', 'strings in items', 2 * MIB - 200],
    ['queues', 'names', 2 * MIB - 200],
    ['queues', 'keys', 2 * MIB - 200],
    ['queues', 'objects', 2 * MIB - 200],
    ['queues', 'depth', 2 * MIB - 200],
    ['queues', 'numbers', 2 * MIB - 200],
  ])(
    '%s: %s, %i bytes',
    async (request, shape, bytes) => {
      const outcome = await runChild(new URL('./pause-child.ts', import.meta.url), [request, shape, String(Math.floor(bytes))], 60_000);
      expect(outcome.stderr).toBe('');
      const [code = '', pause = ''] = outcome.stdout.trim().split(' ');
      expect(['response_too_large', 'bad_response']).toContain(code);
      expect(Number(pause)).toBeLessThan(LIMIT_MS);
    },
    90_000,
  );
});

describe('what JSON.parse gets', () => {
  async function run(health: string, queues: string): Promise<{ result: RabbitResult; texts: string[] }> {
    let connection = 0;
    const server = await rawServer((socket) => {
      connection += 1;
      const answer = httpResponse(connection === 1 ? health : queues);
      socket.once('data', () => socket.end(answer));
    });
    const spy = vi.spyOn(JSON, 'parse');
    try {
      const result = await runRabbit(
        { mgmt_url: `http://127.0.0.1:${server.port}`, auth: { secret: 'mq' }, vhost: '/' },
        { auth: { username: 'monitor', password: 'bounded-json-value' } },
        { ...RABBIT_OPTIONS, clock: { now: () => 1_800_000_000_000 }, dial: () => Promise.resolve({ ok: true, address: '127.0.0.1' }), timeoutMs: 10_000 },
      );
      return { result, texts: spy.mock.calls.map(([text]) => String(text)) };
    } finally {
      await server.close();
    }
  }

  // Bounds alone are not enough: the strings of small answers stay in the table of V8 and add up from run to run. No string may
  // look like an integer, and none may be short enough to be kept.
  it('holds no string that looks like an integer and none of ten characters or fewer, in both requests', async () => {
    const items = Array.from({ length: 50 }, (_, i) => `{"name":"${100_000_000 + i * 65_536}","messages_ready":0,"consumers":1,"7":"8"}`);
    const { result, texts } = await run('{"status":"ok","123":"456"}', `{"filtered_count":50,"items":[${items.join(',')}]}`);
    expect(result.error).toBeNull();
    expect(result.payload?.queues_matched).toBe(50);
    expect(texts).toHaveLength(2);
    for (const text of texts) {
      const strings = [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1] ?? '');
      expect(strings.length).toBeGreaterThan(3);
      expect(strings.filter((value) => !value.startsWith(TEXT_MARK))).toEqual([]);
    }
    expect(TEXT_MARK.length).toBeGreaterThan(10);
    expect(TEXT_MARK).toMatch(/^\D/);
  });

  it('is nothing at all when the answer is refused by its bounds', async () => {
    const { result, texts } = await run('{"status":"ok"}', `{"filtered_count":0,"items":[${integerLike(40_000)}]}`);
    expect(result.error?.code).toBe('response_too_large');
    expect(texts).toHaveLength(1);
  });

  it('bounds the strings also where they need few commas, in both requests', async () => {
    const pairs = (count: number): string => Array.from({ length: count }, (_, i) => `,"k${i}":"v"`).join('');
    // maxQueues 100: 8 * 101 + 64 strings, of which the page itself has two
    const page = (count: number): string => `{"filtered_count":0,"items":[]${pairs(count)}}`;
    expect((await run('{"status":"ok"}', page(435))).result.error).toBeNull();
    expect((await run('{"status":"ok"}', page(436))).result.error?.code).toBe('response_too_large');
    const health = (count: number): string => `{"status":"ok"${pairs(count)}}`;
    expect((await run(health(1023), '{"filtered_count":0,"items":[]}')).result.error).toBeNull();
    expect((await run(health(1024), '{"filtered_count":0,"items":[]}')).result.error?.code).toBe('response_too_large');
  });

  it('the health answer has a small cap of its own, whatever the limit of the list is', async () => {
    const fits = await run('{"status":"ok"}'.padEnd(16 * 1024), '{"filtered_count":0,"items":[]}');
    expect(fits.result.error).toBeNull();
    const over = await run('{"status":"ok"}'.padEnd(16 * 1024 + 1), '{"filtered_count":0,"items":[]}');
    expect(over.result.error).toEqual({ code: 'response_too_large', params: { limit_bytes: 16 * 1024 } });
  });

  it('a correct list at the limit fits: maxQueues queues with the longest names and more columns than asked for', async () => {
    const items = Array.from({ length: 100 }, (_, i) => JSON.stringify({ name: `${i}`.padEnd(255, 'ж'), messages_ready: 999_999_999, consumers: 1_000_000, node: 'x', vhost: '/' }));
    const { result } = await run('{"status":"ok"}', `{"filtered_count":100,"item_count":100,"items":[${items.join(',')}],"page":1,"page_count":1,"page_size":101,"total_count":100}`);
    expect(result.payload?.queues_matched).toBe(100);
  });
});

describe('parseBoundedJson', () => {
  it.each([
    '{}', '[]', 'null', 'true', '-0', '1e5', '1.5', '""', '"a"', '{"a":{"b":[1,"2",null,false]}}', ' {\n"a" :\t1 } ', '"\\""', '"\\\\"', '"a\\\\\\"b"', '"\\u0031"', '"имя 😀"', '["\\n\\t\\/"]', '{"":""}',
    '{"__proto__":{"a":1},"constructor":2}', '[[],{},[{}]]', `["${'x'.repeat(1000)}"]`,
  ])('means the same as JSON.parse: %s', (text) => {
    const result = parse(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // compared as entries, because __proto__ is an ordinary key here
    expect(JSON.stringify(plain(result.value))).toBe(JSON.stringify(plainOf(JSON.parse(text))));
  });

  function plainOf(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(plainOf);
    if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plainOf(item)]));
    return value;
  }

  it.each(['', ' ', '"', '"a', '"a\\"', '"\\', '{', '[', ']', '}', '[]]', '{"a"}', '{"a":}', '[1,]', '{"a":1,}', '[1 2]', 'nul', "{'a':1}", '01', '+1', '"\n"', '"\\x"', '[}', '\u0000', '﻿{}', '1'.repeat(33), '[1]x'])('refuses what is no JSON: %j', (text) => {
    expect(parse(text)).toEqual({ ok: false, why: 'invalid' });
  });

  it('accepts exactly the bounds and refuses one more of each', () => {
    const at: readonly (readonly [string, string])[] = [
      ['["a","b","c","d"]', '["a","b","c","d","e"]'],
      // two strings per comma: the strings are the bound that is reached
      ['{"a":"b","c":"d"}', '{"a":"b","c":"d","e":1}'],
      ['[1,1,1,1]', '[1,1,1,1,1]'],
      ['[{},{}]', '[{},{},{}]'],
      ['[[]]', '[[],[]]'],
      ['{"a":{"b":[]}}', '{"a":{"b":[[]]}}'],
      [`[${'1'.repeat(16)}]`, `[${'1'.repeat(16)},1,1,1,1]`],
    ];
    for (const [fits, over] of at) {
      expect(parse(fits, BOUNDS).ok, fits).toBe(true);
      expect(parse(over, BOUNDS), over).toEqual({ ok: false, why: 'too_large' });
    }
    // a closed container gives its depth back, but not its place
    expect(parse('[{},{}]', { ...WIDE, depth: 2 }).ok).toBe(true);
    expect(parse('[[[]]]', { ...WIDE, depth: 2 })).toEqual({ ok: false, why: 'too_large' });
  });

  it('counts nothing inside a string', () => {
    expect(parse('["[[[[{{{{,,,,\\"[[,,"]', BOUNDS).ok).toBe(true);
    expect(parse('["a\\\\","b"]', BOUNDS).ok).toBe(true);
  });

  it('agrees with JSON.parse on generated texts, also broken ones', () => {
    const alphabet = ['"', '\\', '{', '}', '[', ']', ',', ':', '1', 'a', ' ', 'true', 'null', '"k":', '"v"', '\\"', '\\u0041', 'ж'];
    let seed = 7;
    const next = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    let valid = 0;
    for (let i = 0; i < 40_000; i += 1) {
      const text = Array.from({ length: 1 + Math.floor(next() * 9) }, () => alphabet[Math.floor(next() * alphabet.length)]).join('');
      let expected: unknown = undefined;
      let ok = true;
      try {
        expected = plainOf(JSON.parse(text));
      } catch {
        ok = false;
      }
      const result = parse(text);
      expect(result.ok, text).toBe(ok);
      if (result.ok) {
        valid += 1;
        expect(JSON.stringify(plain(result.value)), text).toBe(JSON.stringify(expected));
      }
    }
    expect(valid).toBeGreaterThan(300);
  });

  it('reads own members only and tells null from absent', () => {
    const result = parse('{"a":null,"__proto__":{"b":1},"s":"x"}');
    if (!result.ok) throw new Error('not parsed');
    expect(member(result.value, 'a')).toEqual({ present: true, value: null });
    expect(member(result.value, 'b')).toEqual({ present: false, value: undefined });
    expect(member(result.value, 'toString').present).toBe(false);
    expect(textOf(member(result.value, 's').value)).toBe('x');
    for (const other of [null, undefined, 1, 'x', [], true]) expect(member(other, 'a').present).toBe(false);
    for (const other of [null, undefined, 1, 'x', ['x'], {}]) expect(textOf(other)).toBeUndefined();
  });

  it('is linear: two megabytes of any one byte', () => {
    for (const byte of ['"', '\\', '[', ']', '{', ',', '1', ' ', 'ж']) {
      const started = performance.now();
      parseBoundedJson(Buffer.alloc(2 * 1024 * 1024, byte), { strings: 4064, values: 4064, objects: 508, arrays: 8, depth: 8 });
      expect(performance.now() - started, byte).toBeLessThan(300);
    }
  });
});
