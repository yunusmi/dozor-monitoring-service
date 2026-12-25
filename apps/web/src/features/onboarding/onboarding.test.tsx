import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '../../app/api/errors';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeAlertingSource, FAKE_CHANNELS } from '../alerting/fake';
import type { AlertingSource } from '../alerting/source';
import { createFakeOnboardingSource, type FakeOnboarding, type FakeOnboardingOptions } from './fake';
import { apiError, mountWizard, WITH_COMPANY, WITHOUT_COMPANY } from './harness.test-utils';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  vi.stubEnv('VITE_DOZOR_REGIONS', undefined);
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

/** After a save the step stays and shows the http answers; "Дальше" goes on to the agent. */
async function nextAfterSave(): Promise<void> {
  click(await screen.findByRole('button', { name: 'Дальше' }));
  await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
}

function fillRow(n: number, name: string, url: string): void {
  type(screen.getByLabelText(`Название сервиса, строка ${n}`), name);
  type(screen.getByLabelText(`Адрес, строка ${n}`), url);
}

describe('O2 company and environments', () => {
  it('blocks the step until the name is given, and sends nothing meanwhile', async () => {
    const source = createFakeOnboardingSource();
    await mountWizard(source, WITHOUT_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Расскажите о компании' });
    click(button('Дальше'));
    expect(await screen.findByText('Введите название компании')).toBeTruthy();
    expect(screen.queryByText('Где хранить данные')).toBeNull();
    expect(source.calls).toEqual([]);
  });

  it('lets the API choose the only region without sending a client-side default', async () => {
    const source = createFakeOnboardingSource();
    await mountWizard(source, WITHOUT_COMPANY);
    type(await screen.findByLabelText(/Название компании/), 'PadelApp');
    expect(screen.queryByRole('radiogroup', { name: 'Где хранить данные' })).toBeNull();
    click(button('Дальше'));
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    expect(source.bodies).toHaveLength(1);
    expect(source.bodies[0]).not.toHaveProperty('region');
  });

  it('requires an explicit choice on a multi-region installation', async () => {
    vi.stubEnv('VITE_DOZOR_REGIONS', 'ru,eu');
    await mountWizard(createFakeOnboardingSource(), WITHOUT_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Расскажите о компании' });
    for (const radio of screen.getAllByRole('radio', { name: /Россия|Европа/ })) expect((radio as HTMLInputElement).checked).toBe(false);
    click(button('Дальше'));
    expect(screen.getByText('Выберите, где хранить данные')).toBeTruthy();
  });

  it('creates the company with production, the chosen environments and region, then goes to the services', async () => {
    vi.stubEnv('VITE_DOZOR_REGIONS', 'ru,eu');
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
    await nextAfterSave();
    expect(source.bodies).toHaveLength(2);
    expect(source.bodies[0]).toEqual({ name: 'auth', type: 'http', envs: [{ env_id: anyString, base_url: 'https://auth.padelapp.club', enabled: true }] });
    // min_locations 1 (Q-20, T-428): with one probe location in v1 a check needing 2 failing locations never confirms a failure
    expect(source.bodies[1]).toEqual({ kind: 'http', config: { method: 'GET', path: '/api', expect: { status: '2xx' } }, run_from: ['fra', 'hel'], min_locations: 1 });
    expect(source.calls.filter((c) => c.startsWith('createService'))).toEqual(['createService auth']);
  });

  it('after the save each row shows the http status and time of a real http probe of ITS service; before it, only tcp is asked', async () => {
    const fake = createFakeOnboardingSource();
    const probes: unknown[] = [];
    await mountWizard({ ...fake, probe: (body, signal) => { probes.push(body); return fake.probe(body, signal); } }, WITH_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    // before the service exists the API runs no http test (T-201: service_id is required for http)
    expect(probes).toEqual([{ kind: 'tcp', config: { host: 'auth.padelapp.club', port: 443 }, env_id: anyString, run_from: 'fra' }]);
    click(button('Добавить 1 сервис'));
    expect(await screen.findByText('добавлен · 200 · 90 мс')).toBeTruthy();
    const serviceId = '00000000-0000-4000-8000-000000001001';
    expect(probes[1]).toEqual({ kind: 'http', config: { method: 'GET', path: '/api', expect: { status: '2xx' } }, env_id: (probes[0] as { env_id: string }).env_id, run_from: 'fra', service_id: serviceId });
    // the probe comes after the service and its check exist
    expect(fake.calls.slice(-3)).toEqual(['createService auth', `createCheck ${serviceId} /api`, `probeHttp ${serviceId} /api`]);
    expect(screen.queryByText(/ответил не 2xx/)).toBeNull();
    await nextAfterSave();
  });

  it('a non-2xx answer is shown with its status and a note; the saved service and check stay', async () => {
    const source = await services({ http: { '/api': { status: 503, latencyMs: 80.4 } } });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(button('Добавить 1 сервис'));
    expect(await screen.findByText('добавлен · 503 · 80 мс')).toBeTruthy();
    expect(screen.getByText(/Адрес ответил не 2xx/)).toBeTruthy();
    expect(source.calls.filter((c) => c.startsWith('createCheck'))).toHaveLength(1);
    expect(source.calls.filter((c) => c.startsWith('probeHttp'))).toHaveLength(1);
    await nextAfterSave();
  });

  it('no http answer, an answer without time and a failed probe are said as such, never as 200', async () => {
    await services({
      http: { '/a': { status: null, latencyMs: null }, '/b': { status: 204, latencyMs: null } },
      fail: (call) => (call.startsWith('probeHttp') && call.endsWith(' /c') ? new NetworkError(new Error('down')) : null),
    });
    fillRow(1, 'a', 'https://a.padelapp.club/a');
    click(button('+ строка'));
    fillRow(2, 'b', 'https://b.padelapp.club/b');
    click(button('+ строка'));
    fillRow(3, 'c', 'https://c.padelapp.club/c');
    click(button('Проверить все'));
    await waitFor(() => { expect(screen.getAllByText('отвечает · 40 мс')).toHaveLength(3); });
    click(button('Добавить 3 сервиса'));
    expect(await screen.findByText('добавлен · нет ответа по HTTP')).toBeTruthy();
    expect(await screen.findByText('добавлен · 204')).toBeTruthy();
    expect(await screen.findByText('добавлен · HTTP-ответ проверить не удалось')).toBeTruthy();
    expect(screen.queryByText(/200/)).toBeNull();
  });

  it('probes run one at a time: an API that refuses a second concurrent probe with 429 refuses none (tcp and http)', async () => {
    const source = await services({ oneProbeAtATime: true });
    const hosts = ['a', 'b', 'c', 'd', 'e'];
    hosts.forEach((h, i) => {
      if (i > 0) click(button('+ строка'));
      fillRow(i + 1, h, `https://${h}.padelapp.club/${h}`);
    });
    click(button('Проверить все'));
    await waitFor(() => { expect(screen.getAllByText('отвечает · 40 мс')).toHaveLength(5); });
    click(button('Добавить 5 сервисов'));
    await waitFor(() => { expect(screen.getAllByText('добавлен · 200 · 90 мс')).toHaveLength(5); });
    expect(source.refused).toEqual([]);
    expect(source.calls.filter((c) => c.startsWith('probe '))).toHaveLength(5);
    expect(source.calls.filter((c) => c.startsWith('probeHttp'))).toHaveLength(5);
  });

  it('a 429 that still comes is waited out and the probe asked again', async () => {
    let refusals = 0;
    const busy = (): ApiError => new ApiError({ code: 'rate_limited', status: 429, message: 'busy' });
    const source = await services({ fail: (call) => (call.startsWith('probe') && (refusals += 1) <= 2 ? busy() : null) });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    expect(await screen.findByText('отвечает · 40 мс')).toBeTruthy();
    expect(source.calls.filter((c) => c === 'probe auth.padelapp.club:443')).toHaveLength(3);
  });

  it('the retries after 429 are bounded: then the row says "could not check" and stays unsaveable', async () => {
    const source = await services({ fail: (call) => (call.startsWith('probe') ? new ApiError({ code: 'rate_limited', status: 429, message: 'busy' }) : null) });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    expect(await screen.findByText('не удалось проверить')).toBeTruthy();
    // the first try and 3 retries (RATE_LIMIT_RETRIES); the API client's own single retry is below this source
    expect(source.calls.filter((c) => c.startsWith('probe'))).toHaveLength(4);
    expect(addBtn().disabled).toBe(true);
  });

  it('leaving the step during a 429 wait stops it: nothing is asked afterwards', async () => {
    const source = createFakeOnboardingSource({ fail: (call) => (call.startsWith('probe') ? new ApiError({ code: 'rate_limited', status: 429, message: 'busy' }) : null) });
    await mountWizard(source, WITH_COMPANY, undefined, undefined, undefined, 60_000);
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await waitFor(() => { expect(source.calls.filter((c) => c.startsWith('probe'))).toHaveLength(1); });
    click(button('Пропустить'));
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    await new Promise((r) => setTimeout(r, 50));
    expect(source.calls.filter((c) => c.startsWith('probe'))).toHaveLength(1);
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
    await nextAfterSave();
    expect(source.calls.filter((c) => c === 'createService a')).toHaveLength(1);
    expect(source.calls.filter((c) => c === 'createService b')).toHaveLength(2);
    // the first row was saved completely: its service AND its check exist once
    expect(source.calls.filter((c) => c.startsWith('createCheck') && c.endsWith(' /'))).toHaveLength(2);
    // each saved service got its http probe once: the retry does not probe the row saved before again
    expect(source.calls.filter((c) => c.startsWith('probeHttp'))).toHaveLength(2);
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

  it('can be skipped: the way out is open without an agent, both buttons lead to step 4', async () => {
    const source = await agentStep();
    expect((button('Дальше: уведомления') as HTMLButtonElement).disabled).toBe(false);
    expect((button('Позже') as HTMLButtonElement).disabled).toBe(false);
    expect(source.calls).toEqual([]);
    click(button('Позже'));
    await screen.findByRole('heading', { level: 1, name: 'Куда присылать алерты' });
    expect(screen.getByText('Шаг 4 из 4')).toBeTruthy();
    expect(source.calls).toEqual([]);
  });

  it('"Дальше: уведомления" opens step 4 of 4', async () => {
    await agentStep();
    expect(screen.getByText('Шаг 3 из 4')).toBeTruthy();
    click(button('Дальше: уведомления'));
    await screen.findByRole('heading', { level: 1, name: 'Куда присылать алерты' });
    expect(screen.getByText('Шаг 4 из 4')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('4');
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

});

// ---- review round 1: nothing is created twice, nothing is left stuck ----

const maybe = (): NetworkError => new NetworkError(new Error('down'), true);

async function fillCompany(): Promise<void> {
  await screen.findByRole('heading', { level: 1, name: 'Расскажите о компании' });
  type(screen.getByLabelText(/Название компании/), 'PadelApp');
  type(screen.getByLabelText(/Часовой пояс/), 'Europe/Moscow');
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
    const source = await services({ fail: (call) => { if (call.startsWith('createCheck') && failOnce) { failOnce = false; return apiError(409, 'conflict'); } return null; } });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(addBtn());
    expect(await screen.findByText('сервис добавлен, проверка нет')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Адрес, строка 1').disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Название сервиса, строка 1').disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Убрать строку 1' }).disabled).toBe(true);
    click(button('Повторить для всех ожидающих'));
    await nextAfterSave();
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
    await nextAfterSave();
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
    await waitFor(() => { expect(document.activeElement).toBe(first); });
    await fillCompany();
    click(button('Дальше'));
    const second = await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    await waitFor(() => { expect(document.activeElement).toBe(second); });
    click(button('Пропустить'));
    const third = await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    await waitFor(() => { expect(document.activeElement).toBe(third); });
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
    await nextAfterSave();
    expect(source.keys[0]).toBe(source.keys[1]);
    expect(source.calls.filter((c) => c.startsWith('createService'))).toEqual(['createService auth', 'createService auth']);
  });

  it('skipping with a service that has no check warns first, the second press skips', async () => {
    const source = await services({ fail: (call) => (call.startsWith('createCheck') ? apiError(409, 'conflict') : null) });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(addBtn());
    await screen.findByText('сервис добавлен, проверка нет');
    click(button('Пропустить'));
    expect(await screen.findByText(/нет проверки или неизвестно/)).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 1, name: 'Подключите агента' })).toBeNull();
    click(button('Всё равно пропустить'));
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    expect(source.calls.filter((c) => c.startsWith('createService'))).toHaveLength(1);
  });

  it('a row whose check failed has no live region of its own: the banner speaks for it; the retry is offered', async () => {
    await services({ fail: (call) => (call.startsWith('createCheck') ? apiError(500, 'internal') : null) });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(addBtn());
    const note = await screen.findByText(/сервис добавлен, проверка нет/);
    expect(note.closest('[role="status"]')).toBeNull();
    // the service IS saved: the banner says the check is missing, not that services were not saved (T-453)
    expect(within(screen.getByRole('alert')).getByText('Сервис добавлен, но его проверка не сохранилась. Нажмите ещё раз, чтобы повторить.')).toBeTruthy();
    expect(screen.queryByText(/Часть сервисов не сохранилась/)).toBeNull();
    expect(button('Повторить для всех ожидающих')).toBeTruthy();
    expect(screen.getAllByRole('status').filter((s) => (s.textContent ?? '').includes('сервис добавлен'))).toEqual([]);
  });

  it('checks of two saved services failed: the banner says so in the plural; with a service not saved it says services are missing', async () => {
    await services({ fail: (call) => (call.startsWith('createCheck') ? apiError(500, 'internal') : null) });
    fillRow(1, 'a', 'https://a.padelapp.club');
    click(button('+ строка'));
    fillRow(2, 'b', 'https://b.padelapp.club');
    click(button('Проверить все'));
    await waitFor(() => { expect(screen.getAllByText('отвечает · 40 мс')).toHaveLength(2); });
    click(button('Добавить 2 сервиса'));
    expect(within(await screen.findByRole('alert')).getByText('Сервисы добавлены, но не все проверки сохранились. Нажмите ещё раз, чтобы повторить только недостающие.')).toBeTruthy();
    cleanup();
    await services({ fail: (call) => (call === 'createService b' ? apiError(500, 'internal') : call.startsWith('createCheck') ? apiError(500, 'internal') : null) });
    fillRow(1, 'a', 'https://a.padelapp.club');
    click(button('+ строка'));
    fillRow(2, 'b', 'https://b.padelapp.club');
    click(button('Проверить все'));
    await waitFor(() => { expect(screen.getAllByText('отвечает · 40 мс')).toHaveLength(2); });
    click(button('Добавить 2 сервиса'));
    expect(within(await screen.findByRole('alert')).getByText(/Часть сервисов не сохранилась/)).toBeTruthy();
  });

  it('rows whose service failed to save have no live region each: the one banner speaks for them', async () => {
    await services({ fail: (call) => (call.startsWith('createService') ? apiError(500, 'internal') : null) });
    fillRow(1, 'a', 'https://a.padelapp.club');
    click(button('+ строка'));
    fillRow(2, 'b', 'https://b.padelapp.club');
    click(button('Проверить все'));
    await waitFor(() => { expect(screen.getAllByText('отвечает · 40 мс')).toHaveLength(2); });
    click(button('Добавить 2 сервиса'));
    const rows = await screen.findAllByText('не сохранён');
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.closest('[role="status"]')).toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(within(screen.getByRole('alert')).getByText(/Часть сервисов не сохранилась/)).toBeTruthy();
  });

  // ---- T-443 (T-391 review): a 403 on the check after the service was saved ----

  it('a 403 on the check: the saved service stays and the text says the check needs a right, not "no right to add services"', async () => {
    const source = await services({ fail: (call) => (call.startsWith('createCheck') ? apiError(403, 'forbidden') : null) });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(addBtn());
    expect(await screen.findByText('Сервис добавлен, но у вас нет права добавить ему проверку.')).toBeTruthy();
    expect(screen.queryByText(/нет права добавлять сервисы/)).toBeNull();
    expect(screen.queryByText(/Часть сервисов не сохранилась/)).toBeNull();
    // the saved service is still shown in its row, frozen, with what is missing
    expect(screen.getByLabelText<HTMLInputElement>('Название сервиса, строка 1').value).toBe('auth');
    expect(screen.getByLabelText<HTMLInputElement>('Адрес, строка 1').value).toBe('https://auth.padelapp.club/api');
    const row = screen.getByText('сервис добавлен; нет права добавить проверку');
    expect(row.closest('[role="status"]')).toBeNull();
    // it would be refused again: no retry, nothing offered to add; the way on is "Дальше", and "Пропустить" does not warn again
    expect(screen.queryByRole('button', { name: 'Повторить для всех ожидающих' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Добавить \d+ сервис/ })).toBeNull();
    expect(screen.getAllByRole('status').map((s) => s.textContent)).toContain('Добавлено сервисов: 1.');
    click(button('Пропустить'));
    expect(screen.queryByText(/нет проверки или неизвестно/)).toBeNull();
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    expect(source.calls.filter((c) => c.startsWith('createService'))).toEqual(['createService auth']);
    expect(source.calls.filter((c) => c.startsWith('createCheck'))).toHaveLength(1);
  });

  it('after a 403 on the check "Дальше" goes on without asking for the check again', async () => {
    const source = await services({ fail: (call) => (call.startsWith('createCheck') ? apiError(403, 'forbidden') : null) });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(addBtn());
    await screen.findByText('Сервис добавлен, но у вас нет права добавить ему проверку.');
    await nextAfterSave();
    expect(source.calls.filter((c) => c.startsWith('createCheck'))).toHaveLength(1);
  });

  it('the summary counts every saved service, the http answers only those with a check', async () => {
    await services({ fail: (call) => (call.startsWith('createCheck') && call.endsWith(' /b') ? apiError(403, 'forbidden') : null) });
    fillRow(1, 'a', 'https://a.padelapp.club/a');
    click(button('+ строка'));
    fillRow(2, 'b', 'https://b.padelapp.club/b');
    click(button('Проверить все'));
    await waitFor(() => { expect(screen.getAllByText('отвечает · 40 мс')).toHaveLength(2); });
    click(button('Добавить 2 сервиса'));
    await screen.findByText('добавлен · 200 · 90 мс');
    await waitFor(() => { expect(screen.getAllByRole('status').map((s) => s.textContent)).toContain('Добавлено сервисов: 2. Отвечают 2xx по HTTP: 1 из 1.'); });
    expect(button('Дальше')).toBeTruthy();
  });

  it('a 403 on the checks of two saved services is said once, in the plural; a 403 on the service itself stays "no right to add services"', async () => {
    await services({ fail: (call) => (call.startsWith('createCheck') ? apiError(403, 'forbidden') : null) });
    fillRow(1, 'a', 'https://a.padelapp.club');
    click(button('+ строка'));
    fillRow(2, 'b', 'https://b.padelapp.club');
    click(button('Проверить все'));
    await waitFor(() => { expect(screen.getAllByText('отвечает · 40 мс')).toHaveLength(2); });
    click(button('Добавить 2 сервиса'));
    expect(await screen.findByText('Сервисы добавлены, но у вас нет права добавить им проверки.')).toBeTruthy();
    expect(screen.getAllByText('сервис добавлен; нет права добавить проверку')).toHaveLength(2);
    cleanup();
    await services({ fail: (call) => (call.startsWith('createService') ? apiError(403, 'forbidden') : null) });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(addBtn());
    expect(await screen.findByText('У вас нет права добавлять сервисы.')).toBeTruthy();
    expect(screen.getByText('не сохранён')).toBeTruthy();
    expect(screen.queryByText(/нет права добавить/)).toBeNull();
  });
});

// ---- T-443 (T-244 review): one live summary for the saved rows, not one region per row ----

describe('O3 announcements', () => {
  const statusTexts = (): string[] => screen.queryAllByRole('status').map((s) => s.textContent ?? '');

  it('saved rows have no live region each; the one summary is held while saving, then says the save and the http answers', async () => {
    const fake = createFakeOnboardingSource({ http: { '/b': { status: 503, latencyMs: 80 } } });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // the second row waits: by then the first one is saved with its check, so a summary that followed the rows would already change
    await mountWizard({
      ...fake,
      createService: async (body, key) => {
        if (body.name === 'b') await held;
        return fake.createService(body, key);
      },
    }, WITH_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    fillRow(1, 'a', 'https://a.padelapp.club/a');
    click(button('+ строка'));
    fillRow(2, 'b', 'https://b.padelapp.club/b');
    click(button('Проверить все'));
    await waitFor(() => { expect(screen.getAllByText('отвечает · 40 мс')).toHaveLength(2); });
    const before = '2 из 2 отвечают Сохраним только отвечающие адреса.';
    expect(statusTexts()).toContain(before);
    click(button('Добавить 2 сервиса'));
    // while the save runs the summary keeps its text: nothing is announced per saved row
    await waitFor(() => { expect(fake.calls.filter((c) => c.startsWith('createCheck'))).toHaveLength(1); });
    expect(document.querySelector('section.ob-step[aria-busy="true"]')).not.toBeNull();
    expect(statusTexts()).toContain(before);
    expect(statusTexts().filter((s) => s.includes('Добавлено сервисов'))).toEqual([]);
    release();
    await screen.findByText('добавлен · 200 · 90 мс');
    await screen.findByText('добавлен · 503 · 80 мс');
    const summary = 'Добавлено сервисов: 2. Отвечают 2xx по HTTP: 1 из 2.';
    await waitFor(() => { expect(statusTexts()).toContain(summary); });
    // the row texts are outside every live region; the summary is the only status that speaks of the saved rows
    for (const text of ['добавлен · 200 · 90 мс', 'добавлен · 503 · 80 мс']) expect(screen.getByText(text).closest('[role="status"]')).toBeNull();
    expect(statusTexts().filter((s) => s.includes('добавлен'))).toEqual([]);
    expect(statusTexts().filter((s) => s.includes('Добавлено сервисов'))).toEqual([summary]);
  });

  it('after the save, while the http answers are asked, the summary says so once', async () => {
    const fake = createFakeOnboardingSource();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await mountWizard({
      ...fake,
      probe: async (body, signal) => {
        if (body.kind === 'http') await held;
        return fake.probe(body, signal);
      },
    }, WITH_COMPANY);
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    fillRow(1, 'auth', 'https://auth.padelapp.club/api');
    click(button('Проверить все'));
    await screen.findByText('отвечает · 40 мс');
    click(button('Добавить 1 сервис'));
    await waitFor(() => { expect(statusTexts()).toContain('Добавлено сервисов: 1. Проверяем HTTP…'); });
    release();
    await waitFor(() => { expect(statusTexts()).toContain('Добавлено сервисов: 1. Отвечают 2xx по HTTP: 1 из 1.'); });
  });
});

// ---- T-244: step 4 of 4, notifications ----

describe('step 4 notifications', () => {
  async function notifyStep(channels: AlertingSource, snapshot = WITH_COMPANY) {
    const app = await mountWizard(createFakeOnboardingSource(), snapshot, undefined, undefined, channels);
    await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
    click(button('Пропустить'));
    await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
    click(button('Дальше: уведомления'));
    await screen.findByRole('heading', { level: 1, name: 'Куда присылать алерты' });
    return app;
  }

  async function noChannels(): Promise<AlertingSource> {
    const channels = createFakeAlertingSource();
    for (const c of FAKE_CHANNELS) await channels.deleteChannel?.(c.id);
    return channels;
  }

  it('lists the company channels from the API and sends a test; a failed delivery says the reason in the words of the settings', async () => {
    const channels = createFakeAlertingSource();
    const real = channels.testChannel.bind(channels);
    const email = FAKE_CHANNELS[3]?.id;
    const test = vi.spyOn(channels, 'testChannel').mockImplementation((id) => (id === email ? Promise.resolve({ ok: false, error: 'the mail server did not accept the test' }) : real(id)));
    await notifyStep(channels);
    const list = await screen.findByRole('list', { name: 'Каналы компании' });
    expect(within(list).getByText('Telegram alerts')).toBeTruthy();
    expect(within(list).getByText('Webhook')).toBeTruthy();
    // a webhook shows its host only, never the URL with its token
    expect(screen.queryByText(/token=FAKE/)).toBeNull();
    click(button('Отправить тестовый алерт в канал Telegram alerts'));
    expect(await screen.findByText('Тестовый алерт отправлен: Telegram alerts.')).toBeTruthy();
    click(button('Отправить тестовый алерт в канал Email'));
    expect(await screen.findByText('Тестовый алерт не доставлен: Email.')).toBeTruthy();
    expect(screen.getByText('Почтовый сервер не принял тест.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('the mail server did not accept the test');
    expect(test.mock.calls.map((c) => c[0])).toEqual([FAKE_CHANNELS[0]?.id, email]);
    // a disabled channel cannot be tested
    expect((button('Отправить тестовый алерт в канал Webhook') as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    ['<b>smtp refused</b>', 'Сервер сообщил причину, которую эта версия приложения не знает. Обновите страницу.'],
    ['the address of the webhook is not allowed for a test (https on port 443 to a public address only)', 'Адрес вебхука не подходит для теста: нужен https и публичный адрес, разрешённый порт: 443.'],
  ])('the test reason %j is never shown as the server sent it', async (error, text) => {
    const channels = createFakeAlertingSource();
    vi.spyOn(channels, 'testChannel').mockResolvedValue({ ok: false, error });
    await notifyStep(channels);
    await screen.findByRole('list', { name: 'Каналы компании' });
    click(button('Отправить тестовый алерт в канал Telegram alerts'));
    expect(await screen.findByText('Тестовый алерт не доставлен: Telegram alerts.')).toBeTruthy();
    expect(screen.getByText(text)).toBeTruthy();
    expect(document.body.textContent).not.toContain(error);
    expect(document.querySelector('b')).toBeNull();
  });

  it('a channel on the shared Dozor bot: the hint is shown, its test says why nothing was sent and hides the raw reason (Q-114)', async () => {
    await notifyStep(createFakeAlertingSource());
    const list = await screen.findByRole('list', { name: 'Каналы компании' });
    // channel 2 has no bot token of its own, channel 1 has one
    expect(within(list).getAllByText('Общий бот: тест не отправляется')).toHaveLength(1);
    click(button('Отправить тестовый алерт в канал Telegram critical'));
    expect(await screen.findByText(/Тест не отправлен: «Telegram critical» работает через общий бот Дозора/)).toBeTruthy();
    expect(screen.queryByText(/Ответ сервера/)).toBeNull();
    expect(screen.queryByText(/shared Dozor bot/)).toBeNull();
    expect(screen.queryByText('Тестовый алерт не доставлен: Telegram critical.')).toBeNull();
  });

  it('a definite refusal of the test (404, 409, 429) says "rejected", never "unknown"', async () => {
    for (const error of [
      new ApiError({ code: 'not_found', status: 404, message: 'not found' }),
      apiError(409, 'conflict'),
      new ApiError({ code: 'rate_limited', status: 429, message: 'busy' }),
    ]) {
      const channels = createFakeAlertingSource();
      vi.spyOn(channels, 'testChannel').mockRejectedValue(error);
      await notifyStep(channels);
      await screen.findByRole('list', { name: 'Каналы компании' });
      click(button('Отправить тестовый алерт в канал Telegram alerts'));
      expect(await screen.findByText('Сервер отклонил тестовый алерт: Telegram alerts.')).toBeTruthy();
      expect(screen.queryByText(/Неизвестно, дошёл ли/)).toBeNull();
      cleanup();
    }
  });

  async function addChannel(name: string): Promise<void> {
    click(button('Добавить канал'));
    const dialog = await screen.findByRole('dialog', { name: 'Новый канал' });
    type(within(dialog).getByLabelText(/Название/), name);
    type(within(dialog).getByLabelText(/ID чата/), '-100500');
    click(within(dialog).getByRole('button', { name: 'Добавить' }));
  }

  it('no channels: says nobody learns of an outage; a channel added through the dialog appears in the list', async () => {
    const channels = await noChannels();
    const create = vi.spyOn(channels, 'createChannel');
    await notifyStep(channels);
    expect(await screen.findByText('Каналов пока нет: о сбое никто не узнает.')).toBeTruthy();
    await addChannel('Дежурный чат');
    expect(await screen.findByText('Канал «Дежурный чат» добавлен: в него будут приходить критические инциденты.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    const list = await screen.findByRole('list', { name: 'Каналы компании' });
    expect(within(list).getByText('Дежурный чат')).toBeTruthy();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toEqual({ type: 'telegram', name: 'Дежурный чат', enabled: true, config: { chat_id: '-100500' } });
  });

  // ---- T-368: the owner's answer to the T-244 question, a new channel gets critical incidents by default ----

  it('a channel added here gets critical incidents: the routes read are written back with that one pair added', async () => {
    const channels = createFakeAlertingSource();
    const before = await channels.getRoutes(new AbortController().signal);
    const put = vi.spyOn(channels, 'putRoutes');
    await notifyStep(channels);
    await screen.findByRole('list', { name: 'Каналы компании' });
    expect(screen.getByText(/Новый канал получает критические инциденты/)).toBeTruthy();
    await addChannel('Дежурный чат');
    await screen.findByText('Канал «Дежурный чат» добавлен: в него будут приходить критические инциденты.');
    const made = (await channels.listChannels(new AbortController().signal)).find((c) => c.name === 'Дежурный чат');
    expect(made).toBeDefined();
    expect(put).toHaveBeenCalledTimes(1);
    // only critical, only the new channel; every other row as it was
    expect(put.mock.calls[0]?.[0]).toEqual([...before, { event: 'critical', channelId: made?.id }]);
    expect(await channels.getRoutes(new AbortController().signal)).toEqual([...before, { event: 'critical', channelId: made?.id }]);
  });

  it('while the routes are written "Добавить канал" waits, so two writes of the whole matrix never race', async () => {
    const channels = await noChannels();
    const real = channels.putRoutes.bind(channels);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(channels, 'putRoutes').mockImplementation(async (next) => { await held; return real(next); });
    await notifyStep(channels);
    await addChannel('Дежурный чат');
    expect(await screen.findByText('Канал «Дежурный чат» добавлен. Включаем для него критические инциденты…')).toBeTruthy();
    expect((button('Добавить канал') as HTMLButtonElement).disabled).toBe(true);
    release();
    await screen.findByText('Канал «Дежурный чат» добавлен: в него будут приходить критические инциденты.');
    expect((button('Добавить канал') as HTMLButtonElement).disabled).toBe(false);
  });

  it('a refused write says the channel is there without critical incidents; the retry writes again and succeeds', async () => {
    const channels = await noChannels();
    const real = channels.putRoutes.bind(channels);
    let n = 0;
    const put = vi.spyOn(channels, 'putRoutes').mockImplementation((next) => ((n += 1) === 1 ? Promise.reject(apiError(409, 'conflict')) : real(next)));
    await notifyStep(channels);
    await addChannel('Дежурный чат');
    expect(await screen.findByText('Канал «Дежурный чат» добавлен, но включить для него критические инциденты не удалось.')).toBeTruthy();
    expect(screen.getByText('Настройте маршруты в разделе «Уведомления».')).toBeTruthy();
    expect(screen.queryByText(/будут приходить критические инциденты/)).toBeNull();
    click(button('Включить критические инциденты ещё раз'));
    await screen.findByText('Канал «Дежурный чат» добавлен: в него будут приходить критические инциденты.');
    expect(put).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Включить критические инциденты ещё раз' })).toBeNull();
    expect((await channels.getRoutes(new AbortController().signal)).filter((r) => r.event === 'critical')).toHaveLength(1);
  });

  it('a 403 on the write says there is no right and offers no retry', async () => {
    const channels = await noChannels();
    vi.spyOn(channels, 'putRoutes').mockRejectedValue(apiError(403, 'forbidden'));
    await notifyStep(channels);
    await addChannel('Дежурный чат');
    expect(await screen.findByText('Канал «Дежурный чат» добавлен, но нет права включить для него критические инциденты.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Включить критические инциденты ещё раз' })).toBeNull();
  });

  it('an unknown outcome never says "turned on"; the retry reads again and does not add the pair twice', async () => {
    const channels = await noChannels();
    const real = channels.putRoutes.bind(channels);
    let n = 0;
    // the first write reaches the server, but its answer is lost
    const put = vi.spyOn(channels, 'putRoutes').mockImplementation(async (next) => {
      const saved = await real(next);
      if ((n += 1) === 1) throw new NetworkError(new Error('down'), true);
      return saved;
    });
    await notifyStep(channels);
    await addChannel('Дежурный чат');
    expect(await screen.findByText('Канал «Дежурный чат» добавлен. Неизвестно, включились ли для него критические инциденты: проверьте в разделе «Уведомления».')).toBeTruthy();
    expect(screen.queryByText(/будут приходить критические инциденты/)).toBeNull();
    click(button('Включить критические инциденты ещё раз'));
    await screen.findByText('Канал «Дежурный чат» добавлен: в него будут приходить критические инциденты.');
    // the pair was already there: nothing written the second time
    expect(put).toHaveBeenCalledTimes(1);
    expect((await channels.getRoutes(new AbortController().signal)).filter((r) => r.event === 'critical')).toHaveLength(1);
  });

  it('a full routing matrix writes nothing and says so (contract limit)', async () => {
    const channels = await noChannels();
    const full = Array.from({ length: 2000 }, (_, i) => ({ event: 'warning', channelId: `c${String(i)}` }));
    vi.spyOn(channels, 'getRoutes').mockResolvedValue(full);
    const put = vi.spyOn(channels, 'putRoutes');
    await notifyStep(channels);
    await addChannel('Дежурный чат');
    expect(await screen.findByText('Канал «Дежурный чат» добавлен, но в маршрутах уведомлений нет места: критические инциденты для него не включены.')).toBeTruthy();
    expect(put).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Включить критические инциденты ещё раз' })).toBeNull();
  });

  it('a 403 on the channel list says "no access" without a useless retry', async () => {
    const channels = createFakeAlertingSource();
    const list = vi.spyOn(channels, 'listChannels').mockRejectedValue(apiError(403, 'forbidden'));
    await notifyStep(channels);
    expect(await screen.findByText('Нет доступа к каналам компании.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('a 5xx on the channel list is said with a retry that asks again', async () => {
    const channels = createFakeAlertingSource();
    const real = channels.listChannels.bind(channels);
    let n = 0;
    // the first read and its one automatic retry fail, the asked retry succeeds
    const list = vi.spyOn(channels, 'listChannels').mockImplementation((signal) => ((n += 1) <= 2 ? Promise.reject(apiError(500, 'internal')) : real(signal)));
    await notifyStep(channels);
    expect(await screen.findByText('Не удалось загрузить каналы.', undefined, { timeout: 4000 })).toBeTruthy();
    click(button('Повторить'));
    expect(await screen.findByRole('list', { name: 'Каналы компании' })).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('a member below admin sees the channels but cannot add or test; the step says who can', async () => {
    const company = WITH_COMPANY.companies[0];
    if (company === undefined) throw new Error('fixture');
    await notifyStep(createFakeAlertingSource(), { ...WITH_COMPANY, companies: [{ ...company, role: 'engineer' }] });
    await screen.findByRole('list', { name: 'Каналы компании' });
    expect(screen.getByText('Каналы подключает администратор компании.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Добавить канал' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Отправить тестовый алерт/ })).toBeNull();
  });

  it('a refused test says so; "Открыть Dozor" and "Позже" leave the wizard', async () => {
    for (const leave of ['Открыть Dozor', 'Позже']) {
      const channels = createFakeAlertingSource();
      vi.spyOn(channels, 'testChannel').mockRejectedValue(apiError(403, 'forbidden'));
      const app = await notifyStep(channels);
      await screen.findByRole('list', { name: 'Каналы компании' });
      click(button('Отправить тестовый алерт в канал Telegram alerts'));
      expect(await screen.findByText('Нет права отправлять тестовый алерт: Telegram alerts.')).toBeTruthy();
      expect(app.app.router.state.location.pathname).not.toBe('/');
      click(button(leave));
      await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/'); });
      expect(screen.queryByRole('heading', { level: 1, name: 'Куда присылать алерты' })).toBeNull();
      cleanup();
    }
  });

  it('each channel row says its type, where it sends and, for Telegram, the shared or own bot, as the settings do (G3)', async () => {
    await notifyStep(createFakeAlertingSource());
    const list = await screen.findByRole('list', { name: 'Каналы компании' });
    const row = (name: string): HTMLElement => {
      const item = within(list).getAllByText(name)[0]?.closest('li') ?? null;
      if (item === null) throw new Error(`no row ${name}`);
      return item;
    };
    expect(within(row('Telegram alerts')).getByText('Telegram · -100200300 · топик 4 · свой бот')).toBeTruthy();
    expect(within(row('Telegram critical')).getByText('Telegram · -100200300 · топик 7 · общий бот Дозора')).toBeTruthy();
    expect(within(row('Email')).getByText(/^Email · /)).toBeTruthy();
    expect(within(row('Webhook')).getByText(/^Webhook · .* · подпись HMAC$/)).toBeTruthy();
    // a push channel has nothing to show but its type
    expect(within(row('Push')).getAllByText('Push')).toHaveLength(2);
    expect(screen.queryByText(/token=FAKE|tg-bot|hook-hmac/)).toBeNull();
  });

  it('a test with an unknown outcome never says "sent"', async () => {
    const channels = createFakeAlertingSource();
    vi.spyOn(channels, 'testChannel').mockRejectedValue(new NetworkError(new Error('down'), true));
    await notifyStep(channels);
    await screen.findByRole('list', { name: 'Каналы компании' });
    click(button('Отправить тестовый алерт в канал Telegram alerts'));
    expect(await screen.findByText('Неизвестно, дошёл ли тестовый алерт: Telegram alerts.')).toBeTruthy();
    expect(screen.queryByText(/Тестовый алерт отправлен/)).toBeNull();
  });
});
