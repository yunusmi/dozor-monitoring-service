import { describe, expect, it } from 'vitest';
import { parseBoundedJson, type JsonBounds } from './bounded-json.ts';
import { decodeServerMessage, encodeAgentMessage, MAX_AGENT_MESSAGE_BYTES, SERVER_JSON_BOUNDS } from './messages.ts';

const ID = '11111111-1111-4111-8111-111111111111';
const ENV = '22222222-2222-4222-8222-222222222222';
const small: JsonBounds = { maxChars: 10_000, maxDepth: 4, maxNodes: 50, maxKeysPerObject: 5, maxItemsPerArray: 10, maxKeyLength: 16, maxStringLength: 20 };

const tcpCheck = (extra: Record<string, unknown> = {}) => ({
  id: ID,
  kind: 'tcp',
  env_ids: [ENV],
  targets: [{ env_id: ENV, base_url: null }],
  interval_s: 30,
  timeout_ms: 5000,
  config: { host: 'db.internal', port: 5432 },
  ...extra,
});

describe('bounded JSON parser', () => {
  it('parses what JSON.parse parses, with escapes', () => {
    const text = '{"a":[1,-2.5e3,true,false,null],"b":"x\\n\\u0041\\"\\\\/","c":{}}';
    const expected: unknown = JSON.parse(text);
    expect(parseBoundedJson(text, SERVER_JSON_BOUNDS)).toEqual({ ok: true, value: expected });
  });

  it('keeps integer-like strings as values unchanged (they are config values)', () => {
    const parsed = parseBoundedJson('{"v":"12345","w":["0","65536"]}', SERVER_JSON_BOUNDS);
    expect(parsed).toEqual({ ok: true, value: { v: '12345', w: ['0', '65536'] } });
  });

  it('refuses keys that look like an array index, long keys, __proto__ and duplicates', () => {
    expect(parseBoundedJson('{"0":1}', SERVER_JSON_BOUNDS)).toEqual({ ok: false, reason: 'key_refused' });
    expect(parseBoundedJson('{"65536":1}', SERVER_JSON_BOUNDS)).toEqual({ ok: false, reason: 'key_refused' });
    expect(parseBoundedJson(`{"${'k'.repeat(65)}":1}`, SERVER_JSON_BOUNDS)).toEqual({ ok: false, reason: 'string_too_long' });
    expect(parseBoundedJson(`{"${'k'.repeat(20_000)}":1}`, SERVER_JSON_BOUNDS).ok).toBe(false);
    expect(parseBoundedJson('{"__proto__":{"x":1}}', SERVER_JSON_BOUNDS)).toEqual({ ok: false, reason: 'key_refused' });
    expect(parseBoundedJson('{"a":1,"a":2}', SERVER_JSON_BOUNDS)).toEqual({ ok: false, reason: 'key_refused' });
    expect(parseBoundedJson('{"a b":1}', SERVER_JSON_BOUNDS)).toEqual({ ok: false, reason: 'key_refused' });
  });

  it('bounds size, depth, nodes, keys, items and strings', () => {
    expect(parseBoundedJson('x'.repeat(10_001), small).ok).toBe(false);
    expect(parseBoundedJson('[[[[[1]]]]]', small)).toEqual({ ok: false, reason: 'too_deep' });
    expect(parseBoundedJson(JSON.stringify(Array(9).fill([1, 2, 3, 4, 5, 6])), small)).toEqual({ ok: false, reason: 'too_many_nodes' });
    expect(parseBoundedJson('{"a":1,"b":1,"c":1,"d":1,"e":1,"f":1}', small)).toEqual({ ok: false, reason: 'too_many_keys' });
    expect(parseBoundedJson(JSON.stringify(Array(11).fill(0)), small)).toEqual({ ok: false, reason: 'too_many_items' });
    expect(parseBoundedJson(JSON.stringify('y'.repeat(21)), small)).toEqual({ ok: false, reason: 'string_too_long' });
  });

  it('refuses broken syntax and never throws', () => {
    for (const text of ['', '{', '{"a":}', '[1,]', '01', '"\u0001"', 'nul', '{"a":1}x', '"\\x"', '1e999']) {
      expect(parseBoundedJson(text, SERVER_JSON_BOUNDS).ok).toBe(false);
    }
  });

  it('parses integer-like strings in linear time (no string table of V8)', () => {
    const bounds = { ...SERVER_JSON_BOUNDS, maxItemsPerArray: 200_000 };
    const textOf = (n: number): string => JSON.stringify({ v: Array.from({ length: n }, (_v, i) => String(i * 65_536)) });
    // the best of several runs: a slow or busy runner adds time, it never takes any away
    const best = (text: string): number => {
      let fastest = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 5; i += 1) {
        const started = performance.now();
        expect(parseBoundedJson(text, bounds).ok).toBe(true);
        fastest = Math.min(fastest, performance.now() - started);
      }
      return fastest;
    };
    const small = textOf(25_000);
    const large = textOf(100_000);
    best(small);
    const n = best(small);
    const n4 = best(large);
    // linear: about 4x; colliding hashes are quadratic: 16x and more. 10x with a floor of 20 ms for timer noise
    expect(n4).toBeLessThan(10 * Math.max(n, 2));
  });
});

describe('server messages', () => {
  it('reads config.sync item by item and reports skipped checks', () => {
    const raw = JSON.stringify({
      type: 'config.sync',
      checks: [tcpCheck(), { ...tcpCheck(), kind: 'smtp' }, { ...tcpCheck(), config: { host: 'x' } }],
      secrets_needed: [{ name: 'db', env_id: null }, { name: 'bad name', env_id: null }],
    });
    const message = decodeServerMessage(Buffer.from(raw));
    expect(message.type).toBe('config.sync');
    if (message.type !== 'config.sync') return;
    expect(message.sync.checks).toHaveLength(1);
    expect(message.sync.skipped).toEqual([
      { index: 1, kind: 'smtp', reason: 'unknown_kind' },
      { index: 2, kind: 'tcp', reason: 'invalid' },
    ]);
    expect(message.sync.skippedSecrets).toEqual([1]);
  });

  it('reads check.test: a check it does not understand is kept as null for an answer, a message without a request id is refused', () => {
    const check = { id: ID, kind: 'tcp', env_ids: [ID], targets: [{ env_id: ID, base_url: null }], interval_s: 60, timeout_ms: 1000, config: { host: 'h', port: 1 } };
    expect(decodeServerMessage(JSON.stringify({ type: 'check.test', request_id: ID.toUpperCase(), check }))).toMatchObject({ type: 'check.test', requestId: ID, check: { id: ID, kind: 'tcp' } });
    expect(decodeServerMessage(JSON.stringify({ type: 'check.test', request_id: ID, check: { ...check, kind: 'mysql' } }))).toEqual({ type: 'check.test', requestId: ID, check: null });
    expect(decodeServerMessage(JSON.stringify({ type: 'check.test', check }))).toEqual({ type: 'refused', reason: 'invalid' });
    expect(decodeServerMessage(JSON.stringify({ type: 'check.test', request_id: 'x', check }))).toEqual({ type: 'refused', reason: 'invalid' });
  });

  it('reads run_now and update.available, refuses unknown types, broken UTF-8 and bad JSON', () => {
    expect(decodeServerMessage(JSON.stringify({ type: 'check.run_now', check_id: ID }))).toEqual({ type: 'check.run_now', checkId: ID });
    expect(decodeServerMessage(JSON.stringify({ type: 'update.available', version: '1.2.3', url: 'https://x.example/a', sha256: 'a'.repeat(64) }))).toEqual({
      type: 'update.available',
      version: '1.2.3',
    });
    expect(decodeServerMessage(JSON.stringify({ type: 'shell', cmd: 'rm' }))).toEqual({ type: 'refused', reason: 'unknown_type' });
    expect(decodeServerMessage(Buffer.from([0x7b, 0xff, 0x7d]))).toEqual({ type: 'refused', reason: 'not_utf8' });
    expect(decodeServerMessage('[1]')).toEqual({ type: 'refused', reason: 'not_an_object' });
    expect(decodeServerMessage('{"0":"config.sync"}')).toEqual({ type: 'refused', reason: 'key_refused' });
  });

  it('refuses secrets.deliver while the contract has not decided it', () => {
    const raw = JSON.stringify({ type: 'secrets.deliver', secrets: [{ name: 'db', env_id: null, value: 'p4ssw0rd' }] });
    expect(decodeServerMessage(raw)).toEqual({ type: 'refused', reason: 'not_decided' });
    expect(decodeServerMessage(raw, { acceptSecretDelivery: true })).toEqual({ type: 'secrets.deliver', secrets: [{ name: 'db', envId: null, value: 'p4ssw0rd' }] });
  });

  it('sends only messages that pass the contract', () => {
    expect(encodeAgentMessage({ type: 'heartbeat' })).toBe('{"type":"heartbeat"}');
    const bad = { type: 'result', check_id: 'nope', env_id: ENV, ok: true, latency_ms: 1, error: null, payload: null } as const;
    expect(encodeAgentMessage(bad)).toBeNull();
    const extra = { type: 'heartbeat', token: 'x' } as unknown as Parameters<typeof encodeAgentMessage>[0];
    expect(encodeAgentMessage(extra)).toBeNull();
    const items = Array.from({ length: 1000 }, () => ({ kind: 'http' as const, host: 'h'.repeat(253), port: 80 }));
    const text = encodeAgentMessage({ type: 'discover.result', items });
    expect(text === null || Buffer.byteLength(text) <= MAX_AGENT_MESSAGE_BYTES).toBe(true);
  });
});
