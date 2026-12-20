// Strict project "contract": the panel exactly as it ships, against the real API, no test shim. These reproduce the contract defects
// D1 and D2 (task T-374, owner question Q-46). Everything that works is a hard assertion; at the blocked step the test asserts the
// defect's SYMPTOM, records it (known-defect annotation) and stops. When T-374 fixes a defect the symptom is gone and the test turns
// red: that red is the signal to turn the assertion around (and to drop the bridge, README.md).
import { emailCode, expect, noteKnown, PASSWORD, test, uniqueEmail } from './support/fixtures';

test.beforeEach(({ bridge }) => {
  expect(bridge, 'the contract project runs without the bridge').toBe(false);
});

test('D1: sign-up from the web panel (T-374: the request is never sent)', async ({ page, qa }) => {
  const email = uniqueEmail('d1');
  await page.goto('/signup');
  const form = page.getByRole('region', { name: 'Создать аккаунт' });
  await expect(form.getByRole('heading', { name: 'Создать аккаунт' })).toBeVisible();
  await form.getByRole('textbox', { name: 'Рабочая почта' }).fill(email);
  await form.getByRole('textbox', { name: 'Пароль' }).fill(PASSWORD);
  await expect(form.getByRole('button', { name: 'Продолжить' })).toBeEnabled();
  await qa.screen('signup');
  const sent = page
    .waitForRequest((r) => r.url().endsWith('/api/v1/auth/signup') && r.method() === 'POST', { timeout: 10_000 })
    .then(
      () => true,
      () => false,
    );
  await form.getByRole('button', { name: 'Продолжить' }).click();
  // Symptom of D1: no dozor_csrf cookie, so the client refuses to send the request and shows the "no answer" alert.
  expect(await sent, 'D1 symptom: POST /auth/signup is not sent (when it is, D1 is fixed: assert /verify-email instead)').toBe(
    false,
  );
  await expect(form.getByRole('alert')).toContainText('Не удалось получить ответ');
  await expect(page).toHaveURL(/\/signup/);
  noteKnown('D1');
});

test('D2: after the email code the panel loads the account (T-374: GET /me/orgs answers 404)', async ({ page, context, qa }) => {
  const email = uniqueEmail('d2');
  // The sign-up itself through the API (D1 blocks it in the panel); these steps work and are hard assertions.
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
  const me = await context.request.get('/api/v1/me');
  expect(me.status(), 'the session of the code works').toBe(200);

  const orgs = page.waitForResponse((r) => r.url().endsWith('/api/v1/me/orgs'));
  await page.goto('/');
  // Symptom of D2: the companies call is missing, the panel shows its account error.
  expect((await orgs).status(), 'D2 symptom: GET /api/v1/me/orgs answers 404 (when it answers 200, D2 is fixed)').toBe(404);
  await expect(page.getByRole('heading', { name: 'Не удалось загрузить данные аккаунта' })).toBeVisible();
  await qa.screen('account-error');
  noteKnown('D2');
});
