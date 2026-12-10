import { createSocket, type Socket } from 'node:dgram';
import { afterEach, describe, expect, it } from 'vitest';
import { DNS_TRIES, firstTryMs, nodeDnsTransport } from './dns-transport.ts';
import { publicResolverTransport } from './public-resolvers.ts';

const udp: Socket[] = [];
const asked: number[] = [];

/** A UDP server on 127.0.0.1: `address` answers every A query with it, null never answers. Counts the queries per port. */
function server(address: readonly number[] | null): Promise<number> {
  const socket = createSocket('udp4');
  udp.push(socket);
  socket.on('message', (message, from) => {
    asked.push(socket.address().port);
    if (address === null) return;
    let at = 12;
    for (let length = message[at] ?? 0; length > 0; length = message[at] ?? 0) at += length + 1;
    const questionEnd = at + 5;
    const head = Buffer.alloc(12);
    message.copy(head, 0, 0, 2);
    head.writeUInt16BE(0x8180, 2);
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(1, 6);
    const record = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...address]);
    socket.send(Buffer.concat([head, message.subarray(12, questionEnd), record]), from.port, from.address);
  });
  return new Promise((resolve) => socket.bind(0, '127.0.0.1', () => resolve(socket.address().port)));
}

const live = (): AbortSignal => new AbortController().signal;
const at = (port: number) => ({ address: '127.0.0.1', port });

afterEach(async () => {
  asked.length = 0;
  await Promise.all(udp.splice(0).map((socket) => new Promise<void>((resolve) => socket.close(() => resolve()))));
});

describe('nodeDnsTransport time', () => {
  it('fits the tries of c-ares with their doubling into the time of the query', () => {
    expect(DNS_TRIES).toBe(3);
    expect(firstTryMs(7000)).toBe(1000);
    expect(firstTryMs(2500)).toBe(357);
    expect(firstTryMs(2500) * (1 + 2 + 4)).toBeLessThanOrEqual(2500);
    expect(firstTryMs(100)).toBe(50);
  });

  it('a silent server ends the query at its time-out with ETIMEOUT, not later', async () => {
    const port = await server(null);
    const started = performance.now();
    await expect(nodeDnsTransport.query({ name: 'gateway.example.com', type: 'A', server: at(port), timeoutMs: 400, signal: live() })).rejects.toMatchObject({ code: 'ETIMEOUT' });
    const took = performance.now() - started;
    expect(took).toBeGreaterThanOrEqual(350);
    expect(took).toBeLessThan(1200);
  });

  it('an abort of the caller is ECANCELLED, also when the signal was aborted before', async () => {
    const port = await server(null);
    const controller = new AbortController();
    const query = nodeDnsTransport.query({ name: 'gateway.example.com', type: 'A', server: at(port), timeoutMs: 5000, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(query).rejects.toMatchObject({ code: 'ECANCELLED' });
    await expect(nodeDnsTransport.query({ name: 'gateway.example.com', type: 'A', server: at(port), timeoutMs: 5000, signal: controller.signal })).rejects.toMatchObject({ code: 'ECANCELLED' });
  });

  it.each([Number.NaN, 0, 0.5, -1])('asks nobody with a time-out of %s', async (timeoutMs) => {
    const port = await server([84, 201, 1, 1]);
    await expect(nodeDnsTransport.query({ name: 'gateway.example.com', type: 'A', server: at(port), timeoutMs, signal: live() })).rejects.toMatchObject({ code: 'ETIMEOUT' });
    expect(asked).toEqual([]);
  });
});

describe('public resolvers over the real transport', () => {
  it('a silent first resolver leaves time for the second one', async () => {
    const silent = await server(null);
    const answering = await server([84, 201, 147, 22]);
    const dns = publicResolverTransport([at(silent), at(answering)]);
    const started = performance.now();
    await expect(dns.query({ name: 'gateway.example.com', type: 'A', server: null, timeoutMs: 1000, signal: live() })).resolves.toEqual(['84.201.147.22']);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(asked[0]).toBe(silent);
    expect(asked.at(-1)).toBe(answering);
  });

  it('the last of the list gets what the silent ones left', async () => {
    const first = await server(null);
    const second = await server(null);
    const third = await server([84, 201, 147, 23]);
    const dns = publicResolverTransport([at(first), at(second), at(third)]);
    await expect(dns.query({ name: 'gateway.example.com', type: 'A', server: null, timeoutMs: 1500, signal: live() })).resolves.toEqual(['84.201.147.23']);
    expect(new Set(asked)).toEqual(new Set([first, second, third]));
  });
});
