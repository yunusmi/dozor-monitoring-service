import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '../../app/api/errors';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeOnboardingSource, type FakeOnboarding, type FakeOnboardingOptions } from './fake';
import { apiError, mountWizard, WITH_COMPANY, WITHOUT_COMPANY } from './harness.test-utils';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const click = (el: HTMLElement): void => { fireEvent.click(el); };
const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };
const addBtn = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name: /Добавить \d+ сервис/ });
const anyString: string = expect.any(String) as string;
const button = (name: string | RegExp) => screen.getByRole('button', { name });

async function services(options: FakeOnboardingOptions = {}): Promise<FakeOnboarding> {
  const source = createFakeOnboardingSource(options);
  await mountWizard(source, WITH_COMPANY);
  await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
  return source;
}

function fillRow(n: number, name: string, url: string): void {
  type(screen.getByLabelText(`Название сервиса, строка ${n}`), name);
  type(screen.getByLabelText(`Адрес, строка ${n}`), url);
}

describe('O2 company and environments', () => {
  it('blocks the step until the name and the region are given, and sends nothing meanwhile', async () => {
    const source = createFakeOnboardingSource();
    await mountWizard(source, WITHOUT_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Расскажите о компании' });
    click(button('Дальше'));
    expect(await screen.findByText('Введите название компании')).toBeTruthy();
    expect(screen.getByText('Выберите, где хранить данные')).toBeTruthy();
    expect(source.calls).toEqual([]);
  });

  it('there is no default region: nothing is selected until the person chooses', async () => {
    await mountWizard(createFakeOnboardingSource(), WITHOUT_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Расскажите о компании' });
    for (const radio of screen.getAllByRole('radio', { name: /Россия|Европа/ })) expect((radio as HTMLInputElement).checked).toBe(false);
  });

  it('creates the company with production, the chosen environments and region, then goes to the services', async () => {
    const source = createFakeOnboardingSource();
    await mountWizard(source, WITHOUT_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Расскажите о компании' });
    type(screen.getByLabelText(/Название компании/), 'PadelApp');
    type(screen.getByLabelText(/Часовой пояс/), 'Europe/Moscow');
    click(screen.getByRole('radio', { name: 'Европа' }));
    click(screen.getByRole('checkbox', { name: 'development' }));
    click(button('Дальше'));
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    expect(source.bodies).toEqual([
      {
        name: 'PadelApp',
        region: 'eu',
        timezone: 'Europe/Moscow',
        environments: [{ name: 'production', key: 'production' }, { name: 'staging', key: 'staging' }, { name: 'development', key: 'development' }],
      },
    ]);
    expect(screen.getByText('Шаг 2 из 4')).toBeTruthy();
  });

  it('production cannot be unchecked', async () => {
    await mountWizard(createFakeOnboardingSource(), WITHOUT_COMPANY);
    const prod = await screen.findByRole('checkbox', { name: 'production' });
    expect((prod as HTMLInputElement).disabled).toBe(true);
    expect((prod as HTMLInputElement).checked).toBe(true);
  });

  it('an unknown outcome is retried with the SAME Idempotency-Key and creates one company', async () => {
    let first = true;
    const source = createFakeOnboardingSource({ fail: (call) => { if (call === 'createCompany' && first) { first = false; return new NetworkError(new Error('down'), true); } return null; } });
    await mountWizard(source, WITHOUT_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Расскажите о компании' });
    type(screen.getByLabelText(/Название компании/), 'PadelApp');
    type(screen.getByLabelText(/Часовой пояс/), 'Europe/Moscow');
    click(screen.getByRole('radio', { name: 'Россия' }));
    click(button('Дальше'));
    expect((await screen.findByRole('alert')).textContent).toContain('компания могла быть создана');
    click(button('Дальше'));
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    expect(source.keys).toHaveLength(2);
    expect(source.keys[0]).toBe(source.keys[1]);
  });

  it('says so when the name is taken or the role is too low', async () => {
    for (const [error, text] of [[apiError(409, 'conflict'), 'Измените название'], [apiError(403, 'forbidden'), 'нет права создавать компанию']] as const) {
      const source = createFakeOnboardingSource({ fail: (call) => (call === 'createCompany' ? error : null) });
      await mountWizard(source, WITHOUT_COMPANY);
      await screen.findByRole('heading', { level: 1, name: 'Расскажите о компании' });
      type(screen.getByLabelText(/Название компании/), 'PadelApp');
      type(screen.getByLabelText(/Часовой пояс/), 'Europe/Moscow');
      click(screen.getByRole('radio', { name: 'Россия' }));
      click(button('Дальше'));
      expect((await screen.findByRole('alert')).textContent).toContain(text);
      cleanup();
    }
  });

  it('adds a custom environment and refuses a duplicate', async () => {
    const source = createFakeOnboardingSource();
    await mountWizard(source, WITHOUT_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Расскажите о компании' });
    click(button('своё…'));
    type(screen.getByLabelText('Название окружения'), 'staging');
    click(button('Добавить'));
    expect(await screen.findByText('Такое окружение уже есть')).toBeTruthy();
    type(screen.getByLabelText('Название окружения'), 'QA lab');
    click(button('Добавить'));
    expect(await screen.findByRole('button', { name: 'Убрать окружение QA lab' })).toBeTruthy();
  });
});

describe('O3 first services', () => {
  it('rejects http:// and blocks Next until one address answers', async () => {
    const source = await services();
    const next = addBtn;
    expect(next().disabled).toBe(true);
    fillRow(1, 'mailer', 'http://external.padelapp.club/mailer-api');
    expect(await screen.findByText('нужен https')).toBeTruthy();
    // an address that is refused is never sent to be checked
    expect((button('Проверить все') as HTMLButtonElement).disabled).toBe(true);
    expect(source.calls).toEqual([]);
    expect(next().disabled).toBe(true);
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    expect(await screen.findByText('отвечает · 40 мс')).toBeTruthy();
    expect(source.calls).toContain('probe auth.padelapp.club:443');
    expect(next().disabled).toBe(false);
  });

  it('an address that does not answer keeps Next blocked and is not saved', async () => {
    const source = await services({ down: ['dead.padelapp.club'] });
    fillRow(1, 'dead', 'https://dead.padelapp.club/api');
    click(button('Проверить все'));
    expect(await screen.findByText('не отвечает')).toBeTruthy();
    expect(addBtn().disabled).toBe(true);
    expect(source.calls.some((c) => c.startsWith('createService'))).toBe(false);
  });

  it('editing an answered address makes the answer stale and blocks Next again', async () => {
    await services();
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    type(screen.getByLabelText('Адрес, строка 1'), 'https://auth.padelapp.club/other');
    expect(await screen.findByText('не проверено')).toBeTruthy();
    expect(addBtn().disabled).toBe(true);
  });

  it('a transport failure of the probe is "could not check", never "answers"', async () => {
    await services({ fail: (call) => (call.startsWith('probe') ? new NetworkError(new Error('down')) : null) });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    expect(await screen.findByText('не удалось проверить')).toBeTruthy();
    expect(addBtn().disabled).toBe(true);
  });

  it('saves only the answering rows: a service and an http check each, in production', async () => {
    const source = await services({ down: ['dead.padelapp.club'] });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('+ строка'));
    fillRow(2, 'dead', 'https://dead.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('не отвечает');
    await screen.findByText('отвечает · 40 мс');
    expect(screen.getByText(/1 из 2 отвечают/)).toBeTruthy();
    click(button('Добавить 1 сервис'));
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    expect(source.bodies).toHaveLength(2);
    expect(source.bodies[0]).toEqual({ name: 'auth', type: 'http', envs: [{ env_id: anyString, base_url: 'https://auth.padelapp.club', enabled: true }] });
    expect(source.bodies[1]).toEqual({ kind: 'http', config: { method: 'GET', path: '/api', expect: { status: '2xx' } }, run_from: ['fra', 'hel'] });
    expect(source.calls.filter((c) => c.startsWith('createService'))).toEqual(['createService auth']);
  });

  it('a failed save keeps what was saved and retries only the rest', async () => {
    let failOnce = true;
    const source = await services({ fail: (call) => { if (call === 'createService b' && failOnce) { failOnce = false; return apiError(409, 'conflict'); } return null; } });
    fillRow(1, 'a', 'https://a.padelapp.club');
    click(button('+ строка'));
    fillRow(2, 'b', 'https://b.padelapp.club');
    click(button('Проверить все'));
    await waitFor(() => { expect(screen.getAllByText('отвечает · 40 мс')).toHaveLength(2); });
    click(button('Добавить 2 сервиса'));
    expect(await screen.findByText('сервис с таким названием уже есть')).toBeTruthy();
    expect(screen.getByText(/Часть сервисов не сохранилась/)).toBeTruthy();
    click(button('Добавить 2 сервиса'));
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    expect(source.calls.filter((c) => c === 'createService a')).toHaveLength(1);
    expect(source.calls.filter((c) => c === 'createService b')).toHaveLength(2);
    // the first row was saved completely: its service AND its check exist once
    expect(source.calls.filter((c) => c.startsWith('createCheck') && c.endsWith(' /'))).toHaveLength(2);
  });

  it('pasting a list fills one row per line with names from the hosts', async () => {
    await services();
    const field = screen.getByLabelText('Адрес, строка 1');
    fireEvent.paste(field, { clipboardData: { getData: () => 'https://auth.padelapp.club/api\nhttps://sso.padelapp.club/api\n' } });
    expect(await screen.findByLabelText('Адрес, строка 2')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Название сервиса, строка 1').value).toBe('auth');
    expect(screen.getByLabelText<HTMLInputElement>('Название сервиса, строка 2').value).toBe('sso');
  });

  it('can be skipped', async () => {
    const source = await services();
    click(button('Пропустить'));
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    expect(source.calls).toEqual([]);
  });
});

describe('O4 agent', () => {
  async function agentStep(source = createFakeOnboardingSource()): Promise<FakeOnboarding> {
    await mountWizard(source, WITH_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    click(button('Пропустить'));
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    return source;
  }

  it('can be skipped: the way out is open without an agent', async () => {
    const source = await agentStep();
    expect((button('Открыть Dozor') as HTMLButtonElement).disabled).toBe(false);
    expect((button('Позже') as HTMLButtonElement).disabled).toBe(false);
    expect(source.calls).toEqual([]);
  });

  it('needs a name and an environment before it creates an agent', async () => {
    const source = await agentStep();
    click(button('Получить команду'));
    expect(await screen.findByText('Введите имя агента')).toBeTruthy();
    expect(source.calls).toEqual([]);
  });

  it('shows the command, then waits and shows the connection when the agent comes online', async () => {
    const source = await agentStep();
    type(screen.getByLabelText(/Имя агента/), 'acme-dc-1');
    click(button('Получить команду'));
    const code = await screen.findByLabelText('Команда установки');
    expect(code.textContent).toContain('docker run');
    expect(source.bodies[0]).toEqual({ name: 'acme-dc-1', env_ids: [anyString] });
    expect(screen.getByText('Ждём, когда агент acme-dc-1 подключится…')).toBeTruthy();
    click(screen.getByRole('radio', { name: 'Kubernetes (Helm)' }));
    expect((await screen.findByLabelText('Команда установки')).textContent).toContain('helm install');
    source.connect();
    expect(await screen.findByText('Агент acme-dc-1 подключился')).toBeTruthy();
  });

  it('a failed poll is shown and polling continues', async () => {
    let n = 0;
    const source = createFakeOnboardingSource({ fail: (call) => (call === 'onlineAgents' && (n += 1) === 1 ? new NetworkError(new Error('down')) : null) });
    await agentStep(source);
    type(screen.getByLabelText(/Имя агента/), 'a1');
    click(button('Получить команду'));
    expect(await screen.findByText(/Не удалось проверить связь с агентом/)).toBeTruthy();
    source.connect();
    expect(await screen.findByText('Агент a1 подключился')).toBeTruthy();
    expect(screen.queryByText(/Не удалось проверить связь/)).toBeNull();
  });

  it('only an admin may create an agent: the refusal is said, nothing is shown as created', async () => {
    const source = createFakeOnboardingSource({ fail: (call) => (call.startsWith('createAgent') ? apiError(403, 'forbidden') : null) });
    await agentStep(source);
    type(screen.getByLabelText(/Имя агента/), 'a1');
    click(button('Получить команду'));
    expect((await screen.findByRole('alert')).textContent).toContain('администратор');
    expect(screen.queryByLabelText('Команда установки')).toBeNull();
  });

  it('the discovery card says it is not available yet', async () => {
    await agentStep();
    const card = screen.getByText('Найдено в сети агента').parentElement as HTMLElement;
    expect(within(card).getByText(/Автообнаружение пока недоступно/)).toBeTruthy();
  });
});

// ---- review round 1: nothing is created twice, nothing is left stuck ----

const maybe = (): NetworkError => new NetworkError(new Error('down'), true);

async function fillCompany(): Promise<void> {
  await screen.findByRole('heading', { level: 1, name: 'Расскажите о компании' });
  type(screen.getByLabelText(/Название компании/), 'PadelApp');
  type(screen.getByLabelText(/Часовой пояс/), 'Europe/Moscow');
  click(screen.getByRole('radio', { name: 'Россия' }));
}

async function agentCreated(source: FakeOnboarding, maxWaitMs?: number): Promise<void> {
  await mountWizard(source, WITH_COMPANY, undefined, maxWaitMs);
  await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
  click(button('Пропустить'));
  await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
  type(screen.getByLabelText(/Имя агента/), 'a1');
  click(button('Получить команду'));
}

describe('anti-duplicate paths', () => {
  it('the service is saved but its check fails: the row is frozen and the retry attaches the check to the SAME service', async () => {
    let failOnce = true;
    const source = await services({ fail: (call) => { if (call.startsWith('createCheck') && failOnce) { failOnce = false; return apiError(403, 'forbidden'); } return null; } });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(addBtn());
    expect(await screen.findByText(/сервис добавлен, проверка нет/)).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Адрес, строка 1').disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Название сервиса, строка 1').disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Убрать строку 1' }).disabled).toBe(true);
    click(button('Повторить для всех ожидающих'));
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    expect(source.calls.filter((c) => c.startsWith('createService'))).toEqual(['createService auth']);
    const checks = source.calls.filter((c) => c.startsWith('createCheck'));
    expect(checks).toHaveLength(2);
    expect(checks[0]).toBe(checks[1]);
  });

  it('an unknown outcome of createService is retried with the SAME key', async () => {
    let failOnce = true;
    const source = await services({ fail: (call) => { if (call.startsWith('createService') && failOnce) { failOnce = false; return maybe(); } return null; } });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(addBtn());
    await screen.findByText(/Часть сервисов не сохранилась/);
    click(addBtn());
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    expect(source.keys[0]).toBe(source.keys[1]);
    expect(source.calls.filter((c) => c.startsWith('createService'))).toHaveLength(2);
  });

  it('the company is created but the session reload fails: the retry reloads and never creates a second company', async () => {
    const source = createFakeOnboardingSource();
    const app = await mountWizard(source, WITHOUT_COMPANY, { error: new Error('reload failed') });
    await fillCompany();
    click(button('Дальше'));
    expect(await screen.findByText(/данные профиля не обновились/)).toBeTruthy();
    app.fake.state = { snapshot: WITH_COMPANY };
    click(button('Обновить'));
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    expect(source.calls.filter((c) => c === 'createCompany')).toHaveLength(1);
    // the failed reload is reported by the session, once
    expect(takeUnexpectedErrors()).toHaveLength(1);
  });

  it('after an unknown outcome the company form is frozen; an idempotency conflict is not a new key', async () => {
    let n = 0;
    const source = createFakeOnboardingSource({ fail: (call) => (call === 'createCompany' && (n += 1) === 1 ? apiError(409, 'idempotency_conflict') : null) });
    await mountWizard(source, WITHOUT_COMPANY);
    await fillCompany();
    click(button('Дальше'));
    expect((await screen.findByRole('alert')).textContent).toContain('компания могла быть создана');
    expect(screen.getByLabelText(/Название компании/).matches(':disabled')).toBe(true);
    click(button('Дальше'));
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    expect(source.keys[0]).toBe(source.keys[1]);
  });

  it('after an unknown outcome the agent form is frozen and the retry uses the same key', async () => {
    let n = 0;
    const source = createFakeOnboardingSource({ fail: (call) => (call.startsWith('createAgent') && (n += 1) === 1 ? maybe() : null) });
    await agentCreated(source);
    expect((await screen.findByRole('alert')).textContent).toContain('агент мог быть создан');
    expect(screen.getByLabelText(/Имя агента/).matches(':disabled')).toBe(true);
    click(button('Получить команду'));
    await screen.findByLabelText('Команда установки');
    expect(source.keys[0]).toBe(source.keys[1]);
  });
});

describe('waiting for the agent', () => {
  it('stops after the limit and offers "check again", which asks again', async () => {
    const source = createFakeOnboardingSource();
    await agentCreated(source, 80);
    expect(await screen.findByText(/так и не подключился/)).toBeTruthy();
    const before = source.calls.filter((c) => c === 'onlineAgents').length;
    source.connect();
    click(button('Проверить снова'));
    expect(await screen.findByText('Агент a1 подключился')).toBeTruthy();
    expect(source.calls.filter((c) => c === 'onlineAgents').length).toBeGreaterThan(before);
  });

  it('backs off after failures instead of asking every interval', async () => {
    const source = createFakeOnboardingSource({ fail: (call) => (call === 'onlineAgents' ? new NetworkError(new Error('down')) : null) });
    await agentCreated(source);
    await screen.findByText(/Не удалось проверить связь с агентом/);
    await new Promise((r) => setTimeout(r, 500));
    // constant 20 ms would be about 25 looks; doubling gives about 5
    expect(source.calls.filter((c) => c === 'onlineAgents').length).toBeLessThan(9);
  });

  it('asks nothing while the tab is hidden and resumes when it is shown', async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      const source = createFakeOnboardingSource();
      await agentCreated(source);
      await screen.findByLabelText('Команда установки');
      await new Promise((r) => setTimeout(r, 150));
      expect(source.calls).not.toContain('onlineAgents');
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => { expect(source.calls).toContain('onlineAgents'); });
    } finally {
      Reflect.deleteProperty(document, 'hidden');
    }
  });
});

describe('details', () => {
  it('each step puts the focus on its heading', async () => {
    await mountWizard(createFakeOnboardingSource(), WITHOUT_COMPANY);
    const first = await screen.findByRole('heading', { level: 1, name: 'Расскажите о компании' });
    expect(document.activeElement).toBe(first);
    await fillCompany();
    click(button('Дальше'));
    const second = await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    expect(document.activeElement).toBe(second);
    click(button('Пропустить'));
    const third = await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    expect(document.activeElement).toBe(third);
  });

  it('"Проверить все" is disabled while a probe is running', async () => {
    const source = { ...createFakeOnboardingSource(), probe: () => new Promise<never>(() => undefined) };
    await mountWizard(source, WITH_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('проверяем…');
    expect((button('Проверить все') as HTMLButtonElement).disabled).toBe(true);
  });
});

// ---- T-285: follow-ups of review round 2 ----

describe('follow-ups', () => {
  it('unknown outcome then 409: the name field is editable again', async () => {
    let n = 0;
    const source = createFakeOnboardingSource({ fail: (call) => (call === 'createCompany' ? ((n += 1) === 1 ? maybe() : apiError(409, 'conflict')) : null) });
    await mountWizard(source, WITHOUT_COMPANY);
    await fillCompany();
    click(button('Дальше'));
    await screen.findByText(/компания могла быть создана/);
    expect(screen.getByLabelText(/Название компании/).matches(':disabled')).toBe(true);
    click(button('Дальше'));
    await waitFor(() => { expect(screen.getByLabelText(/Название компании/).matches(':disabled')).toBe(false); });
  });

  it('unknown agent outcome then a definite refusal: the agent form is editable again', async () => {
    let n = 0;
    const source = createFakeOnboardingSource({ fail: (call) => (call.startsWith('createAgent') ? ((n += 1) === 1 ? maybe() : apiError(403, 'forbidden')) : null) });
    await agentCreated(source);
    await screen.findByText(/агент мог быть создан/);
    expect(screen.getByLabelText(/Имя агента/).matches(':disabled')).toBe(true);
    click(button('Получить команду'));
    await waitFor(() => { expect(screen.getByLabelText(/Имя агента/).matches(':disabled')).toBe(false); });
  });

  it('after an unknown createService outcome the row stays locked, so an edit cannot create a second service', async () => {
    let failOnce = true;
    const source = await services({ fail: (call) => { if (call.startsWith('createService') && failOnce) { failOnce = false; return maybe(); } return null; } });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(addBtn());
    await screen.findByText(/Часть сервисов не сохранилась/);
    expect(screen.getByLabelText<HTMLInputElement>('Адрес, строка 1').disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Название сервиса, строка 1').disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Убрать строку 1' }).disabled).toBe(true);
    click(button('Повторить для всех ожидающих'));
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    expect(source.keys[0]).toBe(source.keys[1]);
    expect(source.calls.filter((c) => c.startsWith('createService'))).toEqual(['createService auth', 'createService auth']);
  });

  it('skipping with a service that has no check warns first, the second press skips', async () => {
    const source = await services({ fail: (call) => (call.startsWith('createCheck') ? apiError(403, 'forbidden') : null) });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(addBtn());
    await screen.findByText(/сервис добавлен, проверка нет/);
    click(button('Пропустить'));
    expect(await screen.findByText(/нет проверки или неизвестно/)).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 1, name: 'Подключите агента' })).toBeNull();
    click(button('Всё равно пропустить'));
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    expect(source.calls.filter((c) => c.startsWith('createService'))).toHaveLength(1);
  });

  it('the retry button is outside the status region', async () => {
    await services({ fail: (call) => (call.startsWith('createCheck') ? apiError(403, 'forbidden') : null) });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(addBtn());
    const note = await screen.findByText(/сервис добавлен, проверка нет/);
    const region = note.closest('[role="status"]');
    expect(region).not.toBeNull();
    expect(within(region as HTMLElement).queryByRole('button')).toBeNull();
    expect(button('Повторить для всех ожидающих')).toBeTruthy();
  });
});
