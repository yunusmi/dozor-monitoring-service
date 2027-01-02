import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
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
    expect(screen.getByText('GET https://gateway.acme.test/')).toBeTruthy();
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

  it('T-455: a location or an environment unticked and ticked again keeps the passed test (same sets, same run)', async () => {
    const { fake } = await mount();
    await field('Путь от базового URL');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Москва' }));
    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    for (const name of ['Хельсинки', 'production']) {
      const box = screen.getByRole<HTMLInputElement>('checkbox', { name });
      fireEvent.click(box);
      await waitFor(() => { expect(box.checked).toBe(false); });
      expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(box);
      await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    }
    expect(fake.calls.tests).toHaveLength(1);
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.creates).toHaveLength(1); });
    // the order of what is sent follows the clicks; nothing reads it as more than a set
    expect(fake.calls.creates[0]!.body).toMatchObject({ run_from: ['fra', 'msk', 'hel'], env_ids: null });
  });

  it('T-456: the default test location follows the CLOUD_REGIONS order, so unticking and ticking the first one keeps it and the test', async () => {
    const { fake } = await mount();
    await field('Путь от базового URL');
    // three locations, so that "Откуда" stays a choice while one of them is unticked
    fireEvent.click(screen.getByRole('checkbox', { name: 'Москва' }));
    const from = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Откуда' });
    await waitFor(() => { expect(from().value).toBe('fra'); });
    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    const box = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Франкфурт' });
    fireEvent.click(box);
    await waitFor(() => { expect(from().value).toBe('hel'); });
    fireEvent.click(box);
    // ticked again it sits last in run_from, yet it is the default again: the same run, Save stays open
    await waitFor(() => { expect(from().value).toBe('fra'); });
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    expect(fake.calls.tests).toHaveLength(1);
  });

  it('T-455: an unknown outcome does not lock the form while the lists are read again', async () => {
    let creates = 0;
    let reads = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const fake = createFakeCheckFormSource({ fail: (c) => (c === 'create' && ++creates === 1 ? new ApiError({ code: 'unknown_code', status: 503, message: 'down' }) : null) });
    const slow: CheckFormSource = {
      ...fake,
      // the first read shows the form; the re-read after the unknown outcome hangs until released
      service: async (...args) => {
        if (++reads > 1) await held;
        return fake.service(...args);
      },
    };
    await mount({}, OWNER, slow);
    await field('Путь от базового URL');
    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(saveButton());
    expect(await screen.findByText(/Возможно, она уже сохранена/)).toBeTruthy();
    await waitFor(() => { expect(reads).toBe(2); });
    // the re-read is still running: saving again is possible now, with the same key
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.creates).toHaveLength(2); });
    expect(fake.calls.creates[1]!.key).toBe(fake.calls.creates[0]!.key);
    release();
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

  const UNKNOWN: readonly (readonly [string, () => Error])[] = [
    ['503', () => new ApiError({ code: 'unknown_code', status: 503, message: 'down' })],
    ['408', () => new ApiError({ code: 'unknown_code', status: 408, message: 'slow' })],
    ['idempotency_in_progress', () => new ApiError({ code: 'idempotency_in_progress', status: 409, message: 'busy' })],
    ['mayHaveBeenApplied', () => new ApiError({ code: 'unknown_code', status: 400, message: 'x', mayHaveBeenApplied: true })],
    ['a 201 that cannot be read (invalid_response)', () => new ApiError({ code: 'invalid_response', status: 201, message: 'bad', mayHaveBeenApplied: true })],
    ['a network error', () => new Error('network')],
  ];

  async function savedOnce(options: FakeOptions) {
    const m = await mount(options);
    await field('Путь от базового URL');
    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(saveButton());
    return m;
  }

  it.each(UNKNOWN)('an unknown outcome of saving (%s) says "may be saved" and the retry reuses the same key', async (_name, make) => {
    let calls = 0;
    const m = await savedOnce({ fail: (c) => (c === 'create' && ++calls === 1 ? make() : null) });
    expect(await screen.findByText(/Возможно, она уже сохранена/)).toBeTruthy();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(saveButton());
    await waitFor(() => { expect(m.fake.calls.creates).toHaveLength(2); });
    expect(m.fake.calls.creates[1]!.key).toBe(m.fake.calls.creates[0]!.key);
  });

  it('a definite refusal (400) is said and the next save gets a NEW key', async () => {
    let calls = 0;
    const m = await savedOnce({ fail: (c) => (c === 'create' && ++calls === 1 ? new ApiError({ code: 'validation_failed', status: 400, message: 'no' }) : null) });
    expect(await screen.findByText(/Сервер не принял проверку/)).toBeTruthy();
    expect(screen.queryByText(/Возможно, она уже сохранена/)).toBeNull();
    fireEvent.click(saveButton());
    await waitFor(() => { expect(m.fake.calls.creates).toHaveLength(2); });
    expect(m.fake.calls.creates[1]!.key).not.toBe(m.fake.calls.creates[0]!.key);
  });

  it('an unreadable 4xx (invalid_response, not applied) is a definite refusal: its text and a NEW key', async () => {
    let calls = 0;
    const m = await savedOnce({ fail: (c) => (c === 'create' && ++calls === 1 ? new ApiError({ code: 'invalid_response', status: 400, message: 'html', mayHaveBeenApplied: false }) : null) });
    expect(await screen.findByText(/Сервер не принял проверку/)).toBeTruthy();
    expect(screen.queryByText(/Возможно, она уже сохранена/)).toBeNull();
    fireEvent.click(saveButton());
    await waitFor(() => { expect(m.fake.calls.creates).toHaveLength(2); });
    expect(m.fake.calls.creates[1]!.key).not.toBe(m.fake.calls.creates[0]!.key);
  });

  it.each(['forbidden', 'env_scope_denied', 'insufficient_scope'] as const)('a refused save (403 %s) is shown in place and the form stays', async (code) => {
    await savedOnce({ fail: (c) => (c === 'create' ? new ApiError({ code, status: 403, message: 'no' }) : null) });
    expect(await screen.findByText('У вас нет прав добавлять проверки этому сервису.')).toBeTruthy();
    expect(screen.queryByText(/Сервер не принял проверку/)).toBeNull();
    expect(screen.getByLabelText('Путь от базового URL')).toBeTruthy();
  });

  it.each(['env_scope_denied', 'insufficient_scope'] as const)('a test refused for scope (%s) says "no rights"', async (code) => {
    await mount({ fail: (c) => (c === 'test' ? new ApiError({ code, status: 403, message: 'no' }) : null) });
    await field('Путь от базового URL');
    fireEvent.click(testButton());
    expect(await screen.findByText('У вас нет прав запускать проверки.')).toBeTruthy();
  });

  it('a service read refused for scope (env_scope_denied) is the forbidden screen, not a retry', async () => {
    await mount({ fail: (c) => (c === 'service' ? new ApiError({ code: 'env_scope_denied', status: 403, message: 'no' }) : null) });
    expect(await screen.findByRole('heading', { name: /доступ/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
  });

  it('a failed refresh of the service after a 503 save keeps the draft and the key', async () => {
    let creates = 0;
    let reads = 0;
    const m = await mount({
      fail: (c) => {
        if (c === 'create') return ++creates === 1 ? new ApiError({ code: 'unknown_code', status: 503, message: 'down' }) : null;
        if (c === 'service') return ++reads > 1 ? new ApiError({ code: 'validation_failed', status: 400, message: 'x' }) : null;
        return null;
      },
    });
    type(await field('Путь от базового URL'), '/keep-me');
    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(saveButton());
    expect(await screen.findByText(/Не удалось обновить данные сервиса/)).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Путь от базового URL').value).toBe('/keep-me');
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(saveButton());
    await waitFor(() => { expect(m.fake.calls.creates).toHaveLength(2); });
    expect(m.fake.calls.creates[1]!.key).toBe(m.fake.calls.creates[0]!.key);
  });

  it('a test answer that arrives after an edit does not unlock Save', async () => {
    const fake = createFakeCheckFormSource();
    // deferreds the fake resolves itself: the request has started / is held / has answered
    const deferred = (): { promise: Promise<void>; resolve: () => void } => {
      let resolve: () => void = () => undefined;
      const promise = new Promise<void>((r) => { resolve = r; });
      return { promise, resolve };
    };
    const started = deferred();
    const gate = deferred();
    const answered = deferred();
    const slow: CheckFormSource = {
      ...fake,
      test: async (body, signal) => {
        started.resolve();
        const answer = await fake.test(body, signal);
        await gate.promise;
        answered.resolve();
        return answer;
      },
    };
    await mount({}, OWNER, slow);
    const path = await field('Путь от базового URL');
    fireEvent.click(testButton());
    await started.promise;
    type(path, '/changed');
    await act(async () => {
      gate.resolve();
      await answered.promise;
    });
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('a change of a secret or of a header after a passed test resets it', async () => {
    await mount();
    fireEvent.click(within(await screen.findByRole('group', { name: 'Тип проверки' })).getByRole('radio', { name: 'Postgres' }));
    type(await field('Хост'), 'pg.internal');
    type(await field('База'), 'companyapp');
    type(await field('Пользователь'), 'monitor_ro');
    type(await field(/^Пароль/), 'pg-monitor-password');
    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    type(await field(/^Пароль/), 'redis-password');
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(true); });

    fireEvent.click(within(screen.getByRole('group', { name: 'Тип проверки' })).getByRole('radio', { name: 'HTTP' }));
    await runTest();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
    fireEvent.click(screen.getByRole('button', { name: '+ заголовок' }));
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(true); });
  });

  it('a header problem is shown at the value, not at the name', async () => {
    await mount();
    await field('Путь от базового URL');
    fireEvent.click(screen.getByRole('button', { name: '+ заголовок' }));
    type(await field('Имя заголовка'), 'X-Trace');
    fireEvent.click(testButton());
    const secret = await field('Секрет');
    await waitFor(() => { expect(secret.getAttribute('aria-invalid')).toBe('true'); });
    expect(screen.getByLabelText('Имя заголовка').getAttribute('aria-invalid')).toBeNull();
  });

  it('warns when a literal header value looks like a credential', async () => {
    await mount();
    await field('Путь от базового URL');
    fireEvent.click(screen.getByRole('button', { name: '+ заголовок' }));
    type(await field('Имя заголовка'), 'X-Trace');
    fireEvent.change(screen.getByLabelText('Значение'), { target: { value: 'literal' } });
    type(await field('Текст значения'), 'Bearer abc');
    expect(await screen.findByText(/Похоже на ключ доступа/)).toBeTruthy();
  });

  it('a test that cannot reach the server says so and does not open saving', async () => {
    await mount({ fail: (c) => (c === 'test' ? new Error('network') : null) });
    await field('Путь от базового URL');
    fireEvent.click(testButton());
    expect(await screen.findByText(/Не удалось выполнить пробный запрос/)).toBeTruthy();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('answers to the test request and the fieldsets', () => {
  it('429 and 404 of the test have their own texts', async () => {
    await mount({ fail: (c) => (c === 'test' ? new ApiError({ code: 'rate_limited', status: 429, message: 'slow down' }) : null) });
    await field('Путь от базового URL');
    fireEvent.click(testButton());
    expect(await screen.findByText(/Слишком много пробных запросов/)).toBeTruthy();
    cleanup();
    await mount({ fail: (c) => (c === 'test' ? new ApiError({ code: 'not_found', status: 404, message: 'gone' }) : null) });
    await field('Путь от базового URL');
    fireEvent.click(testButton());
    expect(await screen.findByText(/Сервис или окружение не найдены/)).toBeTruthy();
  });

  it('a field the server names is marked at its control', async () => {
    await mount({ fail: (c) => (c === 'test' ? new ApiError({ code: 'validation_failed', status: 422, message: 'bad', field: 'body.config.path' }) : null) });
    const path = await field('Путь от базового URL');
    fireEvent.click(testButton());
    expect(await screen.findByText('Сервер не принял это значение.')).toBeTruthy();
    expect(path.getAttribute('aria-invalid')).toBe('true');
    type(path, '/other');
    await waitFor(() => { expect(screen.queryByText('Сервер не принял это значение.')).toBeNull(); });
  });

  it('with no location chosen the fieldset of locations is focused', async () => {
    await mount();
    await field('Путь от базового URL');
    for (const name of ['Франкфурт', 'Хельсинки']) fireEvent.click(screen.getByRole('checkbox', { name }));
    fireEvent.click(testButton());
    await waitFor(() => { expect(document.activeElement?.tagName).toBe('FIELDSET'); });
  });

  it('an agent that serves none of the chosen environments is not offered and is dropped', async () => {
    await mount();
    const agent = await screen.findByRole('checkbox', { name: 'агент acme-dc-1' });
    fireEvent.click(agent);
    expect((agent as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'production' }));
    await waitFor(() => { expect(screen.queryByRole('checkbox', { name: 'агент acme-dc-1' })).toBeNull(); });
    fireEvent.click(screen.getByRole('checkbox', { name: 'production' }));
    expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: 'агент acme-dc-1' })).checked).toBe(false);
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
    type(await field('Хост'), 'pg-main.db.acme.test');
    type(await field('Порт'), '6432');
    type(await field('База'), 'companyapp');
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
    expect(fake.calls.tests[0]).toMatchObject({ kind: 'postgres', service_id: FAKE_SERVICE.id, run_from: 'fra', config: { host: 'pg-main.db.acme.test', port: 6432, db: 'companyapp', user: 'monitor_ro', password: { secret: 'pg-monitor-password' }, ssl: true } });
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
    expect(fake.calls.tests[0]).toEqual({ kind: 'heartbeat', config: { cron: '0 3 * * *', tz: (fake.calls.tests[0] as { config: { tz: string } }).config.tz, grace_min: 15 }, service_id: FAKE_SERVICE.id, env_id: FAKE_SERVICE.envs[0]!.envId });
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

  const B1 = '00000000-0000-4000-8000-0000000000b1';
  const B2 = '00000000-0000-4000-8000-0000000000b2';
  const inEnvs = (...ids: string[]) => ({ ...FAKE_SERVICE, envs: ids.map((envId) => ({ envId, baseUrl: 'https://x.example', enabled: true })) });

  it('a viewer gets the forbidden screen', async () => {
    await mount({}, { role: 'viewer', unrestrictedScope: true });
    expect(await screen.findByRole('heading', { name: /доступ/i })).toBeTruthy();
    expect(screen.queryByLabelText('Путь от базового URL')).toBeNull();
  });

  it('a limited member gets the forbidden screen for a service outside their environments, or only partly inside', async () => {
    await mount({}, { role: 'engineer', unrestrictedScope: false });
    expect(await screen.findByRole('heading', { name: /доступ/i })).toBeTruthy();
    expect(screen.queryByLabelText('Путь от базового URL')).toBeNull();
    cleanup();
    await mount({ service: inEnvs(B1, '00000000-0000-4000-8000-0000000000e9') }, { role: 'engineer', unrestrictedScope: false });
    expect(await screen.findByRole('heading', { name: /доступ/i })).toBeTruthy();
    expect(screen.queryByLabelText('Путь от базового URL')).toBeNull();
  });

  it('a limited member whose scope covers all the environments of the service sees the form', async () => {
    await mount({ service: inEnvs(B1, B2) }, { role: 'engineer', unrestrictedScope: false });
    expect(await screen.findByLabelText('Путь от базового URL')).toBeTruthy();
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
    const source = createHttpCheckFormSource(api(seen, (p) => (p === '/checks/test' ? { ok: true, status: 200, latency_ms: 5, phases: { dns: null, tcp: null, tls: null, ttfb: 5 }, body_preview: null, assertions: [] } : { id: '00000000-0000-4000-8000-000000000001', service_id: '00000000-0000-4000-8000-000000000a01', kind: 'tcp', config: { host: 'h', port: 1 }, interval_s: 30, timeout_ms: 5000, severity: 'critical', run_from: ['fra'], env_ids: null, flap_n: 2, flap_m: 3, min_locations: 1, created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-01T10:00:00Z' })));
    await source.test({ kind: 'tcp' }, new AbortController().signal);
    expect(seen[0]).toMatchObject({ path: '/checks/test', method: 'POST', key: 'fresh-key-0001' });
    const created = await source.create('svc 1', { kind: 'tcp', config: { host: 'h', port: 1 }, severity: 'critical' }, 'action-key-0001');
    expect(created.id).toBe('00000000-0000-4000-8000-000000000001');
    expect(seen[1]).toMatchObject({ path: '/services/svc%201/checks', method: 'POST', key: 'action-key-0001' });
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

describe('the test request as the API serves it (T-167)', () => {
  const agentBox = () => screen.getByRole('checkbox', { name: 'агент acme-dc-1' });

  it('sends the service of the form with every test', async () => {
    const { fake } = await mount();
    await field('Путь от базового URL');
    await runTest();
    expect(fake.calls.tests[0]).toMatchObject({ kind: 'http', service_id: FAKE_SERVICE.id, env_id: FAKE_SERVICE.envs[0]!.envId, run_from: 'fra' });
  });

  /** The agent is the only location of the check (the defaults are Frankfurt and Helsinki), so the test runs through it. */
  const onlyTheAgent = (): void => {
    fireEvent.click(agentBox());
    fireEvent.click(screen.getByRole('checkbox', { name: 'Франкфурт' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Хельсинки' }));
  };
  const OLD_409_TEXT = /через агента пока недоступен/;

  it('T-419: a test through an agent runs on the agent (200) and a passed one opens saving; the old 409 refusal is gone', async () => {
    const { fake } = await mount();
    await field('Путь от базового URL');
    onlyTheAgent();
    await runTest();
    expect(screen.getByText('Проверка прошла')).toBeTruthy();
    expect(fake.calls.tests[0]).toMatchObject({ run_from: 'agent:00000000-0000-4000-8000-000000000b01', env_id: FAKE_SERVICE.envs[0]!.envId });
    expect(screen.queryByText(OLD_409_TEXT)).toBeNull();
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
  });

  const failedWith = (error: string) => () => ({ ok: false, status: null, latencyMs: null, phases: { dns: null, tcp: null, tls: null, ttfb: null }, bodyPreview: null, assertions: [], error });

  it.each([
    ['timeout', 'Агент не дождался ответа: цель отвечала слишком долго или агент потерял связь с Dozor. Повторите или увеличьте таймаут.'],
    ['internal_error', 'Агент не смог выполнить пробный запрос. Подробности в журнале агента.'],
    ['busy', 'Агент занят другими пробными запросами. Подождите немного и повторите.'],
    ['unsupported', 'Агент не умеет выполнять такой пробный запрос: обновите агента до последней версии.'],
    ['agent_error', 'Агент не смог выполнить пробный запрос. Подробности в журнале агента.'],
    ['secret_missing', 'У агента нет значения секрета для этого окружения. Дождитесь, пока агент получит настройки, и повторите.'],
  ])('T-419: an agent run that ends "%s" says it in words, not as a code, and keeps saving closed', async (code, text) => {
    await mount({ outcome: failedWith(code) });
    await field('Путь от базового URL');
    onlyTheAgent();
    await runTest();
    expect(screen.getByText('Проверка не прошла')).toBeTruthy();
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByText(`Пробный запрос не удался: ${code}`)).toBeNull();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('T-419: an agent that is not online answers agent_offline at once (the fake as the API)', async () => {
    const { fake } = await mount({ agents: [{ id: '00000000-0000-4000-8000-000000000b01', name: 'acme-dc-1', envIds: [FAKE_SERVICE.envs[0]!.envId], online: false }] });
    await field('Путь от базового URL');
    fireEvent.click(screen.getByRole('checkbox', { name: 'агент acme-dc-1 (не в сети)' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Франкфурт' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Хельсинки' }));
    await runTest();
    expect(screen.getByText('Агент не в сети: пробный запрос не отправлен. Запустите агента или выберите другую локацию.')).toBeTruthy();
    expect(fake.calls.tests).toHaveLength(1);
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('T-419: the same code from the cloud is not read as an agent one (shown as data)', async () => {
    await mount({ outcome: failedWith('timeout') });
    await field('Путь от базового URL');
    await runTest();
    expect(screen.getByText('Пробный запрос не удался: timeout')).toBeTruthy();
    expect(screen.queryByText(/Агент не дождался ответа/)).toBeNull();
  });

  it('T-419: an unknown code of an agent run is shown as data', async () => {
    await mount({ outcome: failedWith('ECONNREFUSED') });
    await field('Путь от базового URL');
    onlyTheAgent();
    await runTest();
    expect(screen.getByText('Пробный запрос не удался: ECONNREFUSED')).toBeTruthy();
  });

  it('T-419: 400 on body.run_from (not an agent of this company) is said in the panel and at the locations', async () => {
    const { fake } = await mount({ fail: (c) => (c === 'test' ? new ApiError({ code: 'validation_failed', status: 400, message: 'not an agent of this company', field: 'body.run_from' }) : null) });
    await field('Путь от базового URL');
    onlyTheAgent();
    fireEvent.click(testButton());
    const text = 'Этого агента нет в компании: он удалён или принадлежит другой компании. Выберите другую локацию.';
    await waitFor(() => { expect(screen.getAllByText(text)).toHaveLength(2); });
    expect(fake.calls.tests).toHaveLength(1);
    const locations = screen.getByRole('group', { name: 'Проверять из' });
    expect(locations.getAttribute('data-invalid')).toBe('true');
    expect(within(locations).getByText(text)).toBeTruthy();
    expect(screen.queryByText(OLD_409_TEXT)).toBeNull();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
    // any edit of the locations clears the server's word at the field
    fireEvent.click(screen.getByRole('checkbox', { name: 'Франкфурт' }));
    await waitFor(() => { expect(locations.getAttribute('data-invalid')).toBeNull(); });
  });

  it('T-419: 400 on body.env_id (the agent is not in the environment of the test) names the environment at the locations', async () => {
    // the agent serves staging only; the test runs in the first environment (production)
    await mount({ agents: [{ id: '00000000-0000-4000-8000-000000000b01', name: 'acme-dc-1', envIds: [FAKE_SERVICE.envs[1]!.envId], online: true }] });
    await field('Путь от базового URL');
    onlyTheAgent();
    fireEvent.click(testButton());
    await waitFor(() => { expect(screen.getAllByText(/^Агент не работает в окружении «[^»]+»\. Выберите другую локацию или другое окружение пробного запроса\.$/)).toHaveLength(2); });
    expect(screen.getByRole('group', { name: 'Проверять из' }).getAttribute('data-invalid')).toBe('true');
    expect(screen.queryByText('Сервер не принял это значение.')).toBeNull();
  });

  it('T-419: 400 on a secret with no value for the environment marks that secret field', async () => {
    const { fake } = await mount({ secretHasValue: (name) => name !== 'pg-monitor-password' });
    await screen.findByRole('group', { name: 'Тип проверки' });
    fireEvent.click(within(screen.getByRole('group', { name: 'Тип проверки' })).getByRole('radio', { name: 'Postgres' }));
    type(await field('Хост'), 'pg.internal');
    type(await field('Порт'), '5432');
    type(await field('База'), 'companyapp');
    type(await field('Пользователь'), 'monitor_ro');
    type(await field(/^Пароль/), 'pg-monitor-password');
    onlyTheAgent();
    fireEvent.click(testButton());
    await waitFor(() => { expect(screen.getAllByText(/^Сервер не принял секрет для окружения «[^»]+»: его нет, у него нет значения в этом окружении или он не подходит этому полю\.$/)).toHaveLength(2); });
    expect(fake.calls.tests[0]).toMatchObject({ kind: 'postgres', run_from: 'agent:00000000-0000-4000-8000-000000000b01', config: { password: { secret: 'pg-monitor-password' } } });
    expect((await field(/^Пароль/)).getAttribute('aria-invalid')).toBe('true');
  });

  it('T-419: 409 on body.run_from of a cloud run (an address only an agent may use) asks for an agent, not "not available yet"', async () => {
    await mount({ fail: (c) => (c === 'test' ? new ApiError({ code: 'invalid_state', status: 409, message: 'x', field: 'body.run_from' }) : null) });
    await field('Путь от базового URL');
    fireEvent.click(testButton());
    expect(await screen.findByText('Этот адрес доступен только через агента. Выберите агента в поле «Откуда» и повторите; если агента там нет, сначала отметьте его в «Проверять из».')).toBeTruthy();
    expect(screen.queryByText(OLD_409_TEXT)).toBeNull();
    expect(screen.queryByText('Сервер не принял это значение.')).toBeNull();
  });

  it('T-419: the fake refuses as the API does', async () => {
    const env = FAKE_SERVICE.envs[0]!.envId;
    const body = (runFrom: string, config: Record<string, unknown> = { host: 'db.internal', port: 5432 }) => ({ kind: 'tcp', config, service_id: FAKE_SERVICE.id, env_id: env, run_from: runFrom });
    const signal = new AbortController().signal;
    await expect(createFakeCheckFormSource({ agents: [] }).test(body('agent:00000000-0000-4000-8000-000000000b01'), signal)).rejects.toMatchObject({ status: 400, code: 'validation_failed', field: 'body.run_from' });
    const elsewhere = [{ id: '00000000-0000-4000-8000-000000000b01', name: 'a', envIds: [FAKE_SERVICE.envs[1]!.envId], online: true }];
    await expect(createFakeCheckFormSource({ agents: elsewhere }).test(body('agent:00000000-0000-4000-8000-000000000b01'), signal)).rejects.toMatchObject({ status: 400, field: 'body.env_id' });
    expect((await createFakeCheckFormSource().test(body('agent:00000000-0000-4000-8000-000000000b01'), signal)).ok).toBe(true);
    expect((await createFakeCheckFormSource().test(body('fra'), signal)).ok).toBe(true);
    const http = { kind: 'http', config: { method: 'GET', path: '/', expect: { status: 200 }, headers: [{ k: 'X-Trace', v: 'dozor' }, { k: 'Authorization', secret: 'gateway-health-token', prefix: 'Bearer ' }] }, service_id: FAKE_SERVICE.id, env_id: env, run_from: 'agent:00000000-0000-4000-8000-000000000b01' };
    await expect(createFakeCheckFormSource({ secretHasValue: () => false }).test(http, signal)).rejects.toMatchObject({ status: 400, field: 'body.config.headers.1.secret' });
    await expect(createFakeCheckFormSource({ secrets: [] }).test(http, signal)).rejects.toMatchObject({ status: 400, field: 'body.config.headers.1.secret' });
  });

  it('with a cloud location among the agents, the test runs from the cloud by default', async () => {
    const { fake } = await mount();
    await field('Путь от базового URL');
    fireEvent.click(agentBox());
    fireEvent.click(screen.getByRole('checkbox', { name: 'Франкфурт' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Хельсинки' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Франкфурт' }));
    // the locations are now [agent, fra]: the agent is first, the test still runs from the cloud
    await runTest();
    expect(fake.calls.tests[0]).toMatchObject({ run_from: 'fra' });
    await waitFor(() => { expect((saveButton() as HTMLButtonElement).disabled).toBe(false); });
  });

  it('a kind the API cannot run from the cloud yet is said as such', async () => {
    await mount({ fail: (c) => (c === 'test' ? new ApiError({ code: 'invalid_state', status: 409, message: 'x', field: 'body.kind' }) : null) });
    await field('Путь от базового URL');
    fireEvent.click(testButton());
    expect(await screen.findByText('Проверку этого типа пока нельзя запустить из облака.')).toBeTruthy();
  });
});

describe('T-426: a denial of the target in words (Q-59: an expired token must not go unnoticed)', () => {
  const pick = async (name: string, group = 'Тип проверки') => {
    fireEvent.click(within(await screen.findByRole('group', { name: group })).getByRole('radio', { name }));
  };
  const failedWith = (error: string) => () => ({ ok: false, status: null, latencyMs: 15, phases: { dns: null, tcp: null, tls: null, ttfb: null }, bodyPreview: null, assertions: [], error });
  const nodeExporter = async (): Promise<void> => {
    await pick('Сервер');
    type(await field('Адрес node-exporter'), 'http://10.0.0.5:9100');
  };
  const postgres = async (): Promise<void> => {
    await pick('Postgres');
    type(await field('Хост'), 'pg-main.db.acme.test');
    type(await field('База'), 'companyapp');
    type(await field('Пользователь'), 'monitor_ro');
    type(await field(/^Пароль/), 'pg-monitor-password');
  };

  it.each([
    ['auth_failed', 'Пробный запрос не удался: доступ запрещён (401): проверьте или обновите токен'],
    ['forbidden', 'Пробный запрос не удался: доступ запрещён (403): у токена нет прав'],
  ])('a check with a token (node exporter) that ends "%s" names the status and the token, never the code', async (code, text) => {
    const { fake } = await mount({ outcome: failedWith(code) });
    await nodeExporter();
    await runTest();
    expect(fake.calls.tests[0]).toMatchObject({ kind: 'node' });
    expect(screen.getByText('Проверка не прошла')).toBeTruthy();
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByText(`Пробный запрос не удался: ${code}`)).toBeNull();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('a check with a login (Postgres) names the credentials; the params of the stored text stay as data', async () => {
    const { fake } = await mount({ outcome: failedWith('auth_failed (host=db.example.com)') });
    await postgres();
    await runTest();
    expect(fake.calls.tests[0]).toMatchObject({ kind: 'postgres' });
    expect(screen.getByText('Пробный запрос не удался: доступ запрещён: проверьте или обновите учётные данные (host=db.example.com)')).toBeTruthy();
    expect(screen.queryByText(/токен/)).toBeNull();
  });

  it('English', async () => {
    await mount({ outcome: failedWith('auth_failed') }, { ...OWNER, locale: 'en' });
    await pick('Server', 'Check type');
    type(await field('node-exporter address'), 'http://10.0.0.5:9100');
    await runTest();
    expect(screen.getByText('The test request failed: access denied (401): check or renew the token')).toBeTruthy();
  });

  it('a code inside another text, or another code, stays data', async () => {
    await mount({ outcome: failedWith('forbidden_by_proxy') });
    await nodeExporter();
    await runTest();
    expect(screen.getByText('Пробный запрос не удался: forbidden_by_proxy')).toBeTruthy();
    expect(screen.queryByText(/доступ запрещён/)).toBeNull();
  });
});

export type { FakeCheckForm };
