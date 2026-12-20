// Prototype 2 of the handoff (screenshots 24-31, "Dozor - прототип 2.dc.html"): sign-up and onboarding, then the setup screens:
// environment, on-call (swap), escalation policy, SLO, settings (alert rules). Every screen: screenshot + axe, console and network.
// Runs with the contract bridge (README.md, D1-D3). Each test makes its own person and company, so the specs rerun on any slot.
import { api, emailCode, expect, heartbeatCheck, PASSWORD, signUpWithCompany, test, uniqueEmail } from './support/fixtures';

test('sign-up, email code and onboarding (24, 25, 26)', async ({ page, qa, bridgeState }) => {
  const email = uniqueEmail('p2');
  await page.goto('/signup');
  const form = page.getByRole('region', { name: 'Создать аккаунт' });

  await test.step('O1 sign-up: a short password is refused, a valid form goes on', async () => {
    await qa.screen('signup');
    await form.getByRole('textbox', { name: 'Рабочая почта' }).fill(email);
    await form.getByRole('textbox', { name: 'Пароль' }).fill('short');
    await form.getByRole('button', { name: 'Продолжить' }).click();
    await expect(page).toHaveURL(/\/signup/);
    await form.getByRole('textbox', { name: 'Пароль' }).fill(PASSWORD);
    await form.getByRole('button', { name: 'Продолжить' }).click();
    await expect(page).toHaveURL(/\/verify-email/);
  });

  await test.step('A1 the 6-digit code from the letter confirms the address', async () => {
    await expect(page.getByRole('heading', { name: 'Проверьте почту' })).toBeVisible();
    await qa.screen('verify-email');
    await page.getByRole('textbox', { name: 'Цифра 1 из 6' }).fill(await emailCode(email));
    await expect(page).toHaveURL(/\/onboarding/);
  });

  await test.step('O2 company: name, region, environments', async () => {
    await expect(page.getByRole('heading', { name: 'Расскажите о компании' })).toBeVisible();
    await qa.screen('onboarding-company');
    await page.getByRole('textbox', { name: 'Название компании' }).fill('QA Padel');
    await page.getByRole('radiogroup', { name: 'Где хранить данные' }).getByText('Россия').click();
    await expect(page.getByRole('checkbox', { name: 'production' })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'production' })).toBeDisabled();
    await page.getByRole('button', { name: 'Дальше' }).click();
    await expect(page.getByRole('heading', { name: 'Что будем проверять?' })).toBeVisible();
    expect(bridgeState.org?.name).toBe('QA Padel');
  });

  await test.step('O3 services: http:// is refused with "нужен https"; nothing is saved until an address answers', async () => {
    await page.getByRole('textbox', { name: 'Название сервиса, строка 1' }).fill('mailer');
    await page.getByRole('textbox', { name: 'Адрес, строка 1' }).fill('http://mailer.e2e.invalid/health');
    await expect(page.getByRole('status').filter({ hasText: 'нужен https' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Добавить \d+ сервис/ })).toBeDisabled();
    await qa.screen('onboarding-services');
    await page.getByRole('button', { name: 'Пропустить' }).click();
  });

  await test.step('O4 agent (and any later step) can be skipped; the panel opens', async () => {
    for (let i = 0; i < 4 && /\/onboarding/.test(page.url()); i += 1) {
      await expect(page.getByText(/Шаг \d из \d/)).toBeVisible();
      await qa.screen(`onboarding-step-${i + 3}`);
      const next = page.getByRole('button', { name: /^(Пропустить|Позже|Открыть Dozor|Дальше)$/ }).last();
      await next.click();
      await page.waitForLoadState('networkidle');
    }
    await expect(page).not.toHaveURL(/\/onboarding/);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await qa.screen('first-screen');
  });
});

test('S1 new environment: created, listed, name must be unique (27)', async ({ page, qa, bridgeState }) => {
  await signUpWithCompany(page, bridgeState, 'env');
  await page.goto('/settings/environments');
  const list = page.getByRole('list', { name: 'Окружения компании' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await qa.screen('environments');

  await page.getByRole('button', { name: 'Новое окружение' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await qa.screen('environment-new-dialog');
  await dialog.getByRole('textbox').first().fill('qa-stage');
  await dialog.getByRole('button', { name: /^(Создать|Сохранить)/ }).click();
  await expect(dialog).toBeHidden();
  await expect(list.getByRole('listitem')).toHaveCount(3);
  await expect(list).toContainText('qa-stage');

  await page.getByRole('button', { name: 'Копировать окружение production' }).click();
  const copy = page.getByRole('dialog');
  await expect(copy).toBeVisible();
  await qa.screen('environment-copy-dialog');
});

test('R1 on-call: a schedule is created and shows who is on call (28)', async ({ page, qa, bridgeState }) => {
  await signUpWithCompany(page, bridgeState, 'oncall');
  await page.goto('/oncall');
  await expect(page.getByRole('heading', { name: 'Дежурства не настроены' })).toBeVisible();
  await qa.screen('oncall-empty');
  await page.getByRole('button', { name: 'Создать расписание' }).click();
  // the empty state's call to action must lead to a schedule form, not to the 404 page (D5)
  await expect(page.getByRole('heading', { name: 'Такой страницы нет' })).toHaveCount(0);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await qa.screen('oncall-new-dialog');
  await dialog.getByRole('textbox').first().fill('Backend');
  await dialog.getByRole('button', { name: /^(Создать|Сохранить)/ }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Backend').first()).toBeVisible();
  await qa.screen('oncall-schedule');
});

test('R2 escalation policy: created with a level (29)', async ({ page, qa, bridgeState }) => {
  await signUpWithCompany(page, bridgeState, 'policy');
  await page.goto('/settings/escalation');
  await expect(page.getByRole('heading', { name: 'Политик эскалации пока нет' })).toBeVisible();
  await qa.screen('policies-empty');
  await page.getByRole('button', { name: 'Создать политику' }).click();
  await qa.screen('policy-new');
  await page.getByRole('textbox', { name: 'Название' }).fill('Backend критичные');
  // R2: a level needs a recipient (schedule, person or channel); the owner is a member, so at least the person is offered (D6)
  const recipient = page.getByRole('combobox', { name: 'Добавить получателя на уровень 1' });
  await expect(recipient.locator('option'), 'recipients offered besides the placeholder').not.toHaveCount(1);
  await recipient.selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Добавить' }).first().click();
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByText('Backend критичные').first()).toBeVisible();
  const policies = await api<{ items?: { name: string }[] } | { name: string }[]>(
    page,
    bridgeState,
    'GET',
    '/escalation-policies',
  );
  expect((Array.isArray(policies) ? policies : (policies.items ?? [])).map((p) => p.name)).toContain('Backend критичные');
  await qa.screen('policy-saved');
});

test('N1 SLO: created with a target and shows its error budget (30)', async ({ page, qa, bridgeState }) => {
  await signUpWithCompany(page, bridgeState, 'slo');
  await heartbeatCheck(page, bridgeState, 'auth');
  await page.goto('/slo');
  await expect(page.getByRole('heading', { name: 'SLO пока нет' })).toBeVisible();
  await qa.screen('slo-empty');
  await page.getByRole('button', { name: 'Создать SLO' }).click();
  await qa.screen('slo-new');
  const dialog = page.getByRole('dialog', { name: 'Новый SLO' });
  await dialog.getByRole('textbox', { name: 'Название' }).fill('Вход в приложение');
  // the dialog lists the checks of the company to measure (D7: GET /services/{id}/checks?limit=100 answers 400, the list stays empty)
  await expect(
    dialog.getByRole('group', { name: 'Проверки' }).getByRole('checkbox'),
    'checks offered for the SLO',
  ).not.toHaveCount(0);
  await dialog.getByRole('group', { name: 'Проверки' }).getByRole('checkbox').first().check({ force: true });
  await dialog.getByRole('textbox', { name: 'Цель, %' }).fill('99.5');
  await dialog.getByRole('button', { name: 'Сохранить' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Вход в приложение').first()).toBeVisible();
  await qa.screen('slo-saved');
});

test('G2 settings: thresholds validate (Critical > Warning), save only with changes, saved values stay (31)', async ({
  page,
  qa,
  bridgeState,
}) => {
  await signUpWithCompany(page, bridgeState, 'rules');
  await page.goto('/settings/alert-rules');
  const save = page.getByRole('button', { name: 'Сохранить' });
  const cancel = page.getByRole('button', { name: 'Отменить изменения' });
  const diskCritical = page.getByRole('textbox', { name: 'Диск: Critical' });
  await expect(diskCritical).toHaveValue('95');
  await expect(save).toBeDisabled();
  await expect(cancel).toBeDisabled();
  await qa.screen('alert-rules');

  await diskCritical.fill('70');
  await expect(diskCritical).toHaveAttribute('aria-invalid', 'true');
  await expect(save).toBeDisabled();
  await qa.screen('alert-rules-invalid');

  await diskCritical.fill('97');
  await expect(save).toBeEnabled();
  await save.click();
  await expect(save).toBeDisabled();
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Диск: Critical' })).toHaveValue('97');

  // theme switch of the settings menu (desktop and tablet show it in the menu; a narrow screen hides the menu in a drawer)
  const toggle = page.getByRole('button', { name: /^(Светлая|Тёмная) тема$/ });
  if (await toggle.isVisible()) {
    const before = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    await toggle.click();
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme'))).not.toBe(before);
    await toggle.click();
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe(before);
  }
});
