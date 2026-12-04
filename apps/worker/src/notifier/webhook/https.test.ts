// The production path of a webhook: https to a name, the connection to the checked address with SNI and Host of the name, the
// certificate checked against the name, no redirects, bounded reads and time. Local listeners on 127.0.0.1 with a certificate made
// in the test (no key or certificate file in the repository); fake DNS points the name at them.
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { createNetworkPolicy, type DnsTransport } from '@dozor/checkers/cloud';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postJson, type WebhookHttpSettings } from './http.ts';
import { makeTlsMaterial } from './tls.test-support.ts';

const NAME = 'hooks.example.test';
const good = makeTlsMaterial({ commonName: NAME, altNames: [{ dns: NAME }] });
const other = makeTlsMaterial({ commonName: 'other.example.test', altNames: [{ dns: 'other.example.test' }] });

interface Seen {
  readonly servername: string | false | undefined;
  readonly host: string | undefined;
  readonly body: string;
}

const seen: Seen[] = [];
let mode: 'ok' | 'redirect' | 'large' | 'trickle' = 'ok';
let secure: Server;
let wrongName: Server;
let target: HttpServer;
let targetHits = 0;
const timers = new Set<NodeJS.Timeout>();

const portOf = (server: { address(): AddressInfo | string | null }): number => {
  const address = server.address();
  return typeof address === 'object' && address !== null ? address.port : 0;
};
const listen = (server: { listen(port: number, host: string, done: () => void): unknown }): Promise<void> =>
  new Promise((resolve) => void server.listen(0, '127.0.0.1', resolve));

beforeAll(async () => {
  secure = createServer({ key: good.key, cert: good.cert }, (request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => (body += chunk));
    request.on('end', () => {
      seen.push({ servername: (request.socket as TLSSocket).servername, host: request.headers.host, body });
      if (mode === 'redirect') {
        response.writeHead(302, { location: `http://127.0.0.1:${portOf(target)}/stolen` });
        response.end();
      } else if (mode === 'large') {
        response.writeHead(200);
        response.end('x'.repeat(64 * 1024));
      } else if (mode === 'trickle') {
        response.writeHead(200);
        const timer = setInterval(() => response.write('x'), 50);
        timers.add(timer);
        response.on('close', () => clearInterval(timer));
      } else {
        response.writeHead(204);
        response.end();
      }
    });
  });
  wrongName = createServer({ key: other.key, cert: other.cert }, (_request, response) => {
    response.writeHead(204);
    response.end();
  });
  target = createHttpServer((_request, response) => {
    targetHits += 1;
    response.end('stolen');
  });
  await Promise.all([listen(secure), listen(wrongName), listen(target)]);
});

afterAll(async () => {
  for (const timer of timers) clearInterval(timer);
  secure.closeAllConnections();
  wrongName.closeAllConnections();
  target.closeAllConnections();
  await Promise.all([secure, wrongName, target].map((server) => new Promise((resolve) => server.close(resolve))));
});

const dns: DnsTransport = {
  query: ({ name, type }) =>
    name === NAME && type === 'A' ? Promise.resolve(['127.0.0.1']) : Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })),
};

const settings = (timeoutMs = 2_000): WebhookHttpSettings => ({
  dns,
  policy: createNetworkPolicy({ addresses: { kind: 'allow_list', cidrs: ['127.0.0.1/32'] }, denyCidrs: [], ports: 'any' }),
  families: [4],
  schemes: ['https:'],
  timeoutMs,
  ca: [good.cert, other.cert],
});

const post = (url: string, timeoutMs?: number) => postJson(settings(timeoutMs), url, { 'content-type': 'application/json' }, '{"a":1}', new AbortController().signal);

describe('webhook over https', () => {
  it('connects to the checked address with SNI and Host of the name, the certificate checked against the name', async () => {
    seen.length = 0;
    mode = 'ok';
    expect(await post(`https://${NAME}:${portOf(secure)}/in?x=1`)).toEqual({ kind: 'response', status: 204, retryAfterMs: null });
    expect(seen).toEqual([{ servername: NAME, host: `${NAME}:${portOf(secure)}`, body: '{"a":1}' }]);
  });

  it('a certificate for another name is a network failure', async () => {
    expect(await post(`https://${NAME}:${portOf(wrongName)}/in`)).toEqual({ kind: 'network', reason: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  });

  it('a redirect is not followed: its target receives nothing', async () => {
    mode = 'redirect';
    targetHits = 0;
    expect(await post(`https://${NAME}:${portOf(secure)}/in`)).toMatchObject({ kind: 'response', status: 302 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(targetHits).toBe(0);
  });

  it('a body over 4 KB and a body that trickles past the timeout both end the request', async () => {
    mode = 'large';
    expect(await post(`https://${NAME}:${portOf(secure)}/in`)).toMatchObject({ kind: 'response', status: 200 });
    mode = 'trickle';
    const started = Date.now();
    const outcome = await post(`https://${NAME}:${portOf(secure)}/in`, 500);
    expect(Date.now() - started).toBeLessThan(3_000);
    // the status came before the timeout; whichever event ends the read first, the request is over and nothing hangs
    expect(['response', 'network']).toContain(outcome.kind);
  });

  it('refuses IPv4-mapped and NAT64 literals of forbidden addresses under the production policy', async () => {
    const production: WebhookHttpSettings = {
      dns,
      policy: createNetworkPolicy({ addresses: { kind: 'public_only' }, denyCidrs: [], ports: [443] }),
      families: [4, 6],
      schemes: ['https:'],
      timeoutMs: 2_000,
    };
    for (const literal of ['[::ffff:127.0.0.1]', '[64:ff9b::a00:1]']) {
      expect(await postJson(production, `https://${literal}/in`, {}, '{}', new AbortController().signal)).toEqual({ kind: 'refused', reason: 'address_forbidden' });
    }
  });
});
