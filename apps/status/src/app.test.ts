// The built server against a stub public API: rendered states, no-JS forms, the subscription page that never acts on GET.
// The app is built with its own astro.config.mjs (server output, @astrojs/node standalone) into node_modules (so its bare imports resolve),
// started as a child process, and driven with plain HTTP like a browser without JavaScript.
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { components, ID, PAST_INCIDENT, status } from './test/fixtures';

const root = join(import.meta.dirname, '..');
/** The server's read cache time in this suite (DOZOR_TEST_READ_TTL_MS), so tests can wait past it. */
const TTL_MS = 1_000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let outDir = '';
let api: Server;
let app: ChildProcess | null = null;
let base = '';
/** The second server, started with STATUS_TRUSTED_PROXIES naming this test process (T-408). */
let proxied: ChildProcess | null = null;
let proxiedBase = '';
const posts: { url: string; body: unknown; forwarded: string | undefined }[] = [];
const gets: { url: string; forwarded: string | undefined }[] = [];
let answer: { status: number; body: unknown } = { status: 202, body: { accepted: true } };
/** The "flaky" page answers 503 while this is set (after one good read). */
let flakyDown = false;
/** Like the API's address limit (T-408): while set, more GETs than this from one X-Forwarded-For address answer 429. */
let budgetPerAddress: number | null = null;
const spent = new Map<string, number>();

type Kind = 'operational' | 'outage' | 'maintenance' | 'error' | 'hostile' | 'flaky' | 'nocomp' | 'named';
const PAGES: Record<string, Kind> = {
  'all-good': 'operational',
  acme: 'outage',
  works: 'maintenance',
  broken: 'error',
  hostile: 'hostile',
  flaky: 'flaky',
  nocomp: 'nocomp',
  named: 'named',
  // read only by the rate-limit tests of T-408 (nothing cached or stale for them before)
  'visitor-plain': 'operational',
  'visitor-proxied': 'operational',
};

/** Customer text is data: it must come out escaped. */
const EVIL = '<script>alert(1)</script> & "Co"';
/** The page name of `named` (T-295): markup, quotes, an ampersand and an emoji. */
const HOSTILE_NAME = '\u{1F525}<img src=x onerror=alert(1)> "Acme" & Co';
const HOSTILE_NAME_HTML = '\u{1F525}&lt;img src=x onerror=alert(1)&gt; &quot;Acme&quot; &amp; Co';
/** The same in a double-quoted attribute value, as Astro writes it. */
const HOSTILE_NAME_ATTR = '\u{1F525}<img src=x onerror=alert(1)> &quot;Acme&quot; &amp; Co';
/** The document with every double-quoted attribute value emptied: what is left is markup and text. */
const tagsOnly = (html: string): string => html.replace(/="[^"]*"/g, '=""');

function json(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
}

function stubApi(): Server {
  return createServer((req, res) => {
    void (async () => {
      const match = /^\/public\/v1\/([^/]+)\/(.+)$/.exec(req.url ?? '');
      const kind = match === null ? undefined : PAGES[match[1]!];
      const forwarded = req.headers['x-forwarded-for'] as string | undefined;
      if (req.method === 'POST') {
        posts.push({ url: req.url ?? '', body: await readBody(req), forwarded });
        if (kind === undefined) return json(res, 404, { error: { code: 'not_found', message: 'no such status page' } });
        return json(res, answer.status, answer.body);
      }
      gets.push({ url: req.url ?? '', forwarded });
      if (budgetPerAddress !== null) {
        const used = (spent.get(forwarded ?? '') ?? 0) + 1;
        spent.set(forwarded ?? '', used);
        if (used > budgetPerAddress) return json(res, 429, { error: { code: 'rate_limited', message: 'slow down' } });
      }
      if (match === null || kind === undefined) return json(res, 404, { error: { code: 'not_found', message: 'no such status page' } });
      if (kind === 'error' || (kind === 'flaky' && flakyDown)) return json(res, 503, { error: { code: 'unavailable', message: 'boom' } });
      const now = new Date();
      const what = match[2];
      if (kind === 'hostile') {
        const incident = { ...status('outage', now).incidents[0]!, title: EVIL, updates: [{ state: 'identified', message: EVIL, at: now.toISOString() }] };
        if (what === 'status') return json(res, 200, { state: 'major_outage', incidents: [incident], maintenance: [] });
        if (what === 'components') return json(res, 200, components(now, false).map((c) => ({ ...c, name: EVIL })));
        if (what === 'incidents') return json(res, 200, [{ ...PAST_INCIDENT, title: EVIL }]);
      }
      if (kind === 'nocomp' && what === 'components') return json(res, 500, { error: { code: 'internal', message: 'boom' } });
      const shown = kind === 'outage' || kind === 'maintenance' ? kind : 'operational';
      if (what === 'status') return json(res, 200, kind === 'named' ? { ...status(shown, now), name: HOSTILE_NAME } : status(shown, now));
      if (what === 'components') return json(res, 200, components(now, kind === 'outage'));
      if (what === 'incidents') return json(res, 200, kind === 'outage' ? [PAST_INCIDENT, status('outage', now).incidents[0]] : []);
      if (what === 'feed.rss') {
        res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
        return res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>acme</title></channel></rss>');
      }
      return json(res, 404, { error: { code: 'not_found', message: 'no route' } });
    })();
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitFor(url: string): Promise<void> {
  const until = Date.now() + 30_000;
  for (;;) {
    try {
      await fetch(url);
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

const get = (path: string): Promise<Response> => fetch(`${base}${path}`, { redirect: 'manual' });
const post = (path: string, fields: [string, string][]): Promise<Response> =>
  fetch(`${base}${path}`, {
    method: 'POST',
    redirect: 'manual',
    // what a browser sends with a same-origin form (Astro refuses cross-site form posts)
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base, 'sec-fetch-site': 'same-origin' },
    body: new URLSearchParams(fields).toString(),
  });

beforeAll(async () => {
  api = stubApi();
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;

  const { build } = await import('astro');
  outDir = mkdtempSync(join(root, 'node_modules', '.status-test-'));
  await build({ root, outDir, logLevel: 'error' });

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  app = spawn(process.execPath, [join(outDir, 'server', 'entry.mjs')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), STATUS_API_URL: apiUrl, STATUS_PUBLIC_URL: 'https://status.example.com', DOZOR_TEST_READ_TTL_MS: String(TTL_MS) },
    stdio: 'ignore',
  });
  // The same build behind a "reverse proxy" (T-408): this test process, at 127.0.0.1, is listed in STATUS_TRUSTED_PROXIES.
  const proxiedPort = await freePort();
  proxiedBase = `http://127.0.0.1:${proxiedPort}`;
  proxied = spawn(process.execPath, [join(outDir, 'server', 'entry.mjs')], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(proxiedPort),
      STATUS_API_URL: apiUrl,
      STATUS_TRUSTED_PROXIES: '127.0.0.1, ::1',
      DOZOR_TEST_READ_TTL_MS: String(TTL_MS),
    },
    stdio: 'ignore',
  });
  await waitFor(`${base}/`);
  await waitFor(`${proxiedBase}/`);
}, 240_000);

afterAll(async () => {
  app?.kill();
  proxied?.kill();
  await new Promise<void>((resolve) => (api ? api.close(() => resolve()) : resolve()));
  if (outDir !== '') rmSync(outDir, { recursive: true, force: true });
});

beforeEach(() => {
  posts.length = 0;
  gets.length = 0;
  flakyDown = false;
  budgetPerAddress = null;
  spent.clear();
  answer = { status: 202, body: { accepted: true } };
});

describe('C1 status page', () => {
  it('operational: quiet line, components with 90 bars, empty history, footer, no script', async () => {
    const res = await get('/all-good');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=30');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain('<html lang="ru"');
    expect(html).not.toContain('data-theme="light"');
    expect(html).toContain('data-state="operational"');
    expect(html).toContain('Все системы работают');
    expect(html).not.toContain('sp-banner-incident');
    expect(html.match(/data-kind="/g)).toHaveLength(3 * 90);
    expect(html).toContain('Прошлых инцидентов нет.');
    expect(html).toContain('Работает на Dozor');
    // T-483: the badge carries the small Dozor mark (inline), the head the Dozor favicon and share card served by this app
    expect(html).toMatch(/<a class="sp-powered"[^>]*><svg viewBox="0 0 64 64"[^>]*class="dz-brand dz-mark dz-brand-theme dz-mark-small"[^>]*aria-hidden="true"/);
    expect(html).toContain('<link rel="icon" href="/favicon.ico"');
    expect(html).toMatch(/<meta property="og:image" content="[^"]*\/og-image-1200x630\.png"/);
    expect(html).toContain('href="/all-good/subscribe"');
    expect(html).not.toMatch(/<script/i);
  });

  it('outage: accent banner with the latest update, problem states, past incidents with updates', async () => {
    const html = await (await get('/acme')).text();
    expect(html).toContain('data-state="incident"');
    expect(html).toContain('Частичный сбой: Оплата картой');
    expect(html).toContain('03:14 — Мы нашли причину: недоступна основная база платежей.');
    expect(html).toContain('data-component-state="partial_outage"');
    expect(html).toMatch(/sp-tone-problem[^>]*>Частичный сбой</);
    expect(html).toContain('data-kind="down"');
    expect(html).toContain('99,71%');
    expect(html).toContain('Прошлые инциденты');
    expect(html).toContain('18 нояб · 42 мин · решено');
    expect(html).toContain('<details>');
  });

  it('maintenance: a quiet banner, and upcoming work listed', async () => {
    const html = await (await get('/works')).text();
    expect(html).toContain('data-state="maintenance"');
    expect(html).toContain('Плановые работы: Обновление API-шлюза');
    expect(html).not.toContain('sp-banner-incident');
    expect(html).toContain('Запланированные работы');
    expect(html).toContain('Перенос базы');
  });

  it('English (EN5 tone) and the light theme come from the URL and survive in links', async () => {
    const html = await (await get('/acme?lang=en&theme=light')).text();
    expect(html).toContain('<html lang="en" data-theme="light"');
    expect(html).toContain('Partial outage: Оплата картой');
    expect(html).toContain('Powered by Dozor');
    expect(html).toContain('Past incidents');
    expect(html).toContain('href="/acme/subscribe?lang=en&amp;theme=light"');
    expect(html).toContain('href="/acme?theme=light"'); // to Russian
    expect(html).toContain('href="/acme?lang=en"'); // to dark
  });

  it('unknown page is 404, an API failure is 503 with a retry link, a bad slug never reaches the API', async () => {
    const missing = await get('/nobody-here');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('public, max-age=30');
    expect(await missing.text()).toContain('Такой статус-страницы нет');
    const broken = await get('/broken');
    expect(broken.status).toBe(503);
    expect(broken.headers.get('cache-control')).toBe('no-store');
    expect(await broken.text()).toContain('Статус временно недоступен');
    gets.length = 0;
    expect((await get('/A_B')).status).toBe(404);
    expect((await get('/..%2Fadmin')).status).toBe(404);
    expect((await get('/')).status).toBe(404);
    expect(gets).toEqual([]);
  });

  it('an unknown slug costs one API read: status first, then the cached 404', async () => {
    await sleep(TTL_MS + 100);
    gets.length = 0;
    for (let i = 0; i < 5; i++) expect((await get('/random-slug-1')).status).toBe(404);
    // status first: a made-up name costs one API read in all, components and incidents are never asked
    expect(gets.map((g) => g.url)).toEqual(['/public/v1/random-slug-1/status']);
  });

  it('reads pass the visitor address as X-Forwarded-For', async () => {
    await sleep(TTL_MS + 100);
    gets.length = 0;
    await get('/all-good');
    expect(gets.length).toBeGreaterThan(0);
    for (const g of gets) expect(g.forwarded).toMatch(/127\.0\.0\.1$/);
  });

  it('when the API fails after a good read, the last snapshot is served with "data may be delayed" and a short cache', async () => {
    expect((await get('/flaky')).status).toBe(200);
    flakyDown = true;
    await sleep(TTL_MS + 100);
    const res = await get('/flaky');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=5');
    const html = await res.text();
    expect(html).toContain('data-stale');
    expect(html).toContain('Данные могут запаздывать');
    expect(html).toContain('Все системы работают');
    expect((await get('/all-good')).headers.get('cache-control')).toBe('public, max-age=30');
    expect(await (await get('/all-good')).text()).not.toContain('data-stale');
  });

  it('a partial page (components failed) says so and is cached for 5 s only', async () => {
    const res = await get('/nocomp');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=5');
    expect(await res.text()).toContain('Не удалось загрузить компоненты');
  });

  it('customer text from the API is escaped, never markup', async () => {
    const html = await (await get('/hostile')).text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Co&quot;');
    expect(html).toMatch(/Серьёзный сбой: &lt;script&gt;/);
    expect(html).not.toMatch(/<script/i);
  });

  it('the page name of the status answer (T-295) is in the header, the title, the description and the h1, escaped', async () => {
    const html = await (await get('/named')).text();
    // Outside quoted attribute values there is no markup of the name; inside them `"` and `&` are escaped, so a value cannot end early
    // (Astro leaves `<` as it is there: harmless inside quotes).
    expect(tagsOnly(html)).not.toContain('<img');
    expect(html).not.toMatch(/<script/i);
    expect(html).toMatch(new RegExp(`<span class="sp-name"[^>]*>${escapeRe(HOSTILE_NAME_HTML)}</span>`));
    expect(html).toMatch(/<span class="sp-mark"[^>]*>\u{1F525}<\/span>/u);
    expect(html).toContain(`<title>${HOSTILE_NAME_HTML}: статус сервисов</title>`);
    expect(html).toMatch(new RegExp(`<meta name="description" content="[^"]*${escapeRe(HOSTILE_NAME_ATTR)}\\.">`));
    expect(html).toMatch(new RegExp(`<h1 class="dz-sr-only"[^>]*>${escapeRe(HOSTILE_NAME_HTML)}: статус сервисов</h1>`));
    // the subscribe and subscription pages take the same name (through the read cache)
    const subscribe = await (await get('/named/subscribe')).text();
    expect(subscribe).toContain(`<title>${HOSTILE_NAME_HTML}: подписка на обновления</title>`);
    expect(subscribe).toMatch(new RegExp(`<span class="sp-name"[^>]*>${escapeRe(HOSTILE_NAME_HTML)}</span>`));
    const subscription = await (await get('/named/subscription?confirm=v1.payload.mac')).text();
    expect(subscription).toContain(`<title>${HOSTILE_NAME_HTML}: подписка</title>`);
    for (const page of [subscribe, subscription]) expect(tagsOnly(page)).not.toContain('<img');
    expect(posts).toEqual([]);
  });

  it('a status answer without a name keeps the slug (an API before T-295)', async () => {
    const html = await (await get('/all-good')).text();
    expect(html).toContain('<title>all-good: статус сервисов</title>');
    expect(html).toMatch(/<span class="sp-name"[^>]*>all-good<\/span>/);
  });

  it('sends the security headers', async () => {
    const res = await get('/all-good');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('serves the RSS feed from its own origin', async () => {
    const res = await get('/acme/feed.rss');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/rss+xml');
    expect(await res.text()).toContain('<rss version="2.0">');
  });
});

describe('Q1 subscribe without JavaScript', () => {
  it('GET shows a plain POST form with the email field and every component checked', async () => {
    const html = await (await get('/acme/subscribe')).text();
    expect(html).toMatch(/<form[^>]*method="post"[^>]*action="\/acme\/subscribe"/);
    expect(html).toMatch(/<input[^>]*name="email"[^>]*type="email"/);
    expect(html.match(/name="component"[^>]*checked/g)).toHaveLength(3);
    expect(html).toContain('Узнавать о сбоях первым');
    expect(html).toContain('Отписаться можно по ссылке в любом письме');
    expect(posts).toEqual([]);
  });

  it('a valid POST asks the API for the opt-in mail and redirects (303) to the "check your inbox" page', async () => {
    const res = await post('/acme/subscribe?lang=en', [['email', 'ops@club-arena.ru'], ['component', ID.payments], ['component', ID.api]]);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/acme/subscribe?sent=1&lang=en');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toBe('/public/v1/acme/subscribe');
    expect(posts[0]?.body).toEqual({ type: 'email', value: 'ops@club-arena.ru', component_ids: [ID.payments, ID.api] });
    expect(posts[0]?.forwarded).toBeTruthy();
    const sent = await (await get('/acme/subscribe?sent=1&lang=en')).text();
    expect(sent).toContain('Check your inbox');
  });

  it('an invalid form is shown again with the error and the typed value, without calling the API', async () => {
    const res = await post('/acme/subscribe', [['email', 'ops@'], ['component', ID.api]]);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('value="ops@"');
    expect(html).toContain('Проверьте адрес');
    expect(html.match(/name="component"[^>]*checked/g)).toHaveLength(1);
    expect(posts).toEqual([]);
  });

  it('an API refusal is explained (rate limit)', async () => {
    answer = { status: 429, body: { error: { code: 'rate_limited', message: 'slow down' } } };
    const res = await post('/acme/subscribe', [['email', 'ops@club-arena.ru'], ['component', ID.api]]);
    expect(res.status).toBe(429);
    expect(await res.text()).toContain('Слишком много попыток');
  });

  it('when the component list cannot be read, the posted ids go to the API as they are; none posted is a 503, never []', async () => {
    const form = await get('/nocomp/subscribe');
    expect(form.headers.get('cache-control')).toBe('no-store');
    expect(await form.text()).toContain('Список компонентов сейчас недоступен');
    const res = await post('/nocomp/subscribe', [['email', 'ops@club-arena.ru'], ['component', ID.api], ['component', 'not-a-uuid']]);
    expect(res.status).toBe(303);
    expect(posts.map((p) => p.body)).toEqual([{ type: 'email', value: 'ops@club-arena.ru', component_ids: [ID.api] }]);
    posts.length = 0;
    const none = await post('/nocomp/subscribe', [['email', 'ops@club-arena.ru']]);
    expect(none.status).toBe(503);
    expect(await none.text()).toContain('Список компонентов сейчас недоступен');
    expect(posts).toEqual([]);
  });

  it('a cross-site form POST is refused (403) and never reaches the API', async () => {
    const res = await fetch(`${base}/acme/subscribe`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      body: new URLSearchParams([['email', 'ops@club-arena.ru'], ['component', ID.api]]).toString(),
    });
    expect(res.status).toBe(403);
    expect(posts).toEqual([]);
  });

  it('a POST to ?sent=1 shows the form result, not "check your inbox"', async () => {
    const res = await post('/acme/subscribe?sent=1', [['email', 'ops@']]);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('Проверьте адрес');
    expect(html).not.toContain('Проверьте почту');
  });

  it('the RSS tab is a link, not a form', async () => {
    const html = await (await get('/acme/subscribe?via=rss')).text();
    expect(html).toContain('value="https://status.example.com/acme/feed.rss"');
    expect(html).not.toContain('data-form="subscribe"');
  });
});

describe('mail links: /<slug>/subscription', () => {
  it('GET ?confirm= shows a button and does NOT call the API (mail scanners)', async () => {
    const res = await get('/acme/subscription?confirm=v1.payload.mac');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await res.text();
    expect(html).toMatch(/<form[^>]*method="post"[^>]*action="\/acme\/subscription"/);
    expect(html).toContain('name="token" value="v1.payload.mac"');
    expect(html).toContain('Подтвердить подписку');
    expect(posts).toEqual([]);
  });

  it('GET ?unsubscribe= shows a button and does NOT call the API', async () => {
    const html = await (await get('/acme/subscription?unsubscribe=v1.payload.mac&lang=en')).text();
    expect(html).toContain('Unsubscribe from updates?');
    expect(html).toContain('name="action" value="unsubscribe"');
    expect(posts).toEqual([]);
  });

  it('POST of the button confirms / unsubscribes through the API', async () => {
    answer = { status: 200, body: { confirmed: true } };
    const confirmed = await post('/acme/subscription', [['action', 'confirm'], ['token', 'v1.payload.mac']]);
    expect(confirmed.status).toBe(200);
    expect(await confirmed.text()).toContain('Подписка подтверждена');
    answer = { status: 200, body: { unsubscribed: true } };
    const stopped = await post('/acme/subscription?lang=en', [['action', 'unsubscribe'], ['token', 'v1.payload.mac']]);
    expect(await stopped.text()).toContain('You are unsubscribed');
    expect(posts.map((p) => [p.url, p.body])).toEqual([
      ['/public/v1/acme/subscriptions/confirm', { token: 'v1.payload.mac' }],
      ['/public/v1/acme/subscriptions/unsubscribe', { token: 'v1.payload.mac' }],
    ]);
  });

  it('a POST with the token only in the URL is ignored (the token must come from the button form)', async () => {
    const res = await post('/acme/subscription?confirm=v1.payload.mac', []);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Ссылка неполная');
    expect(posts).toEqual([]);
  });

  it('the mail-link page is not indexed, not cached, not framed and leaks no referrer', async () => {
    const res = await get('/acme/subscription?unsubscribe=v1.payload.mac');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('an expired or broken link is explained; a broken one never reaches the API', async () => {
    answer = { status: 400, body: { error: { code: 'token_expired', message: 'expired' } } };
    const expired = await post('/acme/subscription', [['action', 'confirm'], ['token', 'v1.old.mac']]);
    expect(expired.status).toBe(410);
    expect(await expired.text()).toContain('Срок действия ссылки истёк');
    posts.length = 0;
    const broken = await get('/acme/subscription');
    expect(broken.status).toBe(400);
    expect(await broken.text()).toContain('Ссылка неполная');
    expect(posts).toEqual([]);
  });
});

describe('the visitor address passed on to the API (T-408)', () => {
  const from = (origin: string, path: string, forwarded: string): Promise<Response> =>
    fetch(`${origin}${path}`, { redirect: 'manual', headers: { 'x-forwarded-for': forwarded } });

  it('no trusted proxy configured: a forged X-Forwarded-For is ignored, the socket address is passed on', async () => {
    await sleep(TTL_MS + 100);
    gets.length = 0;
    expect((await from(base, '/all-good', '203.0.113.9')).status).toBe(200);
    expect(gets.length).toBeGreaterThan(0);
    for (const g of gets) expect(g.forwarded).toBe('127.0.0.1');
  });

  it('behind a listed proxy: the right-most address that is not a listed proxy, never what the visitor wrote on the left', async () => {
    await sleep(TTL_MS + 100);
    gets.length = 0;
    expect((await from(proxiedBase, '/all-good', '198.51.100.1, 203.0.113.7')).status).toBe(200);
    expect(gets.length).toBeGreaterThan(0);
    for (const g of gets) expect(g.forwarded).toBe('203.0.113.7');
  });

  it('behind a listed proxy: IPv6 canonical, IPv4-mapped as IPv4, a malformed entry falls back to the proxy', async () => {
    for (const [forwarded, expected] of [
      ['2001:DB8:0:0::7', '2001:db8::7'],
      ['::ffff:203.0.113.8', '203.0.113.8'],
      ['203.0.113.9:4711', '127.0.0.1'],
      [`${'1'.repeat(10_000)}, 203.0.113.10`, '203.0.113.10'],
    ] as const) {
      await sleep(TTL_MS + 100);
      gets.length = 0;
      await from(proxiedBase, '/all-good', forwarded);
      expect(gets.length, forwarded.slice(-40)).toBeGreaterThan(0);
      for (const g of gets) expect(g.forwarded, forwarded.slice(-40)).toBe(expected);
    }
  });

  it('behind a listed proxy: a subscription POST carries the visitor address too', async () => {
    const res = await fetch(`${proxiedBase}/acme/subscribe`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: proxiedBase,
        'sec-fetch-site': 'same-origin',
        'x-forwarded-for': '198.51.100.1, 203.0.113.7',
      },
      body: new URLSearchParams([['email', 'ops@club-arena.ru'], ['component', ID.api]]).toString(),
    });
    expect(res.status).toBe(303);
    expect(posts.map((p) => p.forwarded)).toEqual(['203.0.113.7']);
  });

  it('without the setting one client requesting made-up pages exhausts every visitor\'s API budget (why it is needed)', async () => {
    budgetPerAddress = 5;
    for (let i = 0; i < 8; i++) await from(base, `/made-up-plain-${i}`, '203.0.113.66');
    expect((await from(base, '/visitor-plain', '203.0.113.77')).status).not.toBe(200);
  });

  it('behind a listed proxy one client requesting made-up pages exhausts only its own budget', async () => {
    budgetPerAddress = 5;
    // the attacker also forges the other visitor's address on the left: the proxy appends the real one, which is what counts
    for (let i = 0; i < 8; i++) await from(proxiedBase, `/made-up-proxied-${i}`, '203.0.113.77, 203.0.113.66');
    expect(spent.get('203.0.113.66')).toBe(8);
    expect(spent.has('203.0.113.77')).toBe(false);
    gets.length = 0;
    const res = await from(proxiedBase, '/visitor-proxied', '203.0.113.77');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('data-state="operational"');
    for (const g of gets) expect(g.forwarded).toBe('203.0.113.77');
  });
});

describe('Strict-Transport-Security (T-435)', () => {
  /** HSTS of middleware.ts (which imports astro:middleware, so a test outside the build cannot import it). */
  const HSTS = 'max-age=31536000';
  const hsts = async (origin: string, path: string, proto?: string): Promise<string | null> =>
    (await fetch(`${origin}${path}`, { redirect: 'manual', headers: proto === undefined ? {} : { 'x-forwarded-proto': proto } })).headers.get('strict-transport-security');

  it('behind a listed proxy that says https: one year for exactly this host, on pages, errors and the 404 alike', async () => {
    for (const path of ['/all-good', '/acme/subscribe', '/acme/subscription', '/made-up-hsts']) {
      expect(await hsts(proxiedBase, path, 'https'), path).toBe(HSTS);
    }
    // the right-most entry is the listed proxy's own word; blanks and case do not matter
    expect(await hsts(proxiedBase, '/all-good', 'http, https')).toBe(HSTS);
    expect(await hsts(proxiedBase, '/all-good', ' HTTPS ')).toBe(HSTS);
  });

  it('never over plain HTTP: no proto, http, a last entry of http, an oversized header', async () => {
    for (const proto of [undefined, 'http', 'https, http', 'httpsx', `${'x'.repeat(300)},https`]) {
      expect(await hsts(proxiedBase, '/all-good', proto), String(proto).slice(-20)).toBeNull();
    }
  });

  it('a visitor that is no listed proxy cannot ask for it with its own X-Forwarded-Proto', async () => {
    expect(await hsts(base, '/all-good', 'https')).toBeNull();
    expect(await hsts(base, '/all-good')).toBeNull();
  });
});
