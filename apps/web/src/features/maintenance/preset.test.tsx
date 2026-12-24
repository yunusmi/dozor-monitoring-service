import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderApp, snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { probe, probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakeMaintenanceSource, SAMPLE_WINDOWS, type FakeMaintenance } from './fake';
import { MaintenanceView } from './MaintenancePage';
import { hasPresetParams, presetLeftNothing, presetWall, readPreset } from './preset';
import { wallToInstant } from './time';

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

async function mountAt(query: string, role: RoleOptions = ENGINEER, source: FakeMaintenance = createFakeMaintenanceSource(SAMPLE_WINDOWS), now = NOW, strictMode = false) {
  const app = await renderProbe(<MaintenanceView source={source} now={() => now} />, role, { path: `/probe${query}`, strictMode });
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

  it('the window runs from now in the zone of the company; one crossing midnight ends at 23:59 of the same date, and says so', () => {
    expect(presetWall(NOW, 1, 'Europe/Moscow')).toEqual({ date: '2026-12-03', from: '15:00', to: '16:00', cut: null });
    expect(presetWall(NOW, 1, 'UTC')).toEqual({ date: '2026-12-03', from: '12:00', to: '13:00', cut: null });
    // seconds are cut to the minute, like the time field
    expect(presetWall(NOW + 59_999, 1, 'UTC')).toEqual({ date: '2026-12-03', from: '12:00', to: '13:00', cut: null });
    // exactly at the boundary: the end at 23:59 is not cut, one minute later it is
    expect(presetWall(Date.parse('2026-12-03T22:59:00Z'), 1, 'UTC')).toEqual({ date: '2026-12-03', from: '22:59', to: '23:59', cut: null });
    expect(presetWall(Date.parse('2026-12-03T23:00:00Z'), 1, 'UTC')).toEqual({ date: '2026-12-03', from: '23:00', to: '23:59', cut: 'day' });
    // 23:59: nothing is left of the date; an empty window with the notice (the form refuses it on save)
    expect(presetWall(Date.parse('2026-12-03T23:59:30Z'), 1, 'UTC')).toEqual({ date: '2026-12-03', from: '23:59', to: '23:59', cut: 'day' });
  });

  // What the form saves from the prefilled fields must lie within now..now+1h. Berlin, 25 Oct 2026: 03:00 CEST -> 02:00 CET at 01:00Z,
  // so 02:00-02:59 happens twice and the form reads such a time as its first pass (CEST).
  const BERLIN = 'Europe/Berlin';
  const saved = (w: { date: string; from: string; to: string }): [number | null, number | null] => [wallToInstant(w.date, w.from, BERLIN), wallToInstant(w.date, w.to, BERLIN)];

  it('fall back, now in the first pass: the end would be in the second pass, so the window ends at 02:59 CEST (cut by the clock)', () => {
    const now = Date.parse('2026-10-25T00:30:00Z'); // 02:30 CEST
    const w = presetWall(now, 1, BERLIN);
    expect(w).toEqual({ date: '2026-10-25', from: '02:30', to: '02:59', cut: 'clock' });
    expect(saved(w)).toEqual([now, Date.parse('2026-10-25T00:59:00Z')]);
  });

  it('fall back, now in the second pass (02:30 CET): the form cannot say "now", the window starts at 03:00 CET and ends at now+1h', () => {
    const now = Date.parse('2026-10-25T01:30:00Z'); // 02:30 CET, the second pass
    const w = presetWall(now, 1, BERLIN);
    expect(w).toEqual({ date: '2026-10-25', from: '03:00', to: '03:30', cut: 'clock' });
    // never the two hours 00:30Z..02:30Z that "02:30-03:30" would save, and never a start in the past
    expect(saved(w)).toEqual([Date.parse('2026-10-25T02:00:00Z'), now + 3_600_000]);
  });

  it('spring forward keeps the real hour without a cut (01:30 CET -> 03:30 CEST is one hour)', () => {
    const now = Date.parse('2026-03-29T00:30:00Z');
    const w = presetWall(now, 1, BERLIN);
    expect(w).toEqual({ date: '2026-03-29', from: '01:30', to: '03:30', cut: null });
    expect(saved(w)).toEqual([now, now + 3_600_000]);
  });

  it('T-457: nothing left of the window is told apart from a shortened one (23:59, 02:59 CEST of the fall-back night)', () => {
    const late = presetWall(Date.parse('2026-12-03T23:59:30Z'), 1, 'UTC');
    expect(late).toEqual({ date: '2026-12-03', from: '23:59', to: '23:59', cut: 'day' });
    expect(presetLeftNothing(late)).toBe(true);
    const lastFirstPass = presetWall(Date.parse('2026-10-25T00:59:00Z'), 1, BERLIN); // 02:59 CEST; the hour after it is the second pass
    expect(lastFirstPass).toEqual({ date: '2026-10-25', from: '02:59', to: '02:59', cut: 'clock' });
    expect(presetLeftNothing(lastFirstPass)).toBe(true);
    // a shortened window, one minute long, and a window that is not cut: something is left
    expect(presetLeftNothing(presetWall(Date.parse('2026-12-03T23:58:00Z'), 1, 'UTC'))).toBe(false);
    expect(presetLeftNothing(presetWall(Date.parse('2026-10-25T00:58:00Z'), 1, BERLIN))).toBe(false);
    expect(presetLeftNothing(presetWall(NOW, 1, 'UTC'))).toBe(false);
    // every minute of the fall-back night: "nothing left" exactly when the form would save an empty window
    for (let now = Date.parse('2026-10-24T23:00:00Z'); now <= Date.parse('2026-10-25T03:00:00Z'); now += 60_000) {
      const w = presetWall(now, 1, BERLIN);
      const [s, e] = saved(w);
      expect(presetLeftNothing(w), new Date(now).toISOString()).toBe(s === e);
    }
  });

  it('every minute of the fall-back night: what the form saves lies within now..now+1h and is cut only with a notice', () => {
    for (let now = Date.parse('2026-10-24T23:00:00Z'); now <= Date.parse('2026-10-25T03:00:00Z'); now += 60_000) {
      const w = presetWall(now, 1, BERLIN);
      const [s, e] = saved(w);
      expect(s !== null && e !== null && s >= now && e <= now + 3_600_000 && e >= s, new Date(now).toISOString()).toBe(true);
      if (w.cut === null) expect([s, e], new Date(now).toISOString()).toEqual([now, now + 3_600_000]);
    }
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
    expect(within(dialog).queryByText(/Окно сокращено/)).toBeNull();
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

  it('a window cut at midnight says so (23:30 in Moscow: 23:30-23:59)', async () => {
    await mountAt('?service=svc-gateway&hours=1', ENGINEER, undefined, Date.parse('2026-12-03T20:30:00Z'));
    const dialog = await screen.findByRole('dialog');
    expect(field(dialog, /^С(?!о)/)).toBe('23:30');
    expect(field(dialog, /^До/)).toBe('23:59');
    expect(within(dialog).getByText('Окно сокращено до конца дня: работы планируются в пределах одной даты. Проверьте время.')).toBeTruthy();
  });

  // CHANGED (T-457, was: «The window is shortened…», untrue when nothing is left): the notice says that nothing is left of the window
  it('at 23:59 the form still opens, with the notice and an empty window it refuses to save', async () => {
    const { source } = await mountAt('?service=svc-gateway&hours=1', { ...ENGINEER, locale: 'en' }, undefined, Date.parse('2026-12-03T20:59:10Z'));
    const dialog = await screen.findByRole('dialog');
    expect(field(dialog, /^From/)).toBe('23:59');
    expect(field(dialog, /^To/)).toBe('23:59');
    expect(within(dialog).getByText('Nothing is left of the window: the day is ending, and works are planned within one date. Enter the date and times.')).toBeTruthy();
    expect(within(dialog).queryByText(/shortened/)).toBeNull();
    await within(dialog).findByRole('checkbox', { name: 'gateway', checked: true });
    fireEvent.change(within(dialog).getByLabelText(/^Title/), { target: { value: 'x' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Plan' }));
    expect(await within(dialog).findByText('The end must be after the start')).toBeTruthy();
    expect(source.calls).not.toContain('create');
  });

  it('a company in Berlin at 02:30 CET of the fall-back night: the form shows 03:00-03:30, says why, and saves exactly that', async () => {
    const now = Date.parse('2026-10-25T01:30:00Z');
    const source = createFakeMaintenanceSource([]);
    probe.node = <MaintenanceView source={source} now={() => now} />;
    const snapshot = snapshotWithRole('engineer', { unrestrictedScope: true, timezone: 'Europe/Berlin' });
    await renderApp({ path: '/probe?service=svc-gateway&hours=1', fake: { snapshot }, boot: { loaders: probeLoaders } });
    const dialog = await screen.findByRole('dialog');
    expect(field(dialog, /^С(?!о)/)).toBe('03:00');
    expect(field(dialog, /^До/)).toBe('03:30');
    expect(within(dialog).getByText('Окно сокращено: из-за перевода часов часть этого часа нельзя указать в форме. Проверьте время.')).toBeTruthy();
    await within(dialog).findByRole('checkbox', { name: 'gateway', checked: true });
    fireEvent.change(within(dialog).getByLabelText(/^Заголовок/), { target: { value: 'x' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запланировать' }));
    await waitFor(() => { expect(source.created).toHaveLength(1); });
    expect(source.created[0]).toMatchObject({ startsAtMs: Date.parse('2026-10-25T02:00:00Z'), endsAtMs: now + 3_600_000 });
  });

  it('T-457: in Berlin at 02:59 CEST of the fall-back night nothing is left of the window, and the notice says that, not «сокращено»', async () => {
    probe.node = <MaintenanceView source={createFakeMaintenanceSource([])} now={() => Date.parse('2026-10-25T00:59:00Z')} />;
    const snapshot = snapshotWithRole('engineer', { unrestrictedScope: true, timezone: 'Europe/Berlin' });
    await renderApp({ path: '/probe?service=svc-gateway&hours=1', fake: { snapshot }, boot: { loaders: probeLoaders } });
    const dialog = await screen.findByRole('dialog');
    expect(field(dialog, /^С(?!о)/)).toBe('02:59');
    expect(field(dialog, /^До/)).toBe('02:59');
    expect(within(dialog).getByText('От окна ничего не осталось: из-за перевода часов этот час нельзя указать в форме. Укажите время.')).toBeTruthy();
    expect(within(dialog).queryByText(/Окно сокращено/)).toBeNull();
  });
});

describe('a preset that arrives while the page is open (the router keeps the page when only the search changes)', () => {
  it('opens the form; a second preset gives a fresh form', async () => {
    const { app } = await mountAt('');
    await screen.findByRole('heading', { level: 2, name: 'Идут сейчас' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await app.app.router.navigate({ to: '/probe', search: { service: 'svc-gateway', hours: '1' } });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('checkbox', { name: 'gateway', checked: true })).toBeTruthy();
    expect(field(dialog, /^С(?!о)/)).toBe('15:00');
    await waitFor(() => { expect(app.app.router.state.location.searchStr).toBe(''); });

    // the member types, then asks for another service: a new form, seeded from the new preset
    fireEvent.change(within(dialog).getByLabelText(/^Заголовок/), { target: { value: 'typed' } });
    await app.app.router.navigate({ to: '/probe', search: { service: 'svc-push', hours: '1' } });
    await waitFor(() => { expect(within(screen.getByRole('dialog')).getByRole('checkbox', { name: 'push-notifications', checked: true })).toBeTruthy(); });
    const fresh = screen.getByRole('dialog');
    expect(within(fresh).getByRole('checkbox', { name: 'gateway', checked: false })).toBeTruthy();
    expect(field(fresh, /^Заголовок/)).toBe('');
  });

  it('a preset over the open plain form replaces it with the prefilled one', async () => {
    const { app } = await mountAt('');
    fireEvent.click(await screen.findByRole('button', { name: 'Запланировать работы' }));
    expect(field(await screen.findByRole('dialog'), /^С(?!о)/)).toBe('02:00');
    await app.app.router.navigate({ to: '/probe', search: { service: 'svc-gateway', hours: '1' } });
    await waitFor(() => { expect(field(screen.getByRole('dialog'), /^С(?!о)/)).toBe('15:00'); });
    expect(await within(screen.getByRole('dialog')).findByRole('checkbox', { name: 'gateway', checked: true })).toBeTruthy();
  });

  it('T-457: a preset arriving while the old form saves: the old save, done later, is reported but does not close the new form', async () => {
    const fake = createFakeMaintenanceSource(SAMPLE_WINDOWS);
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    const source: FakeMaintenance = { ...fake, create: async (...args) => { started = true; await held; return fake.create(...args); } };
    const { app } = await mountAt('?service=svc-gateway&hours=1', ENGINEER, source);
    const old = await screen.findByRole('dialog');
    await within(old).findByRole('checkbox', { name: 'gateway', checked: true });
    await waitFor(() => { expect(app.app.router.state.location.searchStr).toBe(''); });
    fireEvent.change(within(old).getByLabelText(/^Заголовок/), { target: { value: 'Старая форма' } });
    fireEvent.click(within(old).getByRole('button', { name: 'Запланировать' }));
    // the save has started and waits for its answer
    expect(started).toBe(true);

    await app.app.router.navigate({ to: '/probe', search: { service: 'svc-push', hours: '1' } });
    await waitFor(() => { expect(within(screen.getByRole('dialog')).getByRole('checkbox', { name: 'push-notifications', checked: true })).toBeTruthy(); });
    const fresh = screen.getByRole('dialog');
    fireEvent.change(within(fresh).getByLabelText(/^Заголовок/), { target: { value: 'новая' } });
    const lists = fake.calls.filter((c) => c === 'list').length;

    release();
    await waitFor(() => { expect(fake.created).toHaveLength(1); });
    // the old save is said and the list is read again, while the new form stays open with what was typed
    await waitFor(() => { expect(document.querySelector('.mw-notice')?.textContent).toBe('Работы «Старая форма» запланированы.'); });
    await waitFor(() => { expect(fake.calls.filter((c) => c === 'list').length).toBeGreaterThan(lists); });
    expect(screen.getByRole('dialog')).toBe(fresh);
    expect(field(fresh, /^Заголовок/)).toBe('новая');
  });

  it('a member who may not plan: a preset arriving later opens nothing either', async () => {
    const { app } = await mountAt('', { role: 'viewer', unrestrictedScope: true });
    await screen.findByRole('heading', { level: 2, name: 'Идут сейчас' });
    await app.app.router.navigate({ to: '/probe', search: { service: 'svc-gateway', hours: '1' } });
    await waitFor(() => { expect(app.app.router.state.location.searchStr).toBe(''); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('StrictMode (double effects, as in main.tsx): one form, the service ticked', async () => {
    await mountAt('?service=svc-gateway&hours=1', ENGINEER, undefined, NOW, true);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('checkbox', { name: 'gateway', checked: true })).toBeTruthy();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });
});

// The whole way through the real app: the ⌘K palette with the real search and maintenance features over HTTP fakes.
describe('end to end: Ctrl+K «Тишина для gateway на 1 час»', () => {
  const urlOf = (url: string | URL | Request): string => (typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
  const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });
  const fetchFake = (url: string | URL | Request): Promise<Response> => {
    const path = new URL(urlOf(url), 'http://x').pathname;
    if (path.endsWith('/search')) return Promise.resolve(json({ items: [{ type: 'service', id: 'svc-gateway', title: 'gateway', hint: 'production' }] }));
    if (path.endsWith('/services')) return Promise.resolve(json({ items: [{ id: 'svc-gateway', name: 'gateway' }, { id: 'svc-push', name: 'push-notifications' }], next_cursor: null }));
    return Promise.resolve(json({ items: [], next_cursor: null }));
  };
  const loaders = { ...probeLoaders, '/src/features/maintenance/feature.ts': () => import('./feature') };

  async function silenceFrom(path: string) {
    const app = await renderProbe(null, ENGINEER, { path, boot: { loaders, fetch: fetchFake } });
    await screen.findByRole('heading', { level: 1 });
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole<HTMLInputElement>('combobox', { name: 'Что вы ищете' });
    fireEvent.change(input, { target: { value: 'gateway' } });
    fireEvent.click(await screen.findByRole('option', { name: /Тишина для gateway на 1 час/ }, { timeout: 3000 }));
    return app;
  }

  it.each([['/maintenance'], ['/probe']])('from %s: the maintenance form opens with gateway ticked, and the address is clean', async (path) => {
    const app = await silenceFrom(path);
    const dialog = await screen.findByRole('dialog', { name: 'Плановые работы' }, { timeout: 4000 });
    expect(await within(dialog).findByRole('checkbox', { name: 'gateway', checked: true })).toBeTruthy();
    expect(within(dialog).getByRole('checkbox', { name: 'push-notifications', checked: false })).toBeTruthy();
    expect(app.app.router.state.location.pathname).toBe('/maintenance');
    await waitFor(() => { expect(app.app.router.state.location.searchStr).toBe(''); });
  });
});
