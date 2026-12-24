import { incidentsGet } from '@dozor/contracts/incidents';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { defineFeature } from '../../app/public';
import { renderApp, snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { messages } from './messages';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakeNoticeSource } from '../states/fakeNotices';
import type { NoticeSource } from '../states/notices';
import { createFakeOverviewSource, EMPTY_OVERVIEW, SAMPLE_OVERVIEW } from './fake';
import { OverviewView } from './OverviewPage';
import { dotOf, floorPct, kindLabel, pairDays, primaryIncident, sortServices, whereParts } from './present';
import { createHttpOverviewSource, parseOverview, type DayState, type OverviewSource } from './source';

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


async function mount(source: OverviewSource, role: RoleOptions = OWNER, width = 1440, notices: NoticeSource = createFakeNoticeSource()) {
  return renderProbe(<OverviewView source={source} notices={notices} now={() => NOW} />, role, { width });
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
    expect(screen.getByRole('link', { name: 'Открыть инцидент' }).getAttribute('href')).toBe('/incidents/inc-142');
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
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, incidents: [], kpis: { ...SAMPLE_OVERVIEW.kpis, openIncidents: 0 } }));
    await screen.findByRole('table', { name: 'Сервисы' });
    expect(screen.queryByText('payments-api: /health отвечает 503')).toBeNull();
    expect(document.querySelector('.dz-kpi-problem')).toBeNull();
  });

  it('several open incidents: the banner is about the unacknowledged one, the rest are counted', async () => {
    const extra = { ...SAMPLE_OVERVIEW.incidents[0]!, id: 'inc-150', number: 150, title: 'gateway: 503', status: 'triggered' as const, ackedByName: null, cause: null, startedAt: '2026-12-03T03:20:00Z' };
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, incidents: [SAMPLE_OVERVIEW.incidents[0]!, extra] }));
    expect(await screen.findByText('gateway: 503')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Открыть инцидент' }).getAttribute('href')).toBe('/incidents/inc-150');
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
      routes: [{ id: 'overview.home', path: '/', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => Promise.resolve({ default: () => <OverviewView source={source} notices={createFakeNoticeSource()} now={() => NOW} /> }) }],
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

  it('the HTTP source asks GET /overview with the environment', async () => {
    const request = vi.fn(({ parse }: { parse: (raw: unknown) => unknown }) => Promise.resolve(parse(answer())));
    const source = createHttpOverviewSource({ request } as never);
    await source.load({ envId: 'e1' }, new AbortController().signal);
    await source.load({ envId: null }, new AbortController().signal);
    expect(request.mock.calls[0]?.[0]).toMatchObject({ path: '/overview', query: { env: 'e1' } });
    expect(request.mock.calls[1]?.[0]).toMatchObject({ path: '/overview', query: {} });
  });
});

const ID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const days90 = (state = 'up'): string[] => Array.from({ length: 90 }, () => state);

/** An answer of GET /overview as the server sends it (contract `Overview`: the old names uptime/open_incidents/kpis.uptime plus T-342). */
function answer(over: Record<string, unknown> = {}) {
  return {
    as_of: '2026-12-03T03:25:00Z',
    env_id: ID(900),
    truncated: false,
    services: [
      { id: ID(1), name: 'payments-api', type: 'http', state: 'critical', uptime: 99.71, p95_ms: 120, env_ids: [ID(900)], check_kinds: ['http', 'ssl'], regions: ['fra', 'hel', 'msk'], agents: [], days: days90() },
      { id: ID(2), name: 'postgres-main', type: 'postgres', state: 'ok', uptime: null, p95_ms: null, env_ids: [ID(900)], check_kinds: ['postgres'], regions: [], agents: [{ id: ID(50), name: 'acme-dc-1' }], days: days90() },
    ],
    open_incidents: [
      { id: ID(10), number: 142, service_id: ID(1), env_id: ID(900), severity: 'critical', status: 'acknowledged', opened_at: '2026-12-03T03:12:02Z', title: 'payments-api: 503', acked_at: '2026-12-03T03:13:42Z', acked_by: ID(70), acked_by_name: 'Аня К.', cause: { incident_id: ID(11), service_id: ID(2), name: 'postgres-main' } },
    ],
    kpis: { services_total: 30, services_ok: 28, services_failing: 2, open_incidents: 1, uptime: 99.94, checks_total: 142, mtta: 100, ssl_expiring: 2, slo_target: 99.9 },
    ...over,
  };
}

describe('the contract of GET /overview', () => {
  it('reads the old names and the T-342 blocks', () => {
    const snap = parseOverview(answer());
    expect(snap.services[0]).toEqual({ id: ID(1), name: 'payments-api', state: 'critical', checkKinds: ['http', 'ssl'], regions: ['fra', 'hel', 'msk'], agents: [], days: days90(), p95Ms: 120, uptimePct: 99.71 });
    expect(snap.services[1]?.agents).toEqual([{ id: ID(50), name: 'acme-dc-1' }]);
    expect(snap.incidents[0]).toEqual({ id: ID(10), number: 142, title: 'payments-api: 503', serviceId: ID(1), startedAt: '2026-12-03T03:12:02Z', status: 'acknowledged', ackedAt: '2026-12-03T03:13:42Z', ackedByName: 'Аня К.', cause: { incidentId: ID(11), serviceId: ID(2), name: 'postgres-main' } });
    expect(snap.kpis).toEqual({ servicesTotal: 30, servicesOk: 28, openIncidents: 1, checksTotal: 142, mttaSeconds: 100, sslExpiring: 2, uptime30dPct: 99.94, sloTargetPct: 99.9 });
    expect(snap.truncated).toBe(false);
  });

  it('newer values are read tolerantly: unknown states, day states and kinds; a resolved incident is not open', () => {
    const svc = { ...answer().services[0], state: 'paused', days: ['up', 'weird', 'down'], check_kinds: ['http', 'grpc'] };
    const resolved = { ...answer().open_incidents[0], id: ID(12), status: 'resolved' };
    const future = { ...answer().open_incidents[0], id: ID(13), status: 'escalated' };
    const snap = parseOverview(answer({ services: [svc], open_incidents: [resolved, future] }));
    expect(snap.services[0]).toMatchObject({ state: 'no_data', days: ['up', 'none', 'down'], checkKinds: ['http', 'grpc'] });
    expect(snap.incidents.map((i) => i.id)).toEqual([ID(13)]);
  });

  it('numbers out of range: a percent above 100 is 100, below 0 no data; counts never go below 0; ok never above total', () => {
    const svc = { ...answer().services[0], uptime: 250, p95_ms: -1 };
    const snap = parseOverview(answer({ services: [svc], kpis: { ...answer().kpis, services_ok: 99, ssl_expiring: -3, uptime: -1, mtta: -5, slo_target: 101 } }));
    expect(snap.services[0]).toMatchObject({ uptimePct: 100, p95Ms: null });
    expect(snap.kpis).toMatchObject({ servicesOk: 30, sslExpiring: 0, uptime30dPct: null, mttaSeconds: null, sloTargetPct: 100 });
  });

  it('the open count comes from the server; the list may be capped', () => {
    expect(parseOverview(answer({ kpis: { ...answer().kpis, open_incidents: 250 } })).kpis.openIncidents).toBe(250);
    expect(parseOverview(answer({ kpis: { ...answer().kpis, open_incidents: 0 } })).kpis.openIncidents).toBe(1);
  });

  it('the old web names are not the contract: an answer without the contract fields is an error', () => {
    expect(() => parseOverview({ as_of: '2026-12-03T03:25:00Z', services: [], incidents: [], kpis: { uptime_30d_pct: 99 } })).toThrow(TypeError);
  });

  it('fails closed: not an object, a broken row, a time that is not one', () => {
    expect(() => parseOverview([])).toThrow(TypeError);
    expect(() => parseOverview(null)).toThrow(TypeError);
    expect(() => parseOverview(answer({ services: ['junk'] }))).toThrow(TypeError);
    expect(() => parseOverview(answer({ open_incidents: [{ ...answer().open_incidents[0], opened_at: 'nope' }] }))).toThrow(TypeError);
    expect(() => parseOverview(answer({ open_incidents: [{ ...answer().open_incidents[0], acked_at: 'nope' }] }))).toThrow(TypeError);
    expect(() => parseOverview(answer({ as_of: 'later' }))).toThrow(TypeError);
    expect(() => parseOverview(answer({ kpis: { ...answer().kpis, uptime: Number.NaN } }))).toThrow(TypeError);
  });

  it('lists are capped like the contract: 90 days kept (the newest), 1000 services', () => {
    const svc = { ...answer().services[0], days: [...days90('down'), 'up'] };
    expect(parseOverview(answer({ services: [svc] })).services[0]?.days.at(-1)).toBe('up');
    expect(parseOverview(answer({ services: [svc] })).services[0]?.days).toHaveLength(90);
    const many = Array.from({ length: 1001 }, (_, i) => ({ ...answer().services[0], id: ID(1000 + i) }));
    expect(parseOverview(answer({ services: many, truncated: true })).services).toHaveLength(1000);
  });
});

describe('A1 blocks of T-342', () => {
  it('pairs 90 days into 45 bars, today in the last one, a down day never hidden by a good neighbour', () => {
    const days: DayState[] = Array.from({ length: 90 }, () => 'up');
    days[89] = 'down';
    days[60] = 'degraded';
    days[0] = 'none';
    const bars = pairDays(days);
    expect(bars).toHaveLength(45);
    expect(bars.at(-1)).toBe('down');
    expect(bars[30]).toBe('degraded');
    expect(bars[0]).toBe('up');
    expect(pairDays(['down', 'up', 'up'])).toEqual(['down', 'up']);
    expect(pairDays(['none', 'none'])).toEqual(['none']);
    expect(pairDays([])).toEqual([]);
  });

  it('where: one named agent, otherwise counts; regions are counted', () => {
    expect(whereParts({ agents: [{ id: 'a', name: 'acme-dc-1' }], regions: [] })).toEqual([{ kind: 'agent', name: 'acme-dc-1' }]);
    expect(whereParts({ agents: [{ id: 'a', name: null }], regions: ['fra'] })).toEqual([{ kind: 'agents', count: 1 }, { kind: 'regions', count: 1 }]);
    expect(whereParts({ agents: [{ id: 'a', name: 'x' }, { id: 'b', name: 'y' }], regions: [] })).toEqual([{ kind: 'agents', count: 2 }]);
    expect(whereParts({ agents: [], regions: [] })).toEqual([]);
    expect(kindLabel('postgres')).toBe('kindPostgres');
    expect(kindLabel('grpc')).toBeNull();
    expect(kindLabel('constructor')).toBeNull();
  });

  it('shows where a service is checked from, its check kinds and 45 bars per strip', async () => {
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW));
    const table = await screen.findByRole('table', { name: 'Сервисы' });
    const row = (name: string): HTMLElement => within(table).getByRole('link', { name }).closest('tr') as HTMLElement;
    expect(row('payments-api').textContent).toContain('3 региона');
    expect(row('postgres-main').textContent).toContain('агент acme-dc-1');
    expect(row('checkout-web').textContent).toContain('1 регион');
    expect(within(row('postgres-main')).getAllByText(/^(Postgres|TCP)$/).map((x) => x.textContent)).toEqual(['Postgres', 'TCP']);
    expect(within(row('orders-service')).getByText('K8s')).toBeTruthy();
    expect(row('billing-nightly').querySelector('.overview-where')).toBeNull();
    expect(row('payments-api').querySelectorAll('.dz-bar')).toHaveLength(45);
    expect(row('payments-api').querySelectorAll('.dz-bar-down')).toHaveLength(1);
  });

  it('a check kind of a newer server is shown as it came; a hidden agent name is counted', async () => {
    const first = SAMPLE_OVERVIEW.services[0];
    if (first === undefined) throw new Error('fixture');
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, services: [{ ...first, checkKinds: ['grpc'], regions: [], agents: [{ id: 'a', name: null }] }] }));
    const table = await screen.findByRole('table', { name: 'Сервисы' });
    expect(within(table).getByText('grpc')).toBeTruthy();
    expect(within(table).getByText('1 агент')).toBeTruthy();
  });

  it('the open incidents tile and "N more" use the count of the server', async () => {
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, kpis: { ...SAMPLE_OVERVIEW.kpis, openIncidents: 205 } }));
    const kpis = await screen.findByRole('region', { name: 'Ключевые показатели' });
    expect(within(kpis).getByText('205')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'ещё 204 открытых инцидента' })).toBeTruthy();
  });

  it('uptime below the SLO target is the accent; at the target it stays quiet', async () => {
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, kpis: { ...SAMPLE_OVERVIEW.kpis, uptime30dPct: 99.89 } }));
    const below = (await screen.findByText('Аптайм 30 дней')).closest('.dz-kpi');
    expect(below?.className).toContain('dz-kpi-problem');
    cleanup();
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, kpis: { ...SAMPLE_OVERVIEW.kpis, uptime30dPct: 99.9 } }));
    const at = (await screen.findByText('Аптайм 30 дней')).closest('.dz-kpi');
    expect(at?.className).not.toContain('dz-kpi-problem');
    cleanup();
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, kpis: { ...SAMPLE_OVERVIEW.kpis, sloTargetPct: null, uptime30dPct: 50 } }));
    expect((await screen.findByText('Аптайм 30 дней')).closest('.dz-kpi')?.className).not.toContain('dz-kpi-problem');
  });

  it('a cut list says so', async () => {
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, truncated: true }));
    expect(await screen.findByText('Показаны первые 9 сервисов по имени.')).toBeTruthy();
    cleanup();
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW));
    await screen.findByRole('table', { name: 'Сервисы' });
    expect(screen.queryByText(/по имени\./)).toBeNull();
  });

  it('English: where, kinds and the cut list', async () => {
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, truncated: true }), { ...OWNER, locale: 'en' });
    const table = await screen.findByRole('table', { name: 'Services' });
    expect(table.textContent).toContain('3 regions');
    expect(table.textContent).toContain('agent acme-dc-1');
    expect(screen.getByText('Showing the first 9 services by name.')).toBeTruthy();
  });
});

describe('X8: Dozor degradation banners on the overview', () => {
  const PROD_ENV = '00000000-0000-4000-8000-0000000000b1';
  const OTHER_ENV = '00000000-0000-4000-8000-0000000000b2';
  const ago = (min: number): string => new Date(NOW - min * 60_000).toISOString();
  const inDays = (d: number): string => new Date(NOW + d * 86_400_000).toISOString();
  const agent = (name: string, over: Partial<{ envIds: string[]; lastSeenAt: string | null; status: string }> = {}) => ({ id: `id-${name}`, name, envIds: [PROD_ENV], lastSeenAt: ago(14), status: 'offline', ...over });

  it('an agent offline in the environment in view: an accent banner with the time; the instructions for an admin', async () => {
    const notices = createFakeNoticeSource([agent('dev-box'), agent('acme-dc-1', { status: 'online', lastSeenAt: ago(0) })]);
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), { role: 'admin', unrestrictedScope: true }, 1440, notices);
    const region = await screen.findByRole('region', { name: 'Состояние Dozor' });
    const banner = within(region).getByText('Агент dev-box не на связи 14 мин').closest('.dz-banner');
    expect(banner?.className).toContain('dz-banner-problem');
    // GAP: the API has no count of checks per agent: the text says so without a number
    expect(banner?.textContent).toContain('Проверки за ним помечены «нет данных»');
    expect(within(region).getByRole('button', { name: 'Инструкция' })).toBeTruthy();
    expect(within(region).queryByText(/acme-dc-1/)).toBeNull();
  });

  it('agents of another environment, never connected, or of an unknown status get no banner; a viewer gets no button', async () => {
    const notices = createFakeNoticeSource([agent('other', { envIds: [OTHER_ENV] }), agent('new-one', { lastSeenAt: null }), agent('odd', { status: 'sleeping' }), agent('broken', { lastSeenAt: 'yesterday' }), agent('dev-box')]);
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), { role: 'viewer', unrestrictedScope: true }, 1440, notices);
    const region = await screen.findByRole('region', { name: 'Состояние Dozor' });
    expect(within(region).getAllByText(/^Агент /).map((x) => x.textContent)).toEqual(['Агент dev-box не на связи 14 мин']);
    expect(within(region).queryByRole('button')).toBeNull();
  });

  it('a long outage reads in hours and days; more than three agents are counted in one line, longest first', async () => {
    const notices = createFakeNoticeSource([agent('a', { lastSeenAt: ago(59) }), agent('b', { lastSeenAt: ago(60) }), agent('c', { lastSeenAt: ago(3 * 24 * 60) }), agent('d', { lastSeenAt: ago(1) })]);
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), OWNER, 1440, notices);
    const region = await screen.findByRole('region', { name: 'Состояние Dozor' });
    expect(within(region).getAllByText(/^Агент /).map((x) => x.textContent)).toEqual(['Агент c не на связи 3 дня', 'Агент b не на связи 1 ч', 'Агент a не на связи 59 мин']);
    expect(within(region).getByText('Ещё 1 агент не на связи')).toBeTruthy();
  });

  it('a CA secret that expires within 14 days (like SSL, T-343/T-368), or has expired, is a quiet banner for an admin; later ones and other types are not', async () => {
    const secrets = [
      { id: 's1', name: 'yc-root-ca', caExpiresAt: inDays(10.5), usedBy: 2 },
      { id: 's2', name: 'old-ca', caExpiresAt: inDays(-1), usedBy: 0 },
      { id: 's3', name: 'far-ca', caExpiresAt: inDays(15), usedBy: 1 },
      { id: 's7', name: 'past-edge-ca', caExpiresAt: inDays(14 + 1 / 1440), usedBy: 1 },
      { id: 's4', name: 'edge-ca', caExpiresAt: inDays(14), usedBy: 5 },
      { id: 's5', name: 'pg-password', caExpiresAt: null, usedBy: 3 },
      { id: 's6', name: 'garbled', caExpiresAt: 'soon', usedBy: 3 },
    ];
    const notices = createFakeNoticeSource([], secrets);
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), { role: 'admin', unrestrictedScope: true }, 1440, notices);
    const region = await screen.findByRole('region', { name: 'Состояние Dozor' });
    expect(within(region).getAllByText(/^Секрет /).map((x) => x.textContent)).toEqual(['Секрет old-ca истёк', 'Секрет yc-root-ca истекает через 10 дней', 'Секрет edge-ca истекает через 14 дней']);
    const banner = within(region).getByText('Секрет yc-root-ca истекает через 10 дней').closest('.dz-banner');
    expect(banner?.className).not.toContain('dz-banner-problem');
    expect(banner?.textContent).toContain('От него зависят 2 проверки.');
    expect(within(region).getByText('Проверки его сейчас не используют.')).toBeTruthy();
    expect(within(region).getAllByRole('button', { name: 'Обновить' })).toHaveLength(3);
  });

  it('secrets are not read below admin (GET /secrets is theirs)', async () => {
    const notices = createFakeNoticeSource([], [{ id: 's1', name: 'yc-root-ca', caExpiresAt: inDays(2), usedBy: 1 }]);
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), { role: 'engineer', unrestrictedScope: true }, 1440, notices);
    await screen.findByRole('table', { name: 'Сервисы' });
    await waitFor(() => { expect(notices.calls.agents).toBeGreaterThan(0); });
    expect(notices.calls.secrets).toBe(0);
    expect(screen.queryByRole('region', { name: 'Состояние Dozor' })).toBeNull();
  });

  it.each(['admin', 'owner', 'viewer'])('a limited %s reads neither GET /agents nor GET /secrets (refused to a limited scope)', async (r) => {
    const notices = createFakeNoticeSource([agent('dev-box')], [{ id: 's1', name: 'yc-root-ca', caExpiresAt: inDays(2), usedBy: 1 }]);
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), { role: r, unrestrictedScope: false }, 1440, notices);
    await screen.findByRole('table', { name: 'Сервисы' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(notices.calls).toEqual({ agents: 0, secrets: 0 });
    expect(screen.queryByRole('region', { name: 'Состояние Dozor' })).toBeNull();
  });

  it('an unrestricted admin reads both', async () => {
    const notices = createFakeNoticeSource([], []);
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), { role: 'admin', unrestrictedScope: true }, 1440, notices);
    await screen.findByRole('table', { name: 'Сервисы' });
    await waitFor(() => { expect(notices.calls).toEqual({ agents: 1, secrets: 1 }); });
  });

  it('nothing to say: no section; a signal that fails shows no banner and the overview stays', async () => {
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), OWNER, 1440, createFakeNoticeSource([agent('ok', { status: 'online' })]));
    await screen.findByRole('table', { name: 'Сервисы' });
    expect(screen.queryByRole('region', { name: 'Состояние Dozor' })).toBeNull();
    cleanup();
    const failing = createFakeNoticeSource([agent('dev-box')], [], { fail: () => new ApiError({ code: 'forbidden', status: 403, message: 'no' }) });
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), OWNER, 1440, failing);
    await screen.findByRole('table', { name: 'Сервисы' });
    await waitFor(() => { expect(failing.calls.agents).toBe(1); });
    expect(screen.queryByRole('region', { name: 'Состояние Dozor' })).toBeNull();
    expect(screen.queryByText(/dev-box/)).toBeNull();
  });

  it('English', async () => {
    const notices = createFakeNoticeSource([agent('dev-box')], [{ id: 's1', name: 'yc-root-ca', caExpiresAt: inDays(10.5), usedBy: 1 }]);
    await mount(createFakeOverviewSource(SAMPLE_OVERVIEW), { ...OWNER, locale: 'en' }, 1440, notices);
    const region = await screen.findByRole('region', { name: 'State of Dozor' });
    expect(within(region).getByText('Agent dev-box has been offline for 14 min')).toBeTruthy();
    expect(within(region).getByText('Secret yc-root-ca expires in 10 days')).toBeTruthy();
    expect(within(region).getByText('1 check depends on it.')).toBeTruthy();
  });
});

// T-457: the service link is the typed route with its parameter (as on the checks page), not a path built by hand: the router
// encodes the id once, and a click lands on the service route with the id as it is.
describe('the service link is the typed service route', () => {
  it('an id with characters to encode: the href carries it encoded once, a click opens that service', async () => {
    const [head, ...rest] = SAMPLE_OVERVIEW.services;
    if (head === undefined) throw new Error('fixture');
    const [pg, ...others] = rest;
    if (pg === undefined) throw new Error('fixture');
    const { app } = await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, services: [{ ...head, id: 's pay/1' }, { ...pg, id: 'a%2Fb?#' }, ...others] }));
    const link = await screen.findByRole('link', { name: 'payments-api' });
    expect(link.getAttribute('href')).toBe('/services/s%20pay%2F1');
    // a literal percent is encoded too, never read as an escape
    expect(screen.getByRole('link', { name: 'postgres-main' }).getAttribute('href')).toBe('/services/a%252Fb%3F%23');
    expect(screen.getByRole('link', { name: 'checkout-web' }).getAttribute('href')).toBe('/services/s-web');
    fireEvent.click(link);
    // one segment after /services, the id as it is once decoded
    await waitFor(() => { expect(app.router.state.location.pathname.split('/').map(decodeURIComponent)).toEqual(['', 'services', 's pay/1']); });
  });
});

// T-375 D13: the banner linked to `/incidents/INC-1`, which the incident page answered with "no such incident": it reads
// GET /incidents/{id}, and that `id` is the uuid (contract `incidentsGet`), never the INC number.
describe('the banner opens the incident by the id the incident page resolves', () => {
  const ID = '8f4b6e2e-2f0a-4b8e-9c1a-000000000001';
  const first = (): NonNullable<(typeof SAMPLE_OVERVIEW.incidents)[number]> => {
    const i = SAMPLE_OVERVIEW.incidents[0];
    if (i === undefined) throw new Error('fixture');
    return i;
  };

  it('INC-1 of a fresh company: the link carries the uuid, the screen still names INC-1', async () => {
    await mount(createFakeOverviewSource({ ...SAMPLE_OVERVIEW, incidents: [{ ...first(), id: ID, number: 1 }] }));
    const link = await screen.findByRole('link', { name: 'Открыть инцидент' });
    expect(link.getAttribute('href')).toBe(`/incidents/${ID}`);
    expect(document.body.textContent).toContain('INC-1 ·');
    // the segment is what GET /incidents/{id} accepts; what the banner used to link to is refused by the same contract
    expect(incidentsGet.params.safeParse({ id: link.getAttribute('href')?.split('/')[2] }).success).toBe(true);
    expect(incidentsGet.params.safeParse({ id: 'INC-1' }).success).toBe(false);
  });
});
