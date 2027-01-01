// T-501: a pass over the built public demo (apps/web/demo/dist) in a real browser, ru and en. Every menu entry (the product menu and the
// settings menu, read from the sidebar itself), the pages that are reached from them (one incident, its postmortem, one service, the
// tabs of a service) and the screens outside the menu are opened; each must show its real screen, not a placeholder, with no console
// error, no page error and NO request outside the static files (the demo is offline: connect-src 'none').
//
// The files are served from disk through Playwright's router under https://demo.test (no server, no port). Build first:
//   pnpm --filter @dozor/web exec vite build --config src/app/build/public-demo.ts
// then: node e2e/demo/menu.mjs [screenshot folder]   (DEMO_BROWSER=msedge|chrome picks an installed browser channel)
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = new URL('../../apps/web/', import.meta.url);
const { chromium } = createRequire(new URL('package.json', web))('@playwright/test');
const dist = new URL('demo/dist', web);
const ORIGIN = 'https://demo.test';
const shots = process.argv[2] ?? null;

const PLACEHOLDER = /Раздел появится позже|This section comes later/;
const NOT_FOUND = /Страница не найдена|Page not found/;
// pages that are not entries of the menu: reached from a screen, from the palette, or by address
const EXTRA = [
  '/search',
  '/profile',
  '/analytics',
  '/slo',
  '/maintenance',
  '/dependencies',
  '/settings/escalation',
  '/settings/templates',
  '/settings/imports',
  '/settings/security',
  '/settings/sessions',
  '/onboarding',
  '/services/new',
  '/checks/new',
  '/offline',
  '/down-for-maintenance',
  '/server-error',
];

const problems = [];
const pages = [];

async function settle(page) {
  await page.locator('.public-demo-label').waitFor({ timeout: 10_000 });
  await page.waitForLoadState('load');
  // the fake sources answer at once, but the lazy screen and its fake module are two more chunks
  await page
    .waitForFunction(() => document.querySelector('[aria-busy="true"], .dz-skeleton') === null, null, { timeout: 10_000 })
    .catch(() => {});
  await page.waitForTimeout(600);
}

async function hrefsOf(page, selector) {
  return page.$$eval(selector, (as) => as.map((a) => a.getAttribute('href')).filter((h) => h !== null && h.startsWith('/')));
}

async function visit(page, locale, path, seen) {
  if (seen.has(path)) return null;
  seen.add(path);
  await page.goto(`${ORIGIN}${path}`);
  await settle(page);
  const main = page.locator('main').first();
  const text = (await main.innerText().catch(() => '')).trim();
  const h1 = (
    await page
      .locator('main h1')
      .first()
      .innerText({ timeout: 1000 })
      .catch(() => '')
  ).trim();
  const where = `${locale} ${path}`;
  if (PLACEHOLDER.test(text)) problems.push(`${where}: placeholder "section comes later"`);
  if (NOT_FOUND.test(text)) problems.push(`${where}: not found`);
  if (text.length < 40) problems.push(`${where}: the page is (almost) empty: ${JSON.stringify(text.slice(0, 80))}`);
  if (shots !== null) {
    const name = path === '/' ? 'overview' : path.replace(/^\//, '').replace(/[^A-Za-z0-9-]+/g, '_');
    await page.screenshot({ path: join(shots, locale, `${name}.png`), fullPage: true });
  }
  pages.push({
    locale,
    path,
    h1,
    chars: text.length,
    firstLine:
      text
        .split('\n')
        .find((l) => l.trim() !== '')
        ?.slice(0, 80) ?? '',
  });
  return text;
}

const browser = await chromium.launch({ headless: true, channel: process.env.DEMO_BROWSER || undefined });
try {
  for (const locale of ['ru', 'en']) {
    if (shots !== null) mkdirSync(join(shots, locale), { recursive: true });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: locale === 'ru' ? 'ru-RU' : 'en-US',
      timezoneId: 'Europe/Moscow',
    });
    await context.addInitScript((l) => {
      localStorage.setItem('dozor.locale', l);
    }, locale);
    const outside = [];
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN || /^\/(api|ws|agent)(\/|$)/.test(url.pathname)) {
        outside.push(`${route.request().method()} ${url.href}`);
        return route.abort();
      }
      const file = url.pathname.includes('.') ? url.pathname : '/index.html';
      try {
        await route.fulfill({ path: fileURLToPath(new URL(`demo/dist${file}`, web)) });
      } catch {
        outside.push(`missing file ${url.pathname}`);
        await route.abort();
      }
    });
    const page = await context.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error')
        problems.push(`${locale} ${new URL(page.url()).pathname}: console error: ${m.text().slice(0, 200)}`);
    });
    page.on('pageerror', (e) => {
      problems.push(`${locale} ${new URL(page.url()).pathname}: page error: ${e.message.slice(0, 200)}`);
    });
    const seen = new Set();

    await visit(page, locale, '/', seen);
    const product = await hrefsOf(page, '.app-nav-group a[href]');
    if (product.length < 6) problems.push(`${locale}: the product menu has only ${product.length} entries`);
    // the shell appends «Настройки» (a link to the first settings page) as the last product entry
    const settingsEntry = product.at(-1);
    let settings = [];
    if (settingsEntry === undefined) problems.push(`${locale}: no settings entry in the menu`);
    else {
      await visit(page, locale, settingsEntry, seen);
      settings = await hrefsOf(page, '.app-nav-group a[href]');
      if (settings.length < 8) problems.push(`${locale}: the settings menu has only ${settings.length} entries`);
    }
    const menu = [...new Set([...product, ...settings])];
    for (const path of menu) await visit(page, locale, path, seen);

    // reached from the screens: one incident and its postmortem, one service and its tabs
    await page.goto(`${ORIGIN}/incidents`);
    await settle(page);
    await page
      .locator('.inc-view label')
      .filter({ hasText: /^(Все|All)$/ })
      .first()
      .click({ timeout: 5000 })
      .catch((e) => {
        problems.push(`${locale}: no «all» view of the incidents: ${String(e).slice(0, 300)}`);
      });
    await settle(page);
    const incidents = (await hrefsOf(page, 'main a[href^="/incidents/"]')).filter((h) => /^\/incidents\/[^/]+$/.test(h));
    if (incidents.length < 3) problems.push(`${locale}: the incident list links ${incidents.length} incidents`);
    for (const path of incidents.slice(0, 2)) await visit(page, locale, path, seen);
    for (const path of incidents) {
      await page.goto(`${ORIGIN}${path}`);
      await settle(page);
      const pm = (await hrefsOf(page, 'main a[href$="/postmortem"]'))[0];
      if (pm !== undefined) {
        await visit(page, locale, pm, seen);
        break;
      }
    }
    await page.goto(`${ORIGIN}/services`);
    await settle(page);
    const services = (await hrefsOf(page, 'main a[href^="/services/"]')).filter(
      (h) => /^\/services\/[^/]+$/.test(h) && h !== '/services/new',
    );
    if (services.length < 4) problems.push(`${locale}: the service list links ${services.length} services`);
    const service = services[0];
    if (service !== undefined) {
      await visit(page, locale, service, seen);
      for (const tab of ['deploys', 'metrics', 'heartbeat']) await visit(page, locale, `${service}/${tab}`, seen);
    }
    for (const path of EXTRA) await visit(page, locale, path, seen);

    // the search of the demo answers from the same data: a typed name finds the service, its checks and its incidents
    await page.goto(`${ORIGIN}/search`);
    await settle(page);
    await page.getByRole('combobox').first().fill('gateway');
    await page.waitForTimeout(1200);
    const found = await page.getByRole('option').count();
    if (found < 3) problems.push(`${locale}: the search for gateway found ${found} results`);
    if (shots !== null) await page.screenshot({ path: join(shots, locale, 'search_gateway.png'), fullPage: true });
    pages.push({ locale, path: '/search?q=gateway', h1: `${found} results`, chars: found, firstLine: '' });

    if (outside.length > 0) problems.push(`${locale}: requests outside the static files: ${[...new Set(outside)].join(', ')}`);
    await context.close();
  }
} finally {
  await browser.close();
}

if (shots !== null) writeFileSync(join(shots, 'pages.json'), JSON.stringify(pages, null, 2));
for (const p of pages) console.log(`${p.locale} ${p.path.padEnd(44)} ${String(p.chars).padStart(5)}  ${p.h1 || p.firstLine}`);
console.log(`${pages.length} pages, ${problems.length} problems`);
for (const p of problems) console.log(`PROBLEM ${p}`);
if (problems.length > 0) process.exitCode = 1;
