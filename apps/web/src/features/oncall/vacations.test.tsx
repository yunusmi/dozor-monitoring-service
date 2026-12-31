import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeOnCallSource, SAMPLE_PEOPLE, SAMPLE_SCHEDULES } from './fake';
import { renderOnCall, type Member } from './harness.test-utils';
import { fullDays } from './VacationCalendar';

const now = () => Date.parse('2026-12-03T08:00:00Z');
const open = async (member: Member = { role: 'owner' }) => {
  const source = createFakeOnCallSource(SAMPLE_SCHEDULES, SAMPLE_PEOPLE, { now });
  await renderOnCall(source, member, now);
  fireEvent.click(await screen.findByRole('button', { name: member.locale === 'en' ? 'Vacations' : 'Отпуска' }));
  await screen.findByText(member.locale === 'en' ? 'No vacations this month.' : 'В этом месяце отпусков нет.');
  return source;
};
const click = async (name: string) => {
  fireEvent.click(await within(screen.getByRole('dialog')).findByRole('button', { name }));
};

beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

describe('company vacation calendar', () => {
  it.each([['2026-03-08', 23], ['2026-11-01', 25]] as const)('uses the entire local day %s', (date, hours) => {
    const range = fullDays(date, date, 'America/New_York');
    if (!range) throw new Error('range');
    expect(range.endsAt - range.startsAt).toBe(hours * 3_600_000);
  });
  it('rejects invalid, reversed and excessively long periods', () => {
    expect(fullDays('2026-02-29', '2026-03-01', 'UTC')).toBeNull();
    expect(fullDays('2026-01-02', '2026-01-01', 'UTC')).toBeNull();
    expect(fullDays('2024-01-01', '2026-12-31', 'UTC')).toBeNull();
  });
  it('creates, changes and deletes a vacation only after confirmation', async () => {
    const source = await open({ role: 'engineer' });
    const add = vi.spyOn(source, 'addVacation');
    await click('Добавить отпуск');
    await click('Сохранить отпуск');
    expect(add).not.toHaveBeenCalled();
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('combobox'), { target: { value: 'u-anna' } });
    await click('Сохранить отпуск');
    await screen.findByText('Отпуск сохранён.');
    expect(add).toHaveBeenCalledWith({ userId: 'u-anna', startsAt: Date.parse('2026-12-02T21:00:00Z'), endsAt: Date.parse('2026-12-03T21:00:00Z') }, expect.any(String));
    await click('Изменить отпуск');
    fireEvent.change(screen.getByLabelText(/Последний день включительно/), { target: { value: '2026-12-05' } });
    await click('Сохранить отпуск');
    await screen.findByText('Отпуск сохранён.');
    expect((await source.calendar(0, Date.UTC(2027, 0), new AbortController().signal))[0]?.endsAt).toBe(Date.parse('2026-12-05T21:00:00Z'));
    await click('Удалить отпуск');
    await click('К списку');
    expect(source.calls).not.toContain('removeVacation');
    await click('Удалить отпуск');
    await click('Удалить отпуск');
    await screen.findByText('Отпуск удалён.');
    expect(source.calls.filter((c) => c === 'removeVacation')).toHaveLength(1);
    await screen.findByText('В этом месяце отпусков нет.');
  });
  it.each([{ role: 'viewer' }, { role: 'engineer', unrestrictedScope: false }])('keeps the calendar read-only with %j', async (member) => {
    await open({ ...member, locale: 'en' });
    expect(screen.queryByRole('button', { name: 'Add vacation' })).toBeNull();
    await click('Next month');
    expect(await screen.findByText(/January 2027/i)).toBeTruthy();
    await click('Previous month');
    expect(await screen.findByText(/December 2026/i)).toBeTruthy();
  });
  it('keeps a rejected edit visible when a concurrent vacation overlaps', async () => {
    const source = await open();
    vi.spyOn(source, 'addVacation').mockRejectedValue(new ApiError({ code: 'conflict', status: 409, message: 'overlap' }));
    await click('Добавить отпуск');
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('combobox'), { target: { value: 'u-anna' } });
    await click('Сохранить отпуск');
    expect(await screen.findByText(/Период пересекается/)).toBeTruthy();
    expect(screen.queryByText('Отпуск сохранён.')).toBeNull();
  });
});
