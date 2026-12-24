// T-351: R1 against the API of T-060. Reordering members (PATCH /schedules/{id}/layers/{kind}, with the version of the order since
// T-367) with the API's refusals, the vacations of GET /schedules/{id}/vacations, a person repeated in a rotation, and the real HTTP
// source behind the real page. The list and the deletion of overrides (T-367) are in overrides.test.tsx.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeOnCallSource, SAMPLE_PEOPLE, SAMPLE_SCHEDULES, type FakeOptions } from './fake';
import { renderOnCall, renderOnCallHttp, type Member } from './harness.test-utils';
import { reorderFailureKey } from './OnCallPage';
import { chipKeys } from './Rotation';
import { MAX_VACATIONS, parseReorderAnswer, parseVacations, type ScheduleRow, type VacationItem } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
});

// Thursday 2026-12-03 12:00 Moscow; the grid shows Mon 30 Nov .. Sun 13 Dec.
const NOW = Date.parse('2026-12-03T09:00:00Z');
const clock = () => NOW;
const DAY = 86_400_000;
const OWNER: Member = { role: 'owner' };
const SCHEDULE = SAMPLE_SCHEDULES[0];
if (SCHEDULE === undefined) throw new Error('fixture');
const PRIMARY_ONLY: ScheduleRow = { ...SCHEDULE, layers: SCHEDULE.layers.filter((l) => l.kind === 'primary') };

async function openFake(schedules: readonly ScheduleRow[], options: FakeOptions = {}, member: Member = OWNER) {
  const source = createFakeOnCallSource(schedules, SAMPLE_PEOPLE, { now: clock, ...options });
  await renderOnCall(source, member, clock);
  await screen.findByRole('list', { name: member.locale === 'en' ? 'Result' : 'Итог' });
  return source;
}
/** As the HTTP source: the window itself carries no vacations, only `vacations()` knows them. */
async function openFakeWithoutWindowVacations(schedules: readonly ScheduleRow[], options: FakeOptions) {
  const inner = createFakeOnCallSource(schedules, SAMPLE_PEOPLE, { now: clock, ...options });
  const source = { ...inner, window: async (...a: Parameters<typeof inner.window>) => ({ ...(await inner.window(...a)), vacations: [] }) };
  await renderOnCall(source, OWNER, clock);
  await screen.findByRole('list', { name: 'Итог' });
  return inner;
}
const restrictionsCard = () => screen.getByRole('region', { name: 'Ограничения' });
const chipNames = (n = 0) => [...([...document.querySelectorAll('.oncall-rotation')][n]?.querySelectorAll('.oncall-chip-name') ?? [])].map((e) => e.textContent);

describe('parsing the answers of T-060', () => {
  const row = { user_id: 'u-1', starts_at: '2026-12-01T00:00:00Z', ends_at: '2026-12-02T00:00:00Z', reason: 'left_company' };

  it('vacations: read, sorted by start then person; a reason of a newer server reads as other', () => {
    const later = { ...row, user_id: 'u-0', starts_at: '2026-12-01T06:00:00Z' };
    const same = { ...row, user_id: 'u-0', reason: 'sick_leave' };
    expect(parseVacations([later, row, same])).toEqual([
      { userId: 'u-0', startsAt: Date.parse('2026-12-01T00:00:00Z'), endsAt: Date.parse('2026-12-02T00:00:00Z'), reason: 'other' },
      { userId: 'u-1', startsAt: Date.parse('2026-12-01T00:00:00Z'), endsAt: Date.parse('2026-12-02T00:00:00Z'), reason: 'left_company' },
      { userId: 'u-0', startsAt: Date.parse('2026-12-01T06:00:00Z'), endsAt: Date.parse('2026-12-02T00:00:00Z'), reason: 'left_company' },
    ]);
    expect(parseVacations([])).toEqual([]);
  });

  it('vacations: one unreadable row makes the whole answer unreadable (never a shortened list shown as complete)', () => {
    const broken: unknown[] = [
      null,
      'x',
      [],
      { ...row, user_id: '' },
      { ...row, user_id: 7 },
      { ...row, user_id: 'u'.repeat(65) },
      { ...row, starts_at: 'yesterday' },
      { ...row, starts_at: undefined },
      { ...row, ends_at: row.starts_at },
      { ...row, ends_at: '2026-11-30T00:00:00Z' },
      { ...row, starts_at: `2026-12-01T00:00:00${'0'.repeat(40)}Z` },
      { ...row, reason: null },
      { ...row, reason: undefined },
    ];
    for (const b of broken) expect(() => parseVacations([row, b]), JSON.stringify(b)).toThrow(TypeError);
    expect(() => parseVacations({ items: [row] })).toThrow(TypeError);
    expect(() => parseVacations(null)).toThrow(TypeError);
  });

  it('vacations: more rows than the contract allows are not read; exactly the limit is', () => {
    expect(parseVacations(Array.from({ length: MAX_VACATIONS }, () => row))).toHaveLength(MAX_VACATIONS);
    expect(() => parseVacations(Array.from({ length: MAX_VACATIONS + 1 }, () => row))).toThrow(TypeError);
  });

  it('the PATCH answer is the stored schedule; an unreadable one throws', () => {
    const stored = {
      id: 's-1', name: 'B', team: null, timezone: 'Europe/Moscow', anchor_date: '2026-11-27', handoff_dow: 5, handoff_time: '10:00',
      layers: [{ id: 'l-1', kind: 'primary', rotation_days: 7, members: ['b', 'a', 'b'], offset_days: 0, restrictions: null }],
    };
    expect(parseReorderAnswer(stored).layers[0]?.members).toEqual(['b', 'a', 'b']);
    expect(() => parseReorderAnswer({ id: 's-1' })).toThrow(TypeError);
    expect(() => parseReorderAnswer(undefined)).toThrow(TypeError);
  });
});

describe('the refusals of a reorder', () => {
  const api = (code: ConstructorParameters<typeof ApiError>[0]['code'], status: number, field?: string) => new ApiError({ code, status, message: 'x', field });

  it('each refusal of the API has its own text; those that may come from changed data read the data again', () => {
    expect(reorderFailureKey(api('invalid_state', 409, 'body.members'))).toEqual({ key: 'orderRefusedSamePerson', refresh: true });
    expect(reorderFailureKey(api('validation_failed', 400, 'body.members[2]'))).toEqual({ key: 'orderUnknownMember', refresh: true });
    expect(reorderFailureKey(api('validation_failed', 400, 'body'))).toEqual({ key: 'orderValidation', refresh: false });
    // only an indexed member is a person: the list itself (too long, empty) or a validator path is not
    for (const field of ['body.members', 'body.members.2', 'body.membersX']) expect(reorderFailureKey(api('validation_failed', 400, field))).toEqual({ key: 'orderValidation', refresh: false });
    expect(reorderFailureKey(api('validation_failed', 400))).toEqual({ key: 'orderValidation', refresh: false });
    expect(reorderFailureKey(api('not_found', 404))).toEqual({ key: 'orderGone', refresh: true });
    expect(reorderFailureKey(api('not_found', 404, 'params.kind'))).toEqual({ key: 'orderGone', refresh: true });
    expect(reorderFailureKey(api('conflict', 409))).toEqual({ key: 'orderConflict', refresh: true });
    // T-367: the stale version of the order
    expect(reorderFailureKey(api('conflict', 409, 'body.expected_members'))).toEqual({ key: 'orderConflict', refresh: true });
    for (const code of ['forbidden', 'insufficient_scope', 'env_scope_denied'] as const) expect(reorderFailureKey(api(code, 403))).toEqual({ key: 'failForbidden', refresh: false });
    expect(reorderFailureKey(api('rate_limited', 429))).toEqual({ key: 'failGeneric', refresh: false });
    expect(reorderFailureKey(api('unknown_code', 418))).toEqual({ key: 'failGeneric', refresh: false });
  });

  it('an unknown outcome (5xx, timeout, an unreadable 2xx) may have been applied: "maybe saved" and a refresh', () => {
    expect(reorderFailureKey(api('internal', 503))).toEqual({ key: 'failMaybe', refresh: true });
    expect(reorderFailureKey(new ApiError({ code: 'invalid_response', status: 200, message: 'x', mayHaveBeenApplied: true }))).toEqual({ key: 'failMaybe', refresh: true });
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    expect(reorderFailureKey(timeout)).toEqual({ key: 'failMaybe', refresh: true });
    expect(reorderFailureKey(new Error('boom'))).toEqual({ key: 'failGeneric', refresh: false });
    expect(reorderFailureKey(undefined)).toEqual({ key: 'failGeneric', refresh: false });
  });
});

describe('vacations on the screen (fake source)', () => {
  it('lists the vacations of the shown days under the vacation line, with the person, the reason and the period', async () => {
    const mark: VacationItem = { userId: 'u-mark', startsAt: Date.parse('2026-12-07T07:00:00Z'), endsAt: Date.parse('2026-12-09T07:00:00Z'), reason: 'other' };
    const outside: VacationItem = { userId: 'u-igor', startsAt: Date.parse('2027-01-10T00:00:00Z'), endsAt: Date.parse('2027-01-12T00:00:00Z'), reason: 'other' };
    await openFake([SCHEDULE], { vacations: [mark, outside] });
    const list = await within(restrictionsCard()).findByRole('list', { name: 'Отпуска в эти 14 дней' });
    const items = within(list).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatch(/^Марк Лебедев — отсутствует, 7 дек.*10:00 — 9 дек.*10:00$/);
  });

  it('a member who left: "Former member" in the list and in the rotation, whole range = "all 14 days"; skipped by the planned rows', async () => {
    const ghost = 'u-ghost';
    const sched: ScheduleRow = { ...PRIMARY_ONLY, layers: [{ kind: 'primary', rotationDays: 7, members: [ghost, 'u-you', 'u-igor', 'u-mark'], offsetDays: 0 }] };
    const away: VacationItem = { userId: ghost, startsAt: NOW - 60 * DAY, endsAt: NOW + 200 * DAY, reason: 'left_company' };
    // as the HTTP source: the window carries no vacations, the planned rows learn them from vacations() only
    await openFakeWithoutWindowVacations([sched], { vacations: [away] });
    const list = await within(restrictionsCard()).findByRole('list', { name: 'Отпуска в эти 14 дней' });
    expect(within(list).getByRole('listitem').textContent).toBe('Бывший участник — больше не в компании, все 14 дней');
    await waitFor(() => expect(screen.getByText('Сейчас дежурит Вы.')).toBeTruthy());
    expect(chipNames()).toEqual(['Бывший участник', 'Вы', 'Игорь Савин', 'Марк Лебедев']);
    // the shift of the departed member (27 Nov .. 4 Dec) goes to the next member in rotation order
    expect(screen.getByText('Сейчас дежурит Вы.')).toBeTruthy();
    const planned = within(screen.getByRole('list', { name: 'Основной' })).getAllByRole('listitem').map((b) => b.getAttribute('aria-label') ?? '');
    expect(planned.some((l) => l.startsWith('Бывший участник'))).toBe(false);
  });

  it('a vacation exactly over the shown days is "all 14 days"; one minute shorter shows its period', async () => {
    // the grid: Mon 30 Nov 00:00 .. Mon 14 Dec 00:00 Moscow (UTC+3)
    const from = Date.parse('2026-11-29T21:00:00Z');
    const to = Date.parse('2026-12-13T21:00:00Z');
    const exact: VacationItem = { userId: 'u-mark', startsAt: from, endsAt: to, reason: 'other' };
    const shorter: VacationItem = { userId: 'u-igor', startsAt: from + 60_000, endsAt: to, reason: 'other' };
    await openFake([SCHEDULE], { vacations: [exact, shorter] });
    const list = await within(restrictionsCard()).findByRole('list', { name: 'Отпуска в эти 14 дней' });
    const items = within(list).getAllByRole('listitem').map((li) => li.textContent);
    expect(items[0]).toBe('Марк Лебедев — отсутствует, все 14 дней');
    expect(items[1]).toMatch(/^Игорь Савин — отсутствует, 30 нояб.*00:01 — 14 дек.*00:00$/);
  });

  it('no vacations: says so', async () => {
    await openFake([SCHEDULE]);
    expect(await within(restrictionsCard()).findByText('В эти 14 дней отпусков нет.')).toBeTruthy();
    expect(within(restrictionsCard()).queryByRole('list')).toBeNull();
  });

  it('a failed read says so with a retry and leaves the board in place', async () => {
    let fail = true;
    const away: VacationItem = { userId: 'u-mark', startsAt: NOW, endsAt: NOW + DAY, reason: 'other' };
    await openFake([SCHEDULE], { vacations: [away], fail: (a) => (a === 'vacations' && fail ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) });
    expect(await within(restrictionsCard()).findByText('Не удалось загрузить отпуска.')).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Итог' })).toBeTruthy();
    fail = false;
    fireEvent.click(within(restrictionsCard()).getByRole('button', { name: 'Загрузить отпуска ещё раз' }));
    expect(await within(restrictionsCard()).findByRole('list', { name: 'Отпуска в эти 14 дней' })).toBeTruthy();
    expect(within(restrictionsCard()).queryByText('Не удалось загрузить отпуска.')).toBeNull();
  });

  it('English', async () => {
    const away: VacationItem = { userId: 'u-ghost', startsAt: NOW - 60 * DAY, endsAt: NOW + 200 * DAY, reason: 'left_company' };
    await openFake([SCHEDULE], { vacations: [away] }, { role: 'owner', locale: 'en' });
    const card = screen.getByRole('region', { name: 'Restrictions' });
    const list = await within(card).findByRole('list', { name: 'Vacations in these 14 days' });
    expect(within(list).getByRole('listitem').textContent).toBe('Former member — no longer in the company, all 14 days');
  });

  it('a viewer reads the list; only an editor also reads the vacations ahead (for the order check)', async () => {
    const viewer = await openFake([SCHEDULE], {}, { role: 'viewer' });
    await within(restrictionsCard()).findByText('В эти 14 дней отпусков нет.');
    // give a disabled read every chance to start: it must not
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(viewer.calls.filter((c) => c === 'vacations')).toHaveLength(1);
    cleanup();
    const owner = await openFake([SCHEDULE]);
    await within(restrictionsCard()).findByText('В эти 14 дней отпусков нет.');
    await waitFor(() => expect(owner.calls.filter((c) => c === 'vacations')).toHaveLength(2));
  });
});

describe('reordering (fake source)', () => {
  // primary [you, ghost], reserve [ghost, igor], same week: ghost is primary and reserve at once in week 1 unless ghost is away
  const ghost = 'u-ghost';
  const pair: ScheduleRow = {
    ...SCHEDULE,
    layers: [
      { kind: 'primary', rotationDays: 7, members: ['u-you', ghost], offsetDays: 0 },
      { kind: 'secondary', rotationDays: 7, members: [ghost, 'u-igor'], offsetDays: 0 },
    ],
  };
  const away: VacationItem = { userId: ghost, startsAt: NOW - 60 * DAY, endsAt: NOW + 200 * DAY, reason: 'left_company' };

  it('the Q-40 check of a new order knows the vacations ahead: an order valid only because a person left can be saved', async () => {
    const source = await openFakeWithoutWindowVacations([pair], { vacations: [away] });
    await waitFor(() => expect(source.calls.filter((c) => c === 'vacations')).toHaveLength(2));
    await screen.findAllByText('Бывший участник');
    fireEvent.click(screen.getAllByRole('button', { name: 'Сдвинуть Бывший участник раньше' })[0] as HTMLElement);
    expect(chipNames(0)).toEqual(['Бывший участник', 'Вы']);
    expect(screen.queryByText(/один человек окажется и в основном, и в резервном/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    await waitFor(() => expect(source.state().schedules[0]?.layers[0]?.members).toEqual([ghost, 'u-you']));
    await screen.findByText('Ротация сохранена.', { selector: 'p' });
  });

  /** The pair schedule as the HTTP source gives it: no window vacations; `ahead` answers the 120-day read, `complete` the window. */
  async function openPair(ahead: 'ok' | 'fail' | 'never', complete = true, options: FakeOptions = {}, now: () => number = clock) {
    const inner = createFakeOnCallSource([pair], SAMPLE_PEOPLE, { now, vacations: [away], ...options });
    let aheadFails = ahead === 'fail';
    let stalled = ahead === 'never';
    let asked = 0;
    const source = {
      ...inner,
      window: async (...a: Parameters<typeof inner.window>) => ({ ...(await inner.window(...a)), vacations: [], complete }),
      vacations: (...a: Parameters<typeof inner.vacations>) => {
        const [, from, to] = a;
        if (to - from <= 30 * DAY) return inner.vacations(...a);
        asked += 1;
        if (stalled) return new Promise<never>(() => undefined);
        return aheadFails ? Promise.reject(new ApiError({ code: 'forbidden', status: 403, message: 'x' })) : inner.vacations(...a);
      },
    };
    await renderOnCall(source, OWNER, now);
    await screen.findByRole('list', { name: 'Итог' });
    /** `aheadAsked`: the 120-day reads asked so far, also those that never answer. */
    return { inner, heal: () => { aheadFails = false; }, stall: () => { stalled = true; }, aheadAsked: () => asked };
  }
  const moveGhostEarlier = async () => {
    fireEvent.click((await screen.findAllByRole('button', { name: /^Сдвинуть (Бывший|Неизвестный) участник раньше$/ }))[0] as HTMLElement);
  };

  it('the 120-day read failed: the screen only warns, Save stays enabled and the server decides', async () => {
    const { inner } = await openPair('fail');
    const warning = await within(restrictionsCard()).findByText(/^Не удалось загрузить отпуска на 120 дн\. вперёд: /);
    // a warning, not an error: a polite status region, the quiet notice banner, never an alert
    const region = warning.closest('[role="status"]');
    expect(region).not.toBeNull();
    expect(region?.className).not.toContain('dz-sr-only');
    expect(warning.closest('.dz-banner')?.className).toBe('dz-banner');
    expect(within(restrictionsCard()).queryByRole('alert')).toBeNull();
    // the shown window was read: its list is still there
    expect(within(restrictionsCard()).getByRole('list', { name: 'Отпуска в эти 14 дней' })).toBeTruthy();
    await moveGhostEarlier();
    expect(await screen.findByText(/Похоже, с таким порядком один человек окажется/)).toBeTruthy();
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Сохранить ротацию' });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(inner.calls).toContain('reorder'));
    expect(inner.state().schedules[0]?.layers[0]?.members).toEqual([ghost, 'u-you']);
  });

  it('the 120-day read failed: Retry reads both again and the error goes', async () => {
    const { inner, heal } = await openPair('fail');
    const region = (await within(restrictionsCard()).findByText(/Не удалось загрузить отпуска на 120 дн\. вперёд/)).closest('[role="status"]');
    const before = inner.calls.filter((c) => c === 'vacations').length;
    heal();
    fireEvent.click(within(restrictionsCard()).getByRole('button', { name: 'Загрузить отпуска ещё раз' }));
    await waitFor(() => expect(within(restrictionsCard()).queryByText(/Не удалось загрузить отпуска на 120 дн\. вперёд/)).toBeNull());
    // the live region stays (empty and visually hidden) for the next time
    expect(region?.isConnected).toBe(true);
    expect(region?.textContent).toBe('');
    expect(region?.className).toBe('dz-sr-only');
    // the window read was asked again too; the ahead one went through the wrapper (not counted by the fake while it failed)
    expect(inner.calls.filter((c) => c === 'vacations').length).toBeGreaterThanOrEqual(before + 2);
  });

  // CHANGED (T-460): the read of the previous hour covers the check of the next one, so a blocking order stays blocking (it used to turn
  // into a warning with Save enabled on every change of the hour, and the alert came back with the new read); only an older stand-in warns
  it('the hour changes while the new 120-day read loads: the read of the previous hour stands in and still blocks; an older one only warns', async () => {
    // the member leaves only in 40 days: moving them earlier puts one person on both layers this week, a real Q-40 problem. Only the
    // read ahead knows they leave, so their name ("Former member") shows which read the screen has.
    const leavesLater: VacationItem = { ...away, startsAt: NOW + 40 * DAY };
    let time = NOW;
    const ticks = vi.spyOn(globalThis, 'setInterval');
    const { inner, stall, aheadAsked } = await openPair('ok', true, { vacations: [leavesLater] }, () => time);
    await waitFor(() => expect(inner.calls.filter((c) => c === 'vacations')).toHaveLength(2));
    await waitFor(() => expect(chipNames(0)).toEqual(['Вы', 'Бывший участник']));
    await moveGhostEarlier();
    // the read of this hour is known: Q-40 blocks, an error (alert)
    const blocking = await screen.findByText(/^С таким порядком один человек окажется/);
    expect(blocking.getAttribute('role')).toBe('alert');
    expect(blocking.className).toBe('oncall-problem');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Сохранить ротацию' }).disabled).toBe(true);
    // the warning region of the rotation is already there, empty
    const region = document.querySelector('.oncall-rotation [role="status"]:not(p)');
    expect(region?.textContent).toBe('');
    expect(region?.className).toBe('dz-sr-only');
    // the next hour: the screen clock ticks (once a minute), the read ahead of the new hour never answers
    stall();
    const tickTo = (at: number): void => {
      time = at;
      const tick = ticks.mock.calls.filter((c) => c[1] === 60_000).map((c) => c[0]).at(-1);
      if (typeof tick !== 'function') throw new Error('the screen clock is not running');
      act(() => { tick(); });
    };
    const asked = aheadAsked();
    tickTo(NOW + 60 * 60_000 + 60_000);
    // the read of the new hour was asked (it hangs); the read of the previous hour covers the whole check: the same alert, still blocking
    await waitFor(() => expect(aheadAsked()).toBe(asked + 1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.getByText(/^С таким порядком один человек окажется/)).toBe(blocking);
    expect(blocking.getAttribute('role')).toBe('alert');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Сохранить ротацию' }).disabled).toBe(true);
    expect(screen.queryByText(/^Похоже, с таким порядком/)).toBeNull();
    expect(region?.textContent).toBe('');
    // an hour later still nothing new arrived: the stand-in no longer covers the check from the clock on, which only warns
    tickTo(NOW + 2 * 60 * 60_000 + 60_000);
    const warning = await screen.findByText(/^Похоже, с таким порядком один человек окажется/);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Сохранить ротацию' }).disabled).toBe(false);
    // a warning, not an error: the quiet notice in the same live region, no alert left
    expect(warning.closest('[role="status"]')).toBe(region);
    expect(region?.className).toBe('');
    expect(warning.closest('.dz-banner')?.className).toBe('dz-banner');
    expect(screen.queryByText(/^С таким порядком один человек окажется/)).toBeNull();
    expect(document.querySelector('.oncall-rotation [role="alert"]')).toBeNull();
    // the read of two hours ago still stands in (the departed member keeps their name): only its weight in the check changed
    expect(chipNames(0)).toEqual(['Бывший участник', 'Вы']);
    expect(inner.calls.filter((c) => c === 'vacations')).toHaveLength(2);
    // the stand-in is not taken for a failure
    expect(within(restrictionsCard()).queryByText(/Не удалось загрузить отпуска на/)).toBeNull();
  });

  it('the 120-day read has not arrived yet: a warning, not a block', async () => {
    const { inner } = await openPair('never');
    await moveGhostEarlier();
    expect(await screen.findByText(/Похоже, с таким порядком/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    await waitFor(() => expect(inner.calls).toContain('reorder'));
  });

  it('a window whose overrides are not complete (HTTP) never blocks on Q-40, even with every vacation read', async () => {
    // the sample schedule: Anna later in the primary layer meets the reserve, a real Q-40 problem by what the screen knows
    const inner = createFakeOnCallSource([SCHEDULE], SAMPLE_PEOPLE, { now: clock });
    const source = { ...inner, window: async (...a: Parameters<typeof inner.window>) => ({ ...(await inner.window(...a)), complete: false }) };
    await renderOnCall(source, OWNER, clock);
    await screen.findByRole('list', { name: 'Итог' });
    await waitFor(() => expect(inner.calls.filter((c) => c === 'vacations')).toHaveLength(2));
    fireEvent.click(screen.getAllByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' })[0] as HTMLElement);
    expect(await screen.findByText(/Похоже, с таким порядком/)).toBeTruthy();
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Сохранить ротацию' });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(inner.calls).toContain('reorder'));
  });

  it('a refused save keeps the draft, shows the reason and reads the data again', async () => {
    const source = await openFake([PRIMARY_ONLY], { fail: (a) => (a === 'reorder' ? new ApiError({ code: 'invalid_state', status: 409, message: 'x', field: 'body.members' }) : null) });
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
    const lists = source.calls.filter((c) => c === 'list').length;
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    expect(await screen.findByText(/Сервер не принял порядок: один человек оказался бы/)).toBeTruthy();
    await waitFor(() => expect(source.calls.filter((c) => c === 'list').length).toBeGreaterThan(lists));
    expect(chipNames()).toEqual(['Вы', 'Аня Ковалёва', 'Игорь Савин', 'Марк Лебедев']);
    expect(screen.getByRole('button', { name: 'Сохранить ротацию' })).toBeTruthy();
  });

  it('a forbidden save says so and does not read the data again', async () => {
    const source = await openFake([PRIMARY_ONLY], { fail: (a) => (a === 'reorder' ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) });
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
    const lists = source.calls.filter((c) => c === 'list').length;
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    expect(await screen.findByText('Недостаточно прав для этого действия.')).toBeTruthy();
    expect(source.calls.filter((c) => c === 'list').length).toBe(lists);
  });

  it('the order changed by somebody else under a draft: the version check refuses the save, the draft is dropped and the screen says so', async () => {
    const source = await openFake([PRIMARY_ONLY]);
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
    // another editor saves meanwhile, on the order they read (the same one this screen read)
    await source.reorderMembers(PRIMARY_ONLY.id, 'primary', ['u-mark', 'u-igor', 'u-you', 'u-anna'], ['u-anna', 'u-you', 'u-igor', 'u-mark']);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    expect(await screen.findByText(/Расписание изменилось на сервере/)).toBeTruthy();
    expect(await screen.findByText(/изменился, пока вы его редактировали/)).toBeTruthy();
    await waitFor(() => expect(chipNames()).toEqual(['Марк Лебедев', 'Игорь Савин', 'Вы', 'Аня Ковалёва']));
    expect(screen.queryByRole('button', { name: 'Сохранить ротацию' })).toBeNull();
    // the other order stays: ours was never written over it
    expect(source.state().schedules[0]?.layers[0]?.members).toEqual(['u-mark', 'u-igor', 'u-you', 'u-anna']);
    // a new move clears the notice; saved now, on the order just read, it goes through
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Марк Лебедев позже' }));
    expect(screen.queryByText(/изменился, пока вы его редактировали/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    await waitFor(() => expect(source.state().schedules[0]?.layers[0]?.members).toEqual(['u-igor', 'u-mark', 'u-you', 'u-anna']));
  });

  it('the fake checks the version as the API does: a stale expected order is 409 conflict at body.expected_members, nothing written', async () => {
    const source = createFakeOnCallSource([PRIMARY_ONLY], SAMPLE_PEOPLE, { now: clock });
    const read = ['u-anna', 'u-you', 'u-igor', 'u-mark'];
    const error = await source.reorderMembers(PRIMARY_ONLY.id, 'primary', ['u-you', 'u-anna'], ['u-anna', 'u-you', 'u-igor']).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'conflict', status: 409, field: 'body.expected_members' });
    // same people, other order: stale too
    await expect(source.reorderMembers(PRIMARY_ONLY.id, 'primary', ['u-you'], ['u-you', 'u-anna', 'u-igor', 'u-mark'])).rejects.toMatchObject({ code: 'conflict' });
    expect(source.state().schedules[0]?.layers[0]?.members).toEqual(read);
    await source.reorderMembers(PRIMARY_ONLY.id, 'primary', ['u-you', 'u-anna'], read);
    expect(source.state().schedules[0]?.layers[0]?.members).toEqual(['u-you', 'u-anna']);
    // the order just written is the version now; the one read before is stale
    await expect(source.reorderMembers(PRIMARY_ONLY.id, 'primary', ['u-anna'], read)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('our own save is not reported as a change by somebody else', async () => {
    await openFake([PRIMARY_ONLY]);
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    await screen.findByText('Ротация сохранена.', { selector: 'p' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Сохранить ротацию' })).toBeNull());
    expect(screen.queryByText(/изменился, пока вы его редактировали/)).toBeNull();
    expect(chipNames()).toEqual(['Вы', 'Аня Ковалёва', 'Игорь Савин', 'Марк Лебедев']);
  });

  it('a person twice in a rotation (the API allows it): stable keys, moves by position, keyboard focus stays on the moved chip', async () => {
    expect(chipKeys(['a', 'b', 'a'])).toEqual(['a#0', 'b#0', 'a#1']);
    expect(new Set(chipKeys(['a', 'a', 'a'])).size).toBe(3);
    const errors = vi.spyOn(console, 'error');
    const twice: ScheduleRow = { ...PRIMARY_ONLY, layers: [{ kind: 'primary', rotationDays: 7, members: ['u-anna', 'u-you', 'u-anna', 'u-igor'], offsetDays: 0 }] };
    const source = await openFake([twice]);
    expect(chipNames()).toEqual(['Аня Ковалёва', 'Вы', 'Аня Ковалёва', 'Игорь Савин']);
    const later = screen.getAllByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' });
    (later[1] as HTMLElement).focus();
    fireEvent.click(later[1] as HTMLElement); // the second Anna, to the end
    expect(chipNames()).toEqual(['Аня Ковалёва', 'Вы', 'Игорь Савин', 'Аня Ковалёва']);
    // she reached the end: focus moved to "earlier" of the LAST chip, not of the first Anna
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Сдвинуть Аня Ковалёва раньше'));
    const chips = [...document.querySelectorAll('.oncall-rotation .oncall-chip')];
    expect(chips[3]?.contains(document.activeElement)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    await waitFor(() => expect(source.state().schedules[0]?.layers[0]?.members).toEqual(['u-anna', 'u-you', 'u-igor', 'u-anna']));
    expect(errors.mock.calls.some((c) => String(c[0]).includes('same key'))).toBe(false);
  });
});

// ---- the real page on the real HTTP source -------------------------------------------------------------------------------------------

const ID = {
  schedule: '0a000000-0000-4000-8000-000000000001',
  layer: '0a000000-0000-4000-8000-000000000002',
  anna: '0a000000-0000-4000-8000-0000000000a1',
  you: '0a000000-0000-4000-8000-0000000000a2',
  igor: '0a000000-0000-4000-8000-0000000000a3',
  gone: '0a000000-0000-4000-8000-0000000000a4',
};
const stored = (members: readonly string[]) => ({
  id: ID.schedule, name: 'Backend · основное', team: 'Backend', timezone: 'Europe/Moscow', anchor_date: '2026-11-27', handoff_dow: 5, handoff_time: '10:00',
  layers: [{ id: ID.layer, kind: 'primary', rotation_days: 7, members: [...members], offset_days: 0, restrictions: null }],
});
const member = (user_id: string, name: string) => ({ user_id, email: `${name.split(' ')[0] ?? 'x'}@example.com`, name, role: 'engineer', env_scope: null, teams: [] });

interface Seen { method: string; path: string; query: URLSearchParams; body: unknown }

/**
 * A tiny server of T-060: schedules, members, timeline, vacations (a departed member, echoing the asked range), no overrides, and the
 * PATCH. The PATCH checks the version of the order as the API does (T-367): `expected_members` that differ from the stored order are
 * 409 `conflict` before anything else; absent, the last save wins.
 */
function server(patch: (body: unknown) => { status: number; body: unknown }, vacations?: (q: URLSearchParams) => { status: number; body: unknown }) {
  const seen: Seen[] = [];
  let members = [ID.anna, ID.you, ID.igor, ID.gone];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchFn: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://dozor.test');
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    seen.push({ method, path: url.pathname, query: url.searchParams, body });
    const p = url.pathname;
    if (p === '/api/v1/schedules' && method === 'GET') return Promise.resolve(json(200, [stored(members)]));
    if (/^\/api\/v1\/orgs\/[^/]+\/members$/.test(p)) return Promise.resolve(json(200, [member(ID.anna, 'Аня Ковалёва'), member(ID.you, 'Вы'), member(ID.igor, 'Игорь Савин')]));
    if (p === `/api/v1/schedules/${ID.schedule}/timeline`) {
      const seg = { user_id: ID.igor, starts_at: url.searchParams.get('from'), ends_at: url.searchParams.get('to'), source: 'layer' };
      return Promise.resolve(json(200, { layers: [{ layer_id: ID.layer, kind: 'primary', segments: [seg] }], warnings: [] }));
    }
    if (p === `/api/v1/schedules/${ID.schedule}/vacations`) {
      const answer = vacations?.(url.searchParams) ?? { status: 200, body: [{ user_id: ID.gone, starts_at: url.searchParams.get('from'), ends_at: url.searchParams.get('to'), reason: 'left_company' }] };
      return Promise.resolve(json(answer.status, answer.body));
    }
    if (p === `/api/v1/schedules/${ID.schedule}/overrides` && method === 'GET') return Promise.resolve(json(200, []));
    if (p === `/api/v1/schedules/${ID.schedule}/layers/primary` && method === 'PATCH') {
      const expected = typeof body === 'object' && body !== null && 'expected_members' in body && Array.isArray(body.expected_members) ? body.expected_members.map(String) : null;
      if (expected !== null && (expected.length !== members.length || expected.some((m, i) => m !== members[i]))) {
        return Promise.resolve(json(409, { error: { code: 'conflict', message: 'changed meanwhile', field: 'body.expected_members' } }));
      }
      const answer = patch(body);
      if (answer.status === 200 && typeof body === 'object' && body !== null && 'members' in body && Array.isArray(body.members)) members = body.members.map(String);
      return Promise.resolve(json(answer.status, answer.body));
    }
    return Promise.resolve(json(404, { error: { code: 'not_found', message: `no route ${method} ${p}` } }));
  };
  /** Another editor saves an order meanwhile. */
  const setMembers = (next: readonly string[]): void => { members = [...next]; };
  return { fetchFn, seen, setMembers };
}

async function openHttp(patch: Parameters<typeof server>[0] = (b) => ({ status: 200, body: stored((b as { members: string[] }).members) }), vacations?: Parameters<typeof server>[1]) {
  const s = server(patch, vacations);
  await renderOnCallHttp(s.fetchFn, OWNER);
  await screen.findByRole('list', { name: 'Итог' });
  return s;
}

describe('HTTP: the real source', () => {
  it('reads the vacations of the shown window and of the next 120 days (and the hour the clock is in); a departed member is named as such', async () => {
    const { seen } = await openHttp();
    const list = await within(restrictionsCard()).findByRole('list', { name: 'Отпуска в эти 14 дней' });
    expect(within(list).getByRole('listitem').textContent).toBe('Бывший участник — больше не в компании, все 14 дней');
    expect(chipNames()).toEqual(['Аня Ковалёва', 'Вы', 'Игорь Савин', 'Бывший участник']);
    const timeline = seen.find((c) => c.path.endsWith('/timeline'));
    const vacs = seen.filter((c) => c.path.endsWith('/vacations'));
    expect(vacs).toHaveLength(2);
    // one read covers exactly the timeline window, the other starts at a full hour and spans 120 days and two hours (T-460: the read of
    // an hour still covers the check of the next one)
    expect(vacs.some((v) => v.query.get('from') === timeline?.query.get('from') && v.query.get('to') === timeline?.query.get('to'))).toBe(true);
    const ahead = vacs.find((v) => v.query.get('from') !== timeline?.query.get('from'));
    const from = Date.parse(ahead?.query.get('from') ?? '');
    expect(from % 3_600_000).toBe(0);
    expect(Date.parse(ahead?.query.get('to') ?? '') - from).toBe(120 * DAY + 2 * 3_600_000);
    expect(screen.getByText('Сейчас дежурит Игорь Савин.')).toBeTruthy();
  });

  it('saves a new order with PATCH /schedules/{id}/layers/primary {members, expected_members} and shows the stored order at once', async () => {
    const { seen } = await openHttp();
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    await screen.findByText('Ротация сохранена.', { selector: 'p' });
    const patches = seen.filter((c) => c.method === 'PATCH').map((c) => ({ path: c.path, body: c.body }));
    // expected_members: the order as read, same people, same order, same length (the version of T-367)
    expect(patches).toEqual([{ path: `/api/v1/schedules/${ID.schedule}/layers/primary`, body: { members: [ID.you, ID.anna, ID.igor, ID.gone], expected_members: [ID.anna, ID.you, ID.igor, ID.gone] } }]);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Сохранить ротацию' })).toBeNull());
    expect(chipNames()).toEqual(['Вы', 'Аня Ковалёва', 'Игорь Савин', 'Бывший участник']);
  });

  it('a second save sends the order stored by the first as its version', async () => {
    const { seen } = await openHttp();
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Сохранить ротацию' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Игорь Савин раньше' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    await waitFor(() => expect(seen.filter((c) => c.method === 'PATCH')).toHaveLength(2));
    expect(seen.filter((c) => c.method === 'PATCH')[1]?.body).toEqual({ members: [ID.you, ID.igor, ID.anna, ID.gone], expected_members: [ID.you, ID.anna, ID.igor, ID.gone] });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Сохранить ротацию' })).toBeNull());
    expect(screen.queryByText(/Расписание изменилось на сервере/)).toBeNull();
  });

  it('somebody else saved meanwhile: the server refuses the stale version (409 conflict), the screen says so, refreshes and shows their order', async () => {
    // without expected_members the server would take this save (last one wins) and write over the other order: this test then fails
    const s = await openHttp();
    fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
    s.setMembers([ID.igor, ID.anna, ID.you, ID.gone]);
    const lists = s.seen.filter((c) => c.path === '/api/v1/schedules').length;
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    const banner = await screen.findByText(/Расписание изменилось на сервере/);
    expect(banner.closest('[role="alert"]')).not.toBeNull();
    await waitFor(() => expect(s.seen.filter((c) => c.path === '/api/v1/schedules').length).toBeGreaterThan(lists));
    await waitFor(() => expect(chipNames()).toEqual(['Игорь Савин', 'Аня Ковалёва', 'Вы', 'Бывший участник']));
    expect(await screen.findByText(/изменился, пока вы его редактировали/)).toBeTruthy();
    expect(screen.queryByText('Ротация сохранена.', { selector: 'p' })).toBeNull();
    expect(s.seen.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  const refusals: { name: string; status: number; body: unknown; text: RegExp; refresh: boolean; applied?: boolean }[] = [
    { name: 'Q-40 (409 invalid_state)', status: 409, body: { error: { code: 'invalid_state', message: 'm', field: 'body.members' } }, text: /один человек оказался бы и в основном, и в резервном/, refresh: true },
    { name: 'a person not in the company (400 at body.members[i])', status: 400, body: { error: { code: 'validation_failed', message: 'm', field: 'body.members[1]' } }, text: /есть человек, которого нет в компании/, refresh: true },
    { name: 'another validation failure', status: 400, body: { error: { code: 'validation_failed', message: 'm', field: 'body' } }, text: /Сервер не принял порядок\. Обновите страницу/, refresh: false },
    { name: 'the layer is gone (404)', status: 404, body: { error: { code: 'not_found', message: 'm', field: 'params.kind' } }, text: /Этого расписания или слоя больше нет/, refresh: true },
    { name: 'a version conflict (409 conflict)', status: 409, body: { error: { code: 'conflict', message: 'm' } }, text: /Расписание изменилось на сервере/, refresh: true },
    { name: 'no rights (403)', status: 403, body: { error: { code: 'forbidden', message: 'm' } }, text: /Недостаточно прав/, refresh: false },
    { name: 'a server error (503): the outcome is unknown', status: 503, body: { error: { code: 'unavailable', message: 'm' } }, text: /возможно, изменение уже сохранено/, refresh: true },
    // the server stored it: the refresh shows the stored order, which is the draft, so nothing is left to save and nothing is 'replaced'
    { name: 'an unreadable 200', status: 200, body: { nope: true }, text: /возможно, изменение уже сохранено/, refresh: true, applied: true },
  ];
  for (const r of refusals) {
    it(`a refused PATCH: ${r.name}`, async () => {
      const { seen } = await openHttp(() => ({ status: r.status, body: r.body }));
      fireEvent.click(screen.getByRole('button', { name: 'Сдвинуть Аня Ковалёва позже' }));
      const before = seen.filter((c) => c.path === '/api/v1/schedules').length;
      fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
      const banner = await screen.findByText(r.text);
      expect(banner.closest('[role="alert"]')).not.toBeNull();
      if (r.refresh) await waitFor(() => expect(seen.filter((c) => c.path === '/api/v1/schedules').length).toBeGreaterThan(before));
      else expect(seen.filter((c) => c.path === '/api/v1/schedules').length).toBe(before);
      // exactly one PATCH: a refused or unknown save is never repeated by itself
      expect(seen.filter((c) => c.method === 'PATCH')).toHaveLength(1);
      if (r.applied === true) {
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Сохранить ротацию' })).toBeNull());
        expect(chipNames()).toEqual(['Вы', 'Аня Ковалёва', 'Игорь Савин', 'Бывший участник']);
        expect(screen.queryByText(/изменился, пока вы его редактировали/)).toBeNull();
      } else {
        expect(screen.getByRole('button', { name: 'Сохранить ротацию' })).toBeTruthy();
      }
    });
  }

  it('an unreadable vacations answer is an error with a retry, not an empty list', async () => {
    await openHttp(undefined, () => ({ status: 200, body: [{ user_id: ID.gone, starts_at: 'x', ends_at: 'y', reason: 'left_company' }] }));
    expect(await within(restrictionsCard()).findByText('Не удалось загрузить отпуска.', undefined, { timeout: 8000 })).toBeTruthy();
    expect(within(restrictionsCard()).queryByText('В эти 14 дней отпусков нет.')).toBeNull();
    expect(screen.getByRole('list', { name: 'Итог' })).toBeTruthy();
  });
});
