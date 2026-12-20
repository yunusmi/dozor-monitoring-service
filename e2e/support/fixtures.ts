// Fixtures of the e2e suite: theme, the contract bridge (a TEST SHIM for D1-D3, task T-374, see README.md), console and network
// capture, a screen check (full-page screenshot + axe), known-defect bookkeeping, and helpers that sign a fresh person up.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { type BrowserContext, expect, type Page, type Response, test as base } from '@playwright/test';
import { MAILPIT_URL, WEB_URL } from './env';

export interface Options {
  theme: 'dark' | 'light';
  /** On: the shim of README.md "Contract bridge" (D1-D3, T-374). Off (default): the panel exactly as it ships. */
  bridge: boolean;
}

export interface Org {
  id: string;
  name: string;
  slug: string;
}

export interface BridgeState {
  org: Org | null;
  /** The answer of a `POST /orgs` being read; requests wait for it before they decide on the company header. */
  pending: Promise<void> | null;
  /** What the bridge could not do (an upstream error of `/me/orgs`): fails the test. */
  errors: string[];
}

export interface Problem {
  kind: 'console' | 'network' | 'pageerror' | 'axe';
  screen: string;
  text: string;
  /** axe: every element of the finding */
  nodes: string[];
}

export const PASSWORD = 'Correct-Horse-Battery-77';
const ARTIFACTS = process.env['DOZOR_E2E_ARTIFACTS'] ?? join(tmpdir(), 'dozor-e2e-artifacts');

/**
 * Defects already in the tracker. A problem that matches one, on the screens and elements where it was found, is recorded as an
 * annotation, not as a failure; the same kind of problem anywhere else fails the test. D12 (T-376) and D13 (T-375) are in the
 * tracker but are kept red on purpose (README.md).
 */
export const KNOWN = {
  D1: 'T-374 D1: the panel sends no unsafe request without a dozor_csrf cookie, the API never sets one',
  D2: 'T-374 D2: GET /api/v1/me/orgs answers 404, the panel cannot load the account',
  D3: 'T-374 D3: the panel sends no X-Dozor-Org on paths without {org}',
  D4: 'T-375 D4: ForbiddenError logged by the router guard on first sign-in, before the company exists',
  D5: 'T-375 D5: on-call empty state "Создать расписание" links to /schedules/new, a 404',
  D7: 'T-375 D7: GET /services/{id}/checks?limit=100 answers 400, the SLO dialog offers no checks',
  D8: 'T-375 D8: axe label-content-name-mismatch (scope switcher trigger, archive button)',
  D9: 'T-376 D9: light theme colour contrast below WCAG AA',
  D11: 'T-375 D11: axe link-in-text-block on the sign-up page',
} as const;

/** The elements each axe finding was seen on (selectors as axe prints them). */
const D8_NODES = [/^#_r_\w+_-trigger$/, /^button\[aria-label="Архивировать окружение [^"]+"\]$/];
const D11_NODES = [/^a\[href\$="accept"\]$/, /^\.auth-link$/];
// light theme only; button[form="env-name-form"] is D12 and stays red on purpose
const D9_NODES = [
  /^\.app-switcher-env$/,
  /^\.inc-note$/,
  /^\.states-code$/,
  /^(#_r_\w+_ > )?\.dz-text-muted(:nth-child\(\d+\))?$/,
  /^(#_r_\w+_ > )?\.dz-seg-opt(:nth-child\(\d+\))?$/,
  /^#_r_\w+_-hint$/,
  /^#ob-(need-one|prod-note)$/,
  /^\.ob-(count|lead|hint)$/,
  /^\.ob-note\.dz-text-muted(:nth-child\(\d+\))?$/,
  /^\.ob-row-head > span(:nth-child\(\d+\))?$/,
  /^\.ob-add > \.dz-text-muted$/,
  /^\.auth-divider$/,
  /^\.policies-(sub|notice)$/,
  /^(section(\[aria-labelledby="policies-applies-title"\])? > |\.policies-sim-(box|head) > )?\.policies-quiet(\.dz-text-muted)?(\[role="status"\])?(:nth-child\(\d+\))?$/,
  /^(ul > )?li(:nth-child\(\d+\))?$/,
  /^p(:nth-child\(\d+\))?$/,
];
/** Screens of the first sign-in, where the guard logs D4 (the company does not exist yet). */
/** The SLO screens: the dialog loads the checks while the empty state is still the current screen. */
const D7_SCREENS = new Set(['slo-empty', 'slo-new']);
const D4_SCREENS = new Set(['verify-email', 'onboarding-company']);

const onlyOn = (p: Problem, allowed: RegExp[]): boolean =>
  p.nodes.length > 0 && p.nodes.every((n) => allowed.some((r) => r.test(n)));

function knownDefect(p: Problem, all: readonly Problem[], theme: Options['theme'], bridge: boolean): keyof typeof KNOWN | null {
  if (p.kind === 'axe') {
    if (/label-content-name-mismatch/.test(p.text) && onlyOn(p, D8_NODES)) return 'D8';
    if (/link-in-text-block/.test(p.text) && onlyOn(p, D11_NODES)) return 'D11';
    if (theme === 'light' && /color-contrast/.test(p.text) && onlyOn(p, D9_NODES)) return 'D9';
    return null;
  }
  if (/ForbiddenError/.test(p.text) && D4_SCREENS.has(p.screen)) return 'D4';
  const d7 = (t: string): boolean => /\/checks\?limit=100/.test(t);
  if (
    D7_SCREENS.has(p.screen) &&
    (d7(p.text) ||
      (p.kind === 'console' &&
        /status of 400 \(Bad Request\)/.test(p.text) &&
        all.some((o) => o.screen === p.screen && d7(o.text))))
  )
    return 'D7';
  // D2 only where the panel runs as it ships (with the bridge /me/orgs is answered by the test)
  const d2 = (t: string): boolean => /\/me\/orgs/.test(t) || /SessionLoadError/.test(t);
  if (
    !bridge &&
    (d2(p.text) ||
      (p.kind === 'console' &&
        /status of 404 \(Not Found\)/.test(p.text) &&
        all.some((o) => o.screen === p.screen && d2(o.text))))
  )
    return 'D2';
  return null;
}

/** Expected noise: the anonymous session probe before sign-in answers 401 by design (the browser logs it as a console error). */
function expected(problem: Problem): boolean {
  if (problem.kind === 'network' && /^401 GET .*\/api\/v1\/me$/.test(problem.text)) return true;
  if (problem.kind === 'console' && /status of 401 \(Unauthorized\)/.test(problem.text)) return true;
  return false;
}

/** Records a known defect of the tracker on the current test (shown in the report; a new regression has no such line). */
export function noteKnown(id: keyof typeof KNOWN): void {
  const description = KNOWN[id];
  const annotations = test.info().annotations;
  if (!annotations.some((a) => a.type === 'known-defect' && a.description === description))
    annotations.push({ type: 'known-defect', description });
}

export function uniqueEmail(tag: string): string {
  return `qa-${tag}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}@e2e.dozor.test`;
}

const ORG_PATH = /^\/api\/v1\/orgs\/?$/;

/**
 * The contract bridge (T-374): the API sets no `dozor_csrf` cookie (D1), has no `GET /me/orgs` (D2) and needs `X-Dozor-Org` on
 * paths without `{org}`, which the panel never sends (D3). The bridge
 *  - sets the cookie;
 *  - lets every request go on in the browser's own network stack (route.continue: cookies, Sec-Fetch-*, redirects are real), adding
 *    `X-Dozor-Org` only when the request has none and the company is known;
 *  - learns the company from the answer of the panel's own `POST /orgs`;
 *  - answers `GET /me/orgs` (the only request it fulfils) from `GET /orgs/{id}` and `GET /environments`; an upstream answer that
 *    is not 2xx is passed through with its status, and the error is recorded so the test fails.
 */
async function installBridge(context: BrowserContext, state: BridgeState): Promise<void> {
  const host = new URL(WEB_URL).hostname;
  await context.addCookies([{ name: 'dozor_csrf', value: 'e2e-bridge', domain: host, path: '/' }]);
  context.on('response', (response: Response) => {
    const request = response.request();
    if (request.method() !== 'POST' || !ORG_PATH.test(new URL(request.url()).pathname) || !response.ok()) return;
    state.pending = response.json().then(
      (org: unknown) => {
        state.org = org as Org;
      },
      (error: unknown) => {
        state.errors.push(`bridge: the answer of POST /orgs is not JSON (${String(error)})`);
      },
    );
  });
  await context.route(/\/api\/v1\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (state.pending !== null) await state.pending;
    if (url.pathname === '/api/v1/me/orgs' && request.method() === 'GET') {
      if (state.org === null) return route.fulfill({ json: { items: [] } });
      try {
        const headers = { 'X-Dozor-Org': state.org.id, Accept: 'application/json' };
        const timeout = 15_000;
        const org = await context.request.get(`${url.origin}/api/v1/orgs/${state.org.id}`, { headers, timeout });
        const envs = await context.request.get(`${url.origin}/api/v1/environments`, { headers, timeout });
        for (const upstream of [org, envs]) {
          if (!upstream.ok()) {
            state.errors.push(`bridge: ${upstream.url()} answered ${upstream.status()} while building /me/orgs`);
            return route.fulfill({ status: upstream.status(), body: await upstream.body(), headers: upstream.headers() });
          }
        }
        const o = (await org.json()) as Record<string, unknown>;
        const e = (await envs.json()) as { items?: unknown[] } | unknown[];
        const list = (Array.isArray(e) ? e : (e.items ?? [])) as { id: string; key: string; name: string }[];
        const item = { id: o['id'], name: o['name'], slug: o['slug'], timezone: o['timezone'], role: 'owner', env_scope: null };
        return route.fulfill({
          json: { items: [{ ...item, environments: list.map((x) => ({ id: x.id, key: x.key, name: x.name })) }] },
        });
      } catch (error) {
        state.errors.push(`bridge: /me/orgs could not be built (${String(error)})`);
        return route.fulfill({
          status: 502,
          json: { error: { code: 'e2e_bridge', message: 'the bridge could not build /me/orgs' } },
        });
      }
    }
    const headers = request.headers();
    const absent = !Object.keys(headers).some((k) => k.toLowerCase() === 'x-dozor-org');
    if (state.org === null || !absent) return route.continue();
    return route.continue({ headers: { ...headers, 'x-dozor-org': state.org.id } });
  });
}

export interface Qa {
  /** Full-page screenshot and an axe scan of the current state, named after the screen. */
  screen(name: string): Promise<void>;
  problems: Problem[];
}

export const test = base.extend<Options & { bridgeState: BridgeState; qa: Qa }>({
  theme: ['dark', { option: true }],
  bridge: [false, { option: true }],
  bridgeState: async ({}, use) => {
    await use({ org: null, pending: null, errors: [] });
  },
  context: async ({ context, theme, bridge, bridgeState }, use) => {
    if (theme === 'light') await context.addInitScript(() => window.localStorage.setItem('dozor.theme', 'light'));
    if (bridge) await installBridge(context, bridgeState);
    await use(context);
  },
  qa: async ({ page, theme, bridge, bridgeState }, use, testInfo) => {
    const problems: Problem[] = [];
    const minor: { screen: string; impact: string | null | undefined; id: string; nodes: number }[] = [];
    let current = 'start';
    page.on('console', (m) => {
      if (m.type() === 'error') problems.push({ kind: 'console', screen: current, text: m.text().slice(0, 500), nodes: [] });
    });
    page.on('pageerror', (e) => problems.push({ kind: 'pageerror', screen: current, text: String(e).slice(0, 500), nodes: [] }));
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().startsWith(WEB_URL))
        problems.push({ kind: 'network', screen: current, text: `${r.status()} ${r.request().method()} ${r.url()}`, nodes: [] });
    });
    page.on('requestfailed', (r) => {
      // a navigation away aborts the polls of the page left behind: not a defect
      if (r.failure()?.errorText !== 'net::ERR_ABORTED')
        problems.push({
          kind: 'network',
          screen: current,
          text: `failed ${r.method()} ${r.url()} ${r.failure()?.errorText}`,
          nodes: [],
        });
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
            const all = v.nodes.map((n) => n.target.join(' '));
            problems.push({
              kind: 'axe',
              screen: name,
              text: `${v.impact} ${v.id}: ${v.help} (${all.length} nodes: ${all.join(' | ')})`,
              nodes: all,
            });
          } else minor.push({ screen: name, impact: v.impact, id: v.id, nodes: v.nodes.length });
        }
      },
    };
    await use(qa);
    const real = problems.filter((p) => !expected(p));
    const unknown: Problem[] = [];
    for (const p of real) {
      const id = knownDefect(p, real, theme, bridge);
      if (id === null) unknown.push(p);
      else noteKnown(id);
    }
    await testInfo.attach('problems.json', { body: JSON.stringify(real, null, 2), contentType: 'application/json' });
    await testInfo.attach('axe-moderate-minor.json', { body: JSON.stringify(minor, null, 2), contentType: 'application/json' });
    // Soft: the journey runs to its end; the test still fails on an UNKNOWN console error, failed request or serious axe violation.
    expect.soft(bridgeState.errors, 'contract bridge errors').toEqual([]);
    expect
      .soft(
        unknown.filter((p) => p.kind !== 'axe'),
        'console errors and failed requests (not in the tracker)',
      )
      .toEqual([]);
    expect
      .soft(
        unknown.filter((p) => p.kind === 'axe'),
        'serious/critical axe violations (not in the tracker)',
      )
      .toEqual([]);
  },
});

export { expect };

interface Mail {
  Subject: string;
  Text: string;
}

/** The newest mail to `to` whose subject matches, from the Mailpit of the dev stand; polls until it arrives. */
export async function mailTo(to: string, subject: RegExp, timeoutMs = 60_000): Promise<Mail> {
  let found: Mail | null = null;
  await expect
    .poll(
      async () => {
        const res = await fetch(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
        const body = (await res.json()) as { messages?: { ID: string; Subject: string }[] };
        const hit = (body.messages ?? []).find((m) => subject.test(m.Subject));
        if (hit === undefined) return false;
        found = (await (await fetch(`${MAILPIT_URL}/api/v1/message/${hit.ID}`)).json()) as Mail;
        return true;
      },
      { message: `a mail to ${to} with a subject matching ${subject}`, timeout: timeoutMs, intervals: [500, 1000] },
    )
    .toBe(true);
  return found as unknown as Mail;
}

export async function emailCode(email: string): Promise<string> {
  const mail = await mailTo(email, /код/i);
  const code = /\b(\d{6})\b/.exec(mail.Text)?.[1];
  if (code === undefined) throw new Error('no 6-digit code in the sign-up mail');
  return code;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** A JSON call of the API through the web origin, with the session cookie of the page and the company header. */
export async function api<T = unknown>(page: Page, state: BridgeState, method: Method, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Origin: WEB_URL, Accept: 'application/json' };
  if (state.org !== null) headers['X-Dozor-Org'] = state.org.id;
  if (method === 'POST') headers['Idempotency-Key'] = randomUUID();
  const response = await page.request.fetch(`${WEB_URL}/api/v1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { data: body }),
  });
  const text = await response.text();
  if (!response.ok()) throw new Error(`${method} ${path} answered ${response.status()}: ${text.slice(0, 500)}`);
  return (text === '' ? null : JSON.parse(text)) as T;
}

/** A list answer, whether the API wraps it in `items` or not. */
export function itemsOf<T>(raw: { items?: T[] } | T[]): T[] {
  return Array.isArray(raw) ? raw : (raw.items ?? []);
}

/** Sign-up, code and a company through the API (the screens of the sign-up are covered by prototype2.spec.ts). */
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

/** The production environment of the company. */
export async function productionEnv(page: Page, state: BridgeState): Promise<{ id: string; key: string }> {
  const list = itemsOf(
    await api<{ items?: { id: string; key: string }[] } | { id: string; key: string }[]>(page, state, 'GET', '/environments'),
  );
  const production = list.find((e) => e.key === 'production');
  if (production === undefined) throw new Error('no production environment');
  return production;
}

/** A service (base URL in production) with a heartbeat check (cron every minute, no grace); the check id and its ping path. */
export async function heartbeatCheck(
  page: Page,
  state: BridgeState,
  name: string,
  baseUrl: string | null = null,
): Promise<{ serviceId: string; checkId: string; pingPath: string }> {
  const production = await productionEnv(page, state);
  const service = await api<{ id: string }>(page, state, 'POST', '/services', {
    name,
    type: baseUrl === null ? 'cron' : 'http',
    envs: [{ env_id: production.id, base_url: baseUrl, enabled: true }],
  });
  const check = await api<{ id: string }>(page, state, 'POST', `/services/${service.id}/checks`, {
    kind: 'heartbeat',
    config: { cron: '* * * * *', tz: 'Europe/Moscow', grace_min: 0 },
    severity: 'critical',
  });
  const url = await api<{ path: string }>(page, state, 'GET', `/checks/${check.id}/heartbeat-url`);
  return { serviceId: service.id, checkId: check.id, pingPath: url.path };
}
