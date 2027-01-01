import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakeImportsSource, SAMPLE_PREVIEW, SAMPLE_RESULT, type FakeImports, type FakeOptions } from './fake';
import featureModule from './feature';
import { ImportsView } from './ImportsPage';

/** The stylesheet as written (the test run does not process CSS, so `?raw` would be empty). */
const importsCss = readFileSync(join(process.cwd(), 'src/features/imports/imports.css'), 'utf8');

const TOKEN = 'glsa_Zq9-never-store-me-7731';
const URL_OK = 'https://monitoring.example.com';
const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
const MIB = 1_048_576;

const logged: string[] = [];
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  logged.length = 0;
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${String(a.stack)}` : JSON.stringify(a) ?? String(a))).join(' ')); });
  }
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

async function mount(options: FakeOptions = {}, role: RoleOptions = OWNER) {
  const source = createFakeImportsSource(options);
  const app = await renderProbe(<ImportsView source={source} />, role);
  await screen.findByRole('heading', { name: /Перенос мониторинга|Move your monitoring|Нет доступа|No access/ });
  return { source, app };
}

const urlField = (): HTMLInputElement => screen.getByLabelText(/Адрес \(/);
const tokenField = (): HTMLInputElement => screen.getByLabelText(/Токен доступа/);
const fileField = (): HTMLInputElement => screen.getByLabelText(/Файл экспорта \(JSON\)/);

function fillUrl(token: string | null = TOKEN): void {
  fireEvent.change(urlField(), { target: { value: URL_OK } });
  if (token !== null) fireEvent.change(tokenField(), { target: { value: token } });
}
const read = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Прочитать конфигурацию' })); };
const apply = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Перенести в production' })); };
const useFileMethod = (): void => { fireEvent.click(screen.getByRole('radio', { name: 'Файл экспорта' })); };

function upload(content: string | number, name = 'export.json'): void {
  const file = new File([typeof content === 'number' ? new Uint8Array(content).fill(32) : content], name, { type: 'application/json' });
  fireEvent.change(fileField(), { target: { files: [file] } });
}

async function chooseSource(label: string): Promise<void> {
  fireEvent.click(await screen.findByRole('radio', { name: new RegExp(label) }));
}

/** Everything the app keeps that a token could leak into. */
function stores(client: QueryClient): string {
  const queries = client.getQueryCache().getAll().map((q) => JSON.stringify({ key: q.queryKey, data: q.state.data, error: q.state.error instanceof Error ? q.state.error.message : q.state.error }));
  const mutations = client.getMutationCache().getAll().map((m) => JSON.stringify({ key: m.options.mutationKey, vars: m.state.variables, data: m.state.data }));
  return [...queries, ...mutations, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), window.location.href, document.title, ...logged].join('\n');
}

function expectNoToken(app: Awaited<ReturnType<typeof mount>>['app']): void {
  const everything = `${document.body.innerHTML}\n${document.body.textContent}\n${stores(app.app.queryClient)}\n${app.app.router.state.location.href}`;
  expect(everything).not.toContain(TOKEN);
  for (const el of document.querySelectorAll<HTMLInputElement>('input, textarea')) expect(el.value).not.toContain(TOKEN);
}

describe('the flow (URL source)', () => {
  it('reads, shows found / mapped / skipped with the reasons, applies and shows the result', async () => {
    const { source } = await mount();
    expect(await screen.findByRole('heading', { name: 'Перенос мониторинга' })).toBeTruthy();
    expect(screen.getByText(/Выберите источник/)).toBeTruthy();
    fillUrl();
    read();
    expect(await screen.findByRole('heading', { name: 'Найдено в Grafana' })).toBeTruthy();
    expect(screen.getByText('Найдено 4 · переносится 3 · пропущено 1')).toBeTruthy();
    const skipped = screen.getByRole('region', { name: 'Пропущено' });
    expect(within(skipped).getByText('Бизнес: бронирования/час')).toBeTruthy();
    expect(within(skipped).getByText('Причина: custom PromQL stays in the source')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Переносится' })).getByText('→ HTTP-проверки')).toBeTruthy();
    expect(source.dryRuns).toEqual([{ source: 'grafana', kind: 'url', url: URL_OK, token: TOKEN }]);
    expect(source.applies).toHaveLength(0);

    // the dry run took the token: it is gone, and an apply asks for it again
    expect(tokenField().value).toBe('');
    apply();
    expect(await screen.findByText('Введите токен')).toBeTruthy();
    expect(source.applies).toHaveLength(0);
    fireEvent.change(tokenField(), { target: { value: TOKEN } });
    apply();
    expect(await screen.findByRole('heading', { name: 'Перенос выполнен' })).toBeTruthy();
    expect(source.applies).toHaveLength(1);
    expect(source.applies[0]?.request).toEqual({ source: 'grafana', kind: 'url', url: URL_OK, token: TOKEN });
    expect(screen.getByText('Создано: HTTP-проверка — 1')).toBeTruthy();
    expect(tokenField().value).toBe('');
    expect(screen.queryByRole('button', { name: 'Перенести в production' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Перенести ещё' }));
    expect(await screen.findByText(/Выберите источник/)).toBeTruthy();
  });

  it('the apply row sits at the bottom of the side column, the button on its right (Q3)', async () => {
    await mount();
    fillUrl();
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    const button = screen.getByRole('button', { name: 'Перенести в production' });
    const row = button.closest('.imports-apply');
    if (row === null) throw new Error('no apply row');
    const side = row.parentElement;
    expect(side?.classList.contains('imports-side')).toBe(true);
    // the last child of the column, after the preview, and the button after the note
    expect(side?.lastElementChild).toBe(row);
    expect(row.lastElementChild).toBe(button);
    expect(side?.querySelector('.imports-preview')?.compareDocumentPosition(row)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // the layout itself: the column stretches to the height of the form and the row is pushed down (jsdom draws no layout)
    const rule = (selector: string): string => {
      const at = importsCss.indexOf(`\n${selector} {`);
      return at < 0 ? '' : importsCss.slice(at, importsCss.indexOf('}', at));
    };
    expect(rule('.imports-side')).toMatch(/align-self:\s*stretch/);
    expect(rule('.imports-apply')).toMatch(/margin-top:\s*auto/);
    expect(rule('.imports-apply .imports-submit')).toMatch(/margin-left:\s*auto/);
  });

  it('the form is checked first: no address, an http address, no token, a token with a non-ASCII character send nothing', async () => {
    const { source } = await mount();
    read();
    expect(await screen.findByText('Нужен адрес https без логина и пароля')).toBeTruthy();
    expect(screen.getByText('Введите токен')).toBeTruthy();
    fireEvent.change(urlField(), { target: { value: 'http://insecure.example.com' } });
    fireEvent.change(tokenField(), { target: { value: 'токен' } });
    read();
    expect(await screen.findByText(/только печатные ASCII/)).toBeTruthy();
    expect(screen.getByText('Нужен адрес https без логина и пароля')).toBeTruthy();
    fireEvent.change(urlField(), { target: { value: 'https://user:pw@example.com' } });
    read();
    await waitFor(() => { expect(screen.getByText('Нужен адрес https без логина и пароля')).toBeTruthy(); });
    expect(source.dryRuns).toHaveLength(0);
  });

  it('Prometheus takes no token; PagerDuty needs one', async () => {
    const { source } = await mount();
    await chooseSource('Prometheus');
    fillUrl(null);
    read();
    expect(await screen.findByRole('heading', { name: 'Найдено в Prometheus' })).toBeTruthy();
    expect(source.dryRuns[0]).toEqual({ source: 'prometheus', kind: 'url', url: URL_OK, token: null });
    await chooseSource('PagerDuty');
    fillUrl(null);
    read();
    expect(await screen.findByText('Введите токен')).toBeTruthy();
    expect(source.dryRuns).toHaveLength(1);
  });

  it('changing the source drops the preview, and the old one is not applied', async () => {
    const { source } = await mount();
    fillUrl();
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    await chooseSource('PagerDuty');
    expect(screen.queryByRole('heading', { name: 'Найдено в Grafana' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Перенести в production' })).toBeNull();
    expect(source.applies).toHaveLength(0);
  });

  it('shows the loading state while a request runs and locks the form', async () => {
    await mount({ delayMs: 30 });
    fillUrl();
    read();
    expect(await screen.findByText('Выполняем запрос…')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Читаем…' })).toHaveProperty('disabled', true);
    expect(urlField().disabled).toBe(true);
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
  });

  it('an empty export says so and offers no apply', async () => {
    await mount({ preview: { found: [], mapped: [], skipped: [] } });
    fillUrl();
    read();
    expect(await screen.findByText('Ничего не найдено')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Перенести в production' })).toBeNull();
  });

  it('a long list is cut and the rest is counted', async () => {
    const found = Array.from({ length: 450 }, (_, i) => ({ kind: 'service', name: `svc-${String(i)}` }));
    await mount({ preview: { found, mapped: [], skipped: [] } });
    fillUrl();
    read();
    expect(await screen.findByText('и ещё 150: показаны первые 300')).toBeTruthy();
    expect(screen.queryByText('svc-300')).toBeNull();
  });

  it('a preview with nothing mapped offers no apply', async () => {
    await mount({ preview: { found: [{ kind: 'monitor', name: 'x' }], mapped: [], skipped: [{ kind: 'monitor', name: 'x', reason: 'paused' }] } });
    fillUrl();
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    expect(screen.queryByRole('button', { name: 'Перенести в production' })).toBeNull();
  });

  it('a result with nothing created says that these objects already exist', async () => {
    await mount({ result: { created: [], skipped: [{ kind: 'service', name: 'acme-web', reason: 'name taken' }] } });
    fillUrl();
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    fireEvent.change(tokenField(), { target: { value: TOKEN } });
    apply();
    expect(await screen.findByText(/Ничего нового не создано/)).toBeTruthy();
    expect(screen.getByText('Причина: name taken')).toBeTruthy();
  });
});

describe('the flow (file)', () => {
  it('Uptime Kuma is file only: no address, no token, no method switch', async () => {
    const { source } = await mount();
    await chooseSource('Uptime Kuma');
    expect(screen.getByText('Этот источник переносится только из файла экспорта.')).toBeTruthy();
    expect(screen.queryByLabelText(/Адрес \(/)).toBeNull();
    expect(screen.queryByLabelText(/Токен доступа/)).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'Способ' })).toBeNull();
    upload('{"monitorList":[]}');
    read();
    expect(await screen.findByRole('heading', { name: 'Найдено в Uptime Kuma' })).toBeTruthy();
    expect(source.dryRuns).toEqual([{ source: 'uptime-kuma', kind: 'file', file: '{"monitorList":[]}' }]);
    apply();
    expect(await screen.findByRole('heading', { name: 'Перенос выполнен' })).toBeTruthy();
    // the apply sends the export again
    expect(source.applies[0]?.request).toEqual({ source: 'uptime-kuma', kind: 'file', file: '{"monitorList":[]}' });
  });

  it('Grafana can be imported from a file too', async () => {
    const { source } = await mount();
    useFileMethod();
    upload('{"a":1}');
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    expect(source.dryRuns[0]).toEqual({ source: 'grafana', kind: 'file', file: '{"a":1}' });
  });

  it('no file chosen: an error and no request', async () => {
    const { source } = await mount();
    useFileMethod();
    read();
    expect(await screen.findByText('Выберите файл экспорта')).toBeTruthy();
    expect(source.dryRuns).toHaveLength(0);
  });

  it('1 MiB exactly goes; one byte more is refused on the client before anything is read or sent', async () => {
    const { source } = await mount();
    useFileMethod();
    upload(MIB + 1);
    expect(await screen.findByText('Файл больше 1 МиБ: загрузить его нельзя')).toBeTruthy();
    read();
    await waitFor(() => { expect(screen.getByText('Выберите файл экспорта')).toBeTruthy(); });
    expect(source.dryRuns).toHaveLength(0);
    upload(MIB);
    expect(screen.queryByText('Файл больше 1 МиБ: загрузить его нельзя')).toBeNull();
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    expect(source.dryRuns).toHaveLength(1);
    const sent = source.dryRuns[0];
    expect(sent?.kind === 'file' ? sent.file.length : -1).toBe(MIB);
  });

  it('an empty file is refused on the client', async () => {
    const { source } = await mount();
    useFileMethod();
    upload('');
    expect(await screen.findByText('Файл пустой')).toBeTruthy();
    read();
    await waitFor(() => { expect(screen.getByText('Файл пустой')).toBeTruthy(); });
    expect(source.dryRuns).toHaveLength(0);
  });
});

describe('error states', () => {
  const hdr = (v: string): Headers => new Headers({ 'Retry-After': v });
  const err = (code: ApiError['code'], status: number, field?: string, headers?: Headers): ApiError => new ApiError({ code, status, message: 'm', field, headers });

  const CASES: ReadonlyArray<readonly [string, ApiError, string | RegExp]> = [
    ['payload_too_large on the file', err('payload_too_large', 413, 'body.file'), 'Файл слишком большой: сервер принимает до 1 МиБ.'],
    ['payload_too_large on the url', err('payload_too_large', 413, 'body.url'), /Ответ источника слишком большой/],
    ['limit_reached', err('limit_reached', 409), /не больше 100 объектов и 300 проверок/],
    ['rate_limited with Retry-After', err('rate_limited', 429, undefined, hdr('7')), 'Сейчас уже идёт другой перенос. Повторите через 7 с.'],
    ['rate_limited without Retry-After', err('rate_limited', 429), 'Сейчас уже идёт другой перенос. Повторите чуть позже.'],
    ['rate_limited with a nonsense Retry-After', err('rate_limited', 429, undefined, hdr('soon')), 'Сейчас уже идёт другой перенос. Повторите чуть позже.'],
    ['rate_limited with a huge Retry-After', err('rate_limited', 429, undefined, hdr('999999')), 'Сейчас уже идёт другой перенос. Повторите чуть позже.'],
    ['target_blocked', err('target_blocked', 422, 'body.url'), /Dozor не может открыть этот адрес/],
    ['validation_failed on the token', err('validation_failed', 422, 'body.token'), /Сервер не принял токен/],
    ['validation_failed on the file', err('validation_failed', 422, 'body.file'), /не смог прочитать файл/],
    ['validation_failed on the url', err('validation_failed', 422, 'body.url'), 'Сервер не принял адрес. Проверьте его.'],
    ['validation_failed elsewhere', err('validation_failed', 422), 'Сервер не принял данные. Проверьте поля.'],
    ['unsupported (YAML)', err('unsupported', 422, 'body.file'), /Этот формат не читается \(например, YAML\)/],
    ['unsupported source for a url', err('unsupported', 422, 'body.url'), 'Этот источник переносится только из файла экспорта.'],
    ['forbidden', err('forbidden', 403), 'Переносить мониторинг могут только владелец и администратор.'],
  ];

  it.each(CASES)('a dry run refused with %s shows its own text and keeps the form', async (_name, error, text) => {
    const { source } = await mount({ fail: () => error });
    fillUrl();
    read();
    const banner = await screen.findByRole('alert');
    expect(within(banner).getByText(text)).toBeTruthy();
    expect(source.dryRuns).toHaveLength(1);
    expect(urlField().value).toBe(URL_OK);
    // the token is gone even though the call failed
    expect(tokenField().value).toBe('');
    expect(screen.queryByRole('button', { name: 'Перенести в production' })).toBeNull();
  });

  it.each(CASES)('an apply refused with %s shows its own text and keeps the preview', async (_name, error, text) => {
    const { source } = await mount({ fail: (a) => (a === 'apply' ? error : null) });
    fillUrl();
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    fireEvent.change(tokenField(), { target: { value: TOKEN } });
    apply();
    const banner = await screen.findByRole('alert');
    expect(within(banner).getByText(text)).toBeTruthy();
    expect(source.applies).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Найдено в Grafana' })).toBeTruthy();
    expect(tokenField().value).toBe('');
  });

  it('a server fault on a dry run is the generic text', async () => {
    await mount({ fail: () => err('internal', 500) });
    fillUrl();
    read();
    expect(await within(await screen.findByRole('alert')).findByText('Не удалось выполнить запрос. Повторите попытку.')).toBeTruthy();
  });

  it('an apply whose outcome is unknown says that it may have run', async () => {
    await mount({ fail: (a) => (a === 'apply' ? new Error('network') : null) });
    fillUrl();
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    fireEvent.change(tokenField(), { target: { value: TOKEN } });
    apply();
    expect(await screen.findByText('Не удалось выполнить запрос. Повторите попытку.')).toBeTruthy();
  });

  const IN_PROGRESS_RU = 'Предыдущая попытка этого переноса ещё выполняется или уже завершилась. Подождите минуту, проверьте сервисы и повторите: повтор не создаст дубли.';
  const CONFLICT_RU = 'Предыдущая попытка этого переноса ушла с другими данными и могла уже выполниться. Подождите минуту, проверьте сервисы и повторите: то, что уже есть, будет пропущено.';
  const KEY_CASES: ReadonlyArray<readonly [string, ApiError, string]> = [
    ['idempotency_in_progress', err('idempotency_in_progress', 409), IN_PROGRESS_RU],
    ['idempotency_conflict', err('idempotency_conflict', 409, 'header.idempotency-key'), CONFLICT_RU],
  ];

  it.each(KEY_CASES)('an apply answered %s says to wait and retry, not "failed"', async (_name, error, text) => {
    const { source } = await mount({ fail: (a) => (a === 'apply' ? error : null) });
    fillUrl();
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    fireEvent.change(tokenField(), { target: { value: TOKEN } });
    apply();
    const banner = await screen.findByRole('alert');
    expect(within(banner).getByText(text)).toBeTruthy();
    expect(within(banner).queryByText('Не удалось выполнить запрос. Повторите попытку.')).toBeNull();
    expect(source.applies).toHaveLength(1);
    // the preview and the apply button stay for the retry
    expect(screen.getByRole('heading', { name: 'Найдено в Grafana' })).toBeTruthy();
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Перенести в production' })).toHaveProperty('disabled', false); });
  });

  it.each(KEY_CASES)('a dry run answered %s (it sends a fresh key every time) gets the generic text', async (_name, error) => {
    await mount({ fail: () => error });
    fillUrl();
    read();
    expect(await within(await screen.findByRole('alert')).findByText('Не удалось выполнить запрос. Повторите попытку.')).toBeTruthy();
  });

  it.each([
    ['idempotency_in_progress', 'The previous attempt of this import is still running or has already finished. Wait a minute, check the services and try again: a repeat creates no duplicates.'],
    ['idempotency_conflict', 'The previous attempt of this import was sent with other data and may already have run. Wait a minute, check the services and try again: what already exists is skipped.'],
  ] as const)('the English text of an apply answered %s', async (code, text) => {
    await mount({ fail: (a) => (a === 'apply' ? err(code, 409) : null) }, { ...OWNER, locale: 'en' });
    fireEvent.change(await screen.findByLabelText(/URL \(/), { target: { value: URL_OK } });
    fireEvent.change(screen.getByLabelText(/Access token/), { target: { value: TOKEN } });
    fireEvent.click(screen.getByRole('button', { name: 'Read the configuration' }));
    await screen.findByRole('heading', { name: 'Found in Grafana' });
    fireEvent.change(screen.getByLabelText(/Access token/), { target: { value: TOKEN } });
    fireEvent.click(screen.getByRole('button', { name: 'Import into production' }));
    expect(await screen.findByText(text)).toBeTruthy();
  });

  it('the English texts exist for a refusal', async () => {
    await mount({ fail: () => err('rate_limited', 429, undefined, hdr('3')) }, { ...OWNER, locale: 'en' });
    fireEvent.change(await screen.findByLabelText(/URL \(/), { target: { value: URL_OK } });
    fireEvent.change(screen.getByLabelText(/Access token/), { target: { value: TOKEN } });
    fireEvent.click(screen.getByRole('button', { name: 'Read the configuration' }));
    expect(await screen.findByText('Another import is running right now. Try again in 3 s.')).toBeTruthy();
  });
});

describe('the token is never kept', () => {
  it('is in no storage, address, query cache, log or field after a read, an apply and a failure', async () => {
    let applies = 0;
    const { app } = await mount({ fail: (a) => (a === 'apply' && ++applies === 1 ? new Error('boom') : null) });
    fillUrl();
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    expectNoToken(app);
    fireEvent.change(tokenField(), { target: { value: TOKEN } });
    apply();
    await screen.findByRole('alert');
    expectNoToken(app);
    fireEvent.change(tokenField(), { target: { value: TOKEN } });
    apply();
    await screen.findByRole('heading', { name: 'Перенос выполнен' });
    expectNoToken(app);
  });

  it('typed but not sent: it is in no attribute or address, and the field is masked and not autofilled', async () => {
    const { app } = await mount();
    fillUrl();
    expect(tokenField().type).toBe('password');
    expect(tokenField().getAttribute('autocomplete')).toBe('new-password');
    // the live value of the masked field is the only place it is; no other attribute or text node of the page carries it
    for (const el of document.body.querySelectorAll('*')) for (const attr of Array.from(el.attributes)) if (!(el === tokenField() && attr.name === 'value')) expect(attr.value).not.toContain(TOKEN);
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(app.app.router.state.location.href).not.toContain(TOKEN);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(TOKEN);
  });

  it('switching the source or the method clears a typed token', async () => {
    await mount();
    fillUrl();
    await chooseSource('PagerDuty');
    expect(tokenField().value).toBe('');
    fireEvent.change(tokenField(), { target: { value: TOKEN } });
    useFileMethod();
    fireEvent.click(screen.getByRole('radio', { name: 'Адрес и токен' }));
    expect(tokenField().value).toBe('');
  });
});

describe('the Idempotency-Key of an apply', () => {
  async function readyToApply(options: FakeOptions): Promise<FakeImports> {
    const { source } = await mount(options);
    fillUrl();
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    return source;
  }
  const applyAgain = (): void => {
    fireEvent.change(tokenField(), { target: { value: TOKEN } });
    apply();
  };
  const fault = (): ApiError => new ApiError({ code: 'internal', status: 503, message: 'x' });
  const waitApplies = async (source: FakeImports, n: number): Promise<void> => {
    await waitFor(() => { expect(source.applies).toHaveLength(n); });
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Перенести в production' })).toHaveProperty('disabled', false); });
  };

  it('is kept for the retry after an unknown outcome (a 503, twice)', async () => {
    let fails = 2;
    const source = await readyToApply({ fail: (a) => (a === 'apply' && fails-- > 0 ? fault() : null) });
    applyAgain();
    await waitApplies(source, 1);
    applyAgain();
    await waitApplies(source, 2);
    applyAgain();
    await screen.findByRole('heading', { name: 'Перенос выполнен' });
    const keys = source.applies.map((a) => a.key);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/\S{8,}/);
  });

  it('is kept after a time-out that is not an ApiError', async () => {
    let fails = 1;
    const source = await readyToApply({ fail: (a) => (a === 'apply' && fails-- > 0 ? Object.assign(new Error('t'), { name: 'TimeoutError', mayHaveBeenApplied: true }) : null) });
    applyAgain();
    await waitApplies(source, 1);
    expect(await screen.findByText(/перенос мог уже выполниться/)).toBeTruthy();
    applyAgain();
    await screen.findByRole('heading', { name: 'Перенос выполнен' });
    expect(source.applies[1]?.key).toBe(source.applies[0]?.key);
  });

  it('is renewed after a definite refusal (limit_reached) and after a success', async () => {
    let refuse = true;
    const source = await readyToApply({ fail: (a) => { if (a === 'apply' && refuse) { refuse = false; return new ApiError({ code: 'limit_reached', status: 409, message: 'x' }); } return null; } });
    applyAgain();
    await screen.findByText(/не больше 100 объектов/);
    applyAgain();
    await screen.findByRole('heading', { name: 'Перенос выполнен' });
    expect(source.applies).toHaveLength(2);
    expect(source.applies[1]?.key).not.toBe(source.applies[0]?.key);
    // a new action: another key
    fireEvent.click(screen.getByRole('button', { name: 'Перенести ещё' }));
    fillUrl();
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    applyAgain();
    await waitFor(() => { expect(source.applies).toHaveLength(3); });
    expect(source.applies[2]?.key).not.toBe(source.applies[1]?.key);
  });

  it('changing the input after an unknown outcome starts a new action with a new key', async () => {
    let fails = 1;
    const source = await readyToApply({ fail: (a) => (a === 'apply' && fails-- > 0 ? fault() : null) });
    applyAgain();
    await waitApplies(source, 1);
    fireEvent.change(urlField(), { target: { value: 'https://other.example.com' } });
    expect(screen.queryByRole('button', { name: 'Перенести в production' })).toBeNull();
    fireEvent.change(tokenField(), { target: { value: TOKEN } });
    read();
    await screen.findByRole('heading', { name: 'Найдено в Grafana' });
    applyAgain();
    await screen.findByRole('heading', { name: 'Перенос выполнен' });
    expect(source.applies[1]?.key).not.toBe(source.applies[0]?.key);
  });

  it('is kept after idempotency_in_progress: the retry replays the first attempt', async () => {
    let fails = 1;
    const source = await readyToApply({ fail: (a) => (a === 'apply' && fails-- > 0 ? new ApiError({ code: 'idempotency_in_progress', status: 409, message: 'x' }) : null) });
    applyAgain();
    await waitApplies(source, 1);
    expect(await screen.findByText(/ещё выполняется или уже завершилась/)).toBeTruthy();
    applyAgain();
    await screen.findByRole('heading', { name: 'Перенос выполнен' });
    expect(source.applies).toHaveLength(2);
    expect(source.applies[1]?.key).toBe(source.applies[0]?.key);
  });

  it('is renewed after idempotency_conflict: the key belonged to another body', async () => {
    let fails = 1;
    const source = await readyToApply({ fail: (a) => (a === 'apply' && fails-- > 0 ? new ApiError({ code: 'idempotency_conflict', status: 409, message: 'x', field: 'header.idempotency-key' }) : null) });
    applyAgain();
    await waitApplies(source, 1);
    expect(await screen.findByText(/ушла с другими данными/)).toBeTruthy();
    applyAgain();
    await screen.findByRole('heading', { name: 'Перенос выполнен' });
    expect(source.applies).toHaveLength(2);
    expect(source.applies[1]?.key).not.toBe(source.applies[0]?.key);
  });

  it('a double click sends one apply', async () => {
    const source = await readyToApply({ delayMs: 20 });
    fireEvent.change(tokenField(), { target: { value: TOKEN } });
    const button = screen.getByRole('button', { name: 'Перенести в production' });
    fireEvent.click(button);
    fireEvent.click(button);
    await screen.findByRole('heading', { name: 'Перенос выполнен' });
    expect(source.applies).toHaveLength(1);
  });
});

describe('access', () => {
  it.each([
    ['owner', 'owner', true, true],
    ['admin', 'admin', true, true],
    ['engineer', 'engineer', true, false],
    ['viewer', 'viewer', true, false],
    ['an admin limited to some environments', 'admin', false, false],
    ['an unknown role', 'root', true, false],
  ] as const)('%s', async (_name, role, unrestrictedScope, allowed) => {
    const { source } = await mount({}, { role, unrestrictedScope });
    if (allowed) {
      expect(await screen.findByRole('heading', { name: 'Перенос мониторинга' })).toBeTruthy();
    } else {
      expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Прочитать конфигурацию' })).toBeNull();
    }
    expect(source.dryRuns).toHaveLength(0);
  });

  it('the route is for admin and up with an unrestricted scope; no menu entry (T-344), a palette command instead', () => {
    const route = featureModule.routes?.[0];
    expect(route?.access).toEqual({ kind: 'role', minRole: 'admin', unrestrictedScope: true });
    expect(route?.path).toBe('/settings/imports');
    expect(featureModule.navigation).toBeUndefined();
    expect(featureModule.commands?.[0]?.action).toEqual({ kind: 'navigate', to: '/settings/imports' });
  });
});

describe('the demo data', () => {
  it('has a mapped and a skipped row, and a result of what was created', () => {
    expect(SAMPLE_PREVIEW.mapped.length).toBeGreaterThan(0);
    expect(SAMPLE_PREVIEW.skipped.length).toBeGreaterThan(0);
    expect(SAMPLE_RESULT.created.length).toBeGreaterThan(0);
  });
});
