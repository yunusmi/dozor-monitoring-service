// The HTTP/2 transport against a local cleartext HTTP/2 server (no request leaves the machine).
import { createServer, type Http2Server, type IncomingHttpHeaders } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Http2Transport } from './http2.ts';

let server: Http2Server | null = null;

afterEach(async () => {
  await new Promise<void>((resolve) => (server === null ? resolve() : server.close(() => resolve())));
  server = null;
});

async function listen(handle: (headers: IncomingHttpHeaders, body: string, respond: (status: number, headers: Record<string, string>, body: string) => void) => void): Promise<string> {
  server = createServer();
  server.on('stream', (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () =>
      handle(headers, Buffer.concat(chunks).toString('utf8'), (status, extra, body) => {
        stream.respond({ ':status': status, ...extra });
        stream.end(body);
      }),
    );
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe('Http2Transport', () => {
  it('posts the body with the headers and reads status, headers and body; one session serves several requests', async () => {
    const seen: { path: unknown; topic: unknown; body: string }[] = [];
    const origin = await listen((headers, body, respond) => {
      seen.push({ path: headers[':path'], topic: headers['apns-topic'], body });
      respond(seen.length === 1 ? 200 : 410, { 'apns-id': 'x', 'retry-after': '5' }, seen.length === 1 ? '' : '{"reason":"Unregistered"}');
    });
    const transport = new Http2Transport(origin);
    const first = await transport.post('/3/device/abc', { 'apns-topic': 'dev.dozor.app' }, '{"aps":{}}', new AbortController().signal);
    expect(first).toEqual({ status: 200, headers: expect.objectContaining({ 'apns-id': 'x' }) as unknown, body: '' });
    const second = await transport.post('/3/device/def', { 'apns-topic': 'dev.dozor.app' }, '{}', new AbortController().signal);
    expect(second.status).toBe(410);
    expect(second.headers['retry-after']).toBe('5');
    expect(second.body).toBe('{"reason":"Unregistered"}');
    expect(seen).toEqual([
      { path: '/3/device/abc', topic: 'dev.dozor.app', body: '{"aps":{}}' },
      { path: '/3/device/def', topic: 'dev.dozor.app', body: '{}' },
    ]);
    await transport.close();
    await expect(transport.post('/x', {}, '', new AbortController().signal)).rejects.toThrow('transport closed');
  });

  it('an abort ends the request with an error', async () => {
    const origin = await listen(() => undefined);
    const transport = new Http2Transport(origin);
    const controller = new AbortController();
    const pending = transport.post('/3/device/abc', {}, '{}', controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toThrow('aborted');
    await transport.close();
  });

  it('a session that never answers (half-open TCP) is dropped at the time limit: the next post opens a new session', async () => {
    let sessions = 0;
    let answering = false;
    server = createServer();
    server.on('session', () => (sessions += 1));
    server.on('stream', (stream) => {
      stream.on('data', () => undefined);
      // the first session swallows the request and never answers, as a peer behind a dropped NAT flow
      if (answering) stream.on('end', () => {
        stream.respond({ ':status': 200 });
        stream.end();
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const transport = new Http2Transport(origin, { timeoutMs: 200 });
    await expect(transport.post('/3/device/abc', {}, '{}', new AbortController().signal)).rejects.toThrow('timed out');
    answering = true;
    const next = await transport.post('/3/device/abc', {}, '{}', new AbortController().signal);
    expect(next.status).toBe(200);
    expect(sessions).toBe(2);
    await transport.close();
  });

  it('a caller giving up ends only its request: the session is kept', async () => {
    let sessions = 0;
    const origin = await listen((headers, _body, respond) => {
      if (headers[':path'] === '/fast') respond(200, {}, '');
    });
    server?.on('session', () => (sessions += 1));
    const transport = new Http2Transport(origin, { timeoutMs: 5_000 });
    const controller = new AbortController();
    const slow = transport.post('/slow', {}, '{}', controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(slow).rejects.toThrow('aborted');
    expect((await transport.post('/fast', {}, '{}', new AbortController().signal)).status).toBe(200);
    expect(sessions).toBe(1);
    await transport.close();
  });

  it('an idle session is closed and the next post opens a new one', async () => {
    let sessions = 0;
    const origin = await listen((_headers, _body, respond) => respond(200, {}, ''));
    server?.on('session', () => (sessions += 1));
    const transport = new Http2Transport(origin, { idleMs: 100 });
    await transport.post('/a', {}, '{}', new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await transport.post('/b', {}, '{}', new AbortController().signal);
    expect(sessions).toBe(2);
    await transport.close();
  });

  it('a refused connection is an error, not a hang', async () => {
    const origin = await listen(() => undefined);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
    const transport = new Http2Transport(origin);
    await expect(transport.post('/x', {}, '', AbortSignal.timeout(5_000))).rejects.toBeInstanceOf(Error);
    await transport.close();
  });
});
