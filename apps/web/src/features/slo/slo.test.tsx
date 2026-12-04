import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakeSloSource, FAKE_NOW, SAMPLE_SLOS } from './fake';
import { buildDetail, rowSliPercent, rowVerdict, sampleRows } from './model';
import { SloView, canManageSlo } from './SloPage';
import { parseTarget } from './SloDialog';
import { mapLimit } from './shared';
import { parseSeries, parseSlo, type SloSource } from './source';

const ENGINEER: RoleOptions = { role: 'engineer', unrestrictedScope: true };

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

const loaders = { ...probeLoaders, '/src/features/slo/feature.ts': () => import('./feature') };
void loaders;

async function mount(source: SloSource = createFakeSloSource(SAMPLE_SLOS), role: RoleOptions = ENGINEER) {
  return renderProbe(<SloView source={source} />, role);
}

describe('rules', () => {
  it('writes need engineer AND an unrestricted scope; an unknown role gets nothing', () => {
    expect(canManageSlo('engineer', true)).toBe(true);
    expect(canManageSlo('owner', true)).toBe(true);
    expect(canManageSlo('viewer', true)).toBe(false);
    expect(canManageSlo('engineer', false)).toBe(false);
    expect(canManageSlo('engineer', undefined)).toBe(false);
    expect(canManageSlo('root', true)).toBe(false);
    expect(canManageSlo(undefined, true)).toBe(false);
  });

  it('parses a target: comma or dot, up to 3 decimals, never 100 or 0', () => {
    expect(parseTarget('99,5')).toBe(99.5);
    expect(parseTarget('99.999')).toBe(99.999);
    expect(parseTarget('100')).toBeNull();
    expect(parseTarget('0')).toBeNull();
    expect(parseTarget('99.9999')).toBeNull();
    expect(parseTarget('abc')).toBeNull();
    expect(parseTarget('')).toBeNull();
  });

  it('the budget of the mockup comes out of core: 164 of 216 minutes spent leaves 24%, burn x6, exhausted in about two days', async () => {
    const source = createFakeSloSource(SAMPLE_SLOS);
    const row = SAMPLE_SLOS[0];
    if (row === undefined) throw new Error('fixture');
    const detail = buildDetail(row, await source.series(row.id, new AbortController().signal));
    expect(detail.budget.status).toBe('ok');
    if (detail.budget.status === 'ok') {
      expect(Math.round(detail.budget.leftMs / 60_000)).toBe(52);
      expect(Math.round(detail.budget.leftShare * 100)).toBe(24);
    }
    expect(detail.rate1h).toBeCloseTo(6, 5);
    expect(detail.forecast.status).toBe('at');
    expect(detail.alerts.map((a) => [a.ruleId, a.firing])).toEqual([['x14-1h', false], ['x6-6h', false], ['x1-3d', true]]);
    expect(detail.points[0]?.status).toBe('ok');
    expect(detail.sli).toBeCloseTo(99.62, 2);
  });

  it('a series with a hole is an error, not a chart', async () => {
    const source = createFakeSloSource(SAMPLE_SLOS);
    const row = SAMPLE_SLOS[0];
    if (row === undefined) throw new Error('fixture');
    const series = await source.series(row.id, new AbortController().signal);
    expect(() => buildDetail(row, { ...series, buckets: series.buckets.slice(1) })).toThrow();
    expect(() => parseSeries({ now: 'x', buckets: [], windows: [] })).toThrow();
    expect(() => parseSeries({ now: new Date(FAKE_NOW).toISOString(), buckets: [{ start: 'bad' }], windows: [] })).toThrow();
  });

  it('verdict of a row comes from core: strictly under 20% left is a warning, exactly 20% is normal, a missing budget is unknown', () => {
    const base = SAMPLE_SLOS[0];
    if (base?.budget === null || base === undefined) throw new Error('fixture');
    // 99.5% over 30 days: 216 minutes of budget
    const at = (usedMin: number, observedMin = 43_200) => rowVerdict({ ...base, budget: { ...base.budget as NonNullable<typeof base.budget>, usedMin, observedMin } });
    expect(at(172.8)).toBe('normal');
    expect(at(172.9)).toBe('warning');
    expect(at(216)).toBe('exhausted');
    expect(at(300)).toBe('exhausted');
    // used_min is the failed share over the whole window: the list spends that share of the observed time, like the detail
    expect(at(300, 100)).toBe('normal');
    expect(at(864, 21_600)).toBe('exhausted');
    expect(rowVerdict({ ...base, budget: null })).toBe('unknown');
    expect(rowVerdict({ ...base, budget: { ...base.budget, noData: true, usedMin: null, leftPct: null, observedMin: 0 } })).toBe('unknown');
  });

  it('the SLI of a row is the good share of the events (used over the whole window); without observed time there is none', () => {
    const base = SAMPLE_SLOS[0];
    if (base?.budget === null || base === undefined) throw new Error('fixture');
    const b = base.budget;
    // 30 days = 43 200 min: 432 used is 1% of the events failed, whatever share of the window was observed
    expect(rowSliPercent({ ...base, budget: { ...b, usedMin: 432, observedMin: 100 } })).toBe(99);
    expect(rowSliPercent({ ...base, budget: { ...b, usedMin: 432, observedMin: 43_200 } })).toBe(99);
    expect(rowSliPercent({ ...base, budget: { ...b, usedMin: 0, observedMin: 0 } })).toBeNull();
    expect(rowSliPercent({ ...base, budget: { ...b, noData: true, usedMin: null, leftPct: null, observedMin: 0 } })).toBeNull();
  });

  it('a check of every 5 minutes: the list and the detail of the same SLO give one verdict, fully or half observed', () => {
    const base = SAMPLE_SLOS[0];
    if (base?.budget === null || base === undefined) throw new Error('fixture');
    const row = { ...base, target: 99, windowDays: 30 };
    const DAY = 86_400_000;
    // 288 results a day, 3 failed: used_min of the server is 3/288 of the window, 450 of a budget of 432 minutes
    const share = 3 / 288;
    for (const observedDays of [30, 15]) {
      const buckets = Array.from({ length: 30 }, (_, i) => {
        const observedMs = i < 30 - observedDays ? 0 : DAY;
        return { startMs: FAKE_NOW - (30 - i) * DAY, endMs: FAKE_NOW - (29 - i) * DAY, observedMs, downMs: observedMs * share };
      });
      const listed = { ...row, budget: { ...base.budget, usedMin: share * 43_200, observedMin: observedDays * 1440 } };
      const detail = buildDetail(listed, { nowMs: FAKE_NOW, buckets, windows: [] });
      if (detail.budget.status !== 'ok') throw new Error('detail without data');
      expect(rowVerdict(listed)).toBe(detail.budget.verdict);
      expect(rowVerdict(listed)).toBe(observedDays === 30 ? 'exhausted' : 'normal');
    }
  });

  it('samples rows evenly and keeps the first and the last', () => {
    const rows = Array.from({ length: 100 }, (_, i) => i);
    const out = sampleRows(rows, 10);
    expect(out).toHaveLength(10);
    expect(out[0]).toBe(0);
    expect(out[9]).toBe(99);
  });

  it('reads a contract SLO and drops an unknown kind of SLI', () => {
    const slo = { id: '8f4b6e2e-2f0a-4b8e-9c1a-1d2e3f4a5b6c', name: 'x', service_ids: [], sli: { kind: 'availability', check_ids: ['8f4b6e2e-2f0a-4b8e-9c1a-1d2e3f4a5b6d'] }, target: 99.5, window_days: 30 };
    expect(parseSlo(slo)?.sli.kind).toBe('availability');
    expect(parseSlo({ ...slo, sli: { kind: 'saturation', check_ids: [] } })).toBeNull();
    expect(parseSlo({ nonsense: 1 })).toBeNull();
    const budget = { target: 99.5, status: 'ok', budget_min: 216, used_min: 164, left_pct: 24, observed_min: 43_000, burn_rate_1h: 6, burn_rate_6h: null };
    expect(parseSlo(slo, budget)?.budget).toEqual({ noData: false, budgetMin: 216, usedMin: 164, leftPct: 24, burn1h: 6, burn6h: null, observedMin: 43_000 });
    expect(parseSlo(slo, { ...budget, status: 'no_data', used_min: null, left_pct: null, observed_min: 0 })?.budget?.noData).toBe(true);
    // numbers that contradict the status, or a status of a newer server, are no reading
    expect(parseSlo(slo, { ...budget, used_min: null })?.budget).toBeNull();
    expect(parseSlo(slo, { ...budget, status: 'partial' })?.budget).toBeNull();
    expect(parseSlo(slo, { broken: true })?.budget).toBeNull();
  });
});

describe('the screen N1', () => {
  it('lists the SLOs and shows the first with its numbers, a text alternative and the alerts', async () => {
    await mount();
    expect(await screen.findByRole('heading', { level: 2, name: 'Push-уведомления доходят' })).toBeTruthy();
    expect(screen.getAllByRole('listitem').length).toBeGreaterThanOrEqual(5);
    const chart = await screen.findByRole('img', { name: /График остатка бюджета за 30 дн/ });
    expect(chart.getAttribute('aria-label')).toMatch(/Подробности в таблице/);
    expect(screen.getByText('Сейчас')).toBeTruthy();
    expect(screen.getByText('52 из 216 мин осталось')).toBeTruthy();
    expect(screen.getByText(/Скорость сгорания ×6 за последний час/)).toBeTruthy();
    expect(screen.getByText('×14 за 1 ч')).toBeTruthy();
    expect(screen.getByText('×1 за 3 дня')).toBeTruthy();
    // the table alternative holds the same points
    fireEvent.click(screen.getByText('Показать таблицу'));
    const table = await screen.findByRole('table', { name: 'Остаток бюджета ошибок по времени' });
    expect(within(table).getAllByRole('row').length).toBeGreaterThan(10);
  });

  it('a quiet SLO draws no burn banner and its list bar is not accent', async () => {
    await mount();
    fireEvent.click(await screen.findByRole('button', { name: /Админ-панель/ }));
    await screen.findByRole('heading', { level: 2, name: 'Админ-панель' });
    await screen.findByRole('img', { name: /График остатка/ });
    expect(screen.queryByText(/Скорость сгорания ×/)).toBeNull();
    expect(document.querySelectorAll('.slo-item-problem').length).toBe(1);
  });

  it('English', async () => {
    await renderProbe(<SloView source={createFakeSloSource(SAMPLE_SLOS)} />, { ...ENGINEER, locale: 'en' });
    expect(await screen.findByText('Error budget left')).toBeTruthy();
    expect(screen.getByText('Burn-rate alerts')).toBeTruthy();
  });

  it('loading, then an error with a retry that works', async () => {
    let failing = true;
    const source = createFakeSloSource(SAMPLE_SLOS, { fail: (a) => (a === 'list' && failing ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    await mount(source);
    expect(await screen.findByText('Не удалось загрузить SLO', {}, { timeout: 4000 })).toBeTruthy();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Push-уведомления доходят' })).toBeTruthy();
  });

  it('empty: a viewer is told who can create, an engineer gets the button', async () => {
    await mount(createFakeSloSource([]), { role: 'viewer', unrestrictedScope: true });
    expect(await screen.findByText('SLO пока нет')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Создать SLO' })).toBeNull();
    expect(screen.getByText(/Создать SLO может инженер и выше/)).toBeTruthy();
    cleanup();
    await mount(createFakeSloSource([]));
    expect(await screen.findByRole('button', { name: 'Создать SLO' })).toBeTruthy();
  });

  it('a series that fails (5xx) shows the notice and a retry that works in the detail, the list stays', async () => {
    let failing = true;
    const source = createFakeSloSource(SAMPLE_SLOS, { fail: (a) => (a === 'series' && failing ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    await mount(source);
    await screen.findByRole('heading', { level: 2, name: 'Push-уведомления доходят' });
    expect(await screen.findByText('Не удалось получить ряд данных этого SLO. Остальные данные ниже могут быть неполными.', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getAllByRole('listitem').length).toBeGreaterThanOrEqual(5);
    expect(screen.queryByRole('img', { name: /График остатка/ })).toBeNull();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('img', { name: /График остатка/ })).toBeTruthy();
  });

  it('a series that is forbidden (403) is the forbidden screen, not a chart', async () => {
    await mount(createFakeSloSource(SAMPLE_SLOS, { fail: (a) => (a === 'series' ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) }));
    await screen.findByRole('heading', { level: 2, name: 'Push-уведомления доходят' });
    await waitFor(() => { expect(screen.queryByText('Сейчас')).toBeNull(); });
    expect(screen.queryByRole('img', { name: /График остатка/ })).toBeNull();
    expect(screen.queryByText(/Не удалось получить ряд данных/)).toBeNull();
  });

  it('a viewer sees no write buttons, a limited engineer neither', async () => {
    await mount(undefined, { role: 'viewer', unrestrictedScope: true });
    await screen.findByRole('heading', { level: 2, name: 'Push-уведомления доходят' });
    expect(screen.queryByRole('button', { name: 'SLO' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Изменить' })).toBeNull();
    cleanup();
    await mount(undefined, { role: 'engineer', unrestrictedScope: false });
    await screen.findByRole('heading', { level: 2, name: 'Push-уведомления доходят' });
    expect(screen.queryByRole('button', { name: 'SLO' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Изменить' })).toBeNull();
  });

  it('create: validates, then saves and says so', async () => {
    const source = createFakeSloSource(SAMPLE_SLOS);
    await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'SLO' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новый SLO' });
    fireEvent.change(within(dialog).getByLabelText(/^Цель/), { target: { value: '100' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText(/Число от 0 до 99,999/)).toBeTruthy();
    expect(within(dialog).getByText('Введите название до 200 символов')).toBeTruthy();
    expect(within(dialog).getByText('Выберите хотя бы одну проверку')).toBeTruthy();
    expect(source.calls).not.toContain('create');

    fireEvent.change(within(dialog).getByLabelText(/^Название/), { target: { value: 'Новый SLO теста' } });
    fireEvent.change(within(dialog).getByLabelText(/^Цель/), { target: { value: '99,9' } });
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /gateway · http/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.calls).toContain('create');
    expect(document.querySelector(".slo-notice")?.textContent).toContain('SLO «Новый SLO теста» сохранён.');
  });

  it('create: an unknown outcome says "may already be saved" and refreshes the list', async () => {
    const source = createFakeSloSource(SAMPLE_SLOS, { fail: (a) => (a === 'create' ? new ApiError({ code: 'internal', status: 503, message: 'x' }) : null) });
    await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'SLO' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новый SLO' });
    fireEvent.change(within(dialog).getByLabelText(/^Название/), { target: { value: 'A' } });
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /gateway · http/ }));
    const before = source.calls.filter((c) => c === 'list').length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText(/возможно, SLO уже сохранён/)).toBeTruthy();
    await waitFor(() => { expect(source.calls.filter((c) => c === 'list').length).toBeGreaterThan(before); });
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('edit: the dialog starts with the values of the SLO', async () => {
    await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить SLO' });
    expect(within(dialog).getByLabelText<HTMLInputElement>(/^Название/).value).toBe('Push-уведомления доходят');
    expect(within(dialog).getByLabelText<HTMLInputElement>(/^Цель/).value).toBe('99,5');
    expect(within(dialog).getByLabelText<HTMLInputElement>(/^Окно/).value).toBe('30');
  });
});

describe('edit and markup', () => {
  it('the update path is saved: the new name reaches the source, the list shows it and the notice says so', async () => {
    const source = createFakeSloSource(SAMPLE_SLOS);
    await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить SLO' });
    fireEvent.change(within(dialog).getByLabelText(/^Название/), { target: { value: 'Push доходят' } });
    fireEvent.change(within(dialog).getByLabelText(/^Цель/), { target: { value: '99,9' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.updated).toHaveLength(1);
    expect(source.updated[0]).toMatchObject({ name: 'Push доходят', target: 99.9, windowDays: 30, kind: 'availability', checkIds: ['chk-gw-http'] });
    expect(document.querySelector('.slo-notice')?.textContent).toContain('SLO «Push доходят» сохранён.');
    expect((await screen.findAllByText('Push доходят')).length).toBeGreaterThan(0);
  });

  it('an edit keeps the route of the SLI', async () => {
    const withRoute = SAMPLE_SLOS.map((r, i) => (i === 0 ? { ...r, sli: { ...r.sli, route: 'POST /push-api/send' } } : r));
    const source = createFakeSloSource(withRoute);
    await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить SLO' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.updated).toHaveLength(1); });
    expect(source.updated[0]?.route).toBe('POST /push-api/send');
  });

  it('the notice of a save from the empty state is announced by a region that was mounted before', async () => {
    await mount(createFakeSloSource([]));
    await screen.findByText('SLO пока нет');
    const region = document.querySelector('.slo-notice');
    expect(region).not.toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Создать SLO' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новый SLO' });
    fireEvent.change(within(dialog).getByLabelText(/^Название/), { target: { value: 'Первый' } });
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /gateway · http/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(document.querySelector('.slo-notice')).toBe(region);
    expect(region?.textContent).toContain('SLO «Первый» сохранён.');
  });

  it('markup in the name of an SLO is text', async () => {
    const evil = SAMPLE_SLOS.map((r, i) => (i === 0 ? { ...r, name: '<img src=x onerror=alert(1)>Evil' } : r));
    await mount(createFakeSloSource(evil));
    expect((await screen.findAllByText('<img src=x onerror=alert(1)>Evil')).length).toBeGreaterThan(0);
    expect(document.querySelector('img')).toBeNull();
  });
});

describe('mapLimit', () => {
  const tick = (): Promise<void> => new Promise((r) => { setTimeout(r, 0); });

  it('keeps the order and never runs more than the limit at once', async () => {
    let live = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      live++; peak = Math.max(peak, live);
      await tick();
      live--;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14]);
    expect(peak).toBe(3);
  });

  it('a limit of 0 or below (or NaN) still does the work, one at a time', async () => {
    for (const limit of [0, -4, Number.NaN]) {
      let live = 0;
      let peak = 0;
      const out = await mapLimit(['a', 'b', 'c'], limit, async (x) => { live++; peak = Math.max(peak, live); await tick(); live--; return x; });
      expect(out).toEqual(['a', 'b', 'c']);
      expect(peak).toBe(1);
    }
  });

  it('an empty list is an empty answer', async () => {
    expect(await mapLimit([], 0, () => Promise.resolve(1))).toEqual([]);
  });

  it('the first failure rejects and no new call is started after it', async () => {
    const started: number[] = [];
    await expect(mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
      started.push(n);
      await tick();
      if (n === 1) await tick();
      if (n === 2) throw new Error('boom');
      return n;
    })).rejects.toThrow('boom');
    await tick(); await tick();
    // 1 and 2 ran together; 2 failed, 1 finished, and nothing after them was started
    expect(started).toEqual([1, 2]);
  });

  it('an abort (the call rejects with AbortError) stops the rest the same way', async () => {
    const controller = new AbortController();
    const started: number[] = [];
    const run = mapLimit([1, 2, 3, 4, 5], 1, async (n) => {
      started.push(n);
      await tick();
      if (controller.signal.aborted) throw new DOMException('aborted', 'AbortError');
      if (n === 2) controller.abort();
      return n;
    });
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    await tick();
    expect(started).toEqual([1, 2, 3]);
  });
});
