import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { canMarkDeploy, DeploysView, spanText } from './DeploysPage';
import { createFakeServiceOpsSource, ENV_PROD, FAKE_NOW, sampleMetrics, SAMPLE_DEPLOYS } from './fake';
import { chartPoints, MAX_BAR_W, P95_LIMIT_MS } from './LatencyChart';
import type { messages } from './messages';
import { MetricsView } from './MetricsPage';
import { parseDeploy, parseMetrics, type ServiceOpsSource } from './source';

const H = 3_600_000;
const ENGINEER: RoleOptions = { role: 'engineer', unrestrictedScope: true };
const VIEWER: RoleOptions = { role: 'viewer', unrestrictedScope: true };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  // only the clock: the chart ends at the time of the data (query.dataUpdatedAt), and the fake data are built around FAKE_NOW
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(FAKE_NOW);
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
void probeLoaders;

const deploys = (source: ServiceOpsSource = createFakeServiceOpsSource(), role: RoleOptions = ENGINEER) => renderProbe(<DeploysView source={source} serviceId="svc-gateway" />, role);
const metrics = (source: ServiceOpsSource = createFakeServiceOpsSource(), role: RoleOptions = VIEWER) => renderProbe(<MetricsView source={source} serviceId="svc-gateway" />, role);

describe('rules', () => {
  it('marking a deploy needs engineer and the environment in scope', () => {
    expect(canMarkDeploy('engineer', null, 'e-prod')).toBe(true);
    expect(canMarkDeploy('engineer', ['e-prod'], 'e-prod')).toBe(true);
    expect(canMarkDeploy('engineer', ['e-stage'], 'e-prod')).toBe(false);
    expect(canMarkDeploy('engineer', [], 'e-prod')).toBe(false);
    expect(canMarkDeploy('viewer', null, 'e-prod')).toBe(false);
    expect(canMarkDeploy('root', null, 'e-prod')).toBe(false);
    expect(canMarkDeploy(undefined, null, 'e-prod')).toBe(false);
  });

  it('reads a deploy and tells "nothing followed" from "not known"', () => {
    const base = { id: '8f4b6e2e-2f0a-4b8e-9c1a-1d2e3f4a5b6c', env_id: '8f4b6e2e-2f0a-4b8e-9c1a-1d2e3f4a5b6d', service_id: '8f4b6e2e-2f0a-4b8e-9c1a-1d2e3f4a5b6e', version: '1.0', deployed_by: 'ci', source: 'ci', at: '2026-12-01T00:00:00Z' };
    expect(parseDeploy(base)?.firstIncident).toBeUndefined();
    expect(parseDeploy({ ...base, first_incident: null })?.firstIncident).toBeNull();
    expect(parseDeploy({ ...base, first_incident: { title: 'INC-1', after_s: 60 } })?.firstIncident).toEqual({ title: 'INC-1', afterS: 60 });
    expect(parseDeploy({ ...base, first_incident: { title: 'INC-1' } })?.firstIncident).toBeUndefined();
    expect(parseDeploy({ ...base, at: 'later' })).toBeNull();
    expect(parseDeploy({})).toBeNull();
  });

  it('parses metrics: a point that breaks p50 <= p95 <= p99 is dropped, a missing number is not zero', () => {
    const point = { at: '2026-12-01T00:00:00Z', p50_ms: 10, p95_ms: 20, p99_ms: 30, rps: 1, err_pct: 0 };
    const out = parseMetrics({ source: { kind: 'prometheus', metrics: ['a'] }, points: [point, { ...point, p95_ms: 5 }, { ...point, rps: null }], routes: [{ route: 'GET /', rps: 1, p95_ms: null, err_pct: 0 }, { rps: 1 }], summary: { rps: 1, p95_ms: 'x' } });
    expect(out.points).toHaveLength(1);
    expect(out.routes).toHaveLength(1);
    expect(out.routes[0]?.p95).toBeNull();
    expect(out.summary.p95).toBeNull();
    expect(out.summary.rpsPrev).toBeNull();
    expect(parseMetrics({ source: null, points: [], routes: [], summary: {} }).source).toBeNull();
    expect(() => parseMetrics({ points: [] })).toThrow();
  });
});

describe('the screen K5', () => {
  it('lists the deploys of the current environment, an incident after a deploy is the accent', async () => {
    await deploys();
    const list = await screen.findByRole('list', { name: 'Деплои сервиса' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(4);
    expect(within(list).getByText('1.4.2')).toBeTruthy();
    expect(within(list).queryByText('1.5.0-rc1')).toBeNull();
    const after = within(list).getByText(/INC-147 · \/push-api\/health → 503: через 2 часа/);
    expect(after.className).toContain('dv-problem');
    expect(within(list).getAllByText('после деплоя инцидентов не было')).toHaveLength(2);
    expect(screen.getByRole('heading', { level: 2, name: 'Деплои · gateway' })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Разделы сервиса' })).toBeTruthy();
  });

  it('spans are plural', async () => {
    await deploys();
    await screen.findByRole('list');
    const t = ((key: Parameters<ReturnType<typeof messages.useT>>[0], p?: Record<string, number>) => `${key}${p === undefined ? '' : JSON.stringify(p)}`) as ReturnType<typeof messages.useT>;
    expect(spanText(t, 59)).toContain('spanMin');
    expect(spanText(t, 7200)).toContain('"count":2');
    expect(spanText(t, 90_000)).toContain('spanDay');
  });

  it('empty, error with a retry, not found', async () => {
    await deploys(createFakeServiceOpsSource([]));
    expect(await screen.findByText('Деплоев пока нет')).toBeTruthy();
    cleanup();
    let failing = true;
    await deploys(createFakeServiceOpsSource(undefined, { fail: (a) => (a === 'deploys' && failing ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) }));
    expect(await screen.findByText('Не удалось загрузить данные', {}, { timeout: 4000 })).toBeTruthy();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('list', { name: 'Деплои сервиса' })).toBeTruthy();
    cleanup();
    await renderProbe(<DeploysView source={createFakeServiceOpsSource()} serviceId="missing" />, ENGINEER);
    expect(await screen.findByRole('heading', { level: 1 })).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Деплои сервиса' })).toBeNull();
  });

  it('a viewer cannot mark; a limited engineer marks only in the environments of the session', async () => {
    await deploys(undefined, VIEWER);
    await screen.findByRole('list');
    expect(screen.queryByRole('button', { name: 'Отметить деплой' })).toBeNull();
    cleanup();
    await deploys(undefined, { role: 'engineer', unrestrictedScope: false });
    await screen.findByRole('list');
    // the session lists only the environments the server let through, and a limited member's scope is that list
    fireEvent.click(await screen.findByRole('button', { name: 'Отметить деплой' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByRole('option').map((o) => o.textContent)).toEqual(['production', 'staging']);
  });

  it('marks a deploy: validates, sends the ids and says so', async () => {
    const source = createFakeServiceOpsSource();
    await deploys(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Отметить деплой' }));
    const dialog = await screen.findByRole('dialog', { name: 'Отметить деплой' });
    expect(within(dialog).queryByLabelText(/Кто выкатил/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отметить' }));
    expect(await within(dialog).findByText('Введите версию до 100 символов')).toBeTruthy();
    expect(source.marked).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText(/^Версия/), { target: { value: '1.4.3' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отметить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.marked[0]).toMatchObject({ serviceId: 'svc-gateway', envId: ENV_PROD, version: '1.4.3' });
    // the server stamps a person: the form has no "deployed by" and sends none
    expect(source.marked[0]?.deployedBy).toBeUndefined();
    expect(document.querySelector('.dp-notice')?.textContent).toBe('Деплой 1.4.3 отмечен.');
    expect(await screen.findByText('1.4.3')).toBeTruthy();
  });

  it('an unknown outcome says "may already be marked" and reads the list again', async () => {
    const source = createFakeServiceOpsSource(undefined, { fail: (a) => (a === 'mark' ? new ApiError({ code: 'internal', status: 504, message: 'x' }) : null) });
    await deploys(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Отметить деплой' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^Версия/), { target: { value: '9' } });
    const before = source.calls.filter((c) => c === 'deploys').length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отметить' }));
    expect(await within(dialog).findByText(/возможно, деплой уже отмечен/)).toBeTruthy();
    await waitFor(() => { expect(source.calls.filter((c) => c === 'deploys').length).toBeGreaterThan(before); });
  });

  it('English', async () => {
    await renderProbe(<DeploysView source={createFakeServiceOpsSource()} serviceId="svc-gateway" />, { ...ENGINEER, locale: 'en' });
    expect(await screen.findByRole('list', { name: 'Deploys of the service' })).toBeTruthy();
    expect(screen.getByText(/INC-147 · \/push-api\/health → 503: 2 hours later/)).toBeTruthy();
  });
});

describe('the screen K3', () => {
  it('shows the numbers, the chart with its text alternative and the routes', async () => {
    await metrics();
    expect(await screen.findByText('Запросов/с')).toBeTruthy();
    expect(screen.getAllByText('412').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('180 мс')).toBeTruthy();
    expect(screen.getByText('после деплоя было 2,1%')).toBeTruthy();
    expect(screen.getByText('+8% к предыдущему периоду')).toBeTruthy();
    const chart = await screen.findByRole('img', { name: /Диаграмма задержки/ });
    expect(chart.getAttribute('aria-label')).toMatch(/точек выше порога 2 с: 3\. Деплоев в периоде: 1/);
    fireEvent.click(screen.getByText('Показать таблицу'));
    expect(await screen.findByRole('table', { name: 'Задержка и ошибки по времени' })).toBeTruthy();
    const routes = screen.getByRole('table', { name: 'Маршруты по задержке и ошибкам' });
    expect(within(routes).getByText('POST /push-api/send')).toBeTruthy();
    expect(screen.getByText(/Источник: prometheus · http_request_duration_seconds, http_requests_total/)).toBeTruthy();
    expect(P95_LIMIT_MS).toBe(2000);
  });

  it('a range switch asks again', async () => {
    const source = createFakeServiceOpsSource();
    await metrics(source);
    await screen.findByText('Запросов/с');
    fireEvent.click(screen.getByRole('radio', { name: '7 дн' }));
    await waitFor(() => { expect(source.calls.filter((c) => c === 'metrics')).toHaveLength(2); });
  });

  it('no source connected is an explanation, a missing number is a dash', async () => {
    await metrics(createFakeServiceOpsSource(undefined, { metrics: { ...sampleMetrics(), source: null } }));
    expect(await screen.findByText('Источник метрик не подключён')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
    cleanup();
    const bare = sampleMetrics();
    await metrics(createFakeServiceOpsSource(undefined, { metrics: { ...bare, points: [], summary: { ...bare.summary, p95: null, sqlP95: null } } }));
    expect(await screen.findByText('За период нет ни одной точки.')).toBeTruthy();
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(2);
  });

  it('a failed list of deploys leaves the chart without marks, a failed metrics call is an error with a retry', async () => {
    await metrics(createFakeServiceOpsSource(undefined, { fail: (a) => (a === 'deploys' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) }));
    const chart = await screen.findByRole('img', { name: /Диаграмма задержки/ });
    expect(chart.getAttribute('aria-label')).toMatch(/Деплоев в периоде: 0/);
    cleanup();
    let failing = true;
    await metrics(createFakeServiceOpsSource(undefined, { fail: (a) => (a === 'metrics' && failing ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) }));
    expect(await screen.findByText('Не удалось загрузить данные', {}, { timeout: 4000 })).toBeTruthy();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('Запросов/с')).toBeTruthy();
  });

  it('English', async () => {
    await renderProbe(<MetricsView source={createFakeServiceOpsSource()} serviceId="svc-gateway" />, { ...VIEWER, locale: 'en' });
    expect(await screen.findByText('Requests/s')).toBeTruthy();
    expect(screen.getByText('Slow and failing routes')).toBeTruthy();
  });
});

describe('chart axes, labels and markup', () => {
  it('bars and deploy marks are placed on the same time scale', async () => {
    await metrics();
    const svg = await screen.findByRole('img', { name: /Диаграмма задержки/ });
    // the deploy of 1.4.2 is two hours before the right edge of a 24 h chart: 22/24 of the plot (left 40, width 554)
    const mark = svg.querySelector('line.dv-mark');
    const x = Number(mark?.getAttribute('x1'));
    expect(x).toBeCloseTo(40 + (22 / 24) * 554, 1);
    // the bar of the point of that same instant ends at the mark
    const ends = [...svg.querySelectorAll('rect.dv-bar-neutral, rect.dv-bar-accent')].map((r) => Number(r.getAttribute('x')) + Number(r.getAttribute('width')));
    expect(ends.some((e) => Math.abs(e - x) < 0.01)).toBe(true);
    // the last bar ends at the right edge, the first starts after the left one: the points fill the plot, not a slot count
    expect(Math.max(...ends)).toBeCloseTo(40 + 554, 1);
  });

  it('a refetch moves the right edge: the chart takes the time of the data, not of the mount', async () => {
    await renderProbe(<MetricsView source={createFakeServiceOpsSource()} serviceId="svc-gateway" />, VIEWER);
    await screen.findByRole('img', { name: /Диаграмма задержки/ });
    vi.setSystemTime(FAKE_NOW + 3_600_000);
    fireEvent.click(screen.getByRole('radio', { name: '7 дн' }));
    await waitFor(() => {
      const labels = [...document.querySelectorAll('svg text.dv-axis')].map((n) => n.textContent ?? '');
      expect(labels.join('|')).toContain('3 дек., 16:00');
    });
  });

  it('the right edge is the time of the data, and a refetch of the same range moves it', async () => {
    const source = createFakeServiceOpsSource();
    await renderProbe(<MetricsView source={source} serviceId="svc-gateway" />, VIEWER);
    const svg = await screen.findByRole('img', { name: /Диаграмма задержки/ });
    expect([...svg.querySelectorAll('text.dv-axis')].map((n) => n.textContent ?? '').join('|')).toContain('3 дек., 15:00');
    vi.setSystemTime(FAKE_NOW + 2 * 3_600_000);
    fireEvent.click(screen.getByRole('radio', { name: '7 дн' }));
    fireEvent.click(screen.getByRole('radio', { name: '24 ч' }));
    await waitFor(() => {
      expect([...document.querySelectorAll('svg text.dv-axis')].map((n) => n.textContent ?? '').join('|')).toContain('3 дек., 17:00');
    });
  });

  it('the chart drops out-of-range points and keeps one bar per instant, none wider than the cap', async () => {
    const m = sampleMetrics('24h');
    const first = m.points[0] as (typeof m.points)[number];
    const dup = { ...first, p95: 900 };
    const base = { ...m, points: [first, dup, { ...first, atMs: FAKE_NOW - 3 * 86_400_000 }, { ...first, atMs: FAKE_NOW + 3_600_000 }] };
    expect(chartPoints(base.points, FAKE_NOW - 86_400_000, FAKE_NOW)).toEqual([dup]);
    const source = { ...createFakeServiceOpsSource(), metrics: () => Promise.resolve(base) };
    await renderProbe(<MetricsView source={source} serviceId="svc-gateway" />, VIEWER);
    const svg = await screen.findByRole('img', { name: /Диаграмма задержки/ });
    expect(svg.querySelectorAll('rect.dv-bar-neutral, rect.dv-bar-accent')).toHaveLength(1);
    const widths = [...svg.querySelectorAll('rect.dv-bar-neutral, rect.dv-bar-accent')].map((r) => Number(r.getAttribute('width')));
    expect(widths.every((w) => w <= MAX_BAR_W)).toBe(true);
    fireEvent.click(screen.getByText('Показать таблицу'));
    expect(within(await screen.findByRole('table', { name: 'Задержка и ошибки по времени' })).getAllByRole('row')).toHaveLength(2);
  });

  it('a newest point a little ahead of the clock (skew) is kept, one far ahead is not', () => {
    const p = (atMs: number) => ({ ...sampleMetrics('24h').points[0] as ReturnType<typeof sampleMetrics>['points'][number], atMs });
    const from = FAKE_NOW - 86_400_000;
    expect(chartPoints([p(FAKE_NOW + 30_000), p(FAKE_NOW + 120_000)], from, FAKE_NOW).map((x) => x.atMs)).toEqual([FAKE_NOW + 30_000]);
  });

  it('two deploys with the same id are two marks without a key clash', async () => {
    const twin = [SAMPLE_DEPLOYS[0] as (typeof SAMPLE_DEPLOYS)[number], { ...(SAMPLE_DEPLOYS[0] as (typeof SAMPLE_DEPLOYS)[number]), atMs: FAKE_NOW - 3 * H }];
    await metrics(createFakeServiceOpsSource(twin));
    const svg = await screen.findByRole('img', { name: /Диаграмма задержки/ });
    expect(svg.querySelectorAll('line.dv-mark')).toHaveLength(2);
  });

  it('many deploys do not bury the chart in labels, and long versions are cut', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ ...(SAMPLE_DEPLOYS[0] as (typeof SAMPLE_DEPLOYS)[number]), id: `d-${String(i)}`, version: `release-candidate-${String(i)}`, atMs: FAKE_NOW - (i + 1) * 30 * 60_000 }));
    await metrics(createFakeServiceOpsSource(many));
    const svg = await screen.findByRole('img', { name: /Диаграмма задержки/ });
    expect(svg.querySelectorAll('line.dv-mark').length).toBe(40);
    const labels = [...svg.querySelectorAll('text.dv-axis')].map((n) => n.textContent ?? '').filter((x) => x.startsWith('release'));
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.length).toBeLessThanOrEqual(6);
    expect(labels.every((l) => l.length <= 10)).toBe(true);
  });

  it('the table has every point and the over-limit ones are in it', async () => {
    await metrics();
    await screen.findByRole('img', { name: /Диаграмма задержки/ });
    fireEvent.click(screen.getByText('Показать таблицу'));
    const table = await screen.findByRole('table', { name: 'Задержка и ошибки по времени' });
    expect(within(table).getAllByRole('row')).toHaveLength(48 + 1);
    expect(table.querySelectorAll('td.dv-problem').length).toBe(3);
  });

  it('the legend names p50, p95 and p99', async () => {
    await metrics();
    await screen.findByRole('img', { name: /Диаграмма задержки/ });
    for (const name of ['p50', 'p95', 'p99']) expect(document.querySelector('.dv-legend')?.textContent).toContain(name);
  });

  it('markup in a deploy message, a version, an author and the name of the service is text', async () => {
    const evil = [{ ...(SAMPLE_DEPLOYS[0] as (typeof SAMPLE_DEPLOYS)[number]), message: '<img src=x onerror=alert(1)>msg', deployedBy: '<b>who</b>', version: '<i>v</i>' }];
    await renderProbe(<DeploysView source={createFakeServiceOpsSource(evil, { serviceName: '<script>alert(1)</script>svc' })} serviceId="svc-gateway" />, ENGINEER);
    expect(await screen.findByText('<img src=x onerror=alert(1)>msg')).toBeTruthy();
    expect(screen.getByText(/<b>who<\/b>/)).toBeTruthy();
    expect((await screen.findAllByText('<script>alert(1)</script>svc')).length).toBeGreaterThan(0);
    expect(document.querySelector('main img, main script, main b, main i')).toBeNull();
  });
});
