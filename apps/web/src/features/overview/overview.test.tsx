import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { defineFeature } from '../../app/public';
import { renderApp, snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { messages } from './messages';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakeOverviewSource, EMPTY_OVERVIEW, SAMPLE_OVERVIEW } from './fake';
import { OverviewView } from './OverviewPage';
import { dotOf, floorPct, primaryIncident, sortServices } from './present';
import { createHttpOverviewSource, parseOverview, type OverviewSnapshot, type OverviewSource } from './source';

const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
const NOW = Date.parse('2026-12-03T03:26:02Z');

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});


async function mount(source: OverviewSource, role: RoleOptions = OWNER, width = 1440) {
  return renderProbe(<OverviewView source={source} now={() => NOW} />, role, { width });
}

const serverError = () => new ApiError({ code: 'internal', status: 500, message: 'boom' });

describe('A1: the overview', () => {
  it('shows the KPI tiles, the incident banner and the service table with strips, problems first', async () => {
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW));
    await screen.findByRole('table', { name: 'Сервисы' });
    expect(screen.getByRole('heading', { level: 1, name: 'Обзор' })).toBeTruthy();
    const kpis = screen.getByRole('region', { name: 'Ключевые показатели' });
    expect(within(kpis).getByText('28 / 30')).toBeTruthy();
    expect(within(kpis).getByText('142 проверки')).toBeTruthy();
    expect(within(kpis).getByText('MTTA 1 мин 40 с')).toBeTruthy();
    expect(within(kpis).getByText('99,94%')).toBeTruthy();
    expect(within(kpis).getByText('SLO 99,9%')).toBeTruthy();
    expect(screen.getByText('payments-api: /health отвечает 503')).toBeTruthy();
    expect(screen.getByText('INC-142 · 14 мин · причина, вероятно, в postgres-main · подтверждено: Аня К.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Открыть инцидент' }).getAttribute('href')).toBe('/incidents/INC-142');
    const table = screen.getByRole('table', { name: 'Сервисы' });
    const names = within(table).getAllByRole('link').map((a) => a.textContent);
    expect(names.slice(0, 3)).toEqual(['payments-api', 'postgres-main', 'checkout-web']);
    expect(within(table).getAllByRole('img', { name: /^90 дней: / }).length).toBe(9);
    expect(within(table).getByRole('img', { name: '90 дней: 1 со сбоем, 1 с деградацией' })).toBeTruthy();
    expect(within(table).getByText('640 мс')).toBeTruthy();
    expect(within(table).getAllByText('100%').length).toBe(4);
    expect(within(table).getAllByRole('img', { name: 'Сбой' }).length).toBe(2);
    expect(within(table).getAllByRole('img', { name: 'Работает' }).length).toBe(6);
  });

  it('English texts', async () => {
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), { ...OWNER, locale: 'en' });
    await screen.findByRole('table', { name: 'Services' });
    expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeTruthy();
    expect(screen.getByText('INC-142 · 14m · probably caused by postgres-main · acknowledged by Аня К.')).toBeTruthy();
    expect(screen.getByText('142 checks')).toBeTruthy();
    expect(screen.getByText('99.94%')).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Services' })).toBeTruthy();
  });

  it('no open incident: no banner, the tile stays neutral', async () => {
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, incidents: [] }));
    await screen.findByRole('table', { name: 'Сервисы' });
    expect(screen.queryByText('payments-api: /health отвечает 503')).toBeNull();
    expect(document.querySelector('.dz-kpi-problem')).toBeNull();
  });

  it('several open incidents: the banner is about the unacknowledged one, the rest are counted', async () => {
    const extra = { ...SAMPLE_OVERVIEW.incidents[0]!, id: 'inc-150', number: 150, title: 'gateway: 503', status: 'triggered' as const, ackedByName: null, cause: null, startedAt: '2026-12-03T03:20:00Z' };
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, incidents: [SAMPLE_OVERVIEW.incidents[0]!, extra] }));
    expect(await screen.findByText('gateway: 503')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Открыть инцидент' }).getAttribute('href')).toBe('/incidents/INC-150');
    expect(screen.getByRole('link', { name: 'ещё 1 открытый инцидент' }).getAttribute('href')).toBe('/incidents');
    expect(document.body.textContent).toContain('ещё не подтверждён');
  });
});

describe('states X7, X8', () => {
  it('loading is announced', async () => {
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW, { delayMs: 50 }));
    expect((await screen.findByText('Загружаем обзор…')).getAttribute('role')).toBe('status');
    await screen.findByRole('table', { name: 'Сервисы' });
  });

  it('empty: the next step of X7 for an engineer, none for a viewer', async () => {
    await mount(createFakeOverviewSource(EMPTY_OVERVIEW), { role: 'engineer', unrestrictedScope: true });
    expect(await screen.findByRole('heading', { name: /сервис/i })).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    cleanup();
    await mount(createFakeOverviewSource(EMPTY_OVERVIEW), { role: 'viewer', unrestrictedScope: true });
    await screen.findByRole('heading', { name: /сервис/i });
    expect(screen.queryByRole('button', { name: 'Добавить сервис' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Проверка' })).toBeNull();
  });

  it('error without data: the server screen with a retry that works', async () => {
    let broken = true;
    const source = createFakeOverviewSource(SAMPLE_OVERVIEW, { fail: () => (broken ? serverError() : null) });
    await mount(source);
    const retry = await screen.findByRole('button', { name: 'Повторить' }, { timeout: 9000 });
    broken = false;
    fireEvent.click(retry);
    await screen.findByRole('table', { name: 'Сервисы' });
  });

  it('403 is the forbidden screen and is not retried', async () => {
    const source = createFakeOverviewSource(SAMPLE_OVERVIEW, { fail: () => new ApiError({ code: 'forbidden', status: 403, message: 'no' }) });
    await mount(source);
    await screen.findByRole('heading', { level: 2 });
    expect(screen.queryByRole('table')).toBeNull();
    expect(source.calls.length).toBe(1);
  });

  it('a failed refresh keeps the last data and says so', async () => {
    let broken = false;
    const source = createFakeOverviewSource(SAMPLE_OVERVIEW, { fail: () => (broken ? serverError() : null) });
    await mount(source);
    await screen.findByRole('table', { name: 'Сервисы' });
    broken = true;
    act(() => { source.emit(); });
    expect(await screen.findByText('Не удалось обновить данные', undefined, { timeout: 9000 })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Сервисы' })).toBeTruthy();
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    await waitFor(() => { expect(screen.queryByText('Не удалось обновить данные')).toBeNull(); });
  });
});

describe('live updates', () => {
  it('an event from the source refetches and the screen follows', async () => {
    const source = createFakeOverviewSource(SAMPLE_OVERVIEW);
    await mount(source);
    await screen.findByText('28 / 30');
    source.set({ ...SAMPLE_OVERVIEW, incidents: [], kpis: { ...SAMPLE_OVERVIEW.kpis, servicesOk: 30 } });
    act(() => { source.emit(); });
    await screen.findByText('30 / 30');
    expect(screen.queryByText('payments-api: /health отвечает 503')).toBeNull();
  });

  it('unsubscribes when the screen goes away', async () => {
    const source = createFakeOverviewSource(SAMPLE_OVERVIEW);
    const off = vi.fn();
    const spy: OverviewSource = { ...source, subscribe: (cb) => { const un = source.subscribe(cb); return () => { off(); un(); }; } };
    await mount(spy);
    await screen.findByText('28 / 30');
    cleanup();
    expect(off).toHaveBeenCalled();
  });

  it('the HTTP source polls on its interval while the tab is visible and stops on unsubscribe', () => {
    vi.useFakeTimers();
    const source = createHttpOverviewSource({ request: vi.fn() } as never, { pollMs: 1000 });
    const changed = vi.fn();
    const off = source.subscribe(changed);
    vi.advanceTimersByTime(3000);
    expect(changed).toHaveBeenCalledTimes(3);
    try {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      vi.advanceTimersByTime(2000);
      expect(changed).toHaveBeenCalledTimes(3);
    } finally {
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    }
    off();
    vi.advanceTimersByTime(5000);
    expect(changed).toHaveBeenCalledTimes(3);
  });
});

describe('roles and environments', () => {
  it('X7: an engineer gets the call to action, a viewer does not', async () => {
    await mount(createFakeOverviewSource(EMPTY_OVERVIEW), { role: 'engineer', unrestrictedScope: true });
    await screen.findByRole('heading', { name: /сервис/i });
    expect(screen.getByRole('button', { name: 'Добавить сервис' })).toBeTruthy();
  });

  it('a limited-scope engineer still sees the data; an unknown role gets no add button', async () => {
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), { role: 'engineer', unrestrictedScope: false });
    await screen.findByRole('table', { name: 'Сервисы' });
    expect(screen.getByRole('link', { name: 'Проверка' })).toBeTruthy();
    cleanup();
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), { role: 'mystery', unrestrictedScope: true });
    // the route refuses a role it does not know: the forbidden screen, with no add buttons and no data
    await screen.findByText('Нет доступа');
    expect(screen.queryByRole('table', { name: 'Сервисы' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Проверка' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Сервис' })).toBeNull();
  });

  it('a definite 4xx without data is not polled again', async () => {
    const source = createFakeOverviewSource(SAMPLE_OVERVIEW, { fail: () => new ApiError({ code: 'forbidden', status: 403, message: 'no' }) });
    await mount(source);
    await screen.findByRole('heading', { level: 2 });
    act(() => { source.emit(); });
    await new Promise((r) => setTimeout(r, 50));
    expect(source.calls.length).toBe(1);
  });

  it.each([[403, 'forbidden', false], [404, 'not_found', false], [408, 'unknown_code', true], [429, 'rate_limited', true], [503, 'unavailable', true]] as const)(
    'no data and %i: a tick of the poll %s',
    async (status, code, polls) => {
      const source = createFakeOverviewSource(SAMPLE_OVERVIEW, { fail: () => new ApiError({ code, status, message: 'x' }) });
      await mount(source);
      await screen.findByRole('heading', { level: 2 }, { timeout: 9000 });
      const before = source.calls.length;
      act(() => { source.emit(); });
      await new Promise((r) => setTimeout(r, 100));
      if (polls) expect(source.calls.length).toBeGreaterThan(before);
      else expect(source.calls.length).toBe(before);
    },
    15000,
  );

  it('resubscribes and reloads when the environment changes', async () => {
    const source = createFakeOverviewSource(SAMPLE_OVERVIEW);
    // the overview as the page of "/", where the switcher of the shell leads back to
    const overview = defineFeature({
      id: 'overview',
      i18n: [messages],
      routes: [{ id: 'overview.home', path: '/', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => Promise.resolve({ default: () => <OverviewView source={source} now={() => NOW} /> }) }],
      navigation: [],
    });
    await renderApp({ path: '/', fake: { snapshot: snapshotWithRole('owner', { unrestrictedScope: true }) }, boot: { loaders: { ...probeLoaders, '/src/features/overview/feature.ts': () => Promise.resolve({ default: overview }) } } });
    await screen.findByRole('table', { name: 'Сервисы' });
    expect(source.calls.map((c) => c.envId)).toEqual(['00000000-0000-4000-8000-0000000000b1']);
    fireEvent.click(screen.getByRole('button', { name: /Компания и окружение/ }));
    fireEvent.click((await screen.findAllByRole('menuitem')).find((i) => i.textContent === 'staging') as HTMLElement);
    await waitFor(() => { expect(source.calls.map((c) => c.envId)).toEqual(['00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000b2']); }, { timeout: 5000 });
    const before = source.calls.length;
    await screen.findByRole('table', { name: 'Сервисы' });
    act(() => { source.emit(); });
    await waitFor(() => { expect(source.calls.length).toBe(before + 1); });
    expect(source.calls.at(-1)?.envId).toBe('00000000-0000-4000-8000-0000000000b2');
  });

  it('hides the stale-data banner while offline', async () => {
    let broken = false;
    const source = createFakeOverviewSource(SAMPLE_OVERVIEW, { fail: () => (broken ? serverError() : null) });
    await mount(source);
    await screen.findByRole('table', { name: 'Сервисы' });
    broken = true;
    act(() => { source.emit(); });
    await screen.findByText('Не удалось обновить данные', undefined, { timeout: 9000 });
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    try {
      act(() => { window.dispatchEvent(new Event('offline')); });
      await waitFor(() => { expect(screen.queryByText('Не удалось обновить данные')).toBeNull(); });
    } finally {
      Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
      act(() => { window.dispatchEvent(new Event('online')); });
    }
  });
});

describe('widths', () => {
  it('1440: five columns, the add-check button and the search button', async () => {
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW));
    const table = await screen.findByRole('table', { name: 'Сервисы' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Сервис', 'Проверки', '90 дней', 'p95', 'Аптайм']);
    expect(screen.getByRole('link', { name: 'Проверка' }).getAttribute('href')).toBe('/checks/new');
    expect(screen.getByRole('button', { name: 'Поиск' })).toBeTruthy();
  });

  it('768 (W1): three columns, an icon search and the add-service button', async () => {
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), OWNER, 834);
    const table = await screen.findByRole('table', { name: 'Сервисы' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Сервис', '90 дней', 'Аптайм']);
    expect(screen.getByRole('button', { name: 'Поиск' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Сервис' }).getAttribute('href')).toBe('/services/new');
  });

  it('390 (W2): cards instead of a table, the banner with the incident number on the button', async () => {
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), OWNER, 390);
    const list = await screen.findByRole('list', { name: 'Сервисы' });
    expect(screen.queryByRole('table')).toBeNull();
    expect(within(list).getAllByRole('listitem').length).toBe(9);
    expect(screen.getByRole('link', { name: 'Открыть INC-142' })).toBeTruthy();
    expect(screen.getByText('Открытый инцидент · 14 мин')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Обзор' }).className).toContain('dz-sr-only');
  });
});

describe('model', () => {
  it('only a failure or a degradation gets the accent; unknown states are quiet', () => {
    expect([dotOf('ok'), dotOf('warning'), dotOf('critical'), dotOf('no_data'), dotOf('maintenance')]).toEqual(['healthy', 'degraded', 'problem', 'unknown', 'unknown']);
  });
  it('sorting is stable and puts problems first', () => {
    const rows = sortServices(SAMPLE_OVERVIEW.services.slice().reverse());
    expect(rows.map((r) => r.state).slice(0, 3)).toEqual(['critical', 'critical', 'warning']);
  });
  it('a missed minute is never rounded up to 100%', () => {
    expect(floorPct(99.996)).toBe(99.99);
    expect(floorPct(100)).toBe(100);
    expect(floorPct(99.71)).toBe(99.71);
  });
  it('durations over an hour and MTTA of an hour or more', async () => {
    const long = { ...SAMPLE_OVERVIEW, kpis: { ...SAMPLE_OVERVIEW.kpis, mttaSeconds: 3900 }, incidents: [{ ...SAMPLE_OVERVIEW.incidents[0]!, startedAt: '2026-12-03T00:56:02Z' }] };
    await mount(createFakeOverviewSource(long));
    await screen.findByText('MTTA 1 ч 5 мин');
    expect(document.body.textContent).toContain('INC-142 · 2 ч 30 мин');
  });
  it('no incident: no primary one', () => { expect(primaryIncident([])).toBeNull(); });

  it('parses tolerantly: drops broken rows, maps unknown values, clamps', () => {
    const snap: OverviewSnapshot = parseOverview({
      as_of: '2026-12-03T03:25:00Z',
      services: [
        { id: 'a', name: 'a', state: 'newstate', days: ['up', 'weird', 'down'], p95_ms: -1, uptime_pct: 250, check_kinds: ['HTTP', 3] },
        { id: '', name: 'no id' },
        'junk',
      ],
      incidents: [
        { id: 'i', number: 7, title: 'x', started_at: '2026-12-03T03:00:00Z', status: 'triggered' },
        { id: 'r', number: 8, title: 'done', started_at: '2026-12-03T03:00:00Z', status: 'resolved' },
        { id: 'b', number: 9, title: 'bad date', started_at: 'nope', status: 'triggered' },
      ],
      kpis: { services_total: 5, services_ok: 9, ssl_expiring: -3, uptime_30d_pct: 101 },
    });
    expect(snap.services).toEqual([{ id: 'a', name: 'a', where: null, checkKinds: ['HTTP'], state: 'no_data', days: ['up', 'none', 'down'], p95Ms: null, uptimePct: 100 }]);
    expect(snap.incidents.map((i) => i.number)).toEqual([7]);
    expect(snap.kpis).toMatchObject({ servicesTotal: 5, servicesOk: 5, sslExpiring: 0, uptime30dPct: 100, mttaSeconds: null });
    expect(() => parseOverview([])).toThrow(TypeError);
    expect(() => parseOverview(null)).toThrow(TypeError);
  });

  it('the HTTP source asks GET /overview with the environment', async () => {
    const request = vi.fn(({ parse }: { parse: (raw: unknown) => unknown }) => Promise.resolve(parse({ services: [], incidents: [], kpis: {} })));
    const source = createHttpOverviewSource({ request } as never);
    await source.load({ envId: 'e1' }, new AbortController().signal);
    await source.load({ envId: null }, new AbortController().signal);
    expect(request.mock.calls[0]?.[0]).toMatchObject({ path: '/overview', query: { env: 'e1' } });
    expect(request.mock.calls[1]?.[0]).toMatchObject({ path: '/overview', query: {} });
  });
});
