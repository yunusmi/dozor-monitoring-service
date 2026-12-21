import { type Socket, connect } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { headerMap, exchange } from './wire.ts';
import { listenRaw, stopServers } from './testing/fakes.ts';

const REQUEST = { method: 'GET', path: '/', headers: [['Host', 'a']] as const, maxBytes: 1000 };

async function connected(answer: (socket: Socket) => void): Promise<Socket> {
  const port = await listenRaw((socket) => void socket.once('data', () => answer(socket)));
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  await new Promise((resolve) => socket.once('connect', resolve));
  return socket;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await stopServers();
});

// A name the server chooses must never reach an object: in Node 22.12 `headersDistinct` throws on these inside the event.
const NAMES = ['constructor', '__proto__', 'hasOwnProperty', 'toString', 'prototype', 'valueOf', '__defineGetter__'];

describe('response headers', () => {
  it.each(NAMES)('a header named %s is an ordinary header', async (name) => {
    const socket = await connected((s) => s.end(`HTTP/1.1 200 OK\r\n${name}: x\r\nLocation: /a\r\nContent-Encoding: gzip\r\nContent-Length: 2\r\n\r\nok`));
    const response = await exchange(socket, REQUEST, () => undefined);
    expect(response).toMatchObject({ status: 200, location: ['/a'], contentEncoding: 'gzip' });
    expect(await response.body).toEqual({ bytes: Buffer.from('ok'), truncated: false });
  });

  it.each(NAMES)('%s in an informational answer and in trailers', async (name) => {
    const socket = await connected((s) =>
      s.end(`HTTP/1.1 103 Early Hints\r\n${name}: x\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: ${name}\r\n\r\n2\r\nok\r\n0\r\n${name}: y\r\n\r\n`),
    );
    const response = await exchange(socket, REQUEST, () => undefined);
    expect(await response.body).toEqual({ bytes: Buffer.from('ok'), truncated: false });
  });

  it('keeps every value of a repeated header in its order, whatever the case of the name', () => {
    const map = headerMap(['Location', '/a', 'X', '1', 'location', '/b', '__proto__', 'p', 'odd']);
    expect(map.get('location')).toEqual(['/a', '/b']);
    expect(map.get('__proto__')).toEqual(['p']);
    expect(map.get('odd')).toBeUndefined();
  });

  it('an exception in a handler fails the exchange and closes the connection', async () => {
    const socket = await connected((s) => s.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
    const exploding = (): void => {
      throw new Error('bug in a caller');
    };
    await expect(exchange(socket, REQUEST, exploding)).rejects.toThrow('bug in a caller');
    expect(socket.destroyed).toBe(true);
  });
});

describe('a body in many small chunks', () => {
  // `size` one-byte chunks, chunked encoding: up to Node 22 every chunk is a 'data' event of its own, from Node 26 on the
  // chunks of one socket read are one event
  const oneByteChunks = (size: number): string => `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${'1\r\nx\r\n'.repeat(size)}0\r\n\r\n`;

  it.each([8192, 65_536])('limit %i: each chunk is copied once, nothing is joined again after the limit', async (limit) => {
    const concat = vi.spyOn(Buffer, 'concat');
    const socket = await connected((s) => s.end(oneByteChunks(limit * 3)));
    const response = await exchange(socket, { ...REQUEST, maxBytes: limit }, () => undefined);
    const body = await response.body;
    expect(body).toMatchObject({ truncated: true });
    expect(body.bytes).toEqual(Buffer.alloc(limit, 'x'));
    // the old collector joined all pieces on every chunk behind the limit: thousands of calls, each over all pieces
    expect(concat.mock.calls.filter(([list]) => list.length > 16)).toEqual([]);
    expect(socket.destroyed).toBe(true);
  });

  it('a complete body of many chunks is one buffer, not a list of pieces', async () => {
    const concat = vi.spyOn(Buffer, 'concat');
    const socket = await connected((s) => s.end(oneByteChunks(5000)));
    const response = await exchange(socket, { ...REQUEST, maxBytes: 10_000 }, () => undefined);
    expect(await response.body).toEqual({ bytes: Buffer.alloc(5000, 'x'), truncated: false });
    expect(concat.mock.calls.filter(([list]) => list.length > 16)).toEqual([]);
  });

  it('exactly at the limit the body is complete, one byte more is cut', async () => {
    const at = await connected((s) => s.end(oneByteChunks(100)));
    expect(await (await exchange(at, { ...REQUEST, maxBytes: 100 }, () => undefined)).body).toMatchObject({ truncated: false });
    const over = await connected((s) => s.end(oneByteChunks(101)));
    const cut = await (await exchange(over, { ...REQUEST, maxBytes: 100 }, () => undefined)).body;
    expect(cut).toMatchObject({ truncated: true });
    expect(cut.bytes.length).toBe(100);
  });

  it('chunk extensions are read as the protocol says', async () => {
    const socket = await connected((s) => s.end(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${'1;name="value";other\r\nx\r\n'.repeat(50)}0\r\n\r\n`));
    expect(await (await exchange(socket, REQUEST, () => undefined)).body).toEqual({ bytes: Buffer.alloc(50, 'x'), truncated: false });
  });
});

describe('a connection that is closed already', () => {
  it('fails at once instead of waiting for the deadline', async () => {
    const socket = await connected(() => undefined);
    socket.destroy();
    await expect(exchange(socket, REQUEST, () => undefined)).rejects.toMatchObject({ code: 'ECONNRESET' });
  });
});
