// Custom domains (T-294): the Host of a request picks the page. Unit tests of the routing helpers, then the built server against a
// stub API driven with explicit Host headers (fetch cannot set Host, so node:http is used).
import { spawn, type ChildProcess } from 'node:child_process';
import { request as httpRequest, createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { customHostPath, hostName, markCustomHost, markRewritten, ownHosts, pagePath, pageUrl, routeOfHost, wasRewritten } from './lib/api';
import { components, status } from './test/fixtures';

describe('custom domain routing helpers', () => {
  it('own hosts: STATUS_OWN_HOSTS, else the host of STATUS_PUBLIC_URL, else off', () => {
    expect(ownHosts({})).toBeNull();
    expect([...(ownHosts({ STATUS_OWN_HOSTS: 'Status.Dozor.dev, status.dozor.dev.:443 ,' }) ?? [])]).toEqual(['status.dozor.dev']);
    expect([...(ownHosts({ STATUS_PUBLIC_URL: 'https://status.dozor.dev:8443/x' }) ?? [])]).toEqual(['status.dozor.dev']);
    expect([...(ownHosts({ STATUS_OWN_HOSTS: 'a.dozor.dev', STATUS_PUBLIC_URL: 'https://b.dozor.dev' }) ?? [])]).toEqual(['a.dozor.dev']);
  });

  it('host names: lower case, no port, no final dot; anything else is null', () => {
    expect(hostName('Status.Acme.com.:443')).toBe('status.acme.com');
    expect(hostName('status.acme.com')).toBe('status.acme.com');
    for (const bad of [null, '', '[::1]:80', 'a:b:c', 'acme.com:', 'acme.com/x', 'user@acme.com', 'acme_x.com', 'x'.repeat(300)]) {
      expect(hostName(bad), String(bad)).toBeNull();
    }
  });

  it('route of a host: own, addresses and localhost keep the slug routes; a domain is looked up; anything else is 404', () => {
    const own = new Set(['status.dozor.dev']);
    expect(routeOfHost('status.acme.com', null)).toEqual({ kind: 'own' });
    expect(routeOfHost(null, own)).toEqual({ kind: 'own' });
    expect(routeOfHost('STATUS.dozor.dev:443', own)).toEqual({ kind: 'own' });
    expect(routeOfHost('127.0.0.1:4321', own)).toEqual({ kind: 'own' });
    expect(routeOfHost('[::1]:4321', own)).toEqual({ kind: 'own' });
    expect(routeOfHost('localhost:4321', own)).toEqual({ kind: 'own' });
    expect(routeOfHost('Status.Acme.com.', own)).toEqual({ kind: 'custom', host: 'status.acme.com' });
    for (const bad of ['acme', 'bad_host.com', '-x.acme.com', 'acme.123', 'a..b.com', '<script>.com', 'acme.com:x']) {
      expect(routeOfHost(bad, own), bad).toEqual({ kind: 'unknown' });
    }
  });

  it('paths on a custom host: the four slug-less routes, the page own slug routes, nothing else', () => {
    expect(customHostPath('/', 'acme')).toBe('/acme');
    expect(customHostPath('/subscribe', 'acme')).toBe('/acme/subscribe');
    expect(customHostPath('/subscribe/', 'acme')).toBe('/acme/subscribe');
    expect(customHostPath('/subscription', 'acme')).toBe('/acme/subscription');
    expect(customHostPath('/feed.rss', 'acme')).toBe('/acme/feed.rss');
    expect(customHostPath('/acme', 'acme')).toBe('/acme');
    expect(customHostPath('/acme/subscribe', 'acme')).toBe('/acme/subscribe');
    expect(customHostPath('/subscribe', 'subscribe')).toBe('/subscribe/subscribe');
    for (const bad of ['/other', '/other/subscribe', '/acme/other', '/acme/acme', '/404', '//subscribe', '/acme//']) {
      expect(customHostPath(bad, 'acme'), bad).toBeNull();
    }
  });

  it('links: host-relative without the slug on the page own custom host only', () => {
    const plain = {};
    expect(pagePath(plain, 'acme')).toBe('/acme');
    expect(pagePath(plain, 'acme', '/subscribe')).toBe('/acme/subscribe');
    const custom = {};
    markCustomHost(custom, 'acme', 'status.acme.com');
    expect(pagePath(custom, 'acme')).toBe('/');
    expect(pagePath(custom, 'acme', '/feed.rss')).toBe('/feed.rss');
    expect(pagePath(custom, 'other', '/subscribe')).toBe('/other/subscribe');
  });

  it('absolute addresses: the verified host over https on a custom host, else this app origin (or relative)', () => {
    expect(pageUrl({}, 'acme', '/feed.rss', 'https://status.dozor.dev')).toBe('https://status.dozor.dev/acme/feed.rss');
    expect(pageUrl({}, 'acme', '/feed.rss', null)).toBe('/acme/feed.rss');
    const custom = {};
    markCustomHost(custom, 'acme', 'status.acme.com');
    expect(pageUrl(custom, 'acme', '/feed.rss', 'https://status.dozor.dev')).toBe('https://status.acme.com/feed.rss');
    expect(pageUrl(custom, 'other', '/feed.rss', 'https://status.dozor.dev')).toBe('https://status.dozor.dev/other/feed.rss');
  });

  it('a rewritten request is marked once routed', () => {
    const locals = {};
    expect(wasRewritten(locals)).toBe(false);
    markRewritten(locals);
    expect(wasRewritten(locals)).toBe(false);
    markCustomHost(locals, 'subscribe', 'status.acme.com');
    expect(wasRewritten(locals)).toBe(false);
    markRewritten(locals);
    expect(wasRewritten(locals)).toBe(true);
  });
});

const root = join(import.meta.dirname, '..');
const OWN = 'status.dozor.test';
/** Every name under this domain is a verified domain of page `acme` (each test takes names of its own: the server caches them). */
const ACME_DOMAIN = 'acme-corp.com';
/** Names whose page is named like a route on a custom host. */
const ROUTE_NAMED: Readonly<Record<string, string>> = { 'subscribe.pages-corp.com': 'subscribe', 'subscription.pages-corp.com': 'subscription' };
const PAGES = new Set(['acme', 'all-good', 'subscribe', 'subscription']);
/** The server's read cache time in this suite (DOZOR_TEST_READ_TTL_MS), so a test can wait past it. */
const TTL_MS = 2_000;
let names = 0;
/** A name of page `acme` that no other test has used (the server's caches are per name). */
const acmeHost = (): string => `n${String((names += 1))}-${String(Date.now())}.${ACME_DOMAIN}`;
/** A name nobody verified, unused so far. */
const unknownHost = (): string => `nobody-${String((names += 1))}-${String(Date.now())}.example.org`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let outDir = '';
let api: Server;
let app: ChildProcess | null = null;
let port = 0;
const lookups: string[] = [];
const posts: string[] = [];
let lookupDown = false;

function json(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function stubApi(): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';
    const domain = /^\/public\/v1\/domains\/([^/?]+)$/.exec(url);
    if (domain !== null) {
      const host = decodeURIComponent(domain[1]!);
      lookups.push(host);
      if (lookupDown) return json(res, 503, { error: { code: 'unavailable', message: 'down' } });
      if (host.endsWith(`.${ACME_DOMAIN}`)) return json(res, 200, { page: 'acme' });
      const named = ROUTE_NAMED[host];
      if (named !== undefined) return json(res, 200, { page: named });
      return json(res, 404, { error: { code: 'not_found', message: 'no such status page' } });
    }
    const match = /^\/public\/v1\/([^/]+)\/(.+)$/.exec(url);
    if (match === null || !PAGES.has(match[1]!)) return json(res, 404, { error: { code: 'not_found', message: 'no such status page' } });
    if (req.method === 'POST') {
      posts.push(url);
      req.resume();
      return json(res, 202, { accepted: true });
    }
    const now = new Date();
    if (match[2] === 'status') return json(res, 200, status('operational', now));
    if (match[2] === 'components') return json(res, 200, components(now, false));
    if (match[2] === 'incidents') return json(res, 200, []);
    if (match[2] === 'feed.rss') {
      res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
      return res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>acme</title></channel></rss>');
    }
    return json(res, 404, { error: { code: 'not_found', message: 'no route' } });
  });
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
}

function call(host: string, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: { host, ...options.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: free } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return free;
}

async function waitFor(): Promise<void> {
  const until = Date.now() + 30_000;
  for (;;) {
    try {
      await call(`127.0.0.1:${port}`, '/');
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

describe('the built server on custom hosts', () => {
  beforeAll(async () => {
    api = stubApi();
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const { build } = await import('astro');
    outDir = mkdtempSync(join(root, 'node_modules', '.status-test-'));
    await build({ root, outDir, logLevel: 'error' });
    port = await freePort();
    app = spawn(process.execPath, [join(outDir, 'server', 'entry.mjs')], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), STATUS_API_URL: apiUrl, STATUS_OWN_HOSTS: OWN, STATUS_PUBLIC_URL: `https://${OWN}`, DOZOR_TEST_READ_TTL_MS: String(TTL_MS) },
      stdio: 'ignore',
    });
    await waitFor();
  }, 240_000);

  afterAll(async () => {
    app?.kill();
    await new Promise<void>((resolve) => (api ? api.close(() => resolve()) : resolve()));
    if (outDir !== '') rmSync(outDir, { recursive: true, force: true });
  });

  // Each test uses host names of its own (acmeHost, unknownHost), so it passes alone and in any order.
  beforeEach(() => {
    lookups.length = 0;
    posts.length = 0;
    lookupDown = false;
  });

  it('the own host behaves as before: /<slug> is the page, / is 404, no domain look-up', async () => {
    const page = await call(OWN, '/acme');
    expect(page.status).toBe(200);
    expect(page.text).toContain('href="/acme/subscribe"');
    expect(page.text).toContain('href="/acme/feed.rss"');
    expect(page.text).toContain('href="/acme?lang=en"');
    const rss = await call(OWN, '/acme/subscribe?via=rss');
    expect(rss.text).toContain(`value="https://${OWN}/acme/feed.rss"`);
    expect((await call(OWN, '/')).status).toBe(404);
    expect((await call(`127.0.0.1:${port}`, '/all-good')).status).toBe(200);
    expect(lookups).toEqual([]);
  });

  it('a verified custom host shows its page at /, /subscribe, /subscription and /feed.rss', async () => {
    const CUSTOM = acmeHost();
    const page = await call(CUSTOM, '/');
    expect(page.status, page.text).toBe(200);
    expect(page.headers['cache-control']).toBe('public, max-age=30');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    const subscribe = await call(CUSTOM, '/subscribe?lang=en');
    expect(subscribe.status).toBe(200);
    expect(subscribe.text).toContain('lang="en"');
    expect(subscribe.text).toContain('data-form="subscribe"');
    expect((await call(CUSTOM, '/subscription?confirm=abc')).status).toBe(200);
    const feed = await call(CUSTOM, '/feed.rss');
    expect(feed.status).toBe(200);
    expect(feed.headers['content-type']).toContain('application/rss+xml');
    // the page's own slug routes keep working there (links that still carry the slug)
    expect((await call(CUSTOM, '/acme')).status).toBe(200);
    expect(lookups[0]).toBe(CUSTOM);
  });

  it('one look-up per cache time, not one per request', async () => {
    const CUSTOM = acmeHost();
    expect((await call(CUSTOM, '/feed.rss')).status).toBe(200);
    expect((await call(CUSTOM, '/feed.rss')).status).toBe(200);
    expect(lookups).toEqual([CUSTOM]);
  });

  it('a page named like a route (subscribe, subscription) shows the page at / and the form at its route', async () => {
    for (const [host, route, form] of [
      ['subscribe.pages-corp.com', '/subscribe', 'data-form="subscribe"'],
      ['subscription.pages-corp.com', '/subscription?confirm=abc', 'data-form="subscription"'],
    ] as const) {
      const page = await call(host, '/');
      expect(page.status, host).toBe(200);
      expect(page.text, host).not.toContain('<form');
      expect(page.text, host).toContain('href="/subscribe"');
      const routed = await call(host, route);
      expect(routed.status, `${host}${route}`).toBe(200);
      expect(routed.text, `${host}${route}`).toContain(form);
    }
  });

  it('a page on its custom host links without the slug: header, subscribe, RSS, language and theme, back links', async () => {
    const CUSTOM = acmeHost();
    const hrefs = (html: string): string[] => [...html.matchAll(/(?:href|action)="([^"]*)"/g)].map((m) => m[1]!).filter((h) => h.startsWith('/'));
    const page = await call(CUSTOM, '/?lang=en');
    expect(page.status).toBe(200);
    const pageLinks = hrefs(page.text);
    expect(pageLinks).toEqual(expect.arrayContaining(['/?lang=en', '/subscribe?lang=en', '/feed.rss', '/?lang=en&amp;theme=light', '/']));
    const subscribe = await call(CUSTOM, '/subscribe?via=rss');
    expect(subscribe.status).toBe(200);
    const subscribeLinks = hrefs(subscribe.text);
    expect(subscribeLinks).toEqual(expect.arrayContaining(['/', '/subscribe', '/feed.rss']));
    // the feed address is on the verified domain (https, Q-67), not on this app's own host where /feed.rss is no page
    expect(subscribe.text).toContain(`value="https://${CUSTOM}/feed.rss"`);
    const subscription = await call(CUSTOM, '/subscription?confirm=abc');
    const subscriptionLinks = hrefs(subscription.text);
    expect(subscriptionLinks).toEqual(expect.arrayContaining(['/subscription']));
    for (const link of [...pageLinks, ...subscribeLinks, ...subscriptionLinks]) {
      if (link.startsWith('/_astro/')) continue;
      expect(link, link).not.toMatch(/^\/acme(?:[/?]|$)/);
    }
  });

  it('the Host as browsers send it: upper case, a port, a final dot (the answer of the normalised name)', async () => {
    const CUSTOM = acmeHost();
    expect((await call(`${CUSTOM.toUpperCase()}.:443`, '/')).status).toBe(200);
    expect((await call(`${CUSTOM}:8443`, '/')).status).toBe(200);
    expect(lookups).toEqual([CUSTOM]);
  });

  it('on a custom host, other pages and other paths are 404', async () => {
    const CUSTOM = acmeHost();
    for (const path of ['/all-good', '/all-good/subscribe', '/acme/other', '/admin', '/404']) {
      const answer = await call(CUSTOM, path);
      expect(answer.status, path).toBe(404);
    }
  });

  it('a form POST on the custom host reaches the page', async () => {
    const CUSTOM = acmeHost();
    const answer = await call(CUSTOM, '/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: `https://${CUSTOM}`, 'sec-fetch-site': 'same-origin' },
      body: new URLSearchParams([['email', 'ops@club-arena.ru'], ['component', components(new Date(), false)[0]!.id]]).toString(),
    });
    expect(answer.status, answer.text).toBe(303);
    expect(answer.headers['location']).toBe('/subscribe?sent=1');
    expect(posts).toEqual(['/public/v1/acme/subscribe']);
  });

  it('unknown and unverified hosts are 404; a malformed Host never reaches the API', async () => {
    const nobody = unknownHost();
    const unknown = await call(nobody, '/');
    expect(unknown.status).toBe(404);
    expect(unknown.headers['cache-control']).toBe('public, max-age=30');
    expect((await call(nobody, '/subscribe')).status).toBe(404);
    expect(lookups).toEqual([nobody]);
    expect((await call('bad_host.example.org', '/')).status).toBe(404);
    expect((await call('acme', '/acme')).status).toBe(404);
    expect(lookups).toEqual([nobody]);
  });

  it('X-Forwarded-Host is not read: the own host with a forged header stays the own host', async () => {
    expect((await call(OWN, '/', { headers: { 'x-forwarded-host': acmeHost() } })).status).toBe(404);
    expect((await call(OWN, '/acme', { headers: { 'x-forwarded-host': 'nobody.example.org' } })).status).toBe(200);
    expect(lookups).toEqual([]);
  });

  it('the API cannot say which page a new host shows: 503, not cached', async () => {
    lookupDown = true;
    const answer = await call(acmeHost(), '/');
    expect(answer.status).toBe(503);
    expect(answer.headers['cache-control']).toBe('no-store');
  });

  it('no stale host answers: once the cache time is over, a failing API is 503, never the last page (a domain can change hands)', async () => {
    const CUSTOM = acmeHost();
    expect((await call(CUSTOM, '/')).status).toBe(200);
    lookupDown = true;
    await sleep(TTL_MS + 200);
    const answer = await call(CUSTOM, '/');
    expect(answer.status).toBe(503);
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(lookups).toEqual([CUSTOM, CUSTOM]);
  });
});
