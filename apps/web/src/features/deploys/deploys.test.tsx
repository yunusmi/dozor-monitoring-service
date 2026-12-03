import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { canMarkDeploy, DeploysView, spanText } from './DeploysPage';
import { createFakeServiceOpsSource, FAKE_NOW, sampleMetrics } from './fake';
import { P95_LIMIT_MS } from './LatencyChart';
import type { messages } from './messages';
import { MetricsView } from './MetricsPage';
import { parseDeploy, parseMetrics, type ServiceOpsSource } from './source';

const ENGINEER: RoleOptions = { role: 'engineer', unrestrictedScope: true };
const VIEWER: RoleOptions = { role: 'viewer', unrestrictedScope: true };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
void probeLoaders;

const deploys = (source: ServiceOpsSource = createFakeServiceOpsSource(), role: RoleOptions = ENGINEER) => renderProbe(<DeploysView source={source} serviceId="svc-gateway" />, role);
const metrics = (source: ServiceOpsSource = createFakeServiceOpsSource(), role: RoleOptions = VIEWER) => renderProbe(<MetricsView source={source} serviceId="svc-gateway" now={() => FAKE_NOW} />, role);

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
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отметить' }));
    expect(await within(dialog).findByText('Введите версию до 100 символов')).toBeTruthy();
    expect(source.marked).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText(/^Версия/), { target: { value: '1.4.3' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отметить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.marked[0]).toMatchObject({ serviceId: 'svc-gateway', envId: 'e-prod', version: '1.4.3' });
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
    expect(screen.getByText('412')).toBeTruthy();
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
    await renderProbe(<MetricsView source={createFakeServiceOpsSource()} serviceId="svc-gateway" now={() => FAKE_NOW} />, { ...VIEWER, locale: 'en' });
    expect(await screen.findByText('Requests/s')).toBeTruthy();
    expect(screen.getByText('Slow and failing routes')).toBeTruthy();
  });
});
