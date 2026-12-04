import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { AnalyticsView } from './AnalyticsPage';
import { createFakeAnalyticsSource, FAKE_NOW, sampleRecords } from './fake';
import { parseRecords, type AnalyticsSource } from './source';

const VIEWER: RoleOptions = { role: 'viewer', unrestrictedScope: false };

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

const mount = (source: AnalyticsSource = createFakeAnalyticsSource(), role: RoleOptions = VIEWER) => renderProbe(<AnalyticsView source={source} now={() => FAKE_NOW} />, role);

describe('records', () => {
  const rec = { id: 'i1', check_id: 'c1', severity: 'critical', started_at: '2026-12-01T00:00:00Z', acked_at: null, acked_by: null, resolved_at: null, maintenance: false };
  it('reads the answer of the contract', () => {
    const out = parseRecords({ incidents: [rec], alerts: [{ check_id: 'c1', at: '2026-12-01T00:00:00Z', suppressed: false }], pages: [{ user_id: 'u', at: '2026-12-01T00:00:00Z' }], names: { checks: { c1: 'gw' }, users: {} }, previous_available: false });
    expect(out.incidents[0]?.severity).toBe('critical');
    expect(out.checkNames.get('c1')).toBe('gw');
    expect(out.previousAvailable).toBe(false);
    // an incident of an agent has no check; pages null is "not recorded", not an empty list
    const agent = parseRecords({ incidents: [{ ...rec, check_id: null }], alerts: [], pages: null, names: { checks: {}, users: {} }, previous_available: true });
    expect(agent.incidents[0]?.checkId).toBe('');
    expect(agent.pages).toBeNull();
  });
  it('one unreadable row fails the whole answer', () => {
    expect(() => parseRecords({ incidents: [{ ...rec, severity: 'fatal' }], alerts: [], pages: [], names: { checks: {}, users: {} }, previous_available: true })).toThrow();
    expect(() => parseRecords({ incidents: [{ ...rec, started_at: 'yesterday' }], alerts: [], pages: [], names: { checks: {}, users: {} }, previous_available: true })).toThrow();
    expect(() => parseRecords({ incidents: [], alerts: [{ check_id: 'c' }], pages: [] })).toThrow();
    expect(() => parseRecords(null)).toThrow();
    expect(() => parseRecords({ incidents: 'no', alerts: [], pages: [], names: { checks: {}, users: {} }, previous_available: true })).toThrow();
  });
});

describe('the screen I2', () => {
  it('shows the numbers of core, the chart with its text alternative, noisy checks and the on-call load', async () => {
    await mount();
    expect(await screen.findByText('Инцидентов')).toBeTruthy();
    expect(screen.getByText('Среднее время реакции')).toBeTruthy();
    const chart = await screen.findByRole('img', { name: /Диаграмма инцидентов по дням за 3\d дн\./ });
    expect(chart.getAttribute('aria-label')).toMatch(/всего \d+, из них Critical \d+/);
    fireEvent.click(screen.getByText('Показать таблицу'));
    const table = await screen.findByRole('table', { name: 'Инциденты по дням' });
    expect(within(table).getAllByRole('row').length).toBeGreaterThanOrEqual(31);
    const noisy = screen.getByRole('list', { name: 'Проверки по числу алертов' });
    expect(within(noisy).getByText('mailer · smtp')).toBeTruthy();
    const load = screen.getByRole('table', { name: 'Нагрузка на дежурных' });
    expect(within(load).getByText('Аня Ковалёва')).toBeTruthy();
    expect(screen.getByText(/Дни и ночь считаются по часовому поясу компании: Europe\/Moscow. Ночь с 22:00 до 08:00/)).toBeTruthy();
  });

  it('a period switch asks for the period and the one before it', async () => {
    const source = createFakeAnalyticsSource();
    await mount(source);
    await screen.findByText('Инцидентов');
    expect(source.calls[0]).toEqual({ fromMs: FAKE_NOW - 60 * 86_400_000, toMs: FAKE_NOW });
    fireEvent.click(screen.getByRole('radio', { name: '7 дней' }));
    await waitFor(() => { expect(source.calls).toHaveLength(2); });
    expect(source.calls[1]).toEqual({ fromMs: FAKE_NOW - 14 * 86_400_000, toMs: FAKE_NOW });
    expect(await screen.findByRole('img', { name: /за [89] дн\./ })).toBeTruthy();
  });

  it('without a previous period there is no delta, only a plain note', async () => {
    await mount(createFakeAnalyticsSource({ records: { ...sampleRecords(), previousAvailable: false } }));
    await screen.findByText('Инцидентов');
    expect(screen.getAllByText('нет данных за прошлый период')).toHaveLength(3);
  });

  it('without paging records the load says so instead of an empty table', async () => {
    await mount(createFakeAnalyticsSource({ records: { ...sampleRecords(), pages: null } }));
    expect(await screen.findByText(/Кого и когда вызывали, сервис пока не записывает/)).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'Нагрузка на дежурных' })).toBeNull();
    expect(screen.getByText('Инцидентов')).toBeTruthy();
  });

  it('an empty period is a quiet empty state, not a chart of zeros', async () => {
    await mount(createFakeAnalyticsSource({ records: { incidents: [], alerts: [], pages: [], checkNames: new Map(), userNames: new Map(), previousAvailable: true } }));
    expect(await screen.findByText('За период ничего не произошло')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('English', async () => {
    await renderProbe(<AnalyticsView source={createFakeAnalyticsSource()} now={() => FAKE_NOW} />, { ...VIEWER, locale: 'en' });
    expect(await screen.findByText('Mean time to acknowledge')).toBeTruthy();
    expect(screen.getByText('Noisiest checks')).toBeTruthy();
  });

  it('error with a retry, and a forbidden answer is the forbidden screen', async () => {
    let failing = true;
    await mount(createFakeAnalyticsSource({ fail: () => (failing ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) }));
    expect(await screen.findByText('Не удалось загрузить аналитику', {}, { timeout: 4000 })).toBeTruthy();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('Инцидентов')).toBeTruthy();
    cleanup();
    await mount(createFakeAnalyticsSource({ fail: () => new ApiError({ code: 'forbidden', status: 403, message: 'x' }) }));
    expect(await screen.findByRole('heading', { level: 2 })).toBeTruthy();
    expect(screen.queryByText('Инцидентов')).toBeNull();
  });

  it('a record that breaks the rules of core is an error, not a chart', async () => {
    const records = sampleRecords();
    const bad = { ...records, incidents: [{ ...(records.incidents[0] as (typeof records.incidents)[number]), startedAtMs: Number.NaN }] };
    await mount(createFakeAnalyticsSource({ records: bad }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
  });
});
