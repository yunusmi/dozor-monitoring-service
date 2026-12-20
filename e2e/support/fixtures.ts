// Fixtures of the e2e suite: theme, the contract bridge (a TEST SHIM for defects D1-D3, see README.md), console and network capture,
// a screen check (full-page screenshot + axe), and helpers that sign a fresh person up on the local stand.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { type APIResponse, type BrowserContext, expect, type Page, test as base, type TestInfo } from '@playwright/test';
import { MAILPIT_URL, WEB_URL } from './env';

export interface Options {
  theme: 'dark' | 'light';
  /** On: the shim of README.md "Contract bridge" (D1-D3). Off: the panel exactly as it ships. */
  bridge: boolean;
}

export interface Org {
  id: string;
  name: string;
  slug: string;
}

export interface BridgeState {
  org: Org | null;
}

export interface Problem {
  kind: 'console' | 'network' | 'pageerror' | 'axe';
  screen: string;
  text: string;
}

export const PASSWORD = 'Correct-Horse-Battery-77';
const ARTIFACTS = process.env['DOZOR_E2E_ARTIFACTS'] ?? join(tmpdir(), 'dozor-e2e-artifacts');

/** Expected noise: the anonymous session probe before sign-in answers 401 by design (the browser logs it as a console error). */
function expected(problem: Problem): boolean {
  if (problem.kind === 'network' && /^401 GET .*\/api\/v1\/me$/.test(problem.text)) return true;
  if (problem.kind === 'console' && /status of 401 \(Unauthorized\)/.test(problem.text)) return true;
  return false;
}

export function uniqueEmail(tag: string): string {
  return `qa-${tag}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}@e2e.dozor.test`;
}

/**
 * The contract bridge: the API sets no `dozor_csrf` cookie (D1), has no `GET /me/orgs` (D2) and needs `X-Dozor-Org` on paths
 * without `{org}`, which the panel never sends (D3). The bridge sets the cookie, answers `/me/orgs` from `GET /orgs/{id}` and
 * `GET /environments` of the company this person created, and adds the header. Nothing else of a request or an answer changes.
 */
async function installBridge(context: BrowserContext, state: BridgeState): Promise<void> {
  const host = new URL(WEB_URL).hostname;
  await context.addCookies([{ name: 'dozor_csrf', value: 'e2e-bridge', domain: host, path: '/' }]);
  await context.route(/\/api\/v1\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = { ...request.headers() };
    if (state.org !== null) headers['x-dozor-org'] = state.org.id;
    if (url.pathname === '/api/v1/me/orgs' && request.method() === 'GET') {
      if (state.org === null) return route.fulfill({ json: { items: [] } });
      const org = (await (
        await route.fetch({ url: `${url.origin}/api/v1/orgs/${state.org.id}`, method: 'GET', headers })
      ).json()) as Record<string, unknown>;
      const envs = (await (await route.fetch({ url: `${url.origin}/api/v1/environments`, method: 'GET', headers })).json()) as
        { items?: unknown[] } | unknown[];
      const list = (Array.isArray(envs) ? envs : (envs.items ?? [])) as { id: string; key: string; name: string }[];
      return route.fulfill({
        json: {
          items: [
            {
              id: org['id'],
              name: org['name'],
              slug: org['slug'],
              timezone: org['timezone'],
              role: 'owner',
              env_scope: null,
              environments: list.map((e) => ({ id: e.id, key: e.key, name: e.name })),
            },
          ],
        },
      });
    }
    const response = await route.fetch({ headers });
    if (url.pathname === '/api/v1/orgs' && request.method() === 'POST' && response.status() < 300)
      state.org = (await response.json()) as Org;
    return route.fulfill({ response });
  });
}

export interface Qa {
  /** Full-page screenshot and an axe scan of the current state, named after the screen. */
  screen(name: string): Promise<void>;
  problems: Problem[];
}

export const test = base.extend<Options & { bridgeState: BridgeState; qa: Qa }>({
  theme: ['dark', { option: true }],
  bridge: [true, { option: true }],
  bridgeState: async ({}, use) => {
    await use({ org: null });
  },
  context: async ({ context, theme, bridge, bridgeState }, use) => {
    if (theme === 'light') await context.addInitScript(() => window.localStorage.setItem('dozor.theme', 'light'));
    if (bridge) await installBridge(context, bridgeState);
    await use(context);
  },
  qa: async ({ page, theme }, use, testInfo) => {
    const problems: Problem[] = [];
    let current = 'start';
    page.on('console', (m) => {
      if (m.type() === 'error') problems.push({ kind: 'console', screen: current, text: m.text().slice(0, 500) });
    });
    page.on('pageerror', (e) => problems.push({ kind: 'pageerror', screen: current, text: String(e).slice(0, 500) }));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().startsWith(WEB_URL))
        problems.push({ kind: 'network', screen: current, text: `${r.status()} ${r.request().method()} ${r.url()}` });
    });
    page.on('requestfailed', (r) => {
      // a navigation away aborts the polls of the page left behind: not a defect
      if (r.failure()?.errorText !== 'net::ERR_ABORTED')
        problems.push({ kind: 'network', screen: current, text: `failed ${r.method()} ${r.url()} ${r.failure()?.errorText}` });
    });
    const dir = join(ARTIFACTS, 'screens', testInfo.project.name);
    mkdirSync(dir, { recursive: true });
    const qa: Qa = {
      problems,
      async screen(name) {
        current = name;
        const applied = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
        expect.soft(applied === 'light' ? 'light' : 'dark', `theme of ${name}`).toBe(theme);
        const file = join(dir, `${testInfo.title.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 40)}--${name}.png`);
        await page.screenshot({ path: file, fullPage: true, animations: 'disabled' });
        await testInfo.attach(`screen ${name}`, { path: file, contentType: 'image/png' });
        const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
        for (const v of axe.violations) {
          if (v.impact === 'serious' || v.impact === 'critical') {
            problems.push({
              kind: 'axe',
              screen: name,
              text: `${v.impact} ${v.id}: ${v.help} (${v.nodes.length} nodes: ${v.nodes
                .slice(0, 3)
                .map((n) => n.target.join(' '))
                .join(' | ')})`,
            });
          }
        }
      },
    };
    await use(qa);
    const unexpected = problems.filter((p) => !expected(p));
    await testInfo.attach('problems.json', { body: JSON.stringify(unexpected, null, 2), contentType: 'application/json' });
    // Soft: the journey runs to its end, the test still fails on any console error, failed request or serious a11y violation.
    expect
      .soft(
        unexpected.filter((p) => p.kind !== 'axe'),
        'console errors and failed requests',
      )
      .toEqual([]);
    expect
      .soft(
        unexpected.filter((p) => p.kind === 'axe'),
        'serious/critical axe violations',
      )
      .toEqual([]);
  },
});

export { expect };

/** The newest mail to `to` whose subject matches, from the Mailpit of the dev stand; polls until it arrives. */
export async function mailTo(to: string, subject: RegExp, timeoutMs = 60_000): Promise<{ Subject: string; Text: string }> {
  let found: { Subject: string; Text: string } | null = null;
  await expect
    .poll(
      async () => {
        const res = await fetch(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
        const body = (await res.json()) as { messages?: { ID: string; Subject: string }[] };
        const hit = (body.messages ?? []).find((m) => subject.test(m.Subject));
        if (hit === undefined) return false;
        found = (await (await fetch(`${MAILPIT_URL}/api/v1/message/${hit.ID}`)).json()) as { Subject: string; Text: string };
        return true;
      },
      { timeout: timeoutMs, intervals: [500, 1000] },
    )
    .toBe(true);
  return found as unknown as { Subject: string; Text: string };
}

export async function emailCode(email: string): Promise<string> {
  const mail = await mailTo(email, /код/i);
  const code = /\b(\d{6})\b/.exec(mail.Text)?.[1];
  if (code === undefined) throw new Error('no 6-digit code in the sign-up mail');
  return code;
}

/** A JSON call of the API through the web origin, with the session cookie of the page and the company header. */
export async function api<T = unknown>(
  page: Page,
  state: BridgeState,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = { Origin: WEB_URL, Accept: 'application/json' };
  if (state.org !== null) headers['X-Dozor-Org'] = state.org.id;
  if (method === 'POST') headers['Idempotency-Key'] = randomUUID();
  const response: APIResponse = await page.request.fetch(`${WEB_URL}/api/v1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { data: body }),
  });
  const text = await response.text();
  if (!response.ok()) throw new Error(`${method} ${path} answered ${response.status()}: ${text.slice(0, 500)}`);
  return (text === '' ? null : JSON.parse(text)) as T;
}

/** Sign-up, code and a company through the API (the screens of prototype 2 are covered by prototype2.spec.ts). */
export async function signUpWithCompany(page: Page, state: BridgeState, tag: string): Promise<{ email: string; org: Org }> {
  const email = uniqueEmail(tag);
  await api(page, state, 'POST', '/auth/signup', { email, password: PASSWORD });
  const code = await emailCode(email);
  await api(page, state, 'POST', '/auth/verify-email', { email, code, password: PASSWORD });
  const org = await api<Org>(page, state, 'POST', '/orgs', {
    name: `QA ${tag}`,
    region: 'ru',
    timezone: 'Europe/Moscow',
    environments: [
      { name: 'production', key: 'production' },
      { name: 'staging', key: 'staging' },
    ],
  });
  state.org = org;
  return { email, org };
}

export function projectViewport(testInfo: TestInfo): 'desktop' | 'tablet' | 'mobile' {
  return testInfo.project.name.split('-')[0] as 'desktop' | 'tablet' | 'mobile';
}

/** The production environment of the company (GET /environments answers a list). */
export async function productionEnv(page: Page, state: BridgeState): Promise<{ id: string; key: string } | undefined> {
  const raw = await api<{ items?: { id: string; key: string }[] } | { id: string; key: string }[]>(
    page,
    state,
    'GET',
    '/environments',
  );
  const list = Array.isArray(raw) ? raw : (raw.items ?? []);
  return list.find((e) => e.key === 'production');
}

/** A service with a heartbeat check (cron every minute, no grace) in production; answers the check id and its ping path. */
export async function heartbeatCheck(
  page: Page,
  state: BridgeState,
  name: string,
): Promise<{ serviceId: string; checkId: string; pingPath: string }> {
  const production = await productionEnv(page, state);
  if (production === undefined) throw new Error('no production environment');
  const service = await api<{ id: string }>(page, state, 'POST', '/services', {
    name,
    type: 'cron',
    envs: [{ env_id: production.id, base_url: null, enabled: true }],
  });
  const check = await api<{ id: string }>(page, state, 'POST', `/services/${service.id}/checks`, {
    kind: 'heartbeat',
    config: { cron: '* * * * *', tz: 'Europe/Moscow', grace_min: 0 },
    severity: 'critical',
  });
  const url = await api<{ path: string }>(page, state, 'GET', `/checks/${check.id}/heartbeat-url`);
  return { serviceId: service.id, checkId: check.id, pingPath: url.path };
}
