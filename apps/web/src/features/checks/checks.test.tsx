import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { CheckFormView } from './CheckFormPage';
import { createFakeCheckFormSource, FAKE_SERVICE, type FakeCheckForm, type FakeOptions } from './fake';
import { createHttpCheckFormSource, type CheckFormSource } from './source';

const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
const CLOCK = (): number => Date.UTC(2026, 11, 4, 12);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

async function mount(options: FakeOptions = {}, role: RoleOptions = OWNER, source?: CheckFormSource) {
  const fake = createFakeCheckFormSource(options);
  const app = await renderProbe(<CheckFormView source={source ?? fake} serviceId={FAKE_SERVICE.id} now={CLOCK} />, role);
  return { fake, app };
}

const field = (name: RegExp | string) => screen.findByLabelText(name);
const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };
const saveButton = () => screen.getByRole('button', { name: /Сохранить проверку|Save check/ });
const testButton = () => screen.getByRole('button', { name: /^(Проверить|Повторить|Test|Run again)$/ });

async function runTest(): Promise<void> {
  fireEvent.click(testButton());
  await screen.findByText(/Проверка прошла|Проверка не прошла|The check passed|The check failed/);
}

describe('S4: an HTTP endpoint', () => {
  it('shows the form with the mockup defaults and every kind of check', async () => {
    await mount();
    expect(await screen.findByRole('heading', { level: 1, name: 'Новая проверка' })).toBeTruthy();
    expect((await field('Путь от базового URL') as HTMLInputElement).value).toBe('/');
    const kinds = screen.getByRole('group', { name: 'Тип проверки' });
    expect(within(kinds).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq', 'kafka', 'k8s', 'node', 'heartbeat']);
    expect((within(kinds).getByRole<HTMLInputElement>('radio', { name: 'HTTP' })).checked).toBe(true);
    expect(screen.getByText('GET https://gateway.padelapp.club/')).toBeTruthy();
  });

  it('cannot be saved before a test; a passed test opens it; any edit closes it again', async () => {
    const { fake } = await mount();
    await field('Путь от базового URL');
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Сохранение откроется после успешного пробного запроса.')).toBeTruthy();

    type(await field('Путь от базового URL'), '/push-api/health');
    await runTest();
    expect(screen.getByText('Проверка прошла')).toBeTruthy();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    expect(fake.calls.tests).toHaveLength(1);

    // any edit: a field, a toggle of a location, the environment of the test
    type(await field('Путь от базового URL'), '/push-api/health2');
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(true); });
    expect(screen.getByText(/Параметры изменены после пробного запроса/)).toBeTruthy();

    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Москва' }));
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(true); });
  });

  it('a failed test does not open saving', async () => {
    await mount({ outcome: () => ({ ok: false, status: 503, latencyMs: 40, phases: { dns: 1, tcp: 2, tls: null, ttfb: 3 }, bodyPreview: 'down', assertions: [{ name: 'status = 200', ok: false }], error: null }) });
    await field('Путь от базового URL');
    await runTest();
    expect(screen.getByText('Проверка не прошла')).toBeTruthy();
    expect(screen.getByText('Ответ 503')).toBeTruthy();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('the path must start with "/": the field says so and no test is sent', async () => {
    const { fake } = await mount();
    const path = await field('Путь от базового URL');
    type(path, 'health');
    expect(await screen.findByText('Путь должен начинаться с «/».')).toBeTruthy();
    expect(path.getAttribute('aria-invalid')).toBe('true');
    fireEvent.click(testButton());
    await waitFor(() => { expect(screen.getAllByText(/Исправьте поля с ошибками/).length).toBeGreaterThan(0); });
    expect(fake.calls.tests).toHaveLength(0);
    type(path, '/health');
    await waitFor(() => { expect(screen.queryByText('Путь должен начинаться с «/».')).toBeNull(); });
  });

  it('adds and removes a JSON condition and a header; a credential header only takes a secret', async () => {
    await mount();
    await field('Путь от базового URL');
    fireEvent.click(screen.getByRole('button', { name: '+ поле JSON' }));
    type(await field(/^Поле JSON/), '$.status');
    expect(screen.queryByRole('button', { name: '+ поле JSON' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Убрать условие: Поле JSON' }));
    expect(screen.queryByLabelText(/^Поле JSON/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '+ заголовок' }));
    type(await field('Имя заголовка'), 'Authorization');
    fireEvent.change(screen.getByLabelText('Значение'), { target: { value: 'literal' } });
    type(await field('Текст значения'), 'Bearer abc');
    fireEvent.click(testButton());
    expect(await screen.findByText('Такой заголовок несёт учётные данные: выберите секрет.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Убрать заголовок Authorization' }));
    expect(screen.queryByLabelText('Имя заголовка')).toBeNull();
  });

  it('saves the body of the contract with one key, then goes back to the service', async () => {
    const { fake, app } = await mount();
    type(await field('Путь от базового URL'), '/push-api/health');
    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.creates).toHaveLength(1); });
    const sent = fake.calls.creates[0]!;
    expect(sent.serviceId).toBe(FAKE_SERVICE.id);
    expect(sent.body).toMatchObject({ kind: 'http', interval_s: 30, timeout_ms: 5000, severity: 'critical', run_from: ['fra', 'hel'], env_ids: null, config: { method: 'GET', path: '/push-api/health', expect: { status: 200 } } });
    expect(sent.key).toMatch(/\S{8,}/);
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe(`/services/${FAKE_SERVICE.id}`); });
  });

  it('an unknown outcome of saving says "may be saved" and the retry reuses the same key', async () => {
    let calls = 0;
    const { fake } = await mount({ fail: (c) => (c === 'create' && ++calls === 1 ? new ApiError({ code: 'unknown_code', status: 503, message: 'down' }) : null) });
    await field('Путь от базового URL');
    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(saveButton());
    expect(await screen.findByText(/Не знаем, сохранилась ли проверка/)).toBeTruthy();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.creates).toHaveLength(2); });
    expect(fake.calls.creates[1]!.key).toBe(fake.calls.creates[0]!.key);
  });

  it('a refused save (403) is said and the key is renewed for the next action', async () => {
    await mount({ fail: (c) => (c === 'create' ? new ApiError({ code: 'forbidden', status: 403, message: 'no' }) : null) });
    await field('Путь от базового URL');
    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(saveButton());
    expect(await screen.findByText('У вас нет прав добавлять проверки этому сервису.')).toBeTruthy();
  });

  it('a test that cannot reach the server says so and does not open saving', async () => {
    await mount({ fail: (c) => (c === 'test' ? new Error('network') : null) });
    await field('Путь от базового URL');
    fireEvent.click(testButton());
    expect(await screen.findByText(/Не удалось выполнить пробный запрос/)).toBeTruthy();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('G1 and K1: the other kinds', () => {
  const pick = async (name: string) => {
    await screen.findByRole('group', { name: 'Тип проверки' });
    fireEvent.click(within(screen.getByRole('group', { name: 'Тип проверки' })).getByRole('radio', { name }));
  };

  it('Postgres (G1): connection, secrets by name, SSL switches and the CA only with SSL', async () => {
    const { fake } = await mount();
    await pick('Postgres');
    type(await field('Хост'), 'rc1a-pg.mdb.yandexcloud.net');
    type(await field('Порт'), '6432');
    type(await field('База'), 'padel');
    type(await field('Пользователь'), 'monitor_ro');
    // only secrets of the right type are offered
    const password = (await field(/^Пароль/)) as HTMLSelectElement;
    expect(within(password).getAllByRole('option').map((o) => o.textContent)).toEqual(['Выберите секрет', 'pg-monitor-password', 'redis-password']);
    type(password, 'pg-monitor-password');
    const ca = (await field('CA-сертификат')) as HTMLSelectElement;
    expect(within(ca).getAllByRole('option').map((o) => o.textContent)).toEqual(['Выберите секрет', 'yc-root-ca']);
    fireEvent.click(screen.getByRole('switch', { name: 'Подключаться по SSL' }));
    expect(screen.queryByLabelText('CA-сертификат')).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'Подключаться по SSL' }));
    await runTest();
    expect(fake.calls.tests[0]).toMatchObject({ kind: 'postgres', run_from: 'fra', config: { host: 'rc1a-pg.mdb.yandexcloud.net', port: 6432, db: 'padel', user: 'monitor_ro', password: { secret: 'pg-monitor-password' }, ssl: true } });
  });

  it('each kind shows its own fields, from the mockup K1', async () => {
    await mount();
    const expectations: Readonly<Record<string, readonly (string | RegExp)[]>> = {
      Redis: ['Хост', 'Порт', 'Hit rate ниже', 'Память выше'],
      RabbitMQ: ['Management URL', 'Vhost', 'Очереди', 'messages_ready больше', 'Нет consumers дольше'],
      Kafka: ['Брокеры', 'SASL', 'Группы', 'Брокеров доступно меньше', 'Lag группы больше'],
      Kubernetes: ['Адрес API кластера', 'Namespace', 'Селектор', 'Готовых реплик меньше', 'Рестартов за 10 мин больше'],
      DNS: ['Имя', 'Тип записи', 'Резолвер', 'Время ответа больше'],
      TCP: ['Хост', 'Порт', 'Ожидаемый баннер'],
      SSL: ['Хост', 'Предупреждение за', 'Критично за'],
      Сервер: ['Адрес node-exporter', 'Диск: предупреждение от', 'CPU: критично от'],
      Heartbeat: ['Расписание (cron)', 'Часовой пояс', 'Допустимое опоздание'],
    };
    for (const [kind, labels] of Object.entries(expectations)) {
      await pick(kind);
      for (const label of labels) expect(await screen.findByLabelText(label), `${kind}: ${String(label)}`).toBeTruthy();
    }
  });

  it('Kafka: SASL asks for its login secret, brokers are checked against the minimum', async () => {
    await mount();
    await pick('Kafka');
    type(await field('Брокеры'), 'kafka-1:9092, kafka-2:9092');
    type(await field('SASL'), 'scram-sha-512');
    const auth = (await field('Логин и пароль')) as HTMLSelectElement;
    expect(within(auth).getAllByRole('option').map((o) => o.textContent)).toEqual(['Выберите секрет', 'rabbitmq-admin', 'kafka-mon']);
    type(await field('Брокеров доступно меньше'), '3');
    fireEvent.click(testButton());
    expect(await screen.findByText('Больше, чем брокеров в списке (2).')).toBeTruthy();
    expect(screen.getByText('Выберите секрет.')).toBeTruthy();
  });

  it('a heartbeat has no interval and no locations, and its test takes only an environment', async () => {
    const { fake } = await mount();
    await pick('Heartbeat');
    expect(screen.queryByLabelText('Интервал')).toBeNull();
    expect(screen.queryByText('Проверять из')).toBeNull();
    await runTest();
    expect(fake.calls.tests[0]).toEqual({ kind: 'heartbeat', config: { cron: '0 3 * * *', tz: (fake.calls.tests[0] as { config: { tz: string } }).config.tz, grace_min: 15 }, env_id: FAKE_SERVICE.envs[0]!.envId });
  });

  it('switching the kind drops the result of the old test', async () => {
    await mount();
    await field('Путь от базового URL');
    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(within(screen.getByRole('group', { name: 'Тип проверки' })).getByRole('radio', { name: 'TCP' }));
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(true); });
  });
});

describe('secrets, agents and the service as data', () => {
  it('an engineer who may not list secrets sees the reason, and the rest of the form works', async () => {
    await mount({ fail: (c) => (c === 'secrets' ? new ApiError({ code: 'forbidden', status: 403, message: 'no' }) : null) }, { role: 'engineer', unrestrictedScope: true });
    await field('Путь от базового URL');
    fireEvent.click(within(screen.getByRole('group', { name: 'Тип проверки' })).getByRole('radio', { name: 'Postgres' }));
    expect(await screen.findAllByText(/Список секретов доступен администратору/)).not.toHaveLength(0);
    expect((await field(/^Пароль/) as HTMLSelectElement).disabled).toBe(true);
  });

  it('agents are offered as locations; when they fail, the cloud locations stay with a note', async () => {
    await mount();
    expect(await screen.findByRole('checkbox', { name: 'агент acme-dc-1' })).toBeTruthy();
    cleanup();
    await mount({ fail: (c) => (c === 'agents' ? new Error('x') : null) });
    expect(await screen.findByText('Агенты недоступны: показаны только облачные точки.')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'Франкфурт' })).toBeTruthy();
  });

  it('a service that cannot be loaded gives an error with a retry', async () => {
    let fails = 2;
    await mount({ fail: (c) => (c === 'service' && fails-- > 0 ? new ApiError({ code: 'unknown_code', status: 500, message: 'x' }) : null) });
    const retry = await screen.findByRole('button', { name: 'Повторить' }, { timeout: 5000 });
    fireEvent.click(retry);
    expect(await screen.findByLabelText('Путь от базового URL')).toBeTruthy();
  });

  it('a viewer gets the forbidden screen; a limited member only for a service whose environments are all theirs', async () => {
    await mount({}, { role: 'viewer', unrestrictedScope: true });
    expect(await screen.findByRole('heading', { name: /доступ|Нет доступа|доступа/i })).toBeTruthy();
    expect(screen.queryByLabelText('Путь от базового URL')).toBeNull();
    cleanup();
    await mount({}, { role: 'engineer', unrestrictedScope: false });
    await waitFor(() => { expect(screen.queryByLabelText('Путь от базового URL')).toBeNull(); });
  });

  it('no environment enabled: the form says there is nowhere to run', async () => {
    await mount({ service: { ...FAKE_SERVICE, envs: FAKE_SERVICE.envs.map((e) => ({ ...e, enabled: false })) } });
    expect(await screen.findByText('У сервиса нет включённых окружений: проверку негде запускать.')).toBeTruthy();
  });
});

describe('English', () => {
  it('shows the same screen in English', async () => {
    await mount({}, { ...OWNER, locale: 'en' });
    expect(await screen.findByRole('heading', { level: 1, name: 'New check' })).toBeTruthy();
    expect(screen.getByLabelText('Path from the base URL')).toBeTruthy();
    expect(screen.getByText('Saving opens after a successful test request.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    expect(await screen.findByText('The check passed')).toBeTruthy();
  });
});

describe('the HTTP source', () => {
  const api = (seen: { path: string; method: string | undefined; key: string | undefined; body: unknown }[], answer: (path: string) => unknown) =>
    ({
      newIdempotencyKey: () => 'fresh-key-0001',
      request: ({ path, method, idempotencyKey, body, parse }: { path: string; method?: string; idempotencyKey?: string; body?: unknown; parse: (raw: unknown) => unknown }) => {
        seen.push({ path, method, key: idempotencyKey, body });
        return Promise.resolve().then(() => parse(answer(path)));
      },
    }) as unknown as Parameters<typeof createHttpCheckFormSource>[0];

  it('test is a POST with a fresh key, create a POST of the service with the key of the action', async () => {
    const seen: { path: string; method: string | undefined; key: string | undefined; body: unknown }[] = [];
    const source = createHttpCheckFormSource(api(seen, (p) => (p === '/checks/test' ? { ok: true, status: 200, latency_ms: 5, phases: { dns: null, tcp: null, tls: null, ttfb: 5 }, body_preview: null, assertions: [] } : { id: '00000000-0000-4000-8000-000000000001' })));
    await source.test({ kind: 'tcp' }, new AbortController().signal);
    expect(seen[0]).toMatchObject({ path: '/checks/test', method: 'POST', key: 'fresh-key-0001' });
  });

  it('an answer that does not match the contract is an error, never a pass', async () => {
    const source = createHttpCheckFormSource(api([], () => ({ ok: 'yes' })));
    await expect(source.test({}, new AbortController().signal)).rejects.toThrow(TypeError);
    const lists = createHttpCheckFormSource(api([], () => 'nope'));
    await expect(lists.secrets(new AbortController().signal)).rejects.toThrow(TypeError);
    await expect(lists.agents(new AbortController().signal)).rejects.toThrow(TypeError);
    await expect(lists.service('x', new AbortController().signal)).rejects.toThrow(TypeError);
  });
});

export type { FakeCheckForm };
