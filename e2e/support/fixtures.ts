// Fixtures of the e2e suite: theme, console and network capture, a screen check (full-page screenshot + axe), known-defect bookkeeping,
// and helpers that sign a fresh person up. The panel runs as it ships against the real API (the contract bridge is gone, T-374).
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test as base } from '@playwright/test';
import { MAILPIT_URL, WEB_URL } from './env';

export interface Options {
  theme: 'dark' | 'light';
}

export interface Org {
  id: string;
  name: string;
  slug: string;
}

/** The company a test made through the API: its own API calls name it in `X-Dozor-Org` (the panel sends the header itself). */
export interface CompanyState {
  org: Org | null;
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

/** A defect of the tracker the run still meets: the description names its task; matches() recognises it (kind, screens, elements). */
export interface KnownDefect {
  description: string;
  matches(problem: Problem): boolean;
}

/**
 * Defects already in the tracker. A problem that matches one, on the screens and elements where it was found, is recorded as an
 * annotation, not as a failure; the same kind of problem anywhere else fails the test. None is open now: D1-D15 are fixed and asserted
 * (README.md); a new entry names its task and the selectors it was seen on (`onlyOn`).
 */
export const KNOWN: readonly KnownDefect[] = [];

/** Every element of an axe finding is one of the allowed selectors (as axe prints them). */
export const onlyOn = (p: Problem, allowed: RegExp[]): boolean =>
  p.nodes.length > 0 && p.nodes.every((n) => allowed.some((r) => r.test(n)));

function knownDefect(p: Problem): KnownDefect | undefined {
  return KNOWN.find((k) => k.matches(p));
}

/** Expected noise: the anonymous session probe before sign-in answers 401 by design (the browser logs it as a console error). */
function expected(problem: Problem): boolean {
  if (problem.kind === 'network' && /^401 GET .*\/api\/v1\/me$/.test(problem.text)) return true;
  if (problem.kind === 'console' && /status of 401 \(Unauthorized\)/.test(problem.text)) return true;
  return false;
}

/** Records a known defect of the tracker on the current test (shown in the report; a new regression has no such line). */
export function noteKnown(defect: KnownDefect): void {
  const { description } = defect;
  const annotations = test.info().annotations;
  if (!annotations.some((a) => a.type === 'known-defect' && a.description === description))
    annotations.push({ type: 'known-defect', description });
}

export function uniqueEmail(tag: string): string {
  return `qa-${tag}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}@e2e.dozor.test`;
}

export interface Qa {
  /** Full-page screenshot and an axe scan of the current state, named after the screen. */
  screen(name: string): Promise<void>;
  problems: Problem[];
}

export const test = base.extend<Options & { companyState: CompanyState; qa: Qa }>({
  theme: ['dark', { option: true }],
  companyState: async ({}, use) => {
    await use({ org: null });
  },
  context: async ({ context, theme }, use) => {
    if (theme === 'light') await context.addInitScript(() => window.localStorage.setItem('dozor.theme', 'light'));
    await use(context);
  },
  qa: async ({ page, theme }, use, testInfo) => {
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
      const known = knownDefect(p);
      if (known === undefined) unknown.push(p);
      else noteKnown(known);
    }
    await testInfo.attach('problems.json', { body: JSON.stringify(real, null, 2), contentType: 'application/json' });
    await testInfo.attach('axe-moderate-minor.json', { body: JSON.stringify(minor, null, 2), contentType: 'application/json' });
    // Soft: the journey runs to its end; the test still fails on an UNKNOWN console error, failed request or serious axe violation.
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
export async function api<T = unknown>(
  page: Page,
  state: CompanyState,
  method: Method,
  path: string,
  body?: unknown,
): Promise<T> {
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
export async function signUpWithCompany(page: Page, state: CompanyState, tag: string): Promise<{ email: string; org: Org }> {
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
export async function productionEnv(page: Page, state: CompanyState): Promise<{ id: string; key: string }> {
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
  state: CompanyState,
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
