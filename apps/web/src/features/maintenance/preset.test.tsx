import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakeMaintenanceSource, SAMPLE_WINDOWS, type FakeMaintenance } from './fake';
import { MaintenanceView } from './MaintenancePage';
import { hasPresetParams, LAST_MINUTE, presetWall, readPreset } from './preset';

// T-409: the ⌘K palette (X6, «Тишина для {name} на 1 час») opens /maintenance?service=<id>&hours=1. The page opens the form with the
// service ticked and the window from now for one hour; nothing is created until the member saves.

/** 12:00Z = 15:00 in Moscow, the zone of the test company. */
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

async function mountAt(query: string, role: RoleOptions = ENGINEER, source: FakeMaintenance = createFakeMaintenanceSource(SAMPLE_WINDOWS)) {
  const app = await renderProbe(<MaintenanceView source={source} now={() => NOW} />, role, { path: `/probe${query}` });
  return { app, source };
}

function field(dialog: HTMLElement, label: RegExp): string {
  const el = within(dialog).getByLabelText<HTMLInputElement>(label);
  return el.value;
}

async function cleaned(app: Awaited<ReturnType<typeof mountAt>>['app']): Promise<void> {
  await waitFor(() => { expect(app.app.router.state.location.searchStr).toBe(''); });
  // replaced, not pushed: Back does not lead to the address with the preset
  expect(app.app.router.history.length).toBe(1);
}

describe('rules of the preset', () => {
  it('reads a service and an allowed duration; the router gives `hours` as a number or a quoted string', () => {
    expect(readPreset({ service: 'svc-gateway', hours: 1 })).toEqual({ serviceId: 'svc-gateway', hours: 1 });
    expect(readPreset({ service: 'svc-gateway', hours: '1' })).toEqual({ serviceId: 'svc-gateway', hours: 1 });
    expect(readPreset({ service: 'x'.repeat(128), hours: 1 })?.serviceId).toHaveLength(128);
  });

  it('anything else is no preset (fail closed)', () => {
    const bad: unknown[] = [
      null, undefined, 'service=svc', {},
      { service: 'svc-gateway' }, { hours: 1 },
      { service: 'svc-gateway', hours: 2 }, { service: 'svc-gateway', hours: 0 }, { service: 'svc-gateway', hours: -1 },
      { service: 'svc-gateway', hours: 1.5 }, { service: 'svc-gateway', hours: Number.NaN }, { service: 'svc-gateway', hours: Number.POSITIVE_INFINITY },
      { service: 'svc-gateway', hours: '01x' }, { service: 'svc-gateway', hours: '' }, { service: 'svc-gateway', hours: '100' }, { service: 'svc-gateway', hours: true },
      { service: '', hours: 1 }, { service: ' svc', hours: 1 }, { service: 'x'.repeat(129), hours: 1 },
      { service: 123, hours: 1 }, { service: ['svc-gateway'], hours: 1 }, { service: { id: 'svc-gateway' }, hours: 1 },
    ];
    for (const s of bad) expect(readPreset(s), JSON.stringify(s) ?? String(s)).toBeNull();
  });

  it('the address is cleaned when it carries any preset parameter, well formed or not', () => {
    expect(hasPresetParams({ service: 'x' })).toBe(true);
    expect(hasPresetParams({ hours: 'nonsense' })).toBe(true);
    expect(hasPresetParams({ other: 1 })).toBe(false);
    expect(hasPresetParams(null)).toBe(false);
  });

  it('the window runs from now in the zone of the company; one crossing midnight ends at 23:59 of the same date', () => {
    expect(presetWall(NOW, 1, 'Europe/Moscow')).toEqual({ date: '2026-12-03', from: '15:00', to: '16:00' });
    expect(presetWall(NOW, 1, 'UTC')).toEqual({ date: '2026-12-03', from: '12:00', to: '13:00' });
    // seconds are cut to the minute, like the time field
    expect(presetWall(NOW + 59_999, 1, 'UTC')).toEqual({ date: '2026-12-03', from: '12:00', to: '13:00' });
    expect(presetWall(Date.parse('2026-12-03T22:59:00Z'), 1, 'UTC')).toEqual({ date: '2026-12-03', from: '22:59', to: '23:59' });
    expect(presetWall(Date.parse('2026-12-03T23:00:00Z'), 1, 'UTC')).toEqual({ date: '2026-12-03', from: '23:00', to: LAST_MINUTE });
    // a clock change inside the hour: the real hour is kept (Berlin, 25 Oct 2026 03:00 CEST -> 02:00 CET)
    expect(presetWall(Date.parse('2026-10-25T00:30:00Z'), 1, 'Europe/Berlin')).toEqual({ date: '2026-10-25', from: '02:30', to: '02:30' });
  });
});

describe('the page with a preset', () => {
  it('opens the form with the service ticked and the window now..+1 h; nothing is created until the member saves', async () => {
    const { app, source } = await mountAt('?service=svc-gateway&hours=1');
    const dialog = await screen.findByRole('dialog', { name: 'Плановые работы' });
    expect(field(dialog, /^Дата/)).toBe('2026-12-03');
    expect(field(dialog, /^С(?!о)/)).toBe('15:00');
    expect(field(dialog, /^До/)).toBe('16:00');
    expect(await within(dialog).findByRole('checkbox', { name: 'gateway', checked: true })).toBeTruthy();
    expect(within(dialog).getByRole('checkbox', { name: 'push-notifications', checked: false })).toBeTruthy();
    await cleaned(app);
    expect(source.calls).not.toContain('create');

    fireEvent.change(within(dialog).getByLabelText(/^Заголовок/), { target: { value: 'Тишина для gateway' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запланировать' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.created).toEqual([{
      title: 'Тишина для gateway',
      startsAtMs: NOW,
      endsAtMs: NOW + 3_600_000,
      serviceIds: ['svc-gateway'],
      message: '',
      suppressAlerts: true,
      repeat: null,
    }]);
  });

  it('the preset is used once: cancel, then the button opens the usual empty form', async () => {
    const { app } = await mountAt('?service=svc-gateway&hours=1');
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('checkbox', { name: 'gateway', checked: true });
    await cleaned(app);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    fireEvent.click(screen.getByRole('button', { name: 'Запланировать работы' }));
    const again = await screen.findByRole('dialog');
    expect(field(again, /^С(?!о)/)).toBe('02:00');
    expect(field(again, /^До/)).toBe('02:30');
    expect(await within(again).findByRole('checkbox', { name: 'gateway', checked: false })).toBeTruthy();
  });

  it('a service the member does not see (unknown or foreign): the form opens with nothing ticked', async () => {
    const { app, source } = await mountAt('?service=svc-of-another-company&hours=1');
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('checkbox', { name: 'gateway', checked: false })).toBeTruthy();
    for (const name of ['push-notifications', 'user-notifications', 'postgresql']) expect(within(dialog).getByRole('checkbox', { name, checked: false })).toBeTruthy();
    await cleaned(app);
    // the id is not kept out of sight either: saving asks for a service and sends nothing
    fireEvent.change(within(dialog).getByLabelText(/^Заголовок/), { target: { value: 'x' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запланировать' }));
    expect(await within(dialog).findByText('Выберите хотя бы один сервис')).toBeTruthy();
    expect(source.calls).not.toContain('create');
  });

  it('the services fail to load: the form opens, nothing is ticked, it says so', async () => {
    const source = createFakeMaintenanceSource(SAMPLE_WINDOWS, { fail: (a) => (a === 'services' ? new Error('down') : null) });
    await mountAt('?service=svc-gateway&hours=1', ENGINEER, source);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Не удалось загрузить сервисы.', {}, { timeout: 4000 })).toBeTruthy();
    expect(within(dialog).queryAllByRole('checkbox', { name: 'gateway' })).toEqual([]);
  });

  it.each([
    ['?service=svc-gateway&hours=2'],
    ['?service=svc-gateway&hours=0'],
    ['?service=svc-gateway&hours=abc'],
    ['?service=svc-gateway'],
    ['?hours=1'],
    ['?service=&hours=1'],
    [`?service=${'x'.repeat(129)}&hours=1`],
    ['?service=123&hours=1'],
  ])('a malformed preset %s opens no form, and the address is cleaned', async (query) => {
    const { app, source } = await mountAt(query);
    await screen.findByRole('heading', { level: 2, name: 'Идут сейчас' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await cleaned(app);
    expect(source.calls).not.toContain('create');
  });

  it.each([
    ['a viewer', { role: 'viewer', unrestrictedScope: true }],
    ['an engineer limited to some environments', { role: 'engineer', unrestrictedScope: false }],
    ['an owner limited to some environments (a corrupt record gets nothing)', { role: 'owner', unrestrictedScope: false }],
  ] as const)('%s sees the page as it is: no form, and the address is cleaned', async (_name, role) => {
    const { app } = await mountAt('?service=svc-gateway&hours=1', role);
    await screen.findByRole('heading', { level: 2, name: 'Идут сейчас' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Запланировать работы' })).toBeNull();
    await cleaned(app);
  });

  it('English', async () => {
    await mountAt('?service=svc-gateway&hours=1', { ...ENGINEER, locale: 'en' });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('checkbox', { name: 'gateway', checked: true })).toBeTruthy();
  });
});
