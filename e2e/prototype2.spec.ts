// Prototype 2 of the handoff (screenshots 24-31, "Dozor - прототип 2.dc.html"): sign-up and onboarding, then the setup screens:
// environment, on-call, escalation policy, SLO, settings (alert rules). Every screen: screenshot + axe, console and network.
// The panel runs as it ships against the real API (T-374 removed the contract bridge). Each test makes its own person and company,
// so the specs rerun on any slot.
// Not covered here: the on-call swap/override of screen 28 (it needs a second member). A schedule is created from the empty state's
// call to action (the new-schedule dialog of R1, T-386).
import {
  api,
  emailCode,
  expect,
  heartbeatCheck,
  itemsOf,
  PASSWORD,
  signUpWithCompany,
  test,
  uniqueEmail,
} from './support/fixtures';

test('sign-up, email code and onboarding (24, 25, 26)', async ({ page, qa, companyState }) => {
  const email = uniqueEmail('p2');
  await page.goto('/signup');
  const form = page.getByRole('region', { name: 'Создать аккаунт' });

  await test.step('O1 sign-up: a short password is refused with its rule, a valid form goes on', async () => {
    await qa.screen('signup');
    await form.getByRole('textbox', { name: 'Рабочая почта' }).fill(email);
    await form.getByRole('textbox', { name: 'Пароль' }).fill('short');
    await form.getByRole('button', { name: 'Продолжить' }).click();
    await expect(page).toHaveURL(/\/signup/);
    await expect(form.getByText(/не короче 12 символов/i).first()).toBeVisible();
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

  await test.step('O2 company: name, region, environments (step 1 of 4)', async () => {
    await expect(page.getByText('Шаг 1 из 4')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Расскажите о компании' })).toBeVisible();
    await qa.screen('onboarding-company');
    await page.getByRole('textbox', { name: 'Название компании' }).fill('QA CompanyApp');
    await expect(page.getByRole('radiogroup', { name: 'Где хранить данные' })).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: 'production' })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'production' })).toBeDisabled();
    await page.getByRole('button', { name: 'Дальше' }).click();
    await expect(page.getByRole('heading', { name: 'Что будем проверять?' })).toBeVisible();
    // the company the wizard created is the account's, as GET /me/orgs answers it (the panel loads the same call, T-374)
    const orgs = await api<{ items: { name: string; role: string }[] }>(page, companyState, 'GET', '/me/orgs');
    expect(orgs.items.map((o) => [o.name, o.role])).toEqual([['QA CompanyApp', 'owner']]);
  });

  await test.step('O3 services (25): http:// is refused with "нужен https"; nothing is saved until an address answers', async () => {
    await expect(page.getByText('Шаг 2 из 4')).toBeVisible();
    await page.getByRole('textbox', { name: 'Название сервиса, строка 1' }).fill('mailer');
    await page.getByRole('textbox', { name: 'Адрес, строка 1' }).fill('http://mailer.e2e.invalid/health');
    await expect(page.getByRole('status').filter({ hasText: 'нужен https' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Добавить \d+ сервис/ })).toBeDisabled();
    await qa.screen('onboarding-services');
    await page.getByRole('button', { name: 'Пропустить' }).click();
  });

  await test.step('O4 agent (26): install methods, token command, can be done later', async () => {
    await expect(page.getByText('Шаг 3 из 4')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Подключите агента' })).toBeVisible();
    const methods = page.getByRole('radiogroup', { name: 'Способ установки' });
    await expect(methods.getByRole('radio', { name: 'Docker' })).toBeChecked();
    await expect(methods.getByRole('radio', { name: 'Kubernetes (Helm)' })).toBeAttached();
    await expect(methods.getByRole('radio', { name: 'Linux бинарник' })).toBeAttached();
    await expect(page.getByRole('textbox', { name: 'Имя агента' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Получить команду' })).toBeVisible();
    await qa.screen('onboarding-agent');
    await page.getByRole('button', { name: 'Позже' }).click();
  });

  await test.step('notifications (step 4 of 4) and the panel opens', async () => {
    await expect(page.getByText('Шаг 4 из 4')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Куда присылать алерты' })).toBeVisible();
    await qa.screen('onboarding-notify');
    await page
      .getByRole('button', { name: /^(Открыть Dozor|Пропустить|Позже)$/ })
      .first()
      .click();
    await expect(page).not.toHaveURL(/\/onboarding/);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await qa.screen('first-screen');
  });
});

test('S1 environments: a new one is created, a duplicate name is refused, a copy rewrites the addresses (27)', async ({
  page,
  qa,
  companyState,
}) => {
  await signUpWithCompany(page, companyState, 'env');
  await heartbeatCheck(page, companyState, 'gateway', 'https://gateway.company.e2e.test/api');
  await page.goto('/settings/environments');
  const list = page.getByRole('list', { name: 'Окружения компании' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await qa.screen('environments');

  await test.step('new environment', async () => {
    await page.getByRole('button', { name: 'Новое окружение' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await qa.screen('environment-new-dialog');
    await dialog.getByRole('textbox', { name: 'Название' }).fill('qa-stage');
    await dialog.getByRole('button', { name: 'Создать окружение' }).click();
    await expect(dialog).toBeHidden();
    await expect(list.getByRole('listitem')).toHaveCount(3);
    await expect(list).toContainText('qa-stage');
  });

  await test.step('the name is unique: "staging" again is refused', async () => {
    await page.getByRole('button', { name: 'Новое окружение' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('textbox', { name: 'Название' }).fill('staging');
    await dialog.getByRole('button', { name: 'Создать окружение' }).click();
    await expect(dialog.getByText(/Окружение с таким (названием|ключом) уже есть/).first()).toBeVisible();
    await expect(dialog).toBeVisible();
    await qa.screen('environment-duplicate');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(list.getByRole('listitem')).toHaveCount(3);
  });

  await test.step('copy of production with the rule {service}.company.e2e.test -> stage.{service}.company.e2e.test', async () => {
    await page.getByRole('button', { name: 'Копировать окружение production' }).click();
    const copy = page.getByRole('dialog');
    await expect(copy).toBeVisible();
    await copy.getByRole('textbox', { name: 'Название новой копии' }).fill('stage');
    await copy.getByRole('textbox', { name: 'Было' }).fill('{service}.company.e2e.test');
    await copy.getByRole('textbox', { name: 'Станет' }).fill('stage.{service}.company.e2e.test');
    await copy.getByRole('button', { name: /^(Показать|Обновить) превью$/ }).click();
    const preview = copy.getByRole('list', { name: 'Пересчитанные адреса сервисов' });
    await expect(preview).toContainText('stage.gateway.company.e2e.test');
    await expect(copy.getByText(/по правилу 1/).first()).toBeVisible();
    await qa.screen('environment-copy-preview');
    await copy.getByRole('button', { name: 'Создать копию' }).click();
    await expect(copy).toBeHidden();
    await expect(list.getByRole('listitem')).toHaveCount(4);
  });
});

test('R1 on-call: the empty state and its call to action create a schedule (28; T-375 D5, T-386)', async ({
  page,
  qa,
  companyState,
}) => {
  await signUpWithCompany(page, companyState, 'oncall');
  // the person is offered by name in the member picker (GET /orgs/{org}/members)
  await api(page, companyState, 'PATCH', '/me', { name: 'Аня Ковалёва' });
  await page.goto('/oncall');
  await expect(page.getByRole('heading', { name: 'Дежурства', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Дежурства не настроены' })).toBeVisible();
  await expect(page.getByText('Без расписания алерты получают все')).toBeVisible();
  // D5 (T-375): the old CTA led to /schedules/new, a 404. Since T-386 it opens the new-schedule dialog on the same page, no route.
  await expect(page.getByRole('link', { name: 'Создать расписание' })).toHaveCount(0);
  const cta = page.getByRole('button', { name: 'Создать расписание' });
  await expect(cta).toBeEnabled();
  await qa.screen('oncall-empty');

  await cta.click();
  const dialog = page.getByRole('dialog', { name: 'Новое расписание' });
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/oncall$/);
  await qa.screen('oncall-new-schedule');
  await dialog.getByRole('textbox', { name: 'Название' }).fill('Backend');
  await dialog.getByRole('combobox', { name: 'Добавить в слой «Основной»' }).selectOption({ label: 'Аня Ковалёва' });
  await dialog.getByRole('button', { name: 'Добавить', exact: true }).click();
  await expect(dialog.getByRole('list', { name: 'Участники слоя «Основной» по порядку' })).toContainText('Аня Ковалёва');
  await dialog.getByRole('button', { name: 'Создать расписание' }).click();

  await expect(dialog).toBeHidden();
  const main = page.getByRole('main');
  // the new schedule is shown at once (the only one: its name, not a switcher), and R1 says who is on call: its only member
  await expect(main.getByText('Backend', { exact: true })).toBeVisible();
  await expect(main.getByText('Сейчас дежурит Аня Ковалёва.')).toBeVisible();
  await expect(main.getByText('Расписание «Backend» создано.')).toBeAttached();
  await expect(main.getByRole('button', { name: 'Новое расписание' })).toBeVisible();
  await qa.screen('oncall-created');
});

test('R1 on-call: a schedule (made through the API) shows who is on call now (28)', async ({ page, qa, companyState }) => {
  await signUpWithCompany(page, companyState, 'oncall-api');
  await api(page, companyState, 'PATCH', '/me', { name: 'Аня Ковалёва' });
  const me = await api<{ id: string }>(page, companyState, 'GET', '/me');
  // the rotation counts from today in Moscow, and the handover weekday must be the anchor's own (anchor_dow_mismatch otherwise)
  const moscow = new Date(Date.now() + 3 * 3_600_000);
  const today = moscow.toISOString().slice(0, 10);
  const isoDow = moscow.getUTCDay() === 0 ? 7 : moscow.getUTCDay();
  await api(page, companyState, 'POST', '/schedules', {
    name: 'Backend',
    team: null,
    timezone: 'Europe/Moscow',
    anchor_date: today,
    handoff_dow: isoDow,
    handoff_time: '10:00',
    layers: [{ kind: 'primary', rotation_days: 7, members: [me.id], offset_days: 0, restrictions: null }],
  });
  await page.goto('/oncall');
  const main = page.getByRole('main');
  await expect(main.getByText('Backend').first()).toBeVisible();
  // R1 "who is on call now": the only member of the primary layer
  await expect(main.getByText('Сейчас дежурит Аня Ковалёва.')).toBeVisible();
  await qa.screen('oncall-schedule');
});

test('R2 escalation policy: created with a level and a recipient (29)', async ({ page, qa, companyState }) => {
  await signUpWithCompany(page, companyState, 'policy');
  await page.goto('/settings/escalation');
  await expect(page.getByRole('heading', { name: 'Политик эскалации пока нет' })).toBeVisible();
  await qa.screen('policies-empty');
  await page.getByRole('button', { name: 'Создать политику' }).click();
  await expect(page.getByRole('heading', { name: 'Новая политика' })).toBeVisible();
  await qa.screen('policy-new');
  await page.getByRole('textbox', { name: 'Название' }).fill('Backend критичные');
  // R2: a level needs a recipient (schedule, person or channel); the owner is a member, so at least the person is offered
  const recipient = page.getByRole('combobox', { name: 'Добавить получателя на уровень 1' });
  await expect(recipient.locator('option'), 'recipients offered besides the placeholder').not.toHaveCount(1);
  await recipient.selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Добавить' }).first().click();
  await expect(page.getByRole('list', { name: 'Получатели уровня 1' }).getByRole('listitem')).not.toContainText(
    'Получателей пока нет',
  );
  // T-388: a policy names where it applies, or says explicitly that it applies nowhere yet (the checkbox is visually hidden: its label)
  const nowhere = page.getByRole('checkbox', { name: 'Пока нигде не применять' });
  await page.getByText('Пока нигде не применять', { exact: true }).click();
  await expect(nowhere).toBeChecked();
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByText('Backend критичные').first()).toBeVisible();
  const policies = itemsOf(
    await api<{ items?: { name: string }[] } | { name: string }[]>(page, companyState, 'GET', '/escalation-policies'),
  );
  expect(policies.map((p) => p.name)).toContain('Backend критичные');
  await qa.screen('policy-saved');
});

test('N1 SLO: the empty state and the new-SLO dialog, which offers the check of the company and saves (30; T-375 D7)', async ({
  page,
  qa,
  companyState,
}) => {
  await signUpWithCompany(page, companyState, 'slo');
  await heartbeatCheck(page, companyState, 'auth');
  await page.goto('/slo');
  await expect(page.getByRole('heading', { name: 'SLO пока нет' })).toBeVisible();
  await qa.screen('slo-empty');
  await page.getByRole('button', { name: 'Создать SLO' }).click();
  const dialog = page.getByRole('dialog', { name: 'Новый SLO' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Название' }).fill('Вход в приложение');
  await expect(dialog.getByRole('radio', { name: 'Доступность' })).toBeChecked();
  await expect(dialog.getByRole('textbox', { name: 'Цель, %' })).toHaveValue('99.9');
  await expect(dialog.getByRole('textbox', { name: 'Окно, дней' })).toHaveValue('30');
  await qa.screen('slo-new');
  // T-375 D7: GET /services/{id}/checks without a query, so the heartbeat check of the company is offered
  const group = dialog.getByRole('group', { name: 'Проверки' });
  await expect(group.getByRole('checkbox')).toHaveCount(1);
  // the box is drawn over a visually hidden input: the label is what a person clicks
  await group.getByText('auth · heartbeat').click();
  await expect(group.getByRole('checkbox', { name: 'auth · heartbeat' })).toBeChecked();
  await dialog.getByRole('button', { name: 'Сохранить' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Вход в приложение').first()).toBeVisible();
  const slos = itemsOf(await api<{ items?: { name: string }[] } | { name: string }[]>(page, companyState, 'GET', '/slos'));
  expect(slos.map((x) => x.name)).toEqual(['Вход в приложение']);
  await qa.screen('slo-saved');
});

test('N1 SLO: an SLO (made through the API) shows its error budget, 216 min for 99.5 % over 30 days (30)', async ({
  page,
  qa,
  companyState,
  request,
}) => {
  await signUpWithCompany(page, companyState, 'slo-api');
  const { serviceId, checkId, pingPath } = await heartbeatCheck(page, companyState, 'auth');
  await api(page, companyState, 'POST', '/slos', {
    name: 'Вход в приложение',
    service_ids: [serviceId],
    sli: { kind: 'availability', check_ids: [checkId] },
    target: 99.5,
    window_days: 30,
  });
  await page.goto('/slo');
  const main = page.getByRole('main');
  await expect(main.getByText('Вход в приложение').first()).toBeVisible();
  // Without a judged run the budget reads "нет данных"; the job pings on every cron fire until a result counts, then the budget shows.
  // BUSINESS_LOGIC 8: budget = (1 - target) x window = 0.005 x 30 x 1440 min = 216 min
  let lastMinute = -1;
  await expect
    .poll(
      async () => {
        const minute = Math.floor(Date.now() / 60_000);
        if (minute !== lastMinute && Date.now() % 60_000 > 2_000) {
          expect((await request.post(pingPath)).status(), 'heartbeat ping').toBeLessThan(300);
          lastMinute = minute;
        }
        await page.reload();
        await expect(main.getByText('Вход в приложение').first()).toBeVisible();
        return main.getByText(/216 мин/).count();
      },
      { message: 'the error budget of 216 min is shown', timeout: 4 * 60_000, intervals: [5_000] },
    )
    .toBeGreaterThan(0);
  await qa.screen('slo-budget');
});

test('G2 settings: thresholds validate (Critical > Warning), save only with changes, saved values stay (31)', async ({
  page,
  qa,
  companyState,
}) => {
  await signUpWithCompany(page, companyState, 'rules');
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
