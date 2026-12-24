import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeAdminApi, FAKE_TOTALS } from '../api/fake';
import { AdminApiError, type AdminApi, type PageQuery, type RegionFilter } from '../api/types';
import { open, signIn } from '../testing';

afterEach(() => {
  cleanup();
});

const withTotals = (totals: unknown): AdminApi => createFakeAdminApi({ companies: { totals, companies: [], next_cursor: null, window_days: 30 } });

describe('load (Нагрузка)', () => {
  it('reads the platform totals of GET /companies with the smallest page, region all', async () => {
    const asked: (PageQuery & { region: RegionFilter })[] = [];
    const api = createFakeAdminApi();
    const inner = api.companies.bind(api);
    await signIn({ ...api, companies: (request, query) => { asked.push(query); return inner(request, query); } });
    open('Нагрузка');
    await screen.findByRole('heading', { name: 'Нагрузка', level: 1 });
    await screen.findByRole('table', { name: 'Нагрузка по регионам' });
    expect(asked).toContainEqual({ region: 'all', limit: 1 });
  });

  it('shows runs per region with shares, and deliveries by channel and status', async () => {
    await signIn(createFakeAdminApi());
    open('Нагрузка');
    const regions = await screen.findByRole('table', { name: 'Нагрузка по регионам' });
    const ru = within(regions).getByText('РФ · Москва').closest('tr');
    // Numbers are grouped with a no-break space in Russian.
    expect(ru?.textContent).toMatch(/2\s100/);
    expect(ru?.textContent).toMatch(/23\s780/);
    expect(ru?.textContent).toContain('58%');
    const deliveries = screen.getByRole('table', { name: 'Отправки алертов за 24 ч по каналам и статусам' });
    expect(within(deliveries).getAllByRole('row')).toHaveLength(5);
    const failed = within(deliveries).getByText('ошибка').closest('tr');
    expect(failed?.textContent).toContain('email');
    expect(failed?.textContent).toContain('16');
    expect(screen.getByText('41 000')).toBeTruthy();
    expect(screen.getByText('3 600')).toBeTruthy();
  });

  it('an unknown region, channel or status is shown as it is; a fractional rate keeps one decimal', async () => {
    await signIn(withTotals({ ...FAKE_TOTALS, load: [{ region: 'kz', checks: 3, runs_per_minute: 0.25 }], deliveries: [{ channel: 'other', status: 'bounced', deliveries: 2 }] }));
    open('Нагрузка');
    const regions = await screen.findByRole('table', { name: 'Нагрузка по регионам' });
    const row = within(regions).getByText('kz').closest('tr');
    expect(row?.textContent).toContain('0,3');
    expect(screen.getByText('bounced')).toBeTruthy();
    expect(screen.getByText('другое')).toBeTruthy();
  });

  it('no checks anywhere: an empty state; no deliveries: a quiet line', async () => {
    await signIn(withTotals({ ...FAKE_TOTALS, load: [], deliveries: [] }));
    open('Нагрузка');
    expect(await screen.findByRole('heading', { name: 'Проверок пока нет' })).toBeTruthy();
    expect(screen.getByText('Отправок не было.')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('unreadable lists say so; they are not shown as zero or empty', async () => {
    await signIn(withTotals({ ...FAKE_TOTALS, load: 'x', deliveries: [{ channel: 'push' }] }));
    open('Нагрузка');
    expect(await screen.findAllByText('Эти данные не удалось прочитать.')).toHaveLength(2);
    expect(screen.queryByRole('heading', { name: 'Проверок пока нет' })).toBeNull();
    expect(screen.queryByText('Отправок не было.')).toBeNull();
  });

  it('an error with a retry that works; loading first', async () => {
    let attempt = 0;
    const api = createFakeAdminApi();
    const inner = api.companies.bind(api);
    await signIn({
      ...api,
      companies: (request, query) => (query.limit === 1 && attempt++ === 0 ? Promise.reject(new AdminApiError('unavailable')) : inner(request, query)),
    });
    open('Нагрузка');
    expect(await screen.findByText('Сервер не отвечает. Попробуйте ещё раз.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('table', { name: 'Нагрузка по регионам' })).toBeTruthy();
  });
});
