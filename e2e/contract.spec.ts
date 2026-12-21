// Project "contract": the panel exactly as it ships, against the real API, no test shim (T-374, owner answer to Q-46). It asserts the
// working flow where the T-120 run found the contract defects:
//  - D1 CSRF: the API checks Sec-Fetch-Site / Origin, which the browser sets; the panel sends unsafe requests without any cookie of its own;
//  - D2 the companies of the account come from GET /me/orgs;
//  - D3 every call to a company path without {org} names the company in X-Dozor-Org, an account route (/me, /me/orgs) does not;
//  - T-375: an account without a company that opens a role page directly is sent to the onboarding wizard by the guard.
import type { Request } from '@playwright/test';
import { emailCode, expect, PASSWORD, signUpWithCompany, test, uniqueEmail } from './support/fixtures';

const API = '/api/v1/';

/** The path of an API request below /api/v1, or null for anything else. */
function apiPath(request: Request): string | null {
  const { pathname } = new URL(request.url());
  return pathname.startsWith(API) ? pathname.slice(API.length - 1) : null;
}

/** Paths that need no company header: the sign-in calls, the account (`/me`, `/me/orgs`, its sessions) and `/orgs/{org}...`. */
const WITHOUT_COMPANY = /^\/(auth\/|me$|me\/orgs$|me\/sessions|orgs$|orgs\/[^/]+(\/|$))/;

test('D1: sign-up, the email code and the first company from the panel (unsafe requests without a CSRF cookie)', async ({
  page,
  qa,
  context,
}) => {
  const email = uniqueEmail('d1');
  const unsafe: Request[] = [];
  page.on('request', (r) => {
    if (apiPath(r) !== null && r.method() !== 'GET') unsafe.push(r);
  });

  await test.step('the sign-up form sends POST /auth/signup and goes on to the code', async () => {
    await page.goto('/signup');
    const form = page.getByRole('region', { name: 'Создать аккаунт' });
    await form.getByRole('textbox', { name: 'Рабочая почта' }).fill(email);
    await form.getByRole('textbox', { name: 'Пароль' }).fill(PASSWORD);
    await qa.screen('signup');
    const signup = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/signup') && r.request().method() === 'POST');
    await form.getByRole('button', { name: 'Продолжить' }).click();
    expect((await signup).status(), 'POST /auth/signup').toBe(201);
    await expect(page).toHaveURL(/\/verify-email/);
  });

  await test.step('the code signs in; an account without a company loads GET /me/orgs (empty) and lands in the wizard', async () => {
    const orgs = page.waitForResponse((r) => r.url().endsWith('/api/v1/me/orgs'));
    await page.getByRole('textbox', { name: 'Цифра 1 из 6' }).fill(await emailCode(email));
    const answer = await orgs;
    expect(answer.status(), 'GET /me/orgs').toBe(200);
    expect(await answer.json()).toEqual({ items: [], truncated: false });
    await expect(page).toHaveURL(/\/onboarding/);
    await qa.screen('onboarding-company');
  });

  await test.step('T-375: a reload of / without a company is redirected to the wizard by the guard', async () => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/onboarding/);
    await expect(page.getByRole('heading', { name: 'Расскажите о компании' })).toBeVisible();
  });

  await test.step('the wizard creates the company with the cookie session (POST /orgs), and /me/orgs lists it', async () => {
    await page.getByRole('textbox', { name: 'Название компании' }).fill('QA Contract');
    await page.getByRole('radiogroup', { name: 'Где хранить данные' }).getByText('Россия').click();
    const created = page.waitForResponse((r) => /\/api\/v1\/orgs$/.test(r.url()) && r.request().method() === 'POST');
    await page.getByRole('button', { name: 'Дальше' }).click();
    expect((await created).status(), 'POST /orgs').toBe(201);
    await expect(page.getByRole('heading', { name: 'Что будем проверять?' })).toBeVisible();
    const mine = await context.request.get('/api/v1/me/orgs');
    expect(mine.status()).toBe(200);
    const body = (await mine.json()) as {
      items: { name: string; role: string; env_scope: unknown; environments: { key: string }[] }[];
    };
    expect(body.items.map((o) => [o.name, o.role, o.env_scope])).toEqual([['QA Contract', 'owner', null]]);
    expect(body.items[0]?.environments.map((e) => e.key)).toContain('production');
  });

  // What the browser sent: the API's own check (Sec-Fetch-Site) passed, and nothing of the old double-submit guess is left.
  expect(unsafe.length, 'unsafe requests of the panel').toBeGreaterThanOrEqual(3);
  for (const request of unsafe) {
    const headers = await request.allHeaders();
    expect(headers['sec-fetch-site'], `${request.method()} ${apiPath(request)}`).toBe('same-origin');
    expect(headers['x-csrf-token'], `${request.method()} ${apiPath(request)}`).toBeUndefined();
  }
  expect((await context.cookies()).map((c) => c.name)).not.toContain('dozor_csrf');
});

test('D2 + D3: the panel loads the companies from GET /me/orgs and names the company in X-Dozor-Org', async ({
  page,
  qa,
  companyState,
}) => {
  const { org } = await signUpWithCompany(page, companyState, 'd3');
  const calls: Request[] = [];
  page.on('request', (r) => {
    if (apiPath(r) !== null) calls.push(r);
  });
  const orgs = page.waitForResponse((r) => r.url().endsWith('/api/v1/me/orgs'));
  await page.goto('/');
  const answer = await orgs;
  expect(answer.status(), 'GET /me/orgs').toBe(200);
  const body = (await answer.json()) as { items: { id: string; slug: string; role: string }[] };
  expect(body.items.map((o) => [o.id, o.slug, o.role])).toEqual([[org.id, org.slug, 'owner']]);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await qa.screen('overview');

  await test.step('a screen that reads company data: the environments settings', async () => {
    await page.goto('/settings/environments');
    await expect(page.getByRole('list', { name: 'Окружения компании' }).getByRole('listitem')).toHaveCount(2);
    await qa.screen('environments');
  });

  const scoped = calls.filter((r) => !WITHOUT_COMPANY.test(apiPath(r) ?? ''));
  expect(scoped.length, 'calls to paths without {org}').toBeGreaterThan(0);
  for (const request of scoped) {
    expect((await request.allHeaders())['x-dozor-org'], `${request.method()} ${apiPath(request)}`).toBe(org.id);
  }
  // the account routes name no company (T-374 review): GET /me and GET /me/orgs go out without the header
  const account = calls.filter((r) => /^\/me(\/orgs)?$/.test(apiPath(r) ?? ''));
  expect(account.length, 'account calls (GET /me, GET /me/orgs)').toBeGreaterThan(0);
  for (const request of account) {
    expect((await request.allHeaders())['x-dozor-org'], `${request.method()} ${apiPath(request)}`).toBeUndefined();
  }
});
