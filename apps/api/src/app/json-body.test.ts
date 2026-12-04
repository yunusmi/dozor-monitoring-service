import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { ApiError } from './errors.ts';
import { DEFAULT_BODY_LIMITS, isJsonContentType, parseJsonBody, readJsonBody, scanJson } from './json-body.ts';

const limits = { maxBytes: 1024, maxDepth: 4, maxKeys: 5, maxNumericStrings: 3 };

function request(body: string | Buffer, headers: Record<string, string> = { 'content-type': 'application/json' }): IncomingMessage {
  const stream = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
  Object.assign(stream, { headers, method: 'POST' });
  return stream;
}

async function failure(work: Promise<unknown>): Promise<ApiError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected a failure');
}

describe('scan before parse (Q-38)', () => {
  it('bounds depth, keys and short numeric strings', () => {
    expect(scanJson('{"a":{"b":[1,[2]]}}', limits)).toBeNull();
    expect(scanJson('[[[[[1]]]]]', limits)).toBe('depth');
    expect(scanJson('{"a":1,"b":2,"c":3,"d":4,"e":5,"f":6}', limits)).toBe('keys');
    expect(scanJson('["1","2","3","4"]', limits)).toBe('numeric_strings');
    expect(scanJson('{"1":0,"2":0,"3":0,"4":0}', { ...limits, maxKeys: 10 })).toBe('numeric_strings');
  });

  it('decodes escapes, ignores structure inside strings', () => {
    expect(scanJson('["\\u0031","\\u0032","\\u0033","\\u0034"]', limits)).toBe('numeric_strings');
    expect(scanJson('{"a":"[[[[[[{:::::::"}', limits)).toBeNull();
    expect(scanJson('{"a":"x\\"y","b":"\\\\"}', limits)).toBeNull();
    expect(scanJson('{"a":"unterminated', limits)).toBeNull();
  });

  it('refuses the HashDoS body of Q-38 in linear time, before JSON.parse', () => {
    const keys = Array.from({ length: 60_000 }, (_, i) => `"${i * 65_536}":1`).join(',');
    const text = `{${keys}}`;
    const started = performance.now();
    expect(() => parseJsonBody(text, { ...DEFAULT_BODY_LIMITS, maxBytes: 2 ** 21, maxKeys: 100_000 })).toThrow(/numeric strings/);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('parses an ordinary body; empty is undefined; broken JSON is validation_failed', () => {
    expect(parseJsonBody('{"a":[1,"x"]}', limits)).toEqual({ a: [1, 'x'] });
    expect(parseJsonBody('  ', limits)).toBeUndefined();
    expect(() => parseJsonBody('{"a":', limits)).toThrow(expect.objectContaining({ code: 'validation_failed', field: 'body' }) as Error);
  });
});

describe('reading the body', () => {
  it('refuses a declared or real size above the limit with 413', async () => {
    expect((await failure(readJsonBody(request('{}', { 'content-type': 'application/json', 'content-length': '5000' }), limits))).status).toBe(413);
    expect((await failure(readJsonBody(request(`{"a":"${'x'.repeat(2000)}"}`), limits))).code).toBe('payload_too_large');
    expect((await failure(readJsonBody(request('{}', { 'content-type': 'application/json', 'content-length': '-1' }), limits))).status).toBe(413);
  });

  it('needs application/json and UTF-8', async () => {
    expect((await failure(readJsonBody(request('{}', { 'content-type': 'text/plain' }), limits))).code).toBe('unsupported');
    expect((await failure(readJsonBody(request(Buffer.from([0x7b, 0xff, 0x7d])), limits))).field).toBe('body');
    expect(await readJsonBody(request('{"a":1}', { 'content-type': 'application/json; charset=utf-8' }), limits)).toEqual({ a: 1 });
    expect(await readJsonBody(request('', {}), limits)).toBeUndefined();
  });

  it('checks the content type before reading a byte', async () => {
    let read = false;
    const stream = new Readable({
      read() {
        read = true;
        this.push(null);
      },
    }) as unknown as IncomingMessage;
    Object.assign(stream, { headers: { 'content-type': 'text/plain', 'content-length': '5000000' }, method: 'POST' });
    const refused = await failure(readJsonBody(stream, { ...limits, maxBytes: 10_000_000 }));
    expect(refused.code).toBe('unsupported');
    expect(read).toBe(false);
  });

  it('a client that goes away mid-body is a client error, never a 500', async () => {
    const stream = new Readable({
      read() {
        this.push(Buffer.from('{"name":'));
        this.destroy(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }));
      },
    }) as unknown as IncomingMessage;
    Object.assign(stream, { headers: { 'content-type': 'application/json' }, method: 'POST' });
    const aborted = await failure(readJsonBody(stream, limits));
    expect(aborted).toMatchObject({ code: 'validation_failed', status: 400, field: 'body' });
  });

  it('knows the JSON content type', () => {
    expect(isJsonContentType('application/json')).toBe(true);
    expect(isJsonContentType('Application/JSON; charset=UTF-8')).toBe(true);
    expect(isJsonContentType('application/json; charset=latin1')).toBe(false);
    expect(isJsonContentType('application/jsonx')).toBe(false);
    expect(isJsonContentType(undefined)).toBe(false);
  });
});
