import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { renderApp, snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import type { ReactNode } from 'react';
import { probe, probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakeMaintenanceSource, SAMPLE_WINDOWS } from './fake';
import { canPlanMaintenance, MaintenanceView, occurrenceAt, sectionOf } from './MaintenancePage';
import { parseWindow, type MaintenanceSource } from './source';
import { instantToWall, wallToInstant } from './time';

const NOW = Date.parse('2026-12-03T12:00:00Z');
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

void probeLoaders;

async function mount(source: MaintenanceSource = createFakeMaintenanceSource(SAMPLE_WINDOWS), role: RoleOptions = ENGINEER) {
  return renderProbe(<MaintenanceView source={source} now={() => NOW} />, role);
}

describe('rules', () => {
  it('planning needs engineer AND an unrestricted scope', () => {
    expect(canPlanMaintenance('engineer', true)).toBe(true);
    expect(canPlanMaintenance('admin', true)).toBe(true);
    expect(canPlanMaintenance('viewer', true)).toBe(false);
    expect(canPlanMaintenance('engineer', false)).toBe(false);
    expect(canPlanMaintenance('engineer', undefined)).toBe(false);
    expect(canPlanMaintenance('nobody', true)).toBe(false);
    expect(canPlanMaintenance(undefined, true)).toBe(false);
  });

  it('a wall time of the zone is an instant; a skipped hour does not exist; a repeated hour is the first one', () => {
    expect(wallToInstant('2026-12-04', '02:00', 'Europe/Moscow')).toBe(Date.parse('2026-12-03T23:00:00Z'));
    expect(wallToInstant('2026-03-29', '02:30', 'Europe/Berlin')).toBeNull();
    expect(wallToInstant('2026-03-29', '03:30', 'Europe/Berlin')).toBe(Date.parse('2026-03-29T01:30:00Z'));
    expect(wallToInstant('2026-10-25', '02:30', 'Europe/Berlin')).toBe(Date.parse('2026-10-25T00:30:00Z'));
    expect(wallToInstant('2026-02-30', '02:30', 'Europe/Berlin')).toBeNull();
    expect(wallToInstant('2026-12-04', '25:00', 'Europe/Moscow')).toBeNull();
    expect(wallToInstant('bad', '02:00', 'Europe/Moscow')).toBeNull();
    expect(wallToInstant('2026-12-04', '02:00', 'Nowhere/Land')).toBeNull();
    expect(instantToWall(Date.parse('2026-12-03T23:00:00Z'), 'Europe/Moscow')).toEqual({ date: '2026-12-04', time: '02:00' });
  });

  it('sections: ended is past, started is now, later is next (the end is exclusive)', () => {
    const w = SAMPLE_WINDOWS[1];
    if (w === undefined) throw new Error('fixture');
    expect(sectionOf(w, NOW)).toBe('now');
    expect(sectionOf(w, w.endsAtMs)).toBe('past');
    expect(sectionOf(w, w.startsAtMs - 1)).toBe('next');
    expect(sectionOf(w, w.startsAtMs)).toBe('now');
  });

  it('reads a window of the contract and drops a broken one', () => {
    const raw = { id: '8f4b6e2e-2f0a-4b8e-9c1a-1d2e3f4a5b6c', title: 'x', starts_at: '2026-12-04T00:00:00Z', ends_at: '2026-12-04T01:00:00Z', service_ids: [], message: '', suppress_alerts: true, repeat: null };
    expect(parseWindow(raw)?.endsAtMs).toBe(Date.parse('2026-12-04T01:00:00Z'));
    expect(parseWindow({ ...raw, starts_at: 'soon' })).toBeNull();
    expect(parseWindow(null)).toBeNull();
  });
});

describe('the screen X4', () => {
  it('groups the windows: running, planned, past; the running one says alerts are muted now', async () => {
    await mount();
    expect(await screen.findByRole('heading', { level: 2, name: 'Идут сейчас' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Запланированы' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Прошли' })).toBeTruthy();
    const running = await screen.findByRole('table', { name: 'Плановые работы: Идут сейчас' });
    expect(within(running).getByText('Миграция PostgreSQL')).toBeTruthy();
    expect(await within(running).findByText('сейчас приглушены')).toBeTruthy();
    const past = screen.getByRole('table', { name: 'Плановые работы: Прошли' });
    expect(within(past).getByText('Замена сертификата')).toBeTruthy();
    expect(within(past).getByText('не приглушены')).toBeTruthy();
    const planned = screen.getByRole('table', { name: 'Плановые работы: Запланированы' });
    // a weekly window that ended 9 days ago is listed by its NEXT occurrence, not as past
    expect(within(planned).getByText('Профилактика кластера')).toBeTruthy();
    expect(within(planned).getByText('каждую неделю')).toBeTruthy();
    expect((await within(planned).findAllByText('gateway')).length).toBeGreaterThan(0);
    expect(screen.getByText(/Время указано в часовом поясе компании: Europe\/Moscow/)).toBeTruthy();
  });

  it('English', async () => {
    await renderProbe(<MaintenanceView source={createFakeMaintenanceSource(SAMPLE_WINDOWS)} now={() => NOW} />, { ...ENGINEER, locale: 'en' });
    expect(await screen.findByRole('heading', { level: 2, name: 'Running now' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Plan maintenance' })).toBeTruthy();
  });

  it('error, then a retry that works', async () => {
    let failing = true;
    await mount(createFakeMaintenanceSource(SAMPLE_WINDOWS, { fail: (a) => (a === 'list' && failing ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) }));
    expect(await screen.findByText('Не удалось загрузить плановые работы', {}, { timeout: 4000 })).toBeTruthy();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Идут сейчас' })).toBeTruthy();
  });

  it('empty: the viewer reads who may plan, the engineer gets the button', async () => {
    await mount(createFakeMaintenanceSource([]), { role: 'viewer', unrestrictedScope: true });
    expect(await screen.findByText('Плановых работ нет')).toBeTruthy();
    expect(screen.getByText(/Планировать работы может инженер и выше/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Запланировать работы/ })).toBeNull();
    cleanup();
    await mount(createFakeMaintenanceSource([]));
    expect((await screen.findAllByRole('button', { name: 'Запланировать работы' })).length).toBeGreaterThanOrEqual(1);
  });

  it('a limited engineer sees the list but cannot plan', async () => {
    await mount(undefined, { role: 'engineer', unrestrictedScope: false });
    await screen.findByRole('heading', { level: 2, name: 'Идут сейчас' });
    expect(screen.queryByRole('button', { name: 'Запланировать работы' })).toBeNull();
  });

  it('plans a window in the zone of the company and says so', async () => {
    const source = createFakeMaintenanceSource(SAMPLE_WINDOWS);
    await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Запланировать работы' }));
    const dialog = await screen.findByRole('dialog', { name: 'Плановые работы' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запланировать' }));
    expect(await within(dialog).findByText('Введите заголовок до 200 символов')).toBeTruthy();
    expect(within(dialog).getByText('Выберите хотя бы один сервис')).toBeTruthy();
    expect(source.calls).not.toContain('create');

    fireEvent.change(within(dialog).getByLabelText(/^Заголовок/), { target: { value: 'Обновление шлюза' } });
    fireEvent.change(within(dialog).getByLabelText(/^Дата/), { target: { value: '2026-12-04' } });
    fireEvent.change(within(dialog).getByLabelText(/^До/), { target: { value: '01:00' } });
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'gateway' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запланировать' }));
    expect(await within(dialog).findByText('Конец должен быть позже начала')).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText(/^До/), { target: { value: '02:30' } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Повторять каждую неделю/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запланировать' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.created).toEqual([{
      title: 'Обновление шлюза',
      startsAtMs: Date.parse('2026-12-03T23:00:00Z'),
      endsAtMs: Date.parse('2026-12-03T23:30:00Z'),
      serviceIds: ['svc-gateway'],
      message: '',
      suppressAlerts: true,
      repeat: 'weekly',
    }]);
    expect(document.querySelector('.mw-notice')?.textContent).toBe('Работы «Обновление шлюза» запланированы.');
  });

  it('refuses works that are already over', async () => {
    const source = createFakeMaintenanceSource([]);
    await mount(source);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Запланировать работы' }))[0] as HTMLElement);
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^Заголовок/), { target: { value: 'Старое' } });
    fireEvent.change(within(dialog).getByLabelText(/^Дата/), { target: { value: '2026-12-01' } });
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'gateway' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запланировать' }));
    expect(await within(dialog).findByText('Работы уже закончились')).toBeTruthy();
    expect(source.calls).not.toContain('create');
  });

  it('an unknown outcome says "may already be planned", keeps the dialog and reads the list again', async () => {
    const source = createFakeMaintenanceSource(SAMPLE_WINDOWS, { fail: (a) => (a === 'create' ? new ApiError({ code: 'internal', status: 502, message: 'x' }) : null) });
    await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Запланировать работы' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^Заголовок/), { target: { value: 'A' } });
    fireEvent.change(within(dialog).getByLabelText(/^Дата/), { target: { value: '2026-12-05' } });
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'gateway' }));
    const before = source.calls.filter((c) => c === 'list').length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запланировать' }));
    expect(await within(dialog).findByText(/возможно, работы уже запланированы/)).toBeTruthy();
    await waitFor(() => { expect(source.calls.filter((c) => c === 'list').length).toBeGreaterThan(before); });
  });
});

/** The real app with a company in `zone` and a profile in another zone. */
async function mountInZones(node: ReactNode, company: string, profile: string, role = 'engineer') {
  probe.node = node;
  const base = snapshotWithRole(role, { unrestrictedScope: true, timezone: company });
  const snapshot = { ...base, user: { ...base.user, timezone: profile } };
  return renderApp({ path: '/probe', fake: { snapshot }, boot: { loaders: probeLoaders } });
}

describe('time zones, DST, weekly windows and markup', () => {
  it('the list is in the zone of the company, not the one of the profile', async () => {
    // 2026-12-03 23:00Z: 08:00 on 4 Dec in Tokyo (company), 18:00 on 3 Dec in New York (profile)
    await mountInZones(<MaintenanceView source={createFakeMaintenanceSource(SAMPLE_WINDOWS)} now={() => NOW} />, 'Asia/Tokyo', 'America/New_York');
    const planned = await screen.findByRole('table', { name: 'Плановые работы: Запланированы' });
    expect(within(planned).getByText(/4 дек\. 2026 г?\.?, 08:00 – 08:30/)).toBeTruthy();
    expect(screen.getByText(/Время указано в часовом поясе компании: Asia\/Tokyo/)).toBeTruthy();
    expect(within(planned).queryByText(/18:00/)).toBeNull();
  });

  it('a time skipped by the clock change is refused in the dialog', async () => {
    const source = createFakeMaintenanceSource([]);
    await mountInZones(<MaintenanceView source={source} now={() => NOW} />, 'Europe/Berlin', 'Europe/Moscow');
    fireEvent.click((await screen.findAllByRole('button', { name: 'Запланировать работы' }))[0] as HTMLElement);
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^Заголовок/), { target: { value: 'Весна' } });
    fireEvent.change(within(dialog).getByLabelText(/^Дата/), { target: { value: '2027-03-28' } });
    fireEvent.change(within(dialog).getByLabelText(/^С(?![а-яё])/), { target: { value: '02:30' } });
    fireEvent.change(within(dialog).getByLabelText(/^До/), { target: { value: '03:30' } });
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'gateway' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запланировать' }));
    // 2027-03-28 is the Sunday the clocks go forward in Berlin: 02:30 does not exist
    expect(await within(dialog).findByText('Такого времени в этот день нет (переход часов)')).toBeTruthy();
    expect(source.calls).not.toContain('create');
  });

  it('a shift of 30 minutes is handled too (Lord Howe), a repeated time is the first one', () => {
    expect(wallToInstant('2026-10-04', '02:15', 'Australia/Lord_Howe')).toBeNull();
    expect(wallToInstant('2026-10-04', '02:45', 'Australia/Lord_Howe')).toBe(Date.parse('2026-10-03T15:45:00Z'));
    expect(wallToInstant('2026-04-05', '01:45', 'Australia/Lord_Howe')).toBe(Date.parse('2026-04-04T14:45:00Z'));
    expect(wallToInstant('2026-04-05', '03:00', 'Australia/Lord_Howe')).not.toBeNull();
  });

  it('a weekly window is muted now when an occurrence runs now, and listed by it', async () => {
    const week = 7 * 86_400_000;
    // started 2 weeks and 30 minutes ago, one hour long: the occurrence of this week is running
    const weekly = { id: 'mw-w', title: 'Еженедельные', startsAtMs: NOW - 2 * week - 30 * 60_000, endsAtMs: NOW - 2 * week + 30 * 60_000, serviceIds: ['svc-gateway'], message: '', suppressAlerts: true, repeat: 'weekly' };
    expect(sectionOf(occurrenceAt(weekly, NOW), NOW)).toBe('now');
    expect(occurrenceAt(weekly, NOW).startsAtMs).toBe(weekly.startsAtMs + 2 * week);
    expect(sectionOf(weekly, NOW)).toBe('past');
    await mount(createFakeMaintenanceSource([weekly]));
    const running = await screen.findByRole('table', { name: 'Плановые работы: Идут сейчас' });
    expect(await within(running).findByText('сейчас приглушены')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Прошли' })).toBeNull();
  });

  it('a weekly window keeps its local wall time across a clock change (Europe/Berlin, spring and autumn)', () => {
    const weekly = (start: string, end: string) => ({ id: 'mw-d', title: 'W', startsAtMs: Date.parse(start), endsAtMs: Date.parse(end), serviceIds: ['svc-gateway'], message: '', suppressAlerts: true, repeat: 'weekly' });
    // Thu 26 Mar 10:00-11:00 CET (+1); clocks go forward on 29 Mar, so Thu 2 Apr 10:00 is CEST (+2) = 08:00Z, not 09:00Z
    const spring = weekly('2026-03-26T09:00:00Z', '2026-03-26T10:00:00Z');
    const next = occurrenceAt(spring, Date.parse('2026-03-30T00:00:00Z'), 'Europe/Berlin');
    expect(new Date(next.startsAtMs).toISOString()).toBe('2026-04-02T08:00:00.000Z');
    expect(new Date(next.endsAtMs).toISOString()).toBe('2026-04-02T09:00:00.000Z');
    // it is running at 08:30Z that day, and is over (the next one is a week on) at 09:00Z
    expect(sectionOf(occurrenceAt(spring, Date.parse('2026-04-02T08:30:00Z'), 'Europe/Berlin'), Date.parse('2026-04-02T08:30:00Z'))).toBe('now');
    expect(new Date(occurrenceAt(spring, Date.parse('2026-04-02T09:00:00Z'), 'Europe/Berlin').startsAtMs).toISOString()).toBe('2026-04-09T08:00:00.000Z');
    // Thu 22 Oct 10:00 CEST (+2) = 08:00Z; clocks go back on 25 Oct, so Thu 29 Oct 10:00 is CET = 09:00Z
    const autumn = weekly('2026-10-22T08:00:00Z', '2026-10-22T09:00:00Z');
    expect(new Date(occurrenceAt(autumn, Date.parse('2026-10-26T00:00:00Z'), 'Europe/Berlin').startsAtMs).toISOString()).toBe('2026-10-29T09:00:00.000Z');
    // the same rule in UTC has no shift at all
    expect(new Date(occurrenceAt(spring, Date.parse('2026-03-30T00:00:00Z')).startsAtMs).toISOString()).toBe('2026-04-02T09:00:00.000Z');
  });

  it('a weekly window whose local time falls in the skipped hour moves to the first real instant after the gap', () => {
    const weekly = (start: string, end: string) => ({ id: 'mw-g', title: 'G', startsAtMs: Date.parse(start), endsAtMs: Date.parse(end), serviceIds: ['svc-gateway'], message: '', suppressAlerts: true, repeat: 'weekly' });
    // Berlin: Sun 22 Mar 02:30-02:50 CET = 01:30Z-01:50Z; on 29 Mar 02:30 does not exist (02:00 -> 03:00): 03:30 CEST = 01:30Z
    const berlin = occurrenceAt(weekly('2026-03-22T01:30:00Z', '2026-03-22T01:50:00Z'), Date.parse('2026-03-25T00:00:00Z'), 'Europe/Berlin');
    expect(new Date(berlin.startsAtMs).toISOString()).toBe('2026-03-29T01:30:00.000Z');
    expect(new Date(berlin.endsAtMs).toISOString()).toBe('2026-03-29T01:50:00.000Z');
    // New York: Sun 1 Mar 02:30-02:50 EST = 07:30Z-07:50Z; on 8 Mar 02:30 does not exist (02:00 -> 03:00): 03:30 EDT = 07:30Z
    const ny = occurrenceAt(weekly('2026-03-01T07:30:00Z', '2026-03-01T07:50:00Z'), Date.parse('2026-03-04T00:00:00Z'), 'America/New_York');
    expect(new Date(ny.startsAtMs).toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(new Date(ny.endsAtMs).toISOString()).toBe('2026-03-08T07:50:00.000Z');
  });

  it('says "list truncated" when the source read only part of the list, and not otherwise', async () => {
    await mount(createFakeMaintenanceSource(SAMPLE_WINDOWS, { truncated: true }));
    expect(await screen.findByText(/Список обрезан/)).toBeTruthy();
    cleanup();
    await mount(createFakeMaintenanceSource(SAMPLE_WINDOWS));
    await screen.findByRole('heading', { level: 2, name: 'Идут сейчас' });
    expect(screen.queryByText(/Список обрезан/)).toBeNull();
    cleanup();
    await renderProbe(<MaintenanceView source={createFakeMaintenanceSource(SAMPLE_WINDOWS, { truncated: true })} now={() => NOW} />, { ...ENGINEER, locale: 'en' });
    expect(await screen.findByText(/List truncated/)).toBeTruthy();
  });

  it('markup in a title, a message and a service name is text', async () => {
    const evil = { ...(SAMPLE_WINDOWS[0] as (typeof SAMPLE_WINDOWS)[number]), title: '<b>bold</b><img src=x onerror=alert(1)>', message: '<script>alert(1)</script>' };
    await mount(createFakeMaintenanceSource([evil]));
    expect(await screen.findByText('<b>bold</b><img src=x onerror=alert(1)>')).toBeTruthy();
    expect(screen.getByText('<script>alert(1)</script>')).toBeTruthy();
    expect(document.querySelector('img, script, b')).toBeNull();
  });
});
