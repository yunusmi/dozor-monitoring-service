import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { resourcesForEvent } from '../../app/api/invalidation';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { PROBE_DELAY_MS } from './AddressRow';
import { createFakeServicesSource, FAKE_ENVS, historyDays, sampleChecks, sampleServices, type FakeOptions } from './fake';
import type { HistoryItem } from './source';
import { createFakeServiceOpsSource, SAMPLE_DEPLOYS } from '../deploys/fake';
import { renderServices, type Member } from './harness.test-utils';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const PROD = FAKE_ENVS[0] ?? { id: '', key: '' };
const STAGE = FAKE_ENVS[1] ?? { id: '', key: '' };
const OWNER: Member = { role: 'owner' };
const ROWS = sampleServices();
const GATEWAY = ROWS.find((r) => r.name === 'gateway');
if (GATEWAY === undefined) throw new Error('fixture');

// The probe waits PROBE_DELAY_MS after the typing pauses. The wait is driven by a fake clock (only setTimeout/clearTimeout, installed
// after the screen is up) instead of real time, so a loaded machine cannot make the answer miss a findBy timeout.
const probeClock = (): void => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); };
// findBy* of Testing Library waits on setTimeout, which is faked here: vi.waitFor drives the fake clock itself.
const shown = (text: string): Promise<void> => vi.waitFor(() => { expect(screen.getByText(text)).toBeTruthy(); });
const elapse = async (ms: number): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

function make(options: FakeOptions = {}, rows = ROWS) {
  return createFakeServicesSource(rows, options);
}

async function openList(member: Member = OWNER, options: FakeOptions = {}, rows = ROWS) {
  const source = make(options, rows);
  const app = await renderServices(source, member, '/probe');
  await screen.findByRole('heading', { name: 'Сервисы', level: 1 });
  return { source, app };
}

const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };

describe('S2 the list in groups', () => {
  it('groups services as the mockup does and counts them; only a failing service is not grey', async () => {
    await openList();
    await screen.findByRole('heading', { name: 'Приложения · 5', level: 2 });
    expect(screen.getByRole('heading', { name: 'Базы и очереди · 3', level: 2 })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Серверы · 1', level: 2 })).toBeTruthy();
    const table = screen.getByRole('table', { name: 'Сервисы: Приложения' });
    expect(within(table).getAllByRole('link').map((a) => a.textContent)).toEqual(['auth', 'external', 'gateway', 'nightly-report', 'openai']);
    expect(within(table).getByRole('link', { name: 'gateway' }).getAttribute('href')).toBe(`/services/${GATEWAY?.id ?? 'x'}`);
    expect(within(table).getAllByRole('img', { name: 'Сбой' })).toHaveLength(1);
    expect(within(table).getAllByRole('img', { name: 'В норме' })).toHaveLength(3);
    expect(table.textContent).toContain('https://auth.acme.test');
    expect(table.textContent).toContain('postgresql, redis');
    expect(table.textContent).toContain('Backend');
    // one service has no summary: the total says "no data" instead of a made-up number
    expect(screen.getByText('9 сервисов · проверок: нет данных')).toBeTruthy();
  });

  it('a service without a summary is "no data", never healthy', async () => {
    await openList();
    const row = (await screen.findByRole('link', { name: 'nightly-report' })).closest('tr');
    expect(row?.textContent).toContain('нет данных');
    expect(within(row as HTMLElement).getByRole('img', { name: 'Нет данных' })).toBeTruthy();
  });

  it('search narrows by name, team and address; a miss says so and can be cleared', async () => {
    await openList();
    const box = await screen.findByRole('searchbox', { name: 'Найти сервис' });
    type(box, 'integrations');
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toContain('external');
    expect(screen.queryByRole('link', { name: 'auth' })).toBeNull();
    type(box, 'zzz');
    expect(await screen.findByText('Ничего не нашлось по запросу «zzz».')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить поиск' }));
    expect(await screen.findByRole('link', { name: 'auth' })).toBeTruthy();
  });

  it('loading says so; an error offers a retry that recovers', async () => {
    let failing = true;
    const source = make({ delayMs: 30, fail: (c) => (c === 'list' && failing ? new Error('boom') : null) });
    await renderServices(source, OWNER, '/probe');
    expect(await screen.findByText('Загружаем сервисы…')).toBeTruthy();
    const retry = await screen.findByRole('button', { name: /Повторить/ }, { timeout: 4000 });
    failing = false;
    fireEvent.click(retry);
    await screen.findByRole('heading', { name: 'Приложения · 5', level: 2 });
  });

  it('a 403 shows the forbidden screen and is not retried', async () => {
    const source = make({ fail: (c) => (c === 'list' ? new ApiError({ code: 'forbidden', status: 403, message: 'no' }) : null) });
    await renderServices(source, OWNER, '/probe');
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(source.calls.list).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
  });

  it('empty: the engineer gets the next step, the viewer only the explanation', async () => {
    await openList({ role: 'engineer' }, {}, []);
    expect(await screen.findByText('Сервисов пока нет')).toBeTruthy();
    expect(screen.getAllByRole('button').length).toBeGreaterThan(1);
    cleanup();
    await openList({ role: 'viewer' }, {}, []);
    expect(await screen.findByText('Сервисов пока нет')).toBeTruthy();
    expect(screen.queryAllByRole('button').filter((b) => /Новый|Добавить/.test(b.textContent ?? ''))).toHaveLength(0);
  });

  it('English', async () => {
    await renderServices(make(), { role: 'owner', locale: 'en' }, '/probe');
    await screen.findByRole('heading', { name: 'Applications · 5', level: 2 });
    expect(screen.getByRole('button', { name: 'New service' })).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: 'Find a service' })).toBeTruthy();
  });

  it('the feature adds its three routes and a menu entry', async () => {
    const { app } = await renderServices(make(), OWNER, '/probe');
    const paths = app.registry.routes.map((r) => r.path);
    expect(paths).toEqual(expect.arrayContaining(['/services', '/services/new', '/services/$serviceId']));
    expect(app.registry.navigation.some((n) => n.to === '/services')).toBe(true);
  });
});

describe('S3 a service and its tabs', () => {
  async function openOne(member: Member = OWNER, options: FakeOptions = {}) {
    const source = make(options);
    await renderServices(source, member, `/probe/${GATEWAY?.id ?? ''}`);
    await screen.findByRole('heading', { name: /gateway/, level: 1 });
    return source;
  }

  it('a saved check opens in K1 from the ⋮ of its row and from the SSL tab; a viewer gets no actions', async () => {
    await openOne();
    const table = await screen.findByRole('table', { name: 'Эндпоинты' });
    fireEvent.click(within(table).getByRole('button', { name: 'Действия с проверкой GET /push-api/health' }));
    const edit = screen.getByRole('menuitem', { name: 'Изменить' });
    expect(edit.getAttribute('href')).toMatch(new RegExp(`^/services/${GATEWAY?.id ?? 'x'}/checks/[0-9a-f-]+/edit$`));
    fireEvent.click(screen.getByRole('tab', { name: 'SSL' }));
    expect((await screen.findByRole('link', { name: 'Изменить проверку gateway.acme.test' })).getAttribute('href')).toMatch(/\/checks\/[0-9a-f-]+\/edit$/);
    cleanup();
    await openOne({ role: 'viewer' });
    const readOnly = await screen.findByRole('table', { name: 'Эндпоинты' });
    expect(within(readOnly).queryByRole('button', { name: /Действия с проверкой/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Изменить проверку/ })).toBeNull();
  });

  it('a check of a kind this client cannot edit offers delete only', async () => {
    const id = GATEWAY?.id ?? '';
    const sample = sampleChecks()[id] ?? [];
    const http = sample[0];
    if (http === undefined) throw new Error('fixture');
    await openOne(OWNER, { checks: { [id]: [http, { ...http, id: '00000000-0000-4000-8000-000000000999', kind: 'smtp', http: null }] } });
    const table = await screen.findByRole('table', { name: 'Эндпоинты' });
    expect(within(table).getByText('Проверка')).toBeTruthy();
    fireEvent.click(within(table).getByRole('button', { name: 'Действия с проверкой Проверка' }));
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Удалить']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.click(within(table).getByRole('button', { name: 'Действия с проверкой GET /api' }));
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Изменить', 'Удалить']);
  });

  it('endpoints: method, path, conditions, strip, p95 and interval; the failing row carries the accent', async () => {
    await openOne();
    const table = await screen.findByRole('table', { name: 'Эндпоинты' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('GET /api');
    expect(rows[0]?.textContent).toContain('статус 200');
    expect(rows[0]?.textContent).toContain('92 мс');
    expect(rows[0]?.textContent).toContain('30 с');
    expect(rows[1]?.textContent).toContain('body.status = ok');
    expect(rows[1]?.className).toContain('svc-row-bad');
    expect(rows[0]?.className).not.toContain('svc-row-bad');
    expect(within(rows[1] as HTMLElement).getByRole('img', { name: 'Последние 24 прогонов: 2 со сбоем' })).toBeTruthy();
    expect(screen.getByText('https://gateway.acme.test')).toBeTruthy();
    expect(screen.getByText(/в других окружениях свои адреса/)).toBeTruthy();
  });

  it('tabs: the arrow keys move and show the panel', async () => {
    await openOne();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((x) => x.textContent)).toEqual(['Эндпоинты', 'Зависимости', 'SSL', 'Деплои', 'История']);
    tabs[0]?.focus();
    fireEvent.keyDown(tabs[0] as HTMLElement, { key: 'ArrowRight' });
    expect(await screen.findByRole('list', { name: 'Зависимости сервиса' })).toBeTruthy();
  });

  it('dependencies: names, how they were found, and an unconfirmed one is marked', async () => {
    await openOne();
    fireEvent.click(screen.getByRole('tab', { name: 'Зависимости' }));
    const list = await screen.findByRole('list', { name: 'Зависимости сервиса' });
    await waitFor(() => { expect(within(list).getByRole('link', { name: 'auth' })).toBeTruthy(); });
    expect(within(list).getByRole('link', { name: 'auth' }).getAttribute('href')).toBe(`/services/${ROWS.find((r) => r.name === 'auth')?.id ?? 'x'}`);
    expect(within(list).getByRole('link', { name: 'rabbitmq' })).toBeTruthy();
    expect(list.textContent).toContain('вручную');
    cleanup();
    const auth = ROWS.find((r) => r.name === 'auth');
    await renderServices(make(), OWNER, `/probe/${auth?.id ?? ''}`);
    await screen.findByRole('heading', { name: /auth/, level: 1 });
    fireEvent.click(screen.getByRole('tab', { name: 'Зависимости' }));
    const second = await screen.findByRole('list', { name: 'Зависимости сервиса' });
    expect(second.textContent).toContain('по трафику');
    expect(second.textContent).toContain('не подтверждена');
  });

  it('dependencies: empty state', async () => {
    const pg = ROWS.find((r) => r.name === 'postgresql');
    await renderServices(make(), OWNER, `/probe/${pg?.id ?? ''}`);
    await screen.findByRole('heading', { name: /postgresql/, level: 1 });
    fireEvent.click(screen.getByRole('tab', { name: 'Зависимости' }));
    expect(await screen.findByText('Зависимостей нет')).toBeTruthy();
  });

  it('SSL (K4): the certificate the newest result saw: domain, issuer, until, SAN, TLS, days, bar, thresholds; 75 days is quiet', async () => {
    const source = await openOne();
    fireEvent.click(screen.getByRole('tab', { name: 'SSL' }));
    const list = await screen.findByRole('list', { name: 'Сертификаты сервиса' });
    await waitFor(() => { expect(list.textContent).toContain('75 дней'); });
    const text = list.textContent;
    expect(text).toContain('gateway.acme.test');
    expect(text).toContain("Let's Encrypt R11 · до ");
    expect(text).toContain('SAN: gateway.acme.test, *.gateway.acme.test');
    expect(text).toContain('TLS 1.3');
    expect(text).toContain('по последней проверке');
    expect(text).toContain('предупреждение за 14 дн., критично за 3 дн.');
    expect(text).toContain('в порядке');
    expect(within(list).getByRole('progressbar', { name: '75 дней' }).getAttribute('aria-valuenow')).toBe('83');
    expect(list.querySelector('.dz-tag-accent')).toBeNull();
    expect(screen.queryByText(/Выберите окружение: данные о сертификате/)).toBeNull();
    // the results of the check in the environment of the session, judged only by where the check runs from now
    expect(source.calls.latest).toEqual([{ checkId: '00000000-0000-4000-8000-000000000203', envId: PROD.id, locations: ['fra'] }]);
  });

  it('SSL: close to its end carries the accent; no result, or one of a location the check left, is no reading; a failure says its words', async () => {
    const now = Date.now();
    const base = { severity: 'critical', intervalS: 21600, envIds: null, runFrom: ['fra'], http: null, stats: null } as const;
    const ssl = (host: string, port = 443) => ({ host, port, warnDays: 14, critDays: 3 });
    const cert = (daysLeft: number) => ({ issuer: null, validTo: new Date(now + (daysLeft + 0.5) * 86_400_000).toISOString(), daysLeft, san: null, tls: null });
    const at = (minutes: number): string => new Date(now - minutes * 60_000).toISOString();
    const checks = {
      [GATEWAY.id]: [
        { ...base, id: 'c1', kind: 'ssl', ssl: ssl('a.example') },
        { ...base, id: 'c2', kind: 'ssl', ssl: ssl('b.example', 8443) },
        { ...base, id: 'c3', kind: 'ssl', ssl: ssl('c.example') },
        { ...base, id: 'c4', kind: 'ssl', ssl: ssl('d.example') },
        { ...base, id: 'c5', kind: 'ssl', ssl: ssl('e.example') },
      ],
    };
    const results = {
      c1: [{ time: at(5), location: 'fra', outcome: 'fail' as const, error: 'checks.ssl.critical', cert: cert(2) }],
      // c2: no result at all
      c3: [{ time: at(5), location: 'hel', outcome: 'ok' as const, error: null, cert: cert(80) }],
      c4: [{ time: at(5), location: 'fra', outcome: 'fail' as const, error: 'ECONNREFUSED', cert: null }],
      c5: [
        { time: at(1), location: 'fra', outcome: 'fail' as const, error: 'checks.ssl.host_mismatch', cert: null },
        { time: at(60), location: 'fra', outcome: 'ok' as const, error: null, cert: cert(40) },
      ],
    };
    await openOne(OWNER, { checks, results });
    fireEvent.click(screen.getByRole('tab', { name: 'SSL' }));
    const list = await screen.findByRole('list', { name: 'Сертификаты сервиса' });
    await waitFor(() => { expect(list.querySelectorAll('[aria-busy="true"]')).toHaveLength(0); });
    const items = within(list).getAllByRole('listitem');
    expect(items[0]?.querySelector('.dz-tag-accent')).not.toBeNull();
    expect(items[0]?.textContent).toContain('2 дня');
    expect(items[0]?.textContent).toContain('критично');
    expect(items[1]?.textContent).toContain('b.example:8443');
    expect(items[1]?.textContent).toContain('нет данных о сертификате');
    expect(items[1]?.querySelector('.dz-tag')).toBeNull();
    expect(items[2]?.textContent).toContain('нет данных о сертификате');
    expect(items[2]?.textContent).not.toContain('80');
    expect(items[2]?.querySelector('.dz-tag')).toBeNull();
    expect(items[3]?.textContent).toContain('ECONNREFUSED');
    expect(items[3]?.querySelector('[role="progressbar"]')).toBeNull();
    // a certificate of 40 days, but the newest result failed on the name: the failure is the level, in its own words and time
    expect(items[4]?.textContent).toContain('40 дней');
    expect(items[4]?.textContent).toContain('ошибка проверки');
    expect(items[4]?.querySelector('.dz-tag-accent')).not.toBeNull();
    expect(items[4]?.textContent).not.toContain('checks.ssl');
  });

  it('SSL: a failed read of the results says so with a retry, and never shows the certificate as valid', async () => {
    let broken = true;
    await openOne(OWNER, { fail: (call) => (call === 'latest' && broken ? new ApiError({ code: 'validation_failed', status: 400, message: 'bad' }) : null) });
    fireEvent.click(screen.getByRole('tab', { name: 'SSL' }));
    const list = await screen.findByRole('list', { name: 'Сертификаты сервиса' });
    const alert = await within(list).findByRole('alert');
    expect(alert.textContent).toContain('Не удалось прочитать последний результат.');
    expect(list.textContent).not.toContain('в порядке');
    expect(list.querySelector('.dz-tag')).toBeNull();
    broken = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Повторить' }));
    await waitFor(() => { expect(list.textContent).toContain('75 дней'); });
    expect(within(list).queryByRole('alert')).toBeNull();
  });

  it('SSL: with no environment in view it says once to choose one, reads nothing and never shows a certificate as valid', async () => {
    const source = await openOne({ ...OWNER, environments: [] });
    fireEvent.click(screen.getByRole('tab', { name: 'SSL' }));
    const list = await screen.findByRole('list', { name: 'Сертификаты сервиса' });
    expect(screen.getAllByText('Выберите окружение: данные о сертификате берутся из результатов проверок в нём.')).toHaveLength(1);
    expect(list.textContent).toContain('gateway.acme.test');
    expect(list.textContent).not.toContain('нет данных о сертификате');
    expect(list.textContent).not.toContain('в порядке');
    expect(list.querySelector('.dz-tag')).toBeNull();
    expect(source.calls.latest).toEqual([]);
  });

  const TODAY: Member = { ...OWNER, now: new Date('2026-12-03T12:00:00Z') };
  const deployItems = (n: number): HistoryItem[] =>
    Array.from({ length: n }, (_, i) => ({ kind: 'deploy', id: `00000000-0000-4000-8000-${String(700 + i).padStart(12, '0')}`, at: new Date(Date.UTC(2026, 11, 1, 12 - (i % 12))).toISOString(), envId: PROD.id, version: `v${String(i + 1)}`, deployedBy: 'ci', source: 'ci' }));

  it('history (K6): uptime of the whole days, 91 cells 13 to a row, legend and the timeline of the mockup', async () => {
    const source = await openOne(TODAY);
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    expect(await screen.findByText(/99,93\s?% за 90 дней/)).toBeTruthy();
    const map = screen.getByRole('group', { name: /Тепловая карта за 91 день: 3 с простоем, 3 с деградацией/ });
    expect(map.querySelectorAll('.svc-heat-cell')).toHaveLength(91);
    expect(map.querySelectorAll('.svc-heat-down')).toHaveLength(3);
    // every day is read on its own, not only by a tooltip; the last one is today, with its uptime
    expect(within(map).getAllByRole('img', { name: /простой/ })).toHaveLength(3);
    expect(within(map).getByRole('img', { name: 'сегодня: деградация, аптайм 99,4%' })).toBeTruthy();
    expect(screen.getByText('нет данных', { selector: '.svc-legend-item' })).toBeTruthy();
    const events = screen.getByRole('list', { name: 'События сервиса' });
    const rows = within(events).getAllByRole('listitem').map((li) => li.textContent);
    expect(rows).toEqual([
      'сегодняINC-147 · /push-api/health → 50314 мин',
      expect.stringMatching(/^27 нояб\.?INC-144 · рост 5xx после 1\.4\.048 мин$/),
      expect.stringMatching(/^27 нояб\.?Деплой 1\.4\.0 · github-actionsиз CI$/),
      expect.stringMatching(/^12 нояб\.?Плановые работы · API-шлюз20 мин$/),
      // a setting is named in the words of the form; a name this version does not know stays as the API sent it
      expect.stringMatching(/^3 нояб\.?Проверка GET \/push-api\/health изменена: таймаут, expectучастник$/),
    ]);
    // the heading of the mockup, an h2 like the one of the Deploys tab, with the uptime in its row
    const heading = screen.getByRole('heading', { level: 2, name: 'История · gateway' });
    expect(heading.parentElement?.textContent).toMatch(/99,93\s?% за 90 дней/);
    expect(within(events).getByRole('link', { name: 'INC-147 · /push-api/health → 503' }).getAttribute('href')).toBe('/incidents/INC-147');
    // one request was enough (5 items, no cursor)
    expect(source.calls.history).toEqual([{ serviceId: GATEWAY?.id, envId: PROD.id, cursor: null }]);
    expect(screen.queryByRole('button', { name: 'Показать ещё' })).toBeNull();
  });

  it('history: an open incident is the accent and says "идёт"; English texts', async () => {
    const open: HistoryItem = { kind: 'incident', id: '00000000-0000-4000-8000-000000000999', at: '2026-12-03T11:00:00Z', envId: PROD.id, number: 150, title: 'gateway down', severity: 'critical', status: 'triggered', endedAt: null };
    const history = { [GATEWAY?.id ?? '']: { uptime: 99.5, days: historyDays('2026-12-03'), items: [open] } };
    await openOne(TODAY, { history });
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    const side = await screen.findByText('идёт');
    expect(side.className).toContain('svc-problem');
    cleanup();
    await openOne({ ...TODAY, locale: 'en' }, { history });
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    expect(await screen.findByText('ongoing')).toBeTruthy();
    expect(screen.getByText(/99\.50% over 90 days/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'INC-150 · gateway down' })).toBeTruthy();
  });

  it('history: short and empty pages are followed up to the cap, the rest comes with "show more"', async () => {
    // pages alternate: empty, three items; one batch makes at most 5 requests (2 full pages = 6 items)
    const history = { [GATEWAY?.id ?? '']: { uptime: 99.5, days: historyDays('2026-12-03'), items: deployItems(20), pageSizes: [0, 3] } };
    const source = await openOne(TODAY, { history });
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    const events = await screen.findByRole('list', { name: 'События сервиса' });
    expect(within(events).getAllByRole('listitem')).toHaveLength(6);
    expect(source.calls.history).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Показать ещё' }));
    // the second batch starts where the first stopped: 3 + 0 + 3 + 0 + 3 more
    await waitFor(() => { expect(within(events).getAllByRole('listitem')).toHaveLength(15); });
    expect(source.calls.history[5]?.cursor).toBe('p6.5');
    fireEvent.click(screen.getByRole('button', { name: 'Показать ещё' }));
    await waitFor(() => { expect(within(events).getAllByRole('listitem')).toHaveLength(20); });
    expect(screen.queryByRole('button', { name: 'Показать ещё' })).toBeNull();
  });

  it('history: a check.result (and any other server event) does not read the history again', async () => {
    const history = { [GATEWAY?.id ?? '']: { uptime: 99.5, days: historyDays('2026-12-03'), items: deployItems(30), pageSizes: [0, 3] } };
    const source = make({ history });
    const app = await renderServices(source, TODAY, `/probe/${GATEWAY?.id ?? ''}`);
    await screen.findByRole('heading', { name: /gateway/, level: 1 });
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    await screen.findByRole('list', { name: 'События сервиса' });
    const before = source.calls.history.length;
    expect(before).toBe(5);
    const client = app.app.queryClient;
    for (const type of ['check.result', 'service.state', 'incident.resolved', 'agent.status']) {
      const resources = new Set(resourcesForEvent(type));
      await act(async () => { await client.invalidateQueries({ predicate: (q) => typeof q.queryKey[3] === 'string' && resources.has(q.queryKey[3]) }); });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(source.calls.history).toHaveLength(before);
  });

  it('history: a batch stops as soon as it has enough items', async () => {
    const history = { [GATEWAY?.id ?? '']: { uptime: 99.5, days: historyDays('2026-12-03'), items: deployItems(30), pageSizes: [7] } };
    const source = await openOne(TODAY, { history });
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    const events = await screen.findByRole('list', { name: 'События сервиса' });
    expect(within(events).getAllByRole('listitem')).toHaveLength(21);
    expect(source.calls.history.map((c) => c.cursor)).toEqual([null, 'p7.1', 'p14.2']);
    expect(screen.getByRole('button', { name: 'Показать ещё' })).toBeTruthy();
  });

  it('history: a failed "show more" keeps what was read and offers a retry', async () => {
    let broken = false;
    const history = { [GATEWAY?.id ?? '']: { uptime: 99.5, days: historyDays('2026-12-03'), items: deployItems(25), pageSizes: [20] } };
    await openOne(TODAY, { history, fail: (c) => (c === 'history' && broken ? new Error('boom') : null) });
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    const events = await screen.findByRole('list', { name: 'События сервиса' });
    expect(within(events).getAllByRole('listitem')).toHaveLength(20);
    broken = true;
    fireEvent.click(screen.getByRole('button', { name: 'Показать ещё' }));
    expect(await screen.findByText('Не удалось загрузить продолжение истории', {}, { timeout: 4000 })).toBeTruthy();
    expect(within(events).getAllByRole('listitem')).toHaveLength(20);
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() => { expect(within(events).getAllByRole('listitem')).toHaveLength(25); });
    expect(screen.queryByText('Не удалось загрузить продолжение истории')).toBeNull();
  });

  it('history: empty, days without events, and error states', async () => {
    await openOne(TODAY, { history: { [GATEWAY?.id ?? '']: { uptime: null, days: [], items: [] } } });
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    expect(await screen.findByText('Истории пока нет')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'История · gateway' })).toBeTruthy();
    cleanup();
    await openOne(TODAY, { history: { [GATEWAY?.id ?? '']: { uptime: 100, days: historyDays('2026-12-03'), items: [] } } });
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    expect(await screen.findByText('За этот период событий не было.')).toBeTruthy();
    expect(screen.getByText(/100,00\s?% за 90 дней/)).toBeTruthy();
    cleanup();
    await openOne(TODAY, { fail: (c) => (c === 'history' ? new Error('boom') : null) });
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    expect(await screen.findByText('Не удалось загрузить раздел', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'История · gateway' })).toBeTruthy();
  });

  it('history: every setting of a check the API names is said in words, each once; an unknown name stays raw; English too', async () => {
    const changed: HistoryItem = {
      kind: 'check_change', id: '00000000-0000-4000-8000-000000000998', at: '2026-12-02T10:00:00Z', checkId: '00000000-0000-4000-8000-000000000203',
      change: 'updated', checkKind: 'http', name: 'GET /health', actor: 'user',
      // as the API sends them: sorted by name; `constructor` must not find a property of Object
      fields: ['config', 'constructor', 'env_ids', 'flap_m', 'flap_n', 'interval_s', 'min_locations', 'run_from', 'severity', 'timeout_ms'],
    };
    const history = { [GATEWAY?.id ?? '']: { uptime: 99.5, days: historyDays('2026-12-03'), items: [changed] } };
    await openOne(TODAY, { history });
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    const events = await screen.findByRole('list', { name: 'События сервиса' });
    expect(events.textContent).toContain('Проверка GET /health изменена: параметры, constructor, окружения, порог флаппинга, интервал, число точек для подтверждения, проверять из, важность при сбое, таймаут');
    cleanup();
    await openOne({ ...TODAY, locale: 'en' }, { history });
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    expect((await screen.findByRole('list', { name: 'Events of the service' })).textContent)
      .toContain('Check GET /health changed: settings, constructor, environments, flapping threshold, interval, locations to confirm, check from, severity on failure, timeout');
    expect(screen.getByRole('heading', { level: 2, name: 'History · gateway' })).toBeTruthy();
  });

  it('history: a check deleted or a deploy marked here reads the history again when the tab is back (inside its 60 s)', async () => {
    const source = await openOne(TODAY);
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    await screen.findByRole('list', { name: 'События сервиса' });
    expect(source.calls.history).toHaveLength(1);
    // back within the stale time with no change: nothing is read
    fireEvent.click(screen.getByRole('tab', { name: 'Эндпоинты' }));
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    await screen.findByRole('list', { name: 'События сервиса' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(source.calls.history).toHaveLength(1);

    fireEvent.click(screen.getByRole('tab', { name: 'Эндпоинты' }));
    const table = await screen.findByRole('table', { name: 'Эндпоинты' });
    fireEvent.click(within(table).getByRole('button', { name: 'Действия с проверкой GET /push-api/health' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Удалить' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Удалить проверку' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    await waitFor(() => { expect(source.calls.history).toHaveLength(2); });

    fireEvent.click(screen.getByRole('tab', { name: 'Деплои' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Отметить деплой' }));
    const mark = await screen.findByRole('dialog', { name: 'Отметить деплой' });
    fireEvent.change(within(mark).getByLabelText(/^Версия/), { target: { value: '1.4.3' } });
    fireEvent.click(within(mark).getByRole('button', { name: 'Отметить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    fireEvent.click(screen.getByRole('tab', { name: 'История' }));
    await waitFor(() => { expect(source.calls.history).toHaveLength(3); });
  });

  it('deploys (K5) are a tab of the service, in the order of the mockup, read for the environment in view', async () => {
    const first = SAMPLE_DEPLOYS[0];
    if (first === undefined) throw new Error('fixture');
    const deploys = createFakeServiceOpsSource([{ ...first, envId: PROD.id }, { ...first, id: 'd-stage', envId: STAGE.id, version: '9.9.9' }]);
    await openOne({ ...OWNER, deploys });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Эндпоинты', 'Зависимости', 'SSL', 'Деплои', 'История']);
    fireEvent.click(screen.getByRole('tab', { name: 'Деплои' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Деплои · gateway' })).toBeTruthy();
    const list = await screen.findByRole('list', { name: 'Деплои сервиса' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(list.textContent).toContain('1.4.2');
    expect(list.textContent).not.toContain('9.9.9');
    // an owner may mark a deploy from the tab
    expect(screen.getByRole('button', { name: 'Отметить деплой' })).toBeTruthy();
  });

  it('endpoints: empty and error states', async () => {
    await openOne(OWNER, { checks: {} });
    expect(await screen.findByText('Проверок у сервиса пока нет')).toBeTruthy();
    cleanup();
    await openOne(OWNER, { fail: (c) => (c === 'checks' ? new Error('boom') : null) });
    expect(await screen.findByText('Не удалось загрузить раздел', {}, { timeout: 4000 })).toBeTruthy();
  });

  it('a missing service is a 404 screen; a 403 is the forbidden screen', async () => {
    await renderServices(make(), OWNER, '/probe/00000000-0000-4000-8000-0000000000ff');
    expect(await screen.findByRole('heading', { name: 'Такой страницы нет' })).toBeTruthy();
    expect(screen.getByText('Ошибка 404')).toBeTruthy();
    cleanup();
    await renderServices(make({ fail: (c) => (c === 'get' ? new ApiError({ code: 'forbidden', status: 403, message: 'no' }) : null) }), OWNER, `/probe/${GATEWAY?.id ?? ''}`);
    await screen.findByText(/доступа/i);
  });

  it('edit: a taken name is a field error and nothing is sent; a rename saves and says so', async () => {
    const source = await openOne({ role: 'engineer' });
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить сервис' });
    const name = within(dialog).getByRole('textbox', { name: /Название/ });
    await waitFor(() => { expect(source.calls.list.length).toBeGreaterThan(0); });
    type(name, 'auth');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('Сервис с таким названием уже есть')).toBeTruthy();
    expect(source.calls.updates).toHaveLength(0);
    type(name, 'edge-gateway');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Сервис «edge-gateway» сохранён');
    expect(source.calls.updates).toEqual([{ id: GATEWAY?.id, request: { name: 'edge-gateway', owner_team: 'Backend' } }]);
  });

  it('edit: an unknown outcome says it may be saved and refreshes', async () => {
    const source = await openOne(OWNER, { fail: (c) => (c === 'update' ? new Error('network down') : null) });
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить сервис' });
    type(within(dialog).getByRole('textbox', { name: /Название/ }), 'edge-gateway');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('Результат неизвестен')).toBeTruthy();
    expect(within(dialog).getByText(/мог уже сохраниться/)).toBeTruthy();
    expect(source.calls.updates).toHaveLength(1);
  });

  it('edit rights: viewer no; limited member only when every environment of the service is in scope', async () => {
    await openOne({ role: 'viewer' });
    expect(screen.queryByRole('button', { name: 'Изменить' })).toBeNull();
    cleanup();
    await openOne({ role: 'engineer', unrestrictedScope: false, environments: [{ id: PROD.id, key: 'production', name: 'production' }] });
    expect(screen.queryByRole('button', { name: 'Изменить' })).toBeNull();
    cleanup();
    await openOne({ role: 'engineer', unrestrictedScope: false, environments: [{ id: PROD.id, key: 'production', name: 'production' }, { id: STAGE.id, key: 'staging', name: 'staging' }] });
    expect(await screen.findByRole('button', { name: 'Изменить' })).toBeTruthy();
  });
});

describe('S3 links to the other screens of the service', () => {
  const id = GATEWAY.id;
  const hrefOf = (name: string): string | null => screen.getByRole('link', { name }).getAttribute('href');

  it('links to metrics and heartbeat in the order of the screen map, with the service id; deploys are a tab, not a link', async () => {
    await renderServices(make(), { role: 'viewer' }, `/probe/${id}`);
    await screen.findByRole('heading', { name: /gateway/, level: 1 });
    const nav = screen.getByRole('navigation', { name: 'Связанные разделы сервиса' });
    expect(within(nav).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Метрики', `/services/${id}/metrics`],
      ['Heartbeat', `/services/${id}/heartbeat`],
    ]);
    expect(screen.getByRole('tab', { name: 'Деплои' })).toBeTruthy();
  });

  it('has English messages', async () => {
    await renderServices(make(), { role: 'viewer', locale: 'en' }, `/probe/${id}`);
    await screen.findByRole('heading', { name: /gateway/, level: 1 });
    expect(hrefOf('Metrics')).toBe(`/services/${id}/metrics`);
    expect(screen.queryByRole('link', { name: 'Deploys' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Deploys' })).toBeTruthy();
    expect(hrefOf('Heartbeat')).toBe(`/services/${id}/heartbeat`);
  });

  it.each(['owner', 'admin', 'engineer'])('%s may add an endpoint: the link goes to the check form', async (role) => {
    await renderServices(make(), { role }, `/probe/${id}`);
    await screen.findByRole('table', { name: 'Эндпоинты' });
    expect(hrefOf('Добавить эндпоинт')).toBe(`/services/${id}/checks/new`);
  });

  it('a viewer sees the table but no add-endpoint link', async () => {
    await renderServices(make(), { role: 'viewer' }, `/probe/${id}`);
    await screen.findByRole('table', { name: 'Эндпоинты' });
    expect(screen.queryByRole('link', { name: 'Добавить эндпоинт' })).toBeNull();
  });

  it('a limited engineer who does not cover every environment of the service gets no add-endpoint link (Q-51)', async () => {
    await renderServices(make(), { role: 'engineer', unrestrictedScope: false, environments: [{ id: PROD.id, key: 'production', name: 'production' }] }, `/probe/${id}`);
    await screen.findByRole('table', { name: 'Эндпоинты' });
    expect(screen.queryByRole('link', { name: 'Добавить эндпоинт' })).toBeNull();
  });

  it('a limited engineer who covers all environments of the service gets the link', async () => {
    await renderServices(make(), { role: 'engineer', unrestrictedScope: false, environments: [{ id: PROD.id, key: 'production', name: 'production' }, { id: STAGE.id, key: 'staging', name: 'staging' }] }, `/probe/${id}`);
    await screen.findByRole('table', { name: 'Эндпоинты' });
    expect(hrefOf('Добавить эндпоинт')).toBe(`/services/${id}/checks/new`);
  });

  it('the add-endpoint link is also there when there are no endpoints yet, and in English', async () => {
    await renderServices(make({ checks: { [id]: [] } }), { role: 'engineer', locale: 'en' }, `/probe/${id}`);
    await screen.findByRole('heading', { name: /gateway/, level: 1 });
    expect((await screen.findByRole('link', { name: 'Add endpoint' })).getAttribute('href')).toBe(`/services/${id}/checks/new`);
  });
});

describe('S5 the wizard', () => {
  async function openWizard(member: Member = OWNER, options: FakeOptions = {}) {
    const source = make(options);
    const app = await renderServices(source, member, '/probe/new');
    await screen.findByRole('heading', { name: 'Что это за сервис?', level: 1 });
    return { source, app };
  }
  const submit = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Дальше: эндпоинты' })); };
  const addr = (env: string): HTMLInputElement => screen.getByRole<HTMLInputElement>('textbox', { name: `Адрес в окружении ${env}` });
  const nameBox = (): HTMLInputElement => screen.getByRole<HTMLInputElement>('textbox', { name: /Название/ });

  it('shows the four steps (the first is current), the eight types and a field per environment', async () => {
    await openWizard();
    expect(screen.getAllByRole('radio')).toHaveLength(8);
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /HTTP-сервис/ }).checked).toBe(true);
    expect(addr('production')).toBeTruthy();
    expect(addr('staging')).toBeTruthy();
    expect(document.querySelectorAll('.svc-step')).toHaveLength(4);
    expect(document.querySelector('[aria-current="step"]')?.textContent).toContain('Тип и адреса');
  });

  it('validates on submit, keeps the button enabled and moves the focus to the first problem', async () => {
    const { source } = await openWizard();
    submit();
    await waitFor(() => { expect(document.activeElement).toBe(nameBox()); });
    expect(screen.getByText('Введите название')).toBeTruthy();
    expect(screen.getByText('Укажите адрес хотя бы в одном окружении')).toBeTruthy();
    expect(source.calls.creates).toHaveLength(0);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Дальше: эндпоинты' }).disabled).toBe(false);
  });

  it('an address with a login and password is a field error and nothing is sent', async () => {
    const { source } = await openWizard();
    type(nameBox(), 'push');
    type(addr('production'), 'https://user:pass@x.example');
    submit();
    expect(await screen.findByText(/Адрес: host\[:port\]/)).toBeTruthy();
    expect(source.calls.creates).toHaveLength(0);
    expect(source.calls.probes).toHaveLength(0);
  });

  it('a taken name is refused before sending', async () => {
    const { source } = await openWizard();
    await waitFor(() => { expect(source.calls.list.length).toBeGreaterThan(0); });
    type(nameBox(), ' AUTH ');
    expect(await screen.findByText('Сервис с таким названием уже есть')).toBeTruthy();
    submit();
    expect(source.calls.creates).toHaveLength(0);
  });

  it('live check: after a pause the address is probed; reachable is quiet, no answer is a warning that does not block', async () => {
    const { source } = await openWizard();
    probeClock();
    type(addr('production'), 'https://push.acme.test/api');
    expect(screen.getByText('проверяем…')).toBeTruthy();
    await elapse(PROBE_DELAY_MS);
    await shown('доступен · 24 мс');
    expect(source.calls.probes).toEqual([{ kind: 'tcp', config: { host: 'push.acme.test', port: 443 }, env_id: PROD.id, run_from: 'fra' }]);
    type(addr('staging'), 'push-down.example:5432');
    await elapse(PROBE_DELAY_MS);
    await shown('не отвечает');
    expect(screen.getByText(/проверять будет агент/)).toBeTruthy();
    type(nameBox(), 'push');
    submit();
    await vi.waitFor(() => { expect(source.calls.creates).toHaveLength(1); });
  });

  it('live check: no probe right after typing, none one ms early, exactly one at the delay', async () => {
    const { source } = await openWizard();
    probeClock();
    type(addr('production'), 'push.acme.test');
    expect(source.calls.probes).toHaveLength(0);
    await elapse(PROBE_DELAY_MS - 1);
    expect(source.calls.probes).toHaveLength(0);
    await elapse(1);
    expect(source.calls.probes).toHaveLength(1);
    await shown('доступен · 24 мс');
    expect(source.calls.probes).toHaveLength(1);
  });

  it('live check: an internal address is not probed even after the full delay', async () => {
    const { source } = await openWizard();
    probeClock();
    type(addr('production'), 'db.internal:5432');
    await elapse(PROBE_DELAY_MS);
    expect(source.calls.probes).toHaveLength(0);
  });

  it('live check: typing does not fire a probe per key', async () => {
    const { source } = await openWizard();
    probeClock();
    type(addr('production'), 'a.example');
    type(addr('production'), 'a.exampl');
    type(addr('production'), 'b.example');
    await elapse(PROBE_DELAY_MS);
    await shown('доступен · 24 мс');
    expect(source.calls.probes.map((p) => p.config.host)).toEqual(['b.example']);
  });

  it('live check: a probe that failed says "could not check", not "no answer", and can be repeated', async () => {
    let failing = true;
    const { source } = await openWizard(OWNER, { fail: (c) => (c === 'probe' && failing ? new ApiError({ code: 'rate_limited', status: 429, message: 'slow down' }) : null) });
    probeClock();
    type(addr('production'), 'push.example');
    await elapse(PROBE_DELAY_MS);
    await shown('проверить не удалось');
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Проверить ещё раз' }));
    await elapse(PROBE_DELAY_MS);
    await shown('доступен · 24 мс');
    expect(source.calls.probes).toHaveLength(2);
  });

  it('creates the service with entries only for the filled environments, then goes to it', async () => {
    const { source, app } = await openWizard();
    type(nameBox(), '  push   notifications ');
    type(screen.getByRole('textbox', { name: /Команда/ }), 'Backend');
    fireEvent.click(screen.getByRole('radio', { name: /PostgreSQL/ }));
    type(addr('production'), 'pg.example:6432');
    submit();
    await waitFor(() => { expect(source.calls.creates).toHaveLength(1); });
    expect(source.calls.creates[0]?.request).toEqual({
      name: 'push notifications',
      type: 'postgres',
      owner_team: 'Backend',
      envs: [{ env_id: PROD.id, base_url: 'pg.example:6432', enabled: true }],
    });
    expect((source.calls.creates[0]?.key ?? '').length).toBeGreaterThanOrEqual(8);
    await waitFor(() => { expect(app.app.router.state.location.pathname).toMatch(/^\/services\/00000000-/); });
  });

  it('a cron job has no address: environments are chosen, one is needed', async () => {
    const { source } = await openWizard();
    type(nameBox(), 'nightly');
    fireEvent.click(screen.getByRole('radio', { name: /Cron/ }));
    expect(screen.queryByRole('textbox', { name: /Адрес в окружении/ })).toBeNull();
    submit();
    expect(await screen.findByText('Выберите хотя бы одно окружение')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'staging' }));
    submit();
    await waitFor(() => { expect(source.calls.creates).toHaveLength(1); });
    expect(source.calls.creates[0]?.request.envs).toEqual([{ env_id: STAGE.id, base_url: null, enabled: true }]);
  });

  it('an unknown outcome says it may be saved, refreshes, and the retry keeps the Idempotency-Key', async () => {
    let failing = true;
    const { source } = await openWizard(OWNER, { fail: (c) => (c === 'create' && failing ? new ApiError({ code: 'internal', status: 503, message: 'down' }) : null) });
    type(nameBox(), 'push');
    type(addr('production'), 'push.example');
    const before = source.calls.list.length;
    submit();
    expect(await screen.findByText('Результат неизвестен')).toBeTruthy();
    expect(screen.getByText(/мог уже сохраниться/)).toBeTruthy();
    await waitFor(() => { expect(source.calls.list.length).toBeGreaterThan(before); });
    failing = false;
    submit();
    await waitFor(() => { expect(source.calls.creates).toHaveLength(2); });
    expect(source.calls.creates[1]?.key).toBe(source.calls.creates[0]?.key);
  });

  it('a conflict from the server is a field error', async () => {
    const { source } = await openWizard(OWNER, { fail: (c) => (c === 'create' ? new ApiError({ code: 'conflict', status: 409, message: 'x', field: 'body.name' }) : null) });
    type(nameBox(), 'push');
    type(addr('production'), 'push.example');
    submit();
    expect(await screen.findByText('Сервис с таким названием уже есть')).toBeTruthy();
    expect(source.calls.creates).toHaveLength(1);
  });

  it('a 403 on save says there is no right and does not claim the change may be saved', async () => {
    await openWizard(OWNER, { fail: (c) => (c === 'create' ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) });
    type(nameBox(), 'push');
    type(addr('production'), 'push.example');
    submit();
    expect(await screen.findByText('У вас нет права на это действие.')).toBeTruthy();
    expect(screen.queryByText('Результат неизвестен')).toBeNull();
  });

  it('a viewer gets the forbidden screen and nothing is loaded', async () => {
    const source = make();
    await renderServices(source, { role: 'viewer' }, '/probe/new');
    await screen.findByText(/доступа/i);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(source.calls.list).toHaveLength(0);
  });

  it('a limited member is offered only their own environments', async () => {
    await renderServices(make(), { role: 'engineer', unrestrictedScope: false, environments: [{ id: STAGE.id, key: 'staging', name: 'staging' }] }, '/probe/new');
    await screen.findByRole('heading', { name: 'Что это за сервис?', level: 1 });
    expect(screen.queryByRole('textbox', { name: 'Адрес в окружении production' })).toBeNull();
    expect(addr('staging')).toBeTruthy();
  });

  it('English', async () => {
    await renderServices(make(), { role: 'owner', locale: 'en' }, '/probe/new');
    await screen.findByRole('heading', { name: 'What kind of service is it?', level: 1 });
    expect(screen.getByRole('button', { name: 'Next: endpoints' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Address in production' })).toBeTruthy();
  });
});

// T-457 (T-456 review): the service links take the typed route `/services/$serviceId` with params, as the checks page does, so a
// renamed route or parameter is a type error instead of a silently dead link. The href is the same (tested above and in the overview).
describe('the service links use the typed route', () => {
  it.each(['src/features/services/ServicesPage.tsx', 'src/features/services/DepsTab.tsx', 'src/features/overview/OverviewPage.tsx'])('%s', (file) => {
    const source = readFileSync(join(process.cwd(), file), 'utf8');
    // whatever the wrapping of the attributes: the typed route, and no path built from a template or a concatenated string
    expect(source).toMatch(/to="\/services\/\$serviceId"/);
    expect(source).toMatch(/params=\{\{\s*serviceId:/);
    expect(source).not.toMatch(/to=\{\s*[`'"]\/services\//);
  });
});

describe('review fixes', () => {
  async function openOne(options: FakeOptions = {}) {
    const source = make(options);
    await renderServices(source, OWNER, `/probe/${GATEWAY?.id ?? ''}`);
    await screen.findByRole('heading', { name: /gateway/, level: 1 });
    return source;
  }
  const base = { severity: 'critical', intervalS: 30, runFrom: ['fra'], http: null, stats: null, ssl: null } as const;

  it('Q-62: a check without environments stays in the list, tagged "not running", in endpoints and in SSL', async () => {
    const checks = {
      [GATEWAY?.id ?? '']: [
        { ...base, id: 'h1', kind: 'http', envIds: [], http: { method: 'GET', path: '/old', status: '200', jsonPath: null, equals: null, maxMs: null } },
        { ...base, id: 'h2', kind: 'http', envIds: [STAGE.id], http: { method: 'GET', path: '/stage-only', status: '200', jsonPath: null, equals: null, maxMs: null } },
        { ...base, id: 's1', kind: 'ssl', envIds: [], ssl: { host: 'old.example', port: 443, warnDays: 14, critDays: 3 } },
      ],
    };
    // a certificate a result saw before the check lost its environments is not its reading now
    const results = { s1: [{ time: new Date().toISOString(), location: 'fra', outcome: 'ok' as const, error: null, cert: { issuer: null, validTo: '2027-06-01T00:00:00.000Z', daysLeft: 150, san: null, tls: null } }] };
    const source = await openOne({ checks, results });
    const table = await screen.findByRole('table', { name: 'Эндпоинты' });
    expect(table.textContent).toContain('/old');
    expect(table.textContent).toContain('не запускается');
    expect(table.textContent).not.toContain('/stage-only');
    fireEvent.click(screen.getByRole('tab', { name: 'SSL' }));
    const list = await screen.findByRole('list', { name: 'Сертификаты сервиса' });
    expect(list.textContent).toContain('old.example');
    expect(list.textContent).toContain('не запускается');
    expect(list.textContent).toContain('нет данных о сертификате');
    expect(list.textContent).not.toContain('150');
    expect(source.calls.latest).toEqual([]);
  });

  it('SSL: the threshold is strict "less than": exactly the warning days left is still fine', async () => {
    const now = new Date('2026-12-03T12:00:00Z');
    const check = (id: string) => ({ ...base, id, intervalS: 21600, envIds: null, kind: 'ssl', ssl: { host: `${id}.example`, port: 443, warnDays: 14, critDays: 3 } });
    const point = (days: number) => [{ time: '2026-12-03T11:00:00.000Z', location: 'fra', outcome: 'ok' as const, error: null, cert: { issuer: null, validTo: new Date(now.getTime() + days * 86_400_000 + 3_600_000).toISOString(), daysLeft: days, san: null, tls: null } }];
    const source = make({ checks: { [GATEWAY?.id ?? '']: [check('a'), check('b'), check('c'), check('d')] }, results: { a: point(14), b: point(13), c: point(3), d: point(2) } });
    await renderServices(source, { ...OWNER, now }, `/probe/${GATEWAY?.id ?? ''}`);
    await screen.findByRole('heading', { name: /gateway/, level: 1 });
    fireEvent.click(screen.getByRole('tab', { name: 'SSL' }));
    const list = await screen.findByRole('list', { name: 'Сертификаты сервиса' });
    await waitFor(() => { expect(list.querySelectorAll('.dz-tag')).toHaveLength(4); });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((i) => i.querySelector('.dz-tag')?.textContent)).toEqual(['в порядке', 'скоро истечёт', 'скоро истечёт', 'критично']);
  });

  it('the wizard never sends an internal address to the cloud probe', async () => {
    const source = make();
    await renderServices(source, OWNER, '/probe/new');
    await screen.findByRole('heading', { name: 'Что это за сервис?', level: 1 });
    const box = screen.getByRole<HTMLInputElement>('textbox', { name: 'Адрес в окружении production' });
    probeClock();
    for (const internal of ['http://localhost', 'localhost:5432', 'db.internal', 'a_b.example', '10.0.0.5', '[::1]:80', '2001:db8::1', 'printer.local', 'redis']) {
      type(box, internal);
      await shown('адрес внутренний — его проверит агент');
    }
    // a public http:// address is not internal: only an agent checks it
    type(box, 'http://a.example');
    await shown('проверит только агент');
    expect(screen.queryByText('адрес внутренний — его проверит агент')).toBeNull();
    await elapse(PROBE_DELAY_MS + 300);
    expect(source.calls.probes).toHaveLength(0);
    // an internal address may still be saved: an agent checks it
    type(screen.getByRole('textbox', { name: /Название/ }), 'internal-db');
    type(box, 'db.internal:5432');
    fireEvent.click(screen.getByRole('button', { name: 'Дальше: эндпоинты' }));
    await vi.waitFor(() => { expect(source.calls.creates).toHaveLength(1); });
  });

  it('a stale probe answer is never shown for the address that replaced it', async () => {
    const source = make({ probeDelayMs: (host) => (host === 'slow.example' ? 900 : 0) });
    await renderServices(source, OWNER, '/probe/new');
    await screen.findByRole('heading', { name: 'Что это за сервис?', level: 1 });
    const box = screen.getByRole<HTMLInputElement>('textbox', { name: 'Адрес в окружении production' });
    probeClock();
    type(box, 'slow.example');
    await elapse(PROBE_DELAY_MS);
    expect(source.calls.probes).toHaveLength(1);
    type(box, 'b-down.example');
    await elapse(PROBE_DELAY_MS);
    await shown('не отвечает');
    await elapse(1200);
    expect(screen.queryByText(/доступен/)).toBeNull();
    expect(screen.getByText('не отвечает')).toBeTruthy();
  });

  it('the wizard sends nothing when the contract would refuse the request', async () => {
    const source = make();
    await renderServices(source, { role: 'engineer', environments: [{ id: 'not-a-uuid', key: 'production', name: 'production' }] }, '/probe/new');
    await screen.findByRole('heading', { name: 'Что это за сервис?', level: 1 });
    type(screen.getByRole('textbox', { name: /Название/ }), 'push');
    type(screen.getByRole('textbox', { name: 'Адрес в окружении production' }), 'push.example');
    fireEvent.click(screen.getByRole('button', { name: 'Дальше: эндпоинты' }));
    expect(await screen.findByText('Не получилось сохранить')).toBeTruthy();
    expect(source.calls.creates).toHaveLength(0);
  });
});
