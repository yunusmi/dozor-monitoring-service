// The error pages of the status page (T-540; ERRORS.md, mockup ER5): the two 404s and the 410 of an expired subscription link, on the
// built server against a stub API, with explicit Host headers (fetch cannot set Host, so node:http is used).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ERROR_PAGE_TEXTS } from '../../../../packages/ui/src/error-page/texts';
import { components, status } from '../test/fixtures';
import { ERROR_SCREEN_PARTS } from './error-screen.generated';

const root = join(import.meta.dirname, '..', '..');
const OWN = 'status.dozor.test';
const CUSTOM = 'status.acme-corp.com';
const NOBODY = 'status.nobody-corp.com';
let outDir = '';
let api: Server;
let app: ChildProcess | null = null;
let port = 0;
let confirmAnswer: { status: number; body: unknown } = { status: 200, body: { confirmed: true } };

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
}

function json(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function stubApi(): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';
    if (url === `/public/v1/domains/${CUSTOM}`) return json(res, 200, { page: 'acme' });
    if (url.startsWith('/public/v1/domains/')) return json(res, 404, { error: { code: 'not_found', message: 'no such status page' } });
    const match = /^\/public\/v1\/([^/]+)\/(.+)$/.exec(url);
    if (match?.[1] !== 'acme') return json(res, 404, { error: { code: 'not_found', message: 'no such status page' } });
    if (req.method === 'POST') {
      req.resume();
      return json(res, confirmAnswer.status, confirmAnswer.body);
    }
    const now = new Date();
    if (match[2] === 'status') return json(res, 200, status('operational', now));
    if (match[2] === 'components') return json(res, 200, components(now, false));
    if (match[2] === 'incidents') return json(res, 200, []);
    return json(res, 404, { error: { code: 'not_found', message: 'no route' } });
  });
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
      await call(OWN, '/');
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

const ru = ERROR_PAGE_TEXTS.ru;
const en = ERROR_PAGE_TEXTS.en;
/** Astro escapes the apostrophe of the English texts. */
const escaped = (text: string): string => text.replace(/'/g, '&#39;');

/** What every error page of the status page has: the kit's markup, the footer, no script, not indexed. */
function expectErrorPage(reply: Reply, kind: keyof typeof ERROR_SCREEN_PARTS, code: number, locale: 'ru' | 'en'): void {
  const texts = ERROR_PAGE_TEXTS[locale];
  expect(reply.status).toBe(code);
  expect(reply.text).toContain(`<html lang="${locale}"`);
  expect(reply.text).toContain('<meta name="robots" content="noindex, nofollow">');
  for (const part of ERROR_SCREEN_PARTS[kind]) expect(reply.text).toContain(part);
  expect(reply.text).toContain(texts.errorCode.replace('{code}', String(code)));
  expect(reply.text).toContain(`href="https://dozor.run">`);
  expect(reply.text).toContain(texts.poweredBy);
  expect(reply.text).not.toMatch(/<script/i);
  // ER5: no logo on top
  expect(reply.text).toContain('<div class="dze-top"><span class="dze-logo"></span></div>');
}

describe('error pages of the status page', () => {
  beforeAll(async () => {
    api = stubApi();
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const { build } = await import('astro');
    outDir = mkdtempSync(join(root, 'node_modules', '.status-test-'));
    await build({ root, outDir, logLevel: 'error' });
    port = await freePort();
    app = spawn(process.execPath, [join(outDir, 'server', 'entry.mjs')], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), STATUS_API_URL: apiUrl, STATUS_OWN_HOSTS: OWN, STATUS_PUBLIC_URL: `https://${OWN}` },
      stdio: 'ignore',
    });
    await waitFor();
  }, 240_000);

  afterAll(async () => {
    app?.kill();
    await new Promise<void>((resolve) => (api ? api.close(() => resolve()) : resolve()));
    if (outDir !== '') rmSync(outDir, { recursive: true, force: true });
  });

  it('a status address that is nobody’s: "Такой статус-страницы нет" with "Что такое Dozor", in both languages', async () => {
    for (const [host, path] of [[OWN, '/nobody-here'], [OWN, '/acme/other'], [NOBODY, '/'], [NOBODY, '/subscribe']] as const) {
      const reply = await call(host, path);
      expectErrorPage(reply, 'notFound', 404, 'ru');
      expect(reply.headers['cache-control']).toBe('public, max-age=30');
      expect(reply.text).toContain(`<h1 tabindex="-1" class="dze-title">${ru.notFoundStatusTitle}</h1><p>${ru.notFoundStatusText}</p>`);
      expect(reply.text).toContain(`<a class="dz-btn dz-btn-primary" href="https://dozor.run">${ru.actionWhatIsDozor}</a>`);
      expect(reply.text).toContain(`<title>${ru.tabNotFound} · Dozor</title>`);
    }
    const english = await call(OWN, '/nobody-here?lang=en&theme=light');
    expectErrorPage(english, 'notFound', 404, 'en');
    expect(english.text).toContain('data-theme="light"');
    expect(english.text).toContain(escaped(en.notFoundStatusTitle));
    expect(english.text).toContain(`href="https://dozor.run/en/">${en.actionWhatIsDozor}</a>`);
  });

  it('an unknown path on a customer domain: the plain 404 with "К статусу сервисов" to / of that domain', async () => {
    const reply = await call(CUSTOM, '/admin');
    expectErrorPage(reply, 'notFound', 404, 'ru');
    expect(reply.text).toContain(`<h1 tabindex="-1" class="dze-title">${ru.notFoundTitle}</h1><p>${ru.notFoundText}</p>`);
    expect(reply.text).toContain(`<a class="dz-btn dz-btn-primary" href="/">${ru.actionServiceStatus}</a>`);
    // the middleware reaches this page by a rewrite to /404, which keeps no query: ?lang and ?theme of such an address are lost there
  });

  it('an expired subscription link: 410 with "Ссылка больше не работает"; a broken one and a wrong token keep their answers', async () => {
    confirmAnswer = { status: 400, body: { error: { code: 'token_expired', message: 'expired' } } };
    const form = { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: `https://${OWN}`, 'sec-fetch-site': 'same-origin' }, body: 'action=confirm&token=v1.old.mac' };
    const expired = await call(OWN, '/acme/subscription', form);
    expectErrorPage(expired, 'gone', 410, 'ru');
    expect(expired.headers['cache-control']).toBe('no-store');
    expect(expired.text).toContain(`<h1 tabindex="-1" class="dze-title">${ru.goneTitle}</h1><p>${ru.goneText}</p>`);
    expect(expired.text).toContain('href="/acme/subscribe"');
    expect(expired.text).not.toContain('v1.old.mac');
    confirmAnswer = { status: 400, body: { error: { code: 'token_invalid', message: 'invalid' } } };
    const wrong = await call(OWN, '/acme/subscription', form);
    expect(wrong.status).toBe(400);
    expect(wrong.text).not.toContain('class="dze"');
    const unknown = await call(OWN, '/Bad_Slug/subscription');
    expectErrorPage(unknown, 'notFound', 404, 'ru');
  });
});
