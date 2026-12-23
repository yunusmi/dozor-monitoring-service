// T-387: the settings of a layer in R1 (PUT /schedules/{id}/layers/{kind}/settings with the version of the settings): the pure checks
// of the form, the refusals of the API, the dialog on the fake source (the board follows a saved change), and the real HTTP source.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeOnCallSource, SAMPLE_PEOPLE, SAMPLE_SCHEDULES, type FakeOptions } from './fake';
import { renderOnCall, renderOnCallHttp, type Member } from './harness.test-utils';
import { checkSettings, draftOf, MAX_RESTRICTIONS, sameSettings, settingsFailure, settingsFieldOf, type SettingsContext, type SettingsDraft } from './layerSettings';
import { mayHaveBeenApplied } from './OverrideDialog';
import { layerSettingsBody, parseSchedule, settingsOf, type LayerSettingsInput, type ScheduleRow } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
});

// Thursday 2026-12-03 12:00 Moscow; the grid shows Mon 30 Nov .. Sun 13 Dec. The rotation starts Friday 27 Nov 10:00.
const NOW = Date.parse('2026-12-03T09:00:00Z');
const clock = () => NOW;
const OWNER: Member = { role: 'owner' };
const SCHEDULE = SAMPLE_SCHEDULES[0];
if (SCHEDULE === undefined) throw new Error('fixture');
const PRIMARY = SCHEDULE.layers[0];
const RESERVE = SCHEDULE.layers[1];
if (PRIMARY === undefined || RESERVE === undefined) throw new Error('fixture');
const PRIMARY_ONLY: ScheduleRow = { ...SCHEDULE, layers: [PRIMARY] };
const night = { type: 'critical_only', from: '00:00', to: '08:00' } as const;

const ctx = (sure = true): SettingsContext => ({ overrides: [], vacations: [], now: NOW, sure });
const draft = (patch: Partial<SettingsDraft> = {}): SettingsDraft => ({ ...draftOf(PRIMARY), ...patch });

describe('the form (pure)', () => {
  it('the stored settings are the draft; unchanged is not sent, a change is', () => {
    expect(draftOf(PRIMARY)).toEqual({ rotationDays: '7', offsetDays: '0', windows: [{ key: 'w0', from: '00:00', to: '08:00' }] });
    const same = checkSettings(draft(), SCHEDULE, 'primary', settingsOf(PRIMARY), ctx());
    expect([same.changed, same.whole]).toEqual([false, null]);
    const next = checkSettings(draft({ windows: [] }), PRIMARY_ONLY, 'primary', settingsOf(PRIMARY), ctx());
    expect(next).toMatchObject({ changed: true, whole: null, input: { rotationDays: 7, offsetDays: 0, restrictions: [] } });
  });

  it('whole days in the bounds of the columns; anything else is marked at its field and nothing is sent', () => {
    for (const bad of ['0', '366', '7.5', '', ' ', '1e1', '007', '-1', 'семь']) {
      const c = checkSettings(draft({ rotationDays: bad }), PRIMARY_ONLY, 'primary', settingsOf(PRIMARY), ctx());
      expect([c.fields.rotationDays, c.input], bad).toEqual(['create_rotation', null]);
    }
    for (const [days, ok] of [['1', true], ['365', true]] as const) expect(checkSettings(draft({ rotationDays: days }), PRIMARY_ONLY, 'primary', settingsOf(PRIMARY), ctx()).input !== null, days).toBe(ok);
    for (const bad of ['-1', '366', '']) {
      const c = checkSettings({ ...draftOf(RESERVE), offsetDays: bad }, SCHEDULE, 'secondary', settingsOf(RESERVE), ctx());
      expect([c.fields.offsetDays, c.input], bad).toEqual(['create_offset', null]);
    }
  });

  it('a window: the shape of a time, a start unlike the end, a real time of day (core); 24:00 only as an end', () => {
    const windows = (from: string, to: string) => checkSettings(draft({ windows: [{ key: 'a', from: '22:00', to: '06:00' }, { key: 'b', from, to }] }), PRIMARY_ONLY, 'primary', settingsOf(PRIMARY), ctx());
    // each problem names the input it is about: the start, or the end
    const atFrom = { key: 'create_time', at: 'from' };
    const atTo = { key: 'create_time', at: 'to' };
    expect(windows('7:00', '08:00').fields.windows).toEqual([undefined, atFrom]);
    expect(windows('', '08:00').fields.windows).toEqual([undefined, atFrom]);
    expect(windows('12:00', '8:00').fields.windows).toEqual([undefined, atTo]);
    expect(windows('12:00', '12:00').fields.windows).toEqual([undefined, { key: 'create_nightSame', at: 'to' }]);
    expect(windows('25:00', '08:00').fields.windows).toEqual([undefined, atFrom]);
    expect(windows('24:00', '08:00').fields.windows).toEqual([undefined, atFrom]);
    expect(windows('12:00', '25:00').fields.windows).toEqual([undefined, atTo]);
    expect(windows('12:00', '24:30').fields.windows).toEqual([undefined, atTo]);
    expect(windows('12:00', '24:00').input?.restrictions).toEqual([{ type: 'critical_only', from: '22:00', to: '06:00' }, { type: 'critical_only', from: '12:00', to: '24:00' }]);
    expect(windows('12:00:30', '13:00').input).not.toBeNull();
    for (const w of [windows('25:00', '08:00'), windows('12:00', '12:00')]) expect(w.input).toBeNull();
    const many = Array.from({ length: MAX_RESTRICTIONS + 1 }, (_, i) => ({ key: String(i), from: '00:00', to: '01:00' }));
    expect(checkSettings(draft({ windows: many }), PRIMARY_ONLY, 'primary', settingsOf(PRIMARY), ctx())).toMatchObject({ input: null, whole: { key: 'settingsInvalid', blocking: true } });
  });

  it('Q-40: blocks when the screen is sure, warns (and lets the server decide) when it is not', () => {
    // a daily primary meets the weekly reserve's person within days
    const sure = checkSettings(draft({ rotationDays: '1' }), SCHEDULE, 'primary', settingsOf(PRIMARY), ctx(true));
    expect(sure).toMatchObject({ whole: { key: 'settingsSamePerson', blocking: true }, input: null });
    const unsure = checkSettings(draft({ rotationDays: '1' }), SCHEDULE, 'primary', settingsOf(PRIMARY), ctx(false));
    expect(unsure).toMatchObject({ whole: { key: 'settingsSamePersonMaybe', blocking: false }, input: { rotationDays: 1 } });
    // the reserve without its lag is the primary itself; two weeks of lag is fine
    const reserve = (offsetDays: string) => checkSettings({ ...draftOf(RESERVE), offsetDays }, SCHEDULE, 'secondary', settingsOf(RESERVE), ctx());
    expect(reserve('0').whole).toEqual({ key: 'settingsSamePerson', blocking: true });
    expect(reserve('14')).toMatchObject({ whole: null, input: { offsetDays: 14 } });
  });

  it('Q-40 the schedule already breaks: a change of the windows alone says the members must change first', () => {
    const lagless = { ...RESERVE, offsetDays: 0 };
    const broken: ScheduleRow = { ...SCHEDULE, layers: [PRIMARY, lagless] };
    const windowsOnly = (sure: boolean) => checkSettings({ ...draftOf(lagless), windows: [{ key: 'a', from: '22:00', to: '06:00' }] }, broken, 'secondary', settingsOf(lagless), ctx(sure));
    expect(windowsOnly(true)).toMatchObject({ whole: { key: 'settingsSamePersonMembers', blocking: true }, input: null, changed: true });
    expect(windowsOnly(false)).toMatchObject({ whole: { key: 'settingsSamePersonMembersMaybe', blocking: false }, input: { offsetDays: 0 } });
    // the primary of the same schedule: removing its window changes nothing about who is on call either
    const primaryWindows = checkSettings(draft({ windows: [] }), broken, 'primary', settingsOf(PRIMARY), ctx());
    expect(primaryWindows.whole).toEqual({ key: 'settingsSamePersonMembers', blocking: true });
    // a change of the lag is this change's own problem (and the way out of it)
    expect(checkSettings({ ...draftOf(lagless), offsetDays: '1' }, broken, 'secondary', settingsOf(lagless), ctx()).whole).toEqual({ key: 'settingsSamePerson', blocking: true });
    expect(checkSettings({ ...draftOf(lagless), offsetDays: '14' }, broken, 'secondary', settingsOf(lagless), ctx()).whole).toBeNull();
  });

  it('a layer with a restriction this client cannot read: nothing is sent, the form says why', () => {
    const unread = { ...PRIMARY, restrictionsUnread: true as const };
    const row: ScheduleRow = { ...PRIMARY_ONLY, layers: [unread] };
    for (const d of [draftOf(unread), draft({ rotationDays: '3' }), draft({ rotationDays: '0' })]) {
      expect(checkSettings(d, row, 'primary', settingsOf(unread), ctx())).toMatchObject({ whole: { key: 'settingsUnreadable', blocking: true }, input: null, changed: false });
    }
  });

  it('a schedule core cannot compute blocks every change of a layer', () => {
    const broken: ScheduleRow = { ...PRIMARY_ONLY, anchorDate: '2026-11-26' };
    expect(checkSettings(draft({ rotationDays: '3' }), broken, 'primary', settingsOf(PRIMARY), ctx())).toMatchObject({ whole: { key: 'settingsInvalidSchedule', blocking: true }, input: null });
  });

  it('sameSettings and the body: the version as read, none sent as null, the restrictions in order', () => {
    const a: LayerSettingsInput = { rotationDays: 7, offsetDays: 0, restrictions: [night, { ...night, from: '12:00', to: '13:00' }] };
    expect(sameSettings(a, { ...a })).toBe(true);
    expect(sameSettings(a, { ...a, restrictions: [...a.restrictions].reverse() })).toBe(false);
    expect(sameSettings(a, { ...a, rotationDays: 8 })).toBe(false);
    expect(sameSettings(a, { ...a, offsetDays: 1 })).toBe(false);
    expect(sameSettings(a, { ...a, restrictions: [night] })).toBe(false);
    expect(layerSettingsBody({ rotationDays: 14, offsetDays: 7, restrictions: [] }, a)).toEqual({
      rotation_days: 14,
      offset_days: 7,
      restrictions: null,
      expected: { rotation_days: 7, offset_days: 0, restrictions: [{ type: 'critical_only', from: '00:00', to: '08:00' }, { type: 'critical_only', from: '12:00', to: '13:00' }] },
    });
  });

  it('the answer: every restriction of restriction_list, else the one record; an element it cannot read is left out and marks the layer', () => {
    const layer = { id: 'l-1', kind: 'primary', rotation_days: 7, members: ['a'], offset_days: 0, restrictions: night };
    const schedule = (l: object) => ({ id: 's-1', name: 'B', team: null, timezone: 'UTC', anchor_date: '2030-01-07', handoff_dow: 1, handoff_time: '00:00', layers: [l] });
    const noon = { type: 'critical_only', from: '12:00', to: '13:00' };
    const first = (l: object) => parseSchedule(schedule(l))?.layers[0];
    expect(first({ ...layer, restriction_list: [night, noon] })).toMatchObject({ restrictions: [night, noon] });
    expect(first({ ...layer, restriction_list: [night, noon] })?.restrictionsUnread).toBeUndefined();
    expect(first({ ...layer, restriction_list: [night, { type: 'quiet' }, noon] })).toMatchObject({ restrictions: [night, noon], restrictionsUnread: true });
    expect(first({ ...layer, restriction_list: [night, 'x'] })).toMatchObject({ restrictions: [night], restrictionsUnread: true });
    const eleven = Array.from({ length: MAX_RESTRICTIONS + 1 }, () => night);
    expect(first({ ...layer, restriction_list: eleven })).toMatchObject({ restrictionsUnread: true });
    expect(first({ ...layer, restriction_list: eleven })?.restrictions).toHaveLength(MAX_RESTRICTIONS);
    expect(first(layer)).toMatchObject({ restrictions: [night] });
    expect(first(layer)?.restrictionsUnread).toBeUndefined();
    expect(first({ ...layer, restrictions: { type: 'quiet' } })).toMatchObject({ restrictionsUnread: true });
    expect(first({ ...layer, restrictions: null, restriction_list: [] })?.restrictions).toBeUndefined();
    expect(first({ ...layer, restrictions: null, restriction_list: [] })?.restrictionsUnread).toBeUndefined();
    expect(first({ ...layer, restrictions: null })?.restrictionsUnread).toBeUndefined();
  });
});

describe('the refusals of the API', () => {
  const api = (code: ConstructorParameters<typeof ApiError>[0]['code'], status: number, field?: string) => new ApiError({ code, status, message: 'x', field });

  it('each refusal has its own words; those that may come from changed data read the data again', () => {
    expect(settingsFailure(api('conflict', 409, 'body.expected'), mayHaveBeenApplied)).toEqual({ key: 'settingsConflict', field: null, refresh: true });
    expect(settingsFailure(api('invalid_state', 409, 'body.rotation_days'), mayHaveBeenApplied)).toEqual({ key: 'settingsRefused', field: null, refresh: true });
    expect(settingsFailure(api('invalid_state', 409), mayHaveBeenApplied)).toEqual({ key: 'settingsRefused', field: null, refresh: true });
    // the length and the lag were kept (the controller names `body`): Q-40 is the members', they change first
    expect(settingsFailure(api('invalid_state', 409, 'body'), mayHaveBeenApplied)).toEqual({ key: 'settingsRefusedMembers', field: null, refresh: true });
    expect(settingsFailure(api('validation_failed', 400, 'body.rotation_days'), mayHaveBeenApplied)).toEqual({ key: 'settingsValidation', field: 'rotationDays', refresh: false });
    expect(settingsFailure(api('validation_failed', 400, 'body.offset_days'), mayHaveBeenApplied)).toEqual({ key: 'settingsValidation', field: 'offsetDays', refresh: false });
    expect(settingsFailure(api('validation_failed', 400, 'body.restrictions[3]'), mayHaveBeenApplied)).toEqual({ key: 'settingsValidation', field: 3, refresh: false });
    expect(settingsFailure(api('validation_failed', 400, 'body'), mayHaveBeenApplied)).toEqual({ key: 'settingsValidationGeneric', field: null, refresh: false });
    expect(settingsFailure(api('not_found', 404, 'params.kind'), mayHaveBeenApplied)).toEqual({ key: 'orderGone', field: null, refresh: true });
    for (const code of ['forbidden', 'insufficient_scope', 'env_scope_denied'] as const) expect(settingsFailure(api(code, 403), mayHaveBeenApplied)).toEqual({ key: 'failForbidden', field: null, refresh: false });
    expect(settingsFailure(api('rate_limited', 429), mayHaveBeenApplied)).toEqual({ key: 'failGeneric', field: null, refresh: false });
    expect(settingsFailure(new Error('boom'), mayHaveBeenApplied)).toEqual({ key: 'failGeneric', field: null, refresh: false });
  });

  it('an unknown outcome (5xx, timeout, an unreadable 2xx) may have been applied', () => {
    expect(settingsFailure(api('internal', 503), mayHaveBeenApplied)).toEqual({ key: 'failMaybe', field: null, refresh: true });
    expect(settingsFailure(new ApiError({ code: 'invalid_response', status: 200, message: 'x', mayHaveBeenApplied: true }), mayHaveBeenApplied)).toEqual({ key: 'failMaybe', field: null, refresh: true });
    expect(settingsFailure(Object.assign(new Error('t'), { name: 'TimeoutError' }), mayHaveBeenApplied)).toEqual({ key: 'failMaybe', field: null, refresh: true });
  });

  it('the fields a server path names: bracket and dot indexes; anything else none', () => {
    expect(settingsFieldOf('body.restrictions.1')).toBe(1);
    expect(settingsFieldOf('body.restrictions[0].from')).toBe(0);
    for (const other of [undefined, 'body', 'body.restrictions', 'body.restrictions[x]', 'body.restrictions[123]', 'body.rotation_daysX', 'body.expected', `body.restrictions[1]${'x'.repeat(200)}`]) {
      expect(settingsFieldOf(other), String(other)).toBeNull();
    }
  });
});

// ---- the dialog on the fake source -------------------------------------------------------------------------------------------------

async function openFake(schedules: readonly ScheduleRow[], options: FakeOptions = {}, member: Member = OWNER) {
  const source = createFakeOnCallSource(schedules, SAMPLE_PEOPLE, { now: clock, ...options });
  await renderOnCall(source, member, clock);
  await screen.findByRole('list', { name: member.locale === 'en' ? 'Result' : 'Итог' });
  return source;
}
const dialog = () => screen.getByRole('dialog');
const openSettings = async (layer: 'Основной' | 'Резервный' = 'Основной') => {
  fireEvent.click(screen.getByRole('button', { name: `Настройки смены: слой «${layer}»` }));
  return screen.findByRole('dialog', { name: `Настройки слоя «${layer}»` });
};
const save = () => { fireEvent.click(within(dialog()).getByRole('button', { name: 'Сохранить настройки' })); };
const rotationInput = () => within(dialog()).getByRole<HTMLInputElement>('textbox', { name: 'Смена, дней' });
const restrictionsCard = () => screen.getByRole('region', { name: 'Ограничения' });
const blocks = (row: string) => within(screen.getByRole('list', { name: row })).getAllByRole('listitem');

describe('the dialog (fake source)', () => {
  it('a new shift length is saved with the version read; the board, the tag and "on call now" follow at once', async () => {
    const source = await openFake([PRIMARY_ONLY]);
    expect(screen.getByText('Сейчас дежурит Аня Ковалёва.')).toBeTruthy();
    const weekly = blocks('Основной').length;
    await openSettings();
    expect(rotationInput().value).toBe('7');
    // the reserve's lag is not a field of the primary layer; the handoff of the whole schedule has its own section (T-429)
    expect(within(dialog()).queryByRole('textbox', { name: 'Сдвиг резерва, дней' })).toBeNull();
    expect(within(dialog()).getByRole<HTMLSelectElement>('combobox', { name: 'День передачи смены' }).value).toBe('5');
    expect(within(dialog()).getByRole('button', { name: 'Сохранить настройки' }).hasAttribute('disabled')).toBe(true);
    expect(within(dialog()).getByText('Изменений нет.')).toBeTruthy();
    fireEvent.change(rotationInput(), { target: { value: '1' } });
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(source.state().schedules[0]?.layers[0]).toMatchObject({ rotationDays: 1, offsetDays: 0, restrictions: [night] });
    expect(await screen.findByText('Настройки слоя сохранены.', { selector: 'p' })).toBeTruthy();
    // daily from Friday 27 Nov 10:00: Thursday 3 Dec 12:00 is Igor's (Anna, You, Igor, Mark, Anna, You, Igor)
    await waitFor(() => expect(screen.getByText('Сейчас дежурит Игорь Савин.')).toBeTruthy());
    expect(blocks('Основной').length).toBeGreaterThan(weekly);
    expect(screen.getByText('каждые 1 дн., пт 10:00')).toBeTruthy();
    expect(screen.getByText('ротация 1 дн.')).toBeTruthy();
    expect(source.calls.filter((c) => c === 'settings')).toHaveLength(1);
  });

  it('the windows: shown as stored, removed, added and edited; the restrictions card follows', async () => {
    const source = await openFake([SCHEDULE]);
    expect(within(restrictionsCard()).getByText('С 00:00 до 08:00 только Critical')).toBeTruthy();
    await openSettings();
    const first = within(dialog()).getByRole('group', { name: 'Окно 1' });
    expect(within(first).getByLabelText<HTMLInputElement>('С').value).toBe('00:00');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Убрать окно 1' }));
    expect(within(dialog()).getByText('Окон нет: приходят все алерты.')).toBeTruthy();
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(source.state().schedules[0]?.layers[0]?.restrictions).toBeUndefined();
    expect(await within(restrictionsCard()).findByText('Ограничений нет')).toBeTruthy();
    // the reserve gets a window of its own
    await openSettings('Резервный');
    expect(within(dialog()).getByRole<HTMLInputElement>('textbox', { name: 'Сдвиг резерва, дней' }).value).toBe('7');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Добавить окно' }));
    const added = within(dialog()).getByRole('group', { name: 'Окно 1' });
    fireEvent.change(within(added).getByLabelText('С'), { target: { value: '22:00' } });
    fireEvent.change(within(added).getByLabelText('До'), { target: { value: '06:00' } });
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(source.state().schedules[0]?.layers[1]?.restrictions).toEqual([{ type: 'critical_only', from: '22:00', to: '06:00' }]);
    expect(await within(restrictionsCard()).findByText('Резервный: с 22:00 до 06:00 только Critical')).toBeTruthy();
  });

  it('at most MAX_RESTRICTIONS windows: the add button stops there and says so', async () => {
    await openFake([PRIMARY_ONLY]);
    await openSettings();
    const add = within(dialog()).getByRole('button', { name: 'Добавить окно' });
    for (let i = 1; i < MAX_RESTRICTIONS; i++) fireEvent.click(add);
    expect(within(dialog()).getAllByRole('group', { name: /^Окно/ })).toHaveLength(MAX_RESTRICTIONS);
    expect(add.hasAttribute('disabled')).toBe(true);
    expect(within(dialog()).getByText(`Не больше ${String(MAX_RESTRICTIONS)} окон.`)).toBeTruthy();
  });

  it('a field the form refuses is marked after a try, takes the focus, and nothing is sent', async () => {
    const source = await openFake([PRIMARY_ONLY]);
    await openSettings();
    fireEvent.change(rotationInput(), { target: { value: '0' } });
    save();
    expect(await within(dialog()).findByText('Целое число дней от 1 до 365.')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(rotationInput()));
    fireEvent.change(rotationInput(), { target: { value: '7' } });
    const w = within(dialog()).getByRole('group', { name: 'Окно 1' });
    fireEvent.change(within(w).getByLabelText('До'), { target: { value: '00:00' } });
    save();
    expect(await within(dialog()).findByText('Начало и конец должны различаться.')).toBeTruthy();
    expect(source.calls).not.toContain('settings');
  });

  it('the error of a window is attached to the input it is about (aria-invalid with aria-describedby), the other is left clean', async () => {
    await openFake([PRIMARY_ONLY]);
    await openSettings();
    const w = () => within(dialog()).getByRole('group', { name: 'Окно 1' });
    const from = () => within(w()).getByLabelText<HTMLInputElement>('С');
    const to = () => within(w()).getByLabelText<HTMLInputElement>('До');
    const describedBy = (input: HTMLElement) => (input.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    fireEvent.change(from(), { target: { value: '25:00' } });
    save();
    await waitFor(() => expect(from().getAttribute('aria-invalid')).toBe('true'));
    expect(describedBy(from())).toContain('Укажите время в формате ЧЧ:ММ.');
    expect(to().getAttribute('aria-invalid')).not.toBe('true');
    await waitFor(() => expect(document.activeElement).toBe(from()));
    // the start is fine, the end is the start: the end carries it
    fireEvent.change(from(), { target: { value: '08:00' } });
    fireEvent.change(to(), { target: { value: '08:00' } });
    save();
    await waitFor(() => expect(to().getAttribute('aria-invalid')).toBe('true'));
    expect(describedBy(to())).toContain('Начало и конец должны различаться.');
    expect(from().getAttribute('aria-invalid')).not.toBe('true');
    expect(describedBy(from())).not.toContain('различаться');
  });

  it('Q-40 the schedule already breaks: a change of the windows alone says "change the members first", on the screen and from the server', async () => {
    const broken: ScheduleRow = { ...SCHEDULE, layers: [PRIMARY, { ...RESERVE, offsetDays: 0 }] };
    const source = await openFake([broken]);
    await openSettings();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Убрать окно 1' }));
    expect(await within(dialog()).findByText(/Расписание уже ставит одного человека .* сначала измените состав слоёв/)).toBeTruthy();
    expect(within(dialog()).getByRole('button', { name: 'Сохранить настройки' }).hasAttribute('disabled')).toBe(true);
    expect(source.calls).not.toContain('settings');
    cleanup();
    // the server sees overrides the screen does not: it refuses a windows-only change with `field` `body`
    const failure = new ApiError({ code: 'invalid_state', status: 409, message: 'x', field: 'body' });
    const other = await openFake([PRIMARY_ONLY], { fail: (a) => (a === 'settings' ? failure : null) });
    await openSettings();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Убрать окно 1' }));
    save();
    expect(await within(dialog()).findByText(/Сервер не принял окна: расписание уже ставит одного человека .* сначала измените состав слоёв/)).toBeTruthy();
    expect(other.state().schedules[0]?.layers[0]?.restrictions).toEqual([night]);
  });

  it('Q-40: settings that put one person on both layers cannot be saved; the reason is shown at once', async () => {
    const source = await openFake([SCHEDULE]);
    await openSettings('Резервный');
    fireEvent.change(within(dialog()).getByRole('textbox', { name: 'Сдвиг резерва, дней' }), { target: { value: '0' } });
    expect(await within(dialog()).findByText(/один человек окажется и в основном, и в резервном слое одновременно\. Поменяйте длину смены или сдвиг/)).toBeTruthy();
    expect(within(dialog()).getByRole('button', { name: 'Сохранить настройки' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(within(dialog()).getByRole('textbox', { name: 'Сдвиг резерва, дней' }), { target: { value: '14' } });
    expect(within(dialog()).queryByText(/один человек окажется/)).toBeNull();
    save();
    await waitFor(() => expect(source.state().schedules[0]?.layers[1]?.offsetDays).toBe(14));
  });

  it('somebody changed the settings meanwhile: 409 conflict, the form shows the stored ones and says so; a new save goes', async () => {
    const source = await openFake([PRIMARY_ONLY]);
    await openSettings();
    fireEvent.change(rotationInput(), { target: { value: '3' } });
    // another editor
    await source.updateLayerSettings(PRIMARY_ONLY.id, 'primary', { rotationDays: 14, offsetDays: 0, restrictions: [] }, settingsOf(PRIMARY));
    save();
    expect(await within(dialog()).findByText(/Настройки слоя изменились на сервере/)).toBeTruthy();
    await waitFor(() => expect(rotationInput().value).toBe('14'));
    expect(within(dialog()).queryAllByRole('group', { name: /^Окно/ })).toHaveLength(0);
    fireEvent.change(rotationInput(), { target: { value: '3' } });
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(source.state().schedules[0]?.layers[0]).toMatchObject({ rotationDays: 3 });
    expect(source.calls.filter((c) => c === 'settings')).toHaveLength(3);
  });

  it('refusals of the server: Q-40 seen only there, a field it names, an unknown outcome; the dialog stays for a retry', async () => {
    let failure: Error | null = new ApiError({ code: 'invalid_state', status: 409, message: 'x', field: 'body.rotation_days' });
    const source = await openFake([PRIMARY_ONLY], { fail: (a) => (a === 'settings' ? failure : null) });
    await openSettings();
    fireEvent.change(rotationInput(), { target: { value: '3' } });
    save();
    expect(await within(dialog()).findByText(/Сервер не принял настройки: один человек оказался бы/)).toBeTruthy();
    failure = new ApiError({ code: 'validation_failed', status: 400, message: 'x', field: 'body.restrictions[0]' });
    save();
    expect(await within(dialog()).findByText('Сервер не принял это значение.')).toBeTruthy();
    expect(within(dialog()).getByText('Сервер не принял настройки: проверьте отмеченное поле.')).toBeTruthy();
    failure = new ApiError({ code: 'unavailable', status: 503, message: 'x' });
    save();
    expect(await within(dialog()).findByText(/возможно, изменение уже сохранено/)).toBeTruthy();
    failure = null;
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(source.state().schedules[0]?.layers[0]?.rotationDays).toBe(3);
  });

  it('Cancel and Escape close without sending; a viewer and a limited engineer have no opener', async () => {
    const source = await openFake([SCHEDULE]);
    await openSettings();
    fireEvent.change(rotationInput(), { target: { value: '3' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await openSettings('Резервный');
    fireEvent.keyDown(dialog(), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(source.calls).not.toContain('settings');
    cleanup();
    for (const member of [{ role: 'viewer' }, { role: 'engineer', unrestrictedScope: false }]) {
      await openFake([SCHEDULE], {}, member);
      expect(screen.queryByRole('button', { name: /^Настройки смены: слой/ })).toBeNull();
      cleanup();
    }
  });

  it('English', async () => {
    await openFake([PRIMARY_ONLY], {}, { role: 'owner', locale: 'en' });
    fireEvent.click(screen.getByRole('button', { name: 'Shift settings: the "Primary" layer' }));
    const d = await screen.findByRole('dialog', { name: 'Settings of the "Primary" layer' });
    expect(within(d).getByRole('button', { name: 'Save settings' })).toBeTruthy();
    expect(within(d).getByRole('button', { name: 'Save handoff' })).toBeTruthy();
  });
});

// ---- the real page on the real HTTP source -------------------------------------------------------------------------------------------

const ID = {
  schedule: '0a000000-0000-4000-8000-000000000001',
  layer: '0a000000-0000-4000-8000-000000000002',
  anna: '0a000000-0000-4000-8000-0000000000a1',
  you: '0a000000-0000-4000-8000-0000000000a2',
};
const noon = { type: 'critical_only', from: '12:00', to: '13:00' };

/** An API of one schedule with one primary layer whose `restriction_list` is `list`; a PUT of its settings stores them. */
function httpStub(list: readonly unknown[]) {
  const seen: { method: string; path: string; body: unknown }[] = [];
  let layer = { rotation_days: 7, offset_days: 0, list: [...list] };
  const stored = () => ({
    id: ID.schedule, name: 'Backend', team: null, timezone: 'Europe/Moscow', anchor_date: '2026-11-27', handoff_dow: 5, handoff_time: '10:00',
    layers: [{ id: ID.layer, kind: 'primary', rotation_days: layer.rotation_days, members: [ID.anna, ID.you], offset_days: layer.offset_days, restrictions: layer.list[0] ?? null, restriction_list: layer.list }],
  });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchFn: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://dozor.test');
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    seen.push({ method, path: url.pathname, body });
    const p = url.pathname;
    if (p === '/api/v1/schedules') return Promise.resolve(json(200, [stored()]));
    if (/^\/api\/v1\/orgs\/[^/]+\/members$/.test(p)) {
      return Promise.resolve(json(200, [ID.anna, ID.you].map((user_id, i) => ({ user_id, email: `p${String(i)}@example.com`, name: i === 0 ? 'Аня Ковалёва' : 'Вы', role: 'engineer', env_scope: null, teams: [] }))));
    }
    if (p.endsWith('/timeline')) return Promise.resolve(json(200, { layers: [{ layer_id: ID.layer, kind: 'primary', segments: [{ user_id: ID.anna, starts_at: url.searchParams.get('from'), ends_at: url.searchParams.get('to'), source: 'layer' }] }], warnings: [] }));
    if (p.endsWith('/vacations') || p.endsWith('/overrides')) return Promise.resolve(json(200, []));
    if (p === `/api/v1/schedules/${ID.schedule}/layers/primary/settings` && method === 'PUT') {
      const b = body as { rotation_days: number; offset_days: number; restrictions: unknown[] | null };
      layer = { rotation_days: b.rotation_days, offset_days: b.offset_days, list: b.restrictions ?? [] };
      return Promise.resolve(json(200, stored()));
    }
    return Promise.resolve(json(404, { error: { code: 'not_found', message: `no route ${method} ${p}` } }));
  };
  return { seen, fetchFn };
}

describe('HTTP: the real source', () => {
  it('reads every restriction of restriction_list and sends PUT .../layers/primary/settings with them as the version', async () => {
    const { seen, fetchFn } = httpStub([night, noon]);
    await renderOnCallHttp(fetchFn, OWNER);
    await screen.findByRole('list', { name: 'Итог' });
    expect(within(restrictionsCard()).getByText('С 00:00 до 08:00 только Critical')).toBeTruthy();
    expect(within(restrictionsCard()).getByText('С 12:00 до 13:00 только Critical')).toBeTruthy();
    await openSettings();
    expect(within(dialog()).getAllByRole('group', { name: /^Окно/ })).toHaveLength(2);
    fireEvent.change(rotationInput(), { target: { value: '14' } });
    save();
    await screen.findByText('Настройки слоя сохранены.', { selector: 'p' });
    expect(seen.filter((c) => c.method === 'PUT')).toEqual([
      {
        method: 'PUT',
        path: `/api/v1/schedules/${ID.schedule}/layers/primary/settings`,
        body: { rotation_days: 14, offset_days: 0, restrictions: [night, noon], expected: { rotation_days: 7, offset_days: 0, restrictions: [night, noon] } },
      },
    ]);
    expect(await screen.findByText('каждые 14 дн., пт 10:00')).toBeTruthy();
  });

  it('a restriction this client cannot read: the form is locked with the reason, nothing is sent (no 409 loop)', async () => {
    const { seen, fetchFn } = httpStub([night, { type: 'quiet_hours', days: [6, 7] }]);
    await renderOnCallHttp(fetchFn, OWNER);
    await screen.findByRole('list', { name: 'Итог' });
    await openSettings();
    expect(within(dialog()).getByText(/ограничения, которые это приложение не умеет показать/)).toBeTruthy();
    expect(within(dialog()).getByRole('button', { name: 'Сохранить настройки' }).hasAttribute('disabled')).toBe(true);
    expect(rotationInput().disabled).toBe(true);
    expect(within(dialog()).getByRole('button', { name: 'Добавить окно' }).hasAttribute('disabled')).toBe(true);
    expect(within(dialog()).queryByText('Изменений нет.')).toBeNull();
    fireEvent.submit(within(dialog()).getByRole('form'));
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(seen.filter((c) => c.method === 'PUT')).toEqual([]);
  });
});
