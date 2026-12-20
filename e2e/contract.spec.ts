// Strict project "contract": the panel exactly as it ships, against the real API, no test shim. These are the reproductions of the
// contract defects D1 and D2 (README.md); they are red until the web client and the API agree, and then guard the fix.
import { emailCode, expect, PASSWORD, test, uniqueEmail } from './support/fixtures';

test('D1: sign-up from the web panel reaches the API (POST /auth/signup is sent)', async ({ page, qa }) => {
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
  const email = uniqueEmail('d2');
  // The sign-up itself through the API (D1 blocks it in the panel); the rest is the panel as it ships.
  await context.request.post('/api/v1/auth/signup', {
    data: { email, password: PASSWORD },
    headers: { 'Idempotency-Key': crypto.randomUUID() },
  });
  const code = await emailCode(email);
  const verified = await context.request.post('/api/v1/auth/verify-email', {
    data: { email, code, password: PASSWORD },
    headers: { 'Idempotency-Key': crypto.randomUUID() },
  });
  expect(verified.ok()).toBe(true);
  const orgs = page.waitForResponse((r) => r.url().endsWith('/api/v1/me/orgs'));
  await page.goto('/');
  expect((await orgs).status(), 'GET /api/v1/me/orgs').toBe(200);
  await expect(page.getByRole('heading', { name: 'Не удалось загрузить данные аккаунта' })).toHaveCount(0);
  await qa.screen('first-screen');
});
