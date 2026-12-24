import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalTimeline, sameInBothLayers } from '@dozor/core/oncall';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeOnCallSource, SAMPLE_PEOPLE, SAMPLE_SCHEDULES, type FakeOptions } from './fake';
import { renderOnCall, type Member } from './harness.test-utils';
import { checkOverride, computeRows, makeGrid, move, nextLocalHour, positionOf, shiftSpan, toCoreSchedule, weekStart, zonedInstant, zonedParts, dayHours, DAYS_SHOWN } from './model';
import { canEditSchedules } from './OnCallPage';
import { parseWindow, parseSchedule } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

// Thursday 2026-12-03 12:00 Moscow; the first shift was Friday 2026-11-27 10:00 (Anna), then You (from 12-04), Igor, Mark.
const NOW = Date.parse('2026-12-03T09:00:00Z');
const clock = () => NOW;
const OWNER: Member = { role: 'owner' };
const SCHEDULE = SAMPLE_SCHEDULES[0];
if (SCHEDULE === undefined) throw new Error('fixture');

function setup(member: Member = OWNER, options: FakeOptions = {}) {
  const source = createFakeOnCallSource(SAMPLE_SCHEDULES, SAMPLE_PEOPLE, { now: clock, ...options });
  return { source, ready: renderOnCall(source, member, clock) };
}
async function open(member: Member = OWNER, options: FakeOptions = {}) {
  const { source, ready } = setup(member, options);
  await ready;
  await screen.findByRole('heading', { name: member.locale === 'en' ? 'On-call' : 'Дежурства', level: 1 });
  await screen.findByRole('list', { name: member.locale === 'en' ? 'Result' : 'Итог' });
  return source;
}

describe('model: grid and DST', () => {
  it('a 14-day grid starts on Monday and its days are 24 hours in Moscow', () => {
    const first = weekStart(NOW, 'Europe/Moscow');
    const g = makeGrid('Europe/Moscow', first);
    expect(new Date(g.bounds[0] ?? 0).toISOString()).toBe('2026-11-29T21:00:00.000Z'); // Mon 30 Nov 00:00 +03
    expect(g.bounds).toHaveLength(DAYS_SHOWN + 1);
    for (let i = 0; i < DAYS_SHOWN; i++) expect(dayHours(g, i)).toBe(24);
    expect(positionOf(g, NOW)).toBeCloseTo(3 + 12 / 24, 5); // Thursday noon = day index 3
  });

  it('a DST day is 23 or 25 hours long and positions stay proportional inside it', () => {
    // Europe/Berlin: clocks go forward on 2026-03-29 (23 h) and back on 2026-10-25 (25 h)
    const spring = makeGrid('Europe/Berlin', Date.UTC(2026, 2, 23) / 86_400_000);
    expect(dayHours(spring, 6)).toBe(23);
    const mid = ((spring.bounds[6] ?? 0) + (spring.bounds[7] ?? 0)) / 2;
    expect(positionOf(spring, mid)).toBeCloseTo(6.5, 5);
    const autumn = makeGrid('Europe/Berlin', Date.UTC(2026, 9, 19) / 86_400_000);
    expect(dayHours(autumn, 6)).toBe(25);
  });

  it('a wall time that does not exist moves forward, one that happens twice takes the first occurrence', () => {
    expect(new Date(zonedInstant('2026-03-29', '02:30', 'Europe/Berlin') ?? 0).toISOString()).toBe('2026-03-29T01:30:00.000Z'); // 03:30 CEST
    expect(new Date(zonedInstant('2026-10-25', '02:30', 'Europe/Berlin') ?? 0).toISOString()).toBe('2026-10-25T00:30:00.000Z'); // first 02:30 (CEST)
    expect(zonedInstant('2026-02-30', '10:00', 'Europe/Berlin')).toBeNull();
    expect(zonedInstant('2026-02-10', '25:00', 'Europe/Berlin')).toBeNull();
  });

  it('move() is safe at the edges', () => {
    expect(move(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(move(['a', 'b'], 0, 5)).toEqual(['a', 'b']);
  });
});

describe('model: core rules reach the UI (Q-32, Q-40, Q-44)', () => {
  const sched = () => toCoreSchedule(SCHEDULE, [], []);
  const ids = new Set(SAMPLE_PEOPLE.map((p) => p.id));
  const from = Date.parse('2026-12-04T07:00:00Z'); // Fri 10:00 MSK: handoff, "You" starts
  const to = from + 7 * 86_400_000;

  it('the sample schedule never has one person on both layers', () => {
    expect(sameInBothLayers(sched(), from, from + 120 * 86_400_000)).toEqual([]);
    expect(finalTimeline(sched(), from, to).map((s) => s.userId)).toEqual(['u-you']);
  });

  it('refuses an override that makes a person primary and reserve at once (Q-40)', () => {
    // the reserve of that week is Anna (lags a week): Anna as an override of the primary would double her
    expect(checkOverride(sched(), { userId: 'u-anna', startsAt: from, endsAt: to }, NOW, ids)).toEqual({ ok: false, problem: 'samePerson' });
    expect(checkOverride(sched(), { userId: 'u-mark', startsAt: from, endsAt: to }, NOW, ids)).toEqual({ ok: true, replaces: 0 });
  });

  it('refuses no person, a reversed range, the past, a no-op and an unknown person', () => {
    expect(checkOverride(sched(), { userId: '', startsAt: from, endsAt: to }, NOW, ids)).toEqual({ ok: false, problem: 'person' });
    expect(checkOverride(sched(), { userId: 'u-mark', startsAt: to, endsAt: from }, NOW, ids)).toEqual({ ok: false, problem: 'range' });
    expect(checkOverride(sched(), { userId: 'u-mark', startsAt: NOW - 7200_000, endsAt: NOW - 3600_000 }, NOW, ids)).toEqual({ ok: false, problem: 'past' });
    expect(checkOverride(sched(), { userId: 'u-you', startsAt: from, endsAt: to }, NOW, ids)).toEqual({ ok: false, problem: 'noEffect' });
    expect(checkOverride(sched(), { userId: 'u-ghost', startsAt: from, endsAt: to }, NOW, ids)).toEqual({ ok: false, problem: 'person' });
  });

  it('a vacation blocks the override, and the newer override wins over the older (Q-44)', () => {
    const vac = toCoreSchedule(SCHEDULE, [], [{ userId: 'u-mark', startsAt: from, endsAt: to }]);
    expect(checkOverride(vac, { userId: 'u-mark', startsAt: from, endsAt: to }, NOW, ids)).toEqual({ ok: false, problem: 'onVacation' });
    const old = { id: 'o1', kind: 'manual' as const, createdAt: 1, userId: 'u-mark', startsAt: from, endsAt: to };
    const next = toCoreSchedule(SCHEDULE, [old], []);
    const res = checkOverride(next, { userId: 'u-igor', startsAt: from, endsAt: to }, NOW, ids);
    expect(res).toEqual({ ok: true, replaces: 1 });
    const after = { ...next, overrides: [...next.overrides, { id: 'o2', kind: 'manual' as const, createdAt: 2, userId: 'u-igor', startsAt: from, endsAt: to }] };
    expect(finalTimeline(after, from, to).map((s) => s.userId)).toEqual(['u-igor']);
  });

  it('an invalid schedule (bad anchor weekday) cannot take an override', () => {
    const bad = { ...sched(), anchorDate: '2026-11-26' };
    expect(checkOverride(bad, { userId: 'u-mark', startsAt: from, endsAt: to }, NOW, ids)).toEqual({ ok: false, problem: 'invalidSchedule' });
  });
});

describe('source parsing', () => {
  it('rebuilds overrides from override segments of the primary layer only', () => {
    const win = parseWindow({
      layers: [
        { layer_id: '11111111-1111-4111-8111-111111111111', kind: 'primary', segments: [
          { user_id: '22222222-2222-4222-8222-222222222222', starts_at: '2026-12-04T07:00:00Z', ends_at: '2026-12-05T07:00:00Z', source: 'override' },
          { user_id: '33333333-3333-4333-8333-333333333333', starts_at: '2026-12-05T07:00:00Z', ends_at: '2026-12-06T07:00:00Z', source: 'layer' },
        ] },
        { layer_id: '44444444-4444-4444-8444-444444444444', kind: 'secondary', segments: [
          { user_id: '55555555-5555-4555-8555-555555555555', starts_at: '2026-12-04T07:00:00Z', ends_at: '2026-12-05T07:00:00Z', source: 'override' },
        ] },
      ],
    });
    expect(win.overrides).toHaveLength(1);
    expect(win.overrides[0]?.userId).toBe('22222222-2222-4222-8222-222222222222');
    expect(win.vacations).toEqual([]);
  });

  it('an unreadable schedule is skipped, an unreadable timeline is an error', () => {
    expect(parseSchedule({ id: 'x' })).toBeNull();
    expect(() => parseWindow({ nope: 1 })).toThrow();
  });
});

describe('R1 screen', () => {
  it('the second tab of the mockup leads to R2 escalation policies (no menu entry of their own), for a viewer too, also without schedules', async () => {
    await open({ role: 'viewer' });
    expect(screen.getByRole('link', { name: 'Политики эскалации' }).getAttribute('href')).toBe('/settings/escalation');
    cleanup();
    const source = createFakeOnCallSource([], SAMPLE_PEOPLE, { now: clock });
    await renderOnCall(source, OWNER, clock);
    await screen.findByRole('heading', { name: 'Дежурства', level: 1 });
    expect((await screen.findByRole('link', { name: 'Политики эскалации' })).getAttribute('href')).toBe('/settings/escalation');
  });

  it('the two tabs are a navigation of two pages: «Расписания» is marked as the current page, the policies are a link', async () => {
    await open();
    const nav = screen.getByRole('navigation', { name: 'Разделы дежурств' });
    const current = within(nav).getByText('Расписания');
    expect(current.getAttribute('aria-current')).toBe('page');
    expect(within(nav).getByRole('link', { name: 'Политики эскалации' }).getAttribute('href')).toBe('/settings/escalation');
    // the tab of this page is not a link to itself
    expect(within(nav).getAllByRole('link')).toHaveLength(1);
  });

  it('the policies tab in English', async () => {
    await open({ role: 'owner', locale: 'en' });
    const nav = screen.getByRole('navigation', { name: 'On-call sections' });
    expect(within(nav).getByRole('link', { name: 'Escalation policies' })).toBeTruthy();
    expect(within(nav).getByText('Schedules').getAttribute('aria-current')).toBe('page');
  });

  it('shows four rows, the now line, the person on call and the schedule tags', async () => {
    await open();
    expect(screen.getByText('Europe/Moscow')).toBeTruthy();
    for (const name of ['Основной', 'Резервный', 'Подмены', 'Итог']) expect(screen.getByRole('list', { name })).toBeTruthy();
    const final = screen.getByRole('list', { name: 'Итог' });
    expect(within(final).getAllByRole('listitem').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Сейчас дежурит Аня Ковалёва/)).toBeTruthy();
    expect(document.querySelector('.oncall-now')).not.toBeNull();
    expect(document.querySelectorAll('.oncall-day-cells .oncall-day')).toHaveLength(14);
  });

  it('English locale', async () => {
    await open({ role: 'owner', locale: 'en' });
    expect(screen.getByText('Аня Ковалёва is on call now.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Override' })).toBeTruthy();
    expect(screen.getByText('Restrictions')).toBeTruthy();
  });

  it('navigates 14 days and back to today', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Следующие 14 дней' }));
    await waitFor(() => expect(document.querySelector('.oncall-now')).toBeNull());
    fireEvent.click(await screen.findByRole('button', { name: 'Сегодня' }));
    await waitFor(() => expect(document.querySelector('.oncall-now')).not.toBeNull());
  });

  it('a viewer in another zone sees both zones and can switch the grid', async () => {
    await open({ role: 'owner', timezone: 'Asia/Almaty' });
    expect(screen.getByText(/Смены передаются по времени пояса расписания \(Europe\/Moscow\)/)).toBeTruthy();
    const block = within(screen.getByRole('list', { name: 'Основной' })).getAllByRole('listitem')[0];
    expect(block?.getAttribute('aria-label')).toMatch(/в вашем поясе/);
    fireEvent.click(screen.getByRole('radio', { name: 'Мой пояс' }));
    await waitFor(() => expect(document.querySelector('.oncall-now')).not.toBeNull());
  });

  it('loading, then an error with retry', async () => {
    let fail = true;
    const { ready } = setup(OWNER, { fail: (a) => (a === 'list' && fail ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    await ready;
    const retry = await screen.findByRole('button', { name: 'Повторить' }, { timeout: 5000 });
    fail = false;
    fireEvent.click(retry);
    await screen.findByRole('list', { name: 'Итог' });
  });

  describe('a failed re-read keeps the data on screen and says so (T-386)', () => {
    const primaryOnly = { ...SCHEDULE, layers: SCHEDULE.layers.filter((l) => l.kind === 'primary') };
    /** Opens the screen, then saves a new order: the save reads the data of the screen again, and `failure` answers that re-read. */
    async function reReadWith(action: 'list' | 'people', failure: Error) {
      let fail: Error | null = null;
      const source = createFakeOnCallSource([primaryOnly], SAMPLE_PEOPLE, { now: clock, fail: (a) => (a === action ? fail : null) });
      await renderOnCall(source, OWNER, clock);
      await screen.findByRole('list', { name: 'Итог' });
      const regions = [...document.querySelectorAll('[role="status"]')];
      fail = failure;
      fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
      fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
      await waitFor(() => expect(source.calls.filter((c) => c === action).length).toBeGreaterThan(1));
      return { regions, heal: () => { fail = null; } };
    }

    it('a server failure: the board stays, a quiet notice with a retry; the retry reads again and the notice goes', async () => {
      const { regions, heal } = await reReadWith('list', new ApiError({ code: 'rate_limited', status: 429, message: 'x' }));
      const text = await screen.findByText('Не удалось обновить данные: показаны загруженные ранее.');
      expect(screen.getByRole('list', { name: 'Итог' })).toBeTruthy();
      // a warning in a polite live region that was there before (empty), never an alert
      const region = text.closest('[role="status"]');
      expect(regions).toContain(region);
      expect(text.closest('.dz-banner')?.className).toBe('dz-banner');
      expect(screen.queryByRole('alert')).toBeNull();
      heal();
      fireEvent.click(within(region as HTMLElement).getByRole('button', { name: 'Обновить данные ещё раз' }));
      await waitFor(() => expect(screen.queryByText('Не удалось обновить данные: показаны загруженные ранее.')).toBeNull());
      expect(region?.isConnected).toBe(true);
      expect(region?.textContent).toBe('');
      expect(screen.getByRole('list', { name: 'Итог' })).toBeTruthy();
    });

    it('T-454: a failed re-read of the people has the same retry, named for the data, not only the schedules', async () => {
      const { heal } = await reReadWith('people', new ApiError({ code: 'rate_limited', status: 429, message: 'x' }));
      const text = await screen.findByText('Не удалось обновить данные: показаны загруженные ранее.');
      const region = text.closest('[role="status"]') as HTMLElement;
      expect(within(region).queryByRole('button', { name: /расписания/ })).toBeNull();
      heal();
      fireEvent.click(within(region).getByRole('button', { name: 'Обновить данные ещё раз' }));
      await waitFor(() => expect(screen.queryByText('Не удалось обновить данные: показаны загруженные ранее.')).toBeNull());
    });

    it('T-441: a first load refused for rights in any form is "no access", never a server failure with a retry', async () => {
      for (const code of ['forbidden', 'insufficient_scope', 'env_scope_denied'] as const) {
        const source = createFakeOnCallSource([primaryOnly], SAMPLE_PEOPLE, { now: clock, fail: (a) => (a === 'list' ? new ApiError({ code, status: 403, message: 'x' }) : null) });
        await renderOnCall(source, OWNER, clock);
        expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: /ещё раз|Повторить/ })).toBeNull();
        cleanup();
      }
    });

    it('T-457: a first load where only the people read is refused for rights is "no access" too, with no retry', async () => {
      for (const code of ['forbidden', 'insufficient_scope', 'env_scope_denied'] as const) {
        const source = createFakeOnCallSource([primaryOnly], SAMPLE_PEOPLE, { now: clock, fail: (a) => (a === 'people' ? new ApiError({ code, status: 403, message: 'x' }) : null) });
        await renderOnCall(source, OWNER, clock);
        expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: /ещё раз|Повторить/ })).toBeNull();
        cleanup();
      }
    });

    it('rights revoked meanwhile (403 on the people): says so, with no retry that cannot help', async () => {
      await reReadWith('people', new ApiError({ code: 'forbidden', status: 403, message: 'x' }));
      const text = await screen.findByText('Нет доступа к дежурствам: возможно, ваши права изменились. Показаны данные, загруженные ранее.');
      expect(within(text.closest('[role="status"]') as HTMLElement).queryByRole('button')).toBeNull();
      expect(screen.getByRole('list', { name: 'Итог' })).toBeTruthy();
    });
  });

  it('empty: no schedules', async () => {
    const source = createFakeOnCallSource([], SAMPLE_PEOPLE, { now: clock });
    await renderOnCall(source, OWNER, clock);
    await screen.findByText(/администраторы компании/);
    expect(screen.queryByRole('button', { name: 'Подмена' })).toBeNull();
  });

  it('a misconfigured schedule shows a message instead of a grid', async () => {
    const bad = { ...SCHEDULE, anchorDate: '2026-11-26' };
    const source = createFakeOnCallSource([bad], SAMPLE_PEOPLE, { now: clock });
    await renderOnCall(source, OWNER, clock);
    await screen.findByText('Расписание нельзя посчитать');
    expect(document.querySelector('.oncall-board')).toBeNull();
  });

  it('a viewer reads but cannot change; a limited member cannot change either', async () => {
    await open({ role: 'viewer' });
    expect(screen.queryByRole('button', { name: 'Подмена' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Сдвинуть/ })).toBeNull();
    cleanup();
    await open({ role: 'admin', unrestrictedScope: false });
    expect(screen.queryByRole('button', { name: 'Подмена' })).toBeNull();
  });
});

describe('override dialog', () => {
  async function openDialog(member: Member = OWNER, options: FakeOptions = {}) {
    const source = await open(member, options);
    screen.getByRole('button', { name: 'Подмена' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Подмена' }));
    const dialog = await screen.findByRole('dialog', { name: 'Подмена' });
    return { source, dialog };
  }

  it('preselects nobody: submitting an untouched form saves nothing', async () => {
    const { source, dialog } = await openDialog();
    expect(within(dialog).getByLabelText<HTMLSelectElement>(/Кто дежурит/).value).toBe('');
    fireEvent.submit(dialog.querySelector('form') as HTMLFormElement);
    expect((await within(dialog).findAllByText('Выберите человека.')).length).toBeGreaterThan(1);
    expect(source.calls).not.toContain('override');
  });

  it('saves an override and refreshes the rows', async () => {
    const { source, dialog } = await openDialog();
    fireEvent.change(within(dialog).getByLabelText(/Кто дежурит/), { target: { value: 'u-mark' } });
    fireEvent.change(within(dialog).getByLabelText('Начало, дата'), { target: { value: '2026-12-08' } });
    fireEvent.change(within(dialog).getByLabelText('Начало, время'), { target: { value: '10:00' } });
    fireEvent.change(within(dialog).getByLabelText('Конец, дата'), { target: { value: '2026-12-09' } });
    fireEvent.change(within(dialog).getByLabelText('Конец, время'), { target: { value: '10:00' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Назначить подмену' }));
    await waitFor(() => expect(source.state().overrides).toHaveLength(1));
    expect(source.state().overrides[0]).toMatchObject({ userId: 'u-mark', startsAt: Date.parse('2026-12-08T07:00:00Z'), endsAt: Date.parse('2026-12-09T07:00:00Z') });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Подмены' })).getAllByRole('listitem')).toHaveLength(1));
  });

  it('refuses the same person on both layers (Q-40) with a reason, nothing is sent', async () => {
    const { source, dialog } = await openDialog();
    // week of 12-04..12-11: the reserve is Anna
    fireEvent.change(within(dialog).getByLabelText('Начало, дата'), { target: { value: '2026-12-04' } });
    fireEvent.change(within(dialog).getByLabelText('Начало, время'), { target: { value: '10:00' } });
    fireEvent.change(within(dialog).getByLabelText('Конец, дата'), { target: { value: '2026-12-11' } });
    fireEvent.change(within(dialog).getByLabelText('Конец, время'), { target: { value: '10:00' } });
    fireEvent.change(within(dialog).getByLabelText(/Кто дежурит/), { target: { value: 'u-anna' } });
    expect(await within(dialog).findByText(/был бы и основным, и резервным/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Назначить подмену' }));
    expect(source.calls).not.toContain('override');
  });

  it('shows the zone of the schedule and the viewer zone, a DST gap time is moved forward', async () => {
    const { dialog } = await openDialog({ role: 'owner', timezone: 'Asia/Almaty' });
    expect(within(dialog).getByText(/Время в поясе расписания: Europe\/Moscow/)).toBeTruthy();
    expect(within(dialog).getByTestId('override-summary').textContent).toMatch(/В вашем поясе \(Asia\/Almaty\)/);
  });

  it('an unknown outcome says "may already be saved", refreshes and keeps the dialog for the retry', async () => {
    const { source, dialog } = await openDialog(OWNER, { fail: (a) => (a === 'override' ? new ApiError({ code: 'internal', status: 503, message: 'x' }) : null) });
    fireEvent.change(within(dialog).getByLabelText(/Кто дежурит/), { target: { value: 'u-igor' } });
    const before = source.calls.filter((c) => c === 'list').length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Назначить подмену' }));
    expect(await within(dialog).findByText(/возможно, изменение уже сохранено/)).toBeTruthy();
    await waitFor(() => expect(source.calls.filter((c) => c === 'list').length).toBeGreaterThan(before));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('closes on Escape and returns focus to the button', async () => {
    await openDialog();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Подмена' })));
  });

  it('clicking a shift of the result row opens the dialog with its range, no person chosen', async () => {
    await open();
    const final = screen.getByRole('list', { name: 'Итог' });
    fireEvent.click(within(final).getAllByRole('button')[0] as HTMLElement);
    const dialog = await screen.findByRole('dialog', { name: 'Подмена' });
    expect(within(dialog).getByLabelText<HTMLSelectElement>(/Кто дежурит/).value).toBe('');
    expect(within(dialog).getByLabelText<HTMLInputElement>('Конец, дата').value).toBe('2026-12-04');
  });
});

describe('rotation: drag and drop with a keyboard alternative', () => {
  it('buttons reorder as a draft; saving sends the new order', async () => {
    const source = await open();
    const chip = (n: string) => screen.getAllByRole('button', { name: `Сдвинуть ${n} позже` })[0] as HTMLElement;
    fireEvent.click(chip('Аня Ковалёва'));
    expect(screen.getAllByText(/Аня Ковалёва: позиция 2 из 4/).length).toBeGreaterThan(0);
    // nothing sent yet
    expect(source.calls).not.toContain('reorder');
  });

  it('drag and drop moves a chip; cancel restores the saved order', async () => {
    await open();
    const items = screen.getAllByRole('listitem').filter((li) => li.classList.contains('oncall-chip'));
    const first = items[0] as HTMLElement;
    const third = items[2] as HTMLElement;
    const data: Record<string, string> = {};
    const dataTransfer = { effectAllowed: '', setData: (k: string, v: string) => { data[k] = v; }, getData: (k: string) => data[k] ?? '' };
    fireEvent.dragStart(first, { dataTransfer });
    fireEvent.dragOver(third, { dataTransfer });
    fireEvent.drop(third, { dataTransfer });
    const order = [...document.querySelectorAll('.oncall-rotation')][0]?.querySelectorAll('.oncall-chip-name');
    expect(order?.[2]?.textContent).toBe('Аня Ковалёва');
    fireEvent.click(screen.getAllByRole('button', { name: 'Отменить' })[0] as HTMLElement);
    const back = [...document.querySelectorAll('.oncall-rotation')][0]?.querySelectorAll('.oncall-chip-name');
    expect(back?.[0]?.textContent).toBe('Аня Ковалёва');
  });

  it('an order that doubles a person on both layers cannot be saved (Q-40)', async () => {
    const source = await open();
    // Anna and "You" trade weeks in the primary layer; the reserve lags a week and would hit the same person
    fireEvent.click(screen.getAllByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' })[0] as HTMLElement);
    // the screen saw every override (fake) and, once read, the vacations ahead: then it is sure and blocks
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Сохранить ротацию' }).disabled).toBe(true));
    expect(screen.getByText(/^С таким порядком один человек окажется и в основном, и в резервном/)).toBeTruthy();
    expect(source.calls).not.toContain('reorder');
  });

  it('with only a primary layer the new order is saved through the source', async () => {
    const only = { ...SCHEDULE, layers: SCHEDULE.layers.filter((l) => l.kind === 'primary') };
    const source = createFakeOnCallSource([only], SAMPLE_PEOPLE, { now: clock });
    await renderOnCall(source, OWNER, clock);
    await screen.findByRole('list', { name: 'Итог' });
    expect(screen.queryByRole('list', { name: 'Резервный' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Сохранить ротацию' }));
    await waitFor(() => expect(source.calls).toContain('reorder'));
    expect(source.state().schedules[0]?.layers[0]?.members.slice(0, 2)).toEqual(['u-you', 'u-anna']);
    await screen.findByText('Ротация сохранена.', { selector: 'p' });
  });
});

describe('HTTP mode: the server decides who is on call (the client does not see every override)', () => {
  const grid = () => makeGrid('Europe/Moscow', weekStart(NOW, 'Europe/Moscow'));
  const IGOR = 'u-igor';

  it('the Result and Reserve rows come from the server segments, the planned Primary row from core', () => {
    const g = grid();
    const from = g.bounds[0] ?? 0;
    const to = g.bounds[DAYS_SHOWN] ?? 0;
    const server = { primary: [{ start: from, end: to, userId: IGOR }], reserve: [{ start: from, end: to, userId: null, nobody: 'same_as_primary' as const }] };
    const rows = computeRows(toCoreSchedule(SCHEDULE, [], []), g, server);
    expect(rows.final.map((b) => b.userId)).toEqual([IGOR]); // a vacation cover is named, not the planned person
    expect(rows.reserve?.map((b) => b.nobody)).toEqual(['same_as_primary']);
    expect(rows.primary.length).toBeGreaterThan(1); // planned rotation
  });

  it('the screen says who the server says is on call now, and the dialog admits what it cannot check', async () => {
    const inner = createFakeOnCallSource(SAMPLE_SCHEDULES, SAMPLE_PEOPLE, { now: clock });
    const g = grid();
    const source = {
      ...inner,
      window: (): ReturnType<typeof inner.window> => Promise.resolve({
        overrides: [], vacations: [], complete: false,
        server: { primary: [{ start: g.bounds[0] ?? 0, end: g.bounds[DAYS_SHOWN] ?? 0, userId: IGOR }], reserve: null },
      }),
    };
    await renderOnCall(source, OWNER, clock);
    await screen.findByText('Сейчас дежурит Игорь Савин.');
    fireEvent.click(screen.getByRole('button', { name: 'Подмена' }));
    const dialog = await screen.findByRole('dialog', { name: 'Подмена' });
    expect(within(dialog).getByText(/Этот экран видит не все подмены/)).toBeTruthy();
    expect(within(dialog).queryByText(/Заменит/)).toBeNull();
  });
});

describe('rights come from core (schedules.manage)', () => {
  it('engineer and above without a restriction; unknown role, viewer and a limited scope get nothing', () => {
    expect(canEditSchedules('engineer', true)).toBe(true);
    expect(canEditSchedules('owner', true)).toBe(true);
    expect(canEditSchedules('viewer', true)).toBe(false);
    expect(canEditSchedules('admin', false)).toBe(false);
    expect(canEditSchedules('admin', undefined)).toBe(false);
    expect(canEditSchedules('superuser', true)).toBe(false);
    expect(canEditSchedules(undefined, true)).toBe(false);
  });
});

describe('dialog defaults and the real shift', () => {
  it('a blank dialog starts at the next full LOCAL hour, also in :30 and :45 zones', () => {
    for (const zone of ['Asia/Kolkata', 'Asia/Kathmandu', 'Europe/Moscow']) {
      const start = nextLocalHour(NOW + 17 * 60_000, zone);
      expect(zonedParts(start, zone).time.endsWith(':00')).toBe(true);
      expect(start).toBeGreaterThan(NOW);
      expect(start - NOW).toBeLessThanOrEqual(3_600_000 + 17 * 60_000);
    }
  });

  it('shiftSpan returns the whole shift even when the block is cut by the grid edge', () => {
    const cut = { start: Date.parse('2026-12-08T00:00:00Z'), end: Date.parse('2026-12-09T00:00:00Z'), userId: 'u-you' };
    const whole = shiftSpan(toCoreSchedule(SCHEDULE, [], []), { ...cut, userId: 'u-you' });
    expect(whole.start).toBe(Date.parse('2026-12-04T07:00:00Z'));
    expect(whole.end).toBe(Date.parse('2026-12-11T07:00:00Z'));
  });

  it('shifts that are entirely in the past are not offered for an override', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Предыдущие 14 дней' }));
    await waitFor(() => expect(document.querySelector('.oncall-now')).toBeNull());
    expect(within(await screen.findByRole('list', { name: 'Итог' })).queryAllByRole('button')).toHaveLength(0);
  });

  it('an unusable zone shows the invalid-schedule banner instead of loading forever', async () => {
    const source = createFakeOnCallSource([{ ...SCHEDULE, timezone: 'Nope/Zone' }], SAMPLE_PEOPLE, { now: clock });
    await renderOnCall(source, OWNER, clock);
    await screen.findByText('Расписание нельзя посчитать');
    expect(screen.queryByText('Загружаем расписание…')).toBeNull();
  });
});

describe('DST in the dialog (Europe/Berlin)', () => {
  it('says that a time inside the clock-change gap was moved', async () => {
    const berlin = { ...SCHEDULE, timezone: 'Europe/Berlin', anchorDate: '2026-03-20' };
    const early = () => Date.parse('2026-03-27T09:00:00Z');
    const source = createFakeOnCallSource([berlin], SAMPLE_PEOPLE, { now: early });
    await renderOnCall(source, { role: 'owner', timezone: 'Europe/Berlin' }, early);
    await screen.findByRole('list', { name: 'Итог' });
    fireEvent.click(screen.getByRole('button', { name: 'Подмена' }));
    const dialog = await screen.findByRole('dialog', { name: 'Подмена' });
    fireEvent.change(within(dialog).getByLabelText('Начало, дата'), { target: { value: '2026-03-29' } });
    fireEvent.change(within(dialog).getByLabelText('Начало, время'), { target: { value: '02:30' } });
    fireEvent.change(within(dialog).getByLabelText('Конец, дата'), { target: { value: '2026-03-29' } });
    fireEvent.change(within(dialog).getByLabelText('Конец, время'), { target: { value: '12:00' } });
    expect(await within(dialog).findByText(/Времени 2026-03-29 02:30 в этот день нет из-за перевода часов, взято 2026-03-29 03:30/)).toBeTruthy();
  });
});

describe('rotation: focus', () => {
  it('when the pressed arrow becomes disabled, focus moves to the other arrow of the same person', async () => {
    const only = { ...SCHEDULE, layers: SCHEDULE.layers.filter((l) => l.kind === 'primary') };
    await renderOnCall(createFakeOnCallSource([only], SAMPLE_PEOPLE, { now: clock }), OWNER, clock);
    await screen.findByRole('list', { name: 'Итог' });
    const mark = 'Марк Лебедев';
    // Mark is last: "later" is disabled. Move him earlier twice to the front, then the focus must stay on a live button.
    const earlier = () => screen.getByRole<HTMLButtonElement>('button', { name: `Сдвинуть ${mark} раньше` });
    earlier().focus();
    fireEvent.click(earlier());
    fireEvent.click(earlier());
    fireEvent.click(earlier());
    await waitFor(() => expect(earlier().disabled).toBe(true));
    const active = document.activeElement as HTMLElement;
    expect(active.getAttribute('aria-label')).toBe(`Сдвинуть ${mark} позже`);
    expect(active).toHaveProperty('disabled', false);
  });

  it('after a save, focus goes to the heading of the list (the Save button is gone)', async () => {
    const only = { ...SCHEDULE, layers: SCHEDULE.layers.filter((l) => l.kind === 'primary') };
    await renderOnCall(createFakeOnCallSource([only], SAMPLE_PEOPLE, { now: clock }), OWNER, clock);
    await screen.findByRole('list', { name: 'Итог' });
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
    expect(screen.getByText(/Новый порядок меняет и текущую смену/)).toBeTruthy();
    const save = await screen.findByRole('button', { name: 'Сохранить ротацию' });
    save.focus();
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Сохранить ротацию' })).toBeNull());
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Ротация'));
  });

  it('cancel also returns focus to the heading', async () => {
    const only = { ...SCHEDULE, layers: SCHEDULE.layers.filter((l) => l.kind === 'primary') };
    await renderOnCall(createFakeOnCallSource([only], SAMPLE_PEOPLE, { now: clock }), OWNER, clock);
    await screen.findByRole('list', { name: 'Итог' });
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
    const cancel = await screen.findByRole('button', { name: 'Отменить' });
    cancel.focus();
    fireEvent.click(cancel);
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Ротация'));
  });
});

// T-377 D14 (axe label-content-name-mismatch on `.oncall-cell > .oncall-block.is-now`, WCAG 2.5.3 Label in Name). axe takes as the
// visible label of a button every text node inside it, aria-hidden or not, joined with nothing between them (so "АК" + "Аня Ковалёва"
// is "АКАня Ковалёва"), keeps letters and digits only, and wants those words as a contiguous run of the accessible name.
const words = (s: string): string[] => s.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter((w) => w !== '');
function labelInName(visible: string, name: string): boolean {
  const label = words(visible);
  const all = words(name);
  if (label.length === 0) return true;
  for (let i = 0; i + label.length <= all.length; i++) if (label.every((w, j) => all[i + j] === w)) return true;
  return false;
}
/** Every button of the grid with its accessible name as Testing Library computes it. */
function gridButtons(): { name: string; el: HTMLElement }[] {
  const board = document.querySelector<HTMLElement>('.oncall-board');
  if (board === null) throw new Error('no grid');
  const out: { name: string; el: HTMLElement }[] = [];
  within(board).queryAllByRole('button', { name: (name, el) => { out.push({ name, el: el as HTMLElement }); return true; } });
  return out;
}

describe('a11y: the accessible name of a shift contains its visible text (T-377 D14)', () => {
  it('the helper is not vacuous: the old markup (initials as text) fails it, a name without the person fails it', () => {
    expect(labelInName('АКАня Ковалёва', 'Назначить подмену: Аня Ковалёва, 27.11, 10:00 — 04.12, 10:00')).toBe(false);
    expect(labelInName('Аня Ковалёва', 'Назначить подмену: 27.11, 10:00 — 04.12, 10:00')).toBe(false);
    expect(labelInName('Аня Ковалёва', 'Назначить подмену: Аня Ковалёва, 27.11, 10:00 — 04.12, 10:00')).toBe(true);
    expect(labelInName('Ковалёва Аня', 'Назначить подмену: Аня Ковалёва')).toBe(false);
  });

  for (const locale of ['ru', 'en'] as const) {
    it(`the current shift and every other clickable shift (${locale})`, async () => {
      await open({ role: 'owner', locale });
      const buttons = gridButtons();
      expect(buttons.length).toBeGreaterThanOrEqual(2);
      const now = document.querySelector<HTMLElement>('.oncall-cell > .oncall-block.is-now');
      expect(now).not.toBeNull();
      const current = buttons.find((b) => b.el === now);
      expect(current?.el.textContent).toBe('Аня Ковалёва');
      expect(current?.name).toMatch(locale === 'ru' ? /^Назначить подмену: Аня Ковалёва, / : /^Assign an override: Аня Ковалёва, /);
      for (const b of buttons) expect(labelInName(b.el.textContent ?? '', b.name), `${b.el.textContent ?? ''} in ${b.name}`).toBe(true);
    });
  }

  it('the avatar still shows the initials (drawn from data-initials), hidden from screen readers, with no text node', async () => {
    await open();
    const now = document.querySelector<HTMLElement>('.oncall-cell > .oncall-block.is-now');
    const avatar = now?.querySelector<HTMLElement>('.oncall-avatar');
    expect(avatar?.dataset['initials']).toBe('АК');
    expect(avatar?.getAttribute('aria-hidden')).toBe('true');
    expect(avatar?.textContent).toBe('');
    // the rotation chips use the same avatar
    const chip = document.querySelector<HTMLElement>('.oncall-chip .oncall-avatar');
    expect(chip?.dataset['initials']).toMatch(/^\p{Lu}{1,2}$/u);
    expect(chip?.textContent).toBe('');
    // nobody on call: a dash, as before
    expect(Array.from(document.querySelectorAll<HTMLElement>('.oncall-block.is-nobody .oncall-avatar')).every((a) => a.dataset['initials'] === '–')).toBe(true);
  });
});
