// Strict project "contract": the panel exactly as it ships, against the real API, no test shim. These reproduce the contract defects
// D1 and D2 (task T-374, owner question Q-46). They are marked `test.fail`: the run stays green while the defect is there, and turns
// red ("expected to fail, but passed") the day it is fixed, which is the signal to drop the marker and the bridge (README.md).
import { emailCode, expect, KNOWN, noteKnown, PASSWORD, test, uniqueEmail } from './support/fixtures';

test.beforeEach(({ bridge }) => {
  expect(bridge, 'the contract project runs without the bridge').toBe(false);
});

test('D1: sign-up from the web panel reaches the API (POST /auth/signup is sent)', async ({ page, qa }) => {
  test.fail(true, KNOWN.D1);
  noteKnown('D1');
  const email = uniqueEmail('d1');
  await page.goto('/signup');
  const form = page.getByRole('region', { name: 'Создать аккаунт' });
  await form.getByRole('textbox', { name: 'Рабочая почта' }).fill(email);
  await form.getByRole('textbox', { name: 'Пароль' }).fill(PASSWORD);
  const sent = page
    .waitForRequest((r) => r.url().endsWith('/api/v1/auth/signup') && r.method() === 'POST', { timeout: 10_000 })
    .then(
      () => true,
      () => false,
    );
  await form.getByRole('button', { name: 'Продолжить' }).click();
  expect(await sent, 'the panel sent POST /auth/signup (without a dozor_csrf cookie it refuses to send it)').toBe(true);
  await expect(page).toHaveURL(/\/verify-email/);
  await qa.screen('verify-email');
});

test('D2: after the email code the panel loads the account (GET /me/orgs answers)', async ({ page, context, qa }) => {
  test.fail(true, KNOWN.D2);
  noteKnown('D2');
  const email = uniqueEmail('d2');
  // The sign-up itself through the API (D1 blocks it in the panel); the rest is the panel as it ships.
  const signup = await context.request.post('/api/v1/auth/signup', {
    data: { email, password: PASSWORD },
    headers: { 'Idempotency-Key': crypto.randomUUID() },
  });
  expect(signup.ok(), `POST /auth/signup answered ${signup.status()}`).toBe(true);
  const code = await emailCode(email);
  const verified = await context.request.post('/api/v1/auth/verify-email', {
    data: { email, code, password: PASSWORD },
    headers: { 'Idempotency-Key': crypto.randomUUID() },
  });
  expect(verified.ok(), `POST /auth/verify-email answered ${verified.status()}`).toBe(true);
  const orgs = page.waitForResponse((r) => r.url().endsWith('/api/v1/me/orgs'));
  await page.goto('/');
  expect((await orgs).status(), 'GET /api/v1/me/orgs').toBe(200);
  await expect(page.getByRole('heading', { name: 'Не удалось загрузить данные аккаунта' })).toHaveCount(0);
  await qa.screen('first-screen');
});
