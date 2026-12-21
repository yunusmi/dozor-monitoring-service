// T-386: a new schedule (POST /schedules) from the R1 header and the restored empty-state CTA; adding and removing people of a layer
// (PATCH /schedules/{id}/layers/{kind}). Role gating, the API's refusals in the form, Q-40, focus and Escape.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeOnCallSource, SAMPLE_PEOPLE, SAMPLE_SCHEDULES, type FakeOptions } from './fake';
import { renderOnCall, renderOnCallHttp, type Member } from './harness.test-utils';
import { mayHaveBeenApplied } from './OverrideDialog';
import { checkDraft, createFailure, dayOfDate, fieldOfServer, lastHandoffDate, MAX_LAYER_MEMBERS, wholeDays, zoneOptions, type ScheduleDraft } from './newSchedule';
import { FORM_DEFAULTS } from './ScheduleDialog';
import { createScheduleBody, type ScheduleRow } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
});

// Thursday 2026-12-03 12:00 Moscow.
const NOW = Date.parse('2026-12-03T09:00:00Z');
const clock = () => NOW;
const OWNER: Member = { role: 'owner' };
const SCHEDULE = SAMPLE_SCHEDULES[0];
if (SCHEDULE === undefined) throw new Error('fixture');
const PRIMARY_ONLY: ScheduleRow = { ...SCHEDULE, layers: SCHEDULE.layers.filter((l) => l.kind === 'primary') };
const KNOWN = new Set(SAMPLE_PEOPLE.map((p) => p.id));
const api = (code: ConstructorParameters<typeof ApiError>[0]['code'], status: number, field?: string) => new ApiError({ code, status, message: 'x', field });

const DRAFT: ScheduleDraft = {
  name: 'Backend',
  team: '',
  timezone: 'Europe/Moscow',
  handoffDow: 5,
  handoffTime: '10:00',
  anchorDate: '2026-11-27',
  rotationDays: '7',
  primary: ['u-anna', 'u-you'],
  reserve: false,
  reserveMembers: [],
  offsetDays: '7',
  night: false,
  nightFrom: '00:00',
  nightTo: '08:00',
};
const fieldsOf = (d: Partial<ScheduleDraft>) => checkDraft({ ...DRAFT, ...d }, KNOWN, NOW).fields;

describe('the new-schedule draft (pure)', () => {
  it('a valid draft becomes the input of POST /schedules: trimmed, no team = null, one primary layer with offset 0', () => {
    const check = checkDraft({ ...DRAFT, name: '  Backend  ', team: '  ' }, KNOWN, NOW);
    expect(check.fields).toEqual({});
    expect(check.whole).toBeNull();
    expect(check.input).toEqual({
      name: 'Backend', team: null, timezone: 'Europe/Moscow', anchorDate: '2026-11-27', handoffDow: 5, handoffTime: '10:00',
      layers: [{ kind: 'primary', rotationDays: 7, members: ['u-anna', 'u-you'], offsetDays: 0, restrictions: null }],
    });
  });

  it('the body is the contract (snake_case), with the reserve and the night restriction', () => {
    const input = checkDraft({ ...DRAFT, team: 'Core', reserve: true, reserveMembers: ['u-igor', 'u-mark'], offsetDays: '0', night: true }, KNOWN, NOW).input;
    expect(input).not.toBeNull();
    if (input === null) return;
    expect(createScheduleBody(input)).toEqual({
      name: 'Backend', team: 'Core', timezone: 'Europe/Moscow', anchor_date: '2026-11-27', handoff_dow: 5, handoff_time: '10:00',
      layers: [
        { kind: 'primary', rotation_days: 7, members: ['u-anna', 'u-you'], offset_days: 0, restrictions: [{ type: 'critical_only', from: '00:00', to: '08:00' }] },
        { kind: 'secondary', rotation_days: 7, members: ['u-igor', 'u-mark'], offset_days: 0, restrictions: null },
      ],
    });
  });

  it('each field has its own problem; nothing is sent while there is one', () => {
    expect(fieldsOf({ name: '   ' })).toEqual({ name: 'create_name' });
    expect(fieldsOf({ name: 'я'.repeat(121) })).toEqual({ name: 'create_nameLong' });
    expect(fieldsOf({ team: 'x'.repeat(81) })).toEqual({ team: 'create_team' });
    expect(fieldsOf({ timezone: 'Mars/Olympus' })).toEqual({ timezone: 'create_zone' });
    expect(fieldsOf({ timezone: '' })).toEqual({ timezone: 'create_zone' });
    expect(fieldsOf({ handoffDow: 0 })).toEqual({ handoffDow: 'create_day' });
    expect(fieldsOf({ handoffDow: Number.NaN })).toEqual({ handoffDow: 'create_day' });
    expect(fieldsOf({ handoffTime: '24:00' })).toEqual({ handoffTime: 'create_time' });
    expect(fieldsOf({ handoffTime: '' })).toEqual({ handoffTime: 'create_time' });
    expect(fieldsOf({ anchorDate: '' })).toEqual({ anchorDate: 'create_anchor' });
    expect(fieldsOf({ anchorDate: '2026-02-30' })).toEqual({ anchorDate: 'create_anchor' });
    // Q-32: the anchor falls on the handoff weekday (core anchor_dow_mismatch)
    expect(fieldsOf({ anchorDate: '2026-11-26' })).toEqual({ anchorDate: 'create_anchorDay' });
    expect(fieldsOf({ primary: [] })).toEqual({ primary: 'create_members' });
    expect(fieldsOf({ primary: ['u-anna', 'u-gone'] })).toEqual({ primary: 'create_membersUnknown' });
    expect(fieldsOf({ reserve: true, reserveMembers: [] })).toEqual({ reserveMembers: 'create_members' });
    expect(fieldsOf({ reserve: true, reserveMembers: ['u-igor'], offsetDays: '-1' })).toEqual({ offsetDays: 'create_offset' });
    // the reserve fields do not count while there is no reserve
    expect(fieldsOf({ reserve: false, reserveMembers: [], offsetDays: 'x' })).toEqual({});
    expect(fieldsOf({ night: true, nightFrom: '08:00', nightTo: '08:00' })).toEqual({ night: 'create_nightSame' });
    expect(fieldsOf({ night: true, nightTo: '' })).toEqual({ night: 'create_time' });
    expect(fieldsOf({ night: false, nightTo: '' })).toEqual({});
    expect(checkDraft({ ...DRAFT, name: '' }, KNOWN, NOW).input).toBeNull();
    // the contract is the last gate: what the field checks let through and the server would refuse marks its field
    expect(fieldsOf({ name: 'Back\u0000end' })).toEqual({ name: 'createInvalidField' });
    expect(fieldsOf({ team: 'Co\u0000re' })).toEqual({ team: 'createInvalidField' });
    expect(checkDraft({ ...DRAFT, team: 'Co\u0000re' }, KNOWN, NOW).input).toBeNull();
  });

  it('boundaries: exactly at the limits passes, one past them does not', () => {
    expect(fieldsOf({ name: 'я'.repeat(120) })).toEqual({});
    // a character outside the BMP is one character for the limit, as for the user
    expect(fieldsOf({ name: '😀'.repeat(120) })).toEqual({});
    expect(fieldsOf({ team: 'x'.repeat(80) })).toEqual({});
    for (const [raw, ok] of [['1', true], ['365', true], ['0', false], ['366', false]] as const) expect(fieldsOf({ rotationDays: raw }).rotationDays === undefined, raw).toBe(ok);
    for (const [raw, ok] of [['0', true], ['365', true], ['366', false]] as const) expect(fieldsOf({ reserve: true, reserveMembers: ['u-igor'], offsetDays: raw }).offsetDays === undefined, raw).toBe(ok);
    const many = (n: number) => Array.from({ length: n }, (_, i) => `p-${String(i)}`);
    const known = new Set(many(MAX_LAYER_MEMBERS + 1));
    expect(checkDraft({ ...DRAFT, primary: many(MAX_LAYER_MEMBERS) }, known, NOW).fields).toEqual({});
    expect(checkDraft({ ...DRAFT, primary: many(MAX_LAYER_MEMBERS + 1) }, known, NOW).fields).toEqual({ primary: 'create_membersMany' });
  });

  it('whole days: digits only, no sign, no fraction, no exponent, no leading zero', () => {
    expect(wholeDays('7', 1, 365)).toBe(7);
    expect(wholeDays(' 14 ', 1, 365)).toBe(14);
    for (const bad of ['', ' ', '7.5', '1e1', '+7', '-7', '007', '0x7', 'NaN', 'Infinity', '1000', '٧']) expect(wholeDays(bad, 0, 365), bad).toBeNull();
    expect(wholeDays('0', 0, 365)).toBe(0);
  });

  it('Q-40: one person on both layers at the same time is refused before anything is sent; a lag that keeps them apart passes', () => {
    const same = checkDraft({ ...DRAFT, reserve: true, reserveMembers: ['u-anna', 'u-you'], offsetDays: '0' }, KNOWN, NOW);
    expect(same.whole).toBe('create_samePerson');
    expect(same.input).toBeNull();
    // the R1 sample: the same four people, the reserve one week behind
    const lagged = checkDraft({ ...DRAFT, primary: ['u-anna', 'u-you', 'u-igor', 'u-mark'], reserve: true, reserveMembers: ['u-anna', 'u-you', 'u-igor', 'u-mark'], offsetDays: '7' }, KNOWN, NOW);
    expect(lagged.whole).toBeNull();
    expect(lagged.input?.layers[1]?.offsetDays).toBe(7);
    // one person alone in both layers is on both whatever the lag
    expect(checkDraft({ ...DRAFT, primary: ['u-anna'], reserve: true, reserveMembers: ['u-anna'], offsetDays: '3' }, KNOWN, NOW).whole).toBe('create_samePerson');
  });

  it('the start date: the last handoff weekday on or before today in the zone of the schedule', () => {
    expect(lastHandoffDate(NOW, 'Europe/Moscow', 5)).toBe('2026-11-27');
    expect(lastHandoffDate(NOW, 'Europe/Moscow', 4)).toBe('2026-12-03'); // today is the handoff day
    expect(lastHandoffDate(NOW, 'Europe/Moscow', 1)).toBe('2026-11-30');
    // 22:00 UTC on Thursday is already Friday in Moscow
    const late = Date.parse('2026-12-03T22:00:00Z');
    expect(lastHandoffDate(late, 'Europe/Moscow', 5)).toBe('2026-12-04');
    expect(lastHandoffDate(late, 'UTC', 5)).toBe('2026-11-27');
    expect(lastHandoffDate(NOW, 'Mars/Olympus', 5)).toBeNull();
    expect(dayOfDate('1969-12-31')).toBeNull();
    expect(dayOfDate('2026-1-01')).toBeNull();
  });

  it('the zone list holds the current zone even when the browser does not list it', () => {
    expect(zoneOptions('Europe/Moscow')).toContain('Europe/Moscow');
    expect(zoneOptions('Etc/GMT-3')[0]).toBe('Etc/GMT-3');
    expect(zoneOptions('')).not.toContain('');
  });
});

describe('the refusals of POST /schedules', () => {
  const both = ['primary', 'secondary'] as const;

  it('a server path names its field; the layer index is the order the layers were sent in', () => {
    expect(fieldOfServer('body.name', both)).toBe('name');
    expect(fieldOfServer('body.team', both)).toBe('team');
    expect(fieldOfServer('body.timezone', both)).toBe('timezone');
    expect(fieldOfServer('body.anchor_date', both)).toBe('anchorDate');
    expect(fieldOfServer('body.handoff_dow', both)).toBe('handoffDow');
    expect(fieldOfServer('body.handoff_time', both)).toBe('handoffTime');
    expect(fieldOfServer('body.layers[0].members[3]', both)).toBe('primary');
    expect(fieldOfServer('body.layers[1].members', both)).toBe('reserveMembers');
    expect(fieldOfServer('body.layers[1].rotation_days', both)).toBe('rotationDays');
    expect(fieldOfServer('body.layers[1].offset_days', both)).toBe('offsetDays');
    expect(fieldOfServer('body.layers[0].restrictions[0]', both)).toBe('night');
    expect(fieldOfServer('body.layers[0].restrictions', both)).toBe('night');
    // the segment form of the contract pipe names the same fields
    expect(fieldOfServer('body.layers.0.members.3', both)).toBe('primary');
    expect(fieldOfServer('body.layers.1.members', both)).toBe('reserveMembers');
    expect(fieldOfServer('body.layers.1.offset_days', both)).toBe('offsetDays');
    expect(fieldOfServer('body.layers.0.restrictions.0.from', both)).toBe('night');
    expect(fieldOfServer('body.anchor_date', both)).toBe('anchorDate');
    expect(fieldOfServer('body.layers.2.members.0', both)).toBeNull();
    expect(fieldOfServer('body.namex', both)).toBeNull();
    expect(fieldOfServer(`body.name${'.x'.repeat(200)}`, both)).toBeNull();
    // nothing to mark: the whole list (Q-40), a layer that was not sent, the primary offset (always 0), an unknown path, none
    for (const f of ['body.layers', 'body.layers[2].members[0]', 'body.layers[1].members[0]x', 'body.layers[0].offset_days', 'body.layers[0].kind', 'body.zzz', 'query.x', 'body', '', undefined]) {
      expect(fieldOfServer(f, f === 'body.layers[1].members[0]x' ? ['primary'] : both), String(f)).toBeNull();
    }
  });

  it('each refusal has its words; only an unknown outcome reads the list again', () => {
    const fail = (e: unknown) => createFailure(e, both, mayHaveBeenApplied);
    expect(fail(api('validation_failed', 400, 'body.name'))).toEqual({ key: 'createValidationField', field: { name: 'name', key: 'createServerField' }, refresh: false });
    expect(fail(api('validation_failed', 400, 'body.layers[1].members[0]'))).toEqual({ key: 'createValidationField', field: { name: 'reserveMembers', key: 'createServerMembers' }, refresh: false });
    expect(fail(api('validation_failed', 400, 'body.layers[0].members'))).toEqual({ key: 'createValidationField', field: { name: 'primary', key: 'createServerField' }, refresh: false });
    // a malformed id from the contract pipe marks the people of the layer, without claiming somebody left the company
    expect(fail(api('validation_failed', 400, 'body.layers.0.members.1'))).toEqual({ key: 'createValidationField', field: { name: 'primary', key: 'createServerField' }, refresh: false });
    // the key of the action met another request (still running, or with an edited body after an unknown outcome): may exist already
    for (const code of ['idempotency_conflict', 'idempotency_in_progress'] as const) expect(fail(api(code, 409))).toEqual({ key: 'createMaybe', field: null, refresh: true });
    expect(fail(api('validation_failed', 400))).toEqual({ key: 'createValidation', field: null, refresh: false });
    expect(fail(api('invalid_state', 409, 'body.layers'))).toEqual({ key: 'createRefusedSamePerson', field: null, refresh: false });
    expect(fail(api('limit_reached', 409))).toEqual({ key: 'createLimit', field: null, refresh: false });
    for (const code of ['forbidden', 'insufficient_scope', 'env_scope_denied'] as const) expect(fail(api(code, 403))).toEqual({ key: 'failForbidden', field: null, refresh: false });
    expect(fail(api('internal', 503))).toEqual({ key: 'createMaybe', field: null, refresh: true });
    expect(fail(Object.assign(new Error('t'), { name: 'TimeoutError' }))).toEqual({ key: 'createMaybe', field: null, refresh: true });
    expect(fail(api('rate_limited', 429))).toEqual({ key: 'failGeneric', field: null, refresh: false });
    expect(fail(undefined)).toEqual({ key: 'failGeneric', field: null, refresh: false });
  });
});

// ---- the screen -----------------------------------------------------------------------------------------------------------------

async function openWith(schedules: readonly ScheduleRow[], member: Member = OWNER, options: FakeOptions = {}) {
  const source = createFakeOnCallSource(schedules, SAMPLE_PEOPLE, { now: clock, ...options });
  await renderOnCall(source, member, clock);
  await screen.findByRole('heading', { name: member.locale === 'en' ? 'On-call' : 'Дежурства', level: 1 });
  if (schedules.length > 0) await screen.findByRole('list', { name: member.locale === 'en' ? 'Result' : 'Итог' });
  else await screen.findByRole('heading', { name: member.locale === 'en' ? 'On-call is not set up' : 'Дежурства не настроены' });
  return source;
}
const dialog = () => screen.getByRole('dialog', { name: 'Новое расписание' });
const idOf = (name: string) => SAMPLE_PEOPLE.find((p) => p.name === name)?.id ?? '';
function addTo(scope: HTMLElement, label: string, person: string) {
  const pick = within(scope).getByRole('combobox', { name: label });
  fireEvent.change(pick, { target: { value: idOf(person) } });
  const row = pick.closest('.oncall-add-row');
  if (!(row instanceof HTMLElement)) throw new Error('no add row');
  fireEvent.click(within(row).getByRole('button', { name: 'Добавить' }));
}
function fill(name: string, people: readonly string[]) {
  fireEvent.change(within(dialog()).getByRole('textbox', { name: 'Название' }), { target: { value: name } });
  for (const p of people) addTo(dialog(), 'Добавить в слой «Основной»', p);
}
const submit = () => { fireEvent.click(within(dialog()).getByRole('button', { name: 'Создать расписание' })); };
const chipNames = (n = 0) => [...([...document.querySelectorAll('.oncall-rotation')][n]?.querySelectorAll('.oncall-chip-name') ?? [])].map((e) => e.textContent);

describe('role gating', () => {
  it('a viewer and a member limited to some environments get neither the header button nor the empty-state CTA', async () => {
    for (const member of [{ role: 'viewer' }, { role: 'admin', unrestrictedScope: false }] satisfies Member[]) {
      await openWith([SCHEDULE], member);
      expect(screen.queryByRole('button', { name: 'Новое расписание' })).toBeNull();
      expect(screen.queryByRole('button', { name: /^Убрать / })).toBeNull();
      expect(screen.queryByRole('combobox', { name: /^Добавить в/ })).toBeNull();
      cleanup();
      await openWith([], member);
      expect(screen.queryByRole('button', { name: 'Создать расписание' })).toBeNull();
      expect(screen.getByText(/Расписание создаёт инженер или администратор/)).toBeTruthy();
      cleanup();
    }
  });

  it('an engineer without a limit gets both: the header button next to «Подмена», the CTA on an empty list (and not both at once)', async () => {
    await openWith([SCHEDULE], { role: 'engineer' });
    const button = screen.getByRole('button', { name: 'Новое расписание' });
    expect(button.textContent).toBe('Расписание');
    expect(screen.getByRole('button', { name: 'Подмена' })).toBeTruthy();
    cleanup();
    await openWith([], { role: 'engineer' });
    expect(screen.getByRole('button', { name: 'Создать расписание' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Новое расписание' })).toBeNull();
  });
});

describe('the new-schedule dialog', () => {
  it('the restored CTA opens the dialog; Escape closes it and the focus is back on the CTA', async () => {
    await openWith([]);
    const cta = screen.getByRole('button', { name: 'Создать расписание' });
    cta.focus();
    fireEvent.click(cta);
    const d = dialog();
    // the first field takes the focus; every control has a visible label
    expect(document.activeElement).toBe(within(d).getByRole('textbox', { name: 'Название' }));
    for (const name of ['Название', 'Команда', 'Смена, дней']) expect(within(d).getByRole('textbox', { name })).toBeTruthy();
    for (const name of ['Часовой пояс', 'День передачи смены', 'Добавить в слой «Основной»']) expect(within(d).getByRole('combobox', { name })).toBeTruthy();
    expect(within(d).getByLabelText('Время передачи')).toBeTruthy();
    expect(within(d).getByLabelText('Начало ротации')).toBeTruthy();
    expect(within(d).getByRole('group', { name: 'Основной слой' })).toBeTruthy();
    fireEvent.keyDown(d, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Создать расписание' }));
  });

  it('Cancel closes it and returns the focus to the header button; nothing is sent', async () => {
    const source = await openWith([SCHEDULE]);
    const button = screen.getByRole('button', { name: 'Новое расписание' });
    button.focus();
    fireEvent.click(button);
    fill('Frontend', ['Вы']);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Отмена' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(source.calls).not.toContain('create');
  });

  it('prefills the mockup values: Friday 10:00, a 7-day shift, the start on the last Friday in the viewer zone', async () => {
    await openWith([]);
    fireEvent.click(screen.getByRole('button', { name: 'Создать расписание' }));
    const d = dialog();
    expect(within(d).getByRole<HTMLSelectElement>('combobox', { name: 'Часовой пояс' }).value).toBe('Europe/Moscow');
    expect(within(d).getByRole<HTMLSelectElement>('combobox', { name: 'День передачи смены' }).value).toBe(String(FORM_DEFAULTS.handoffDow));
    expect(within(d).getByLabelText<HTMLInputElement>('Время передачи').value).toBe('10:00');
    expect(within(d).getByLabelText<HTMLInputElement>('Начало ротации').value).toBe('2026-11-27');
    expect(within(d).getByRole<HTMLInputElement>('textbox', { name: 'Смена, дней' }).value).toBe('7');
    // the start follows the handoff day until the user picks one
    fireEvent.change(within(d).getByRole('combobox', { name: 'День передачи смены' }), { target: { value: '1' } });
    expect(within(d).getByLabelText<HTMLInputElement>('Начало ротации').value).toBe('2026-11-30');
    fireEvent.change(within(d).getByLabelText('Начало ротации'), { target: { value: '2026-12-07' } });
    fireEvent.change(within(d).getByRole('combobox', { name: 'День передачи смены' }), { target: { value: '2' } });
    expect(within(d).getByLabelText<HTMLInputElement>('Начало ротации').value).toBe('2026-12-07');
  });

  it('creates the schedule from the empty state: the input sent, the schedule shown at once, announced, focus on the title', async () => {
    const source = await openWith([]);
    fireEvent.click(screen.getByRole('button', { name: 'Создать расписание' }));
    fill('  Платформа  ', ['Игорь Савин', 'Марк Лебедев']);
    // the order of the list is the rotation order; a person once added is no longer offered
    const list = within(dialog()).getByRole('list', { name: 'Участники слоя «Основной» по порядку' });
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Игорь Савин', 'Марк Лебедев']);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Сдвинуть Марк Лебедев раньше' }));
    expect([...within(dialog()).getByRole('combobox', { name: 'Добавить в слой «Основной»' }).querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Выберите человека', 'Аня Ковалёва', 'Вы']);
    submit();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(source.state().schedules).toHaveLength(1);
    expect(source.state().schedules[0]).toMatchObject({ name: 'Платформа', team: null, timezone: 'Europe/Moscow', anchorDate: '2026-11-27', handoffDow: 5, handoffTime: '10:00', layers: [{ kind: 'primary', rotationDays: 7, members: ['u-mark', 'u-igor'], offsetDays: 0 }] });
    await screen.findByRole('list', { name: 'Итог' });
    expect(screen.getByText('Платформа')).toBeTruthy();
    expect(screen.getByText('Расписание «Платформа» создано.', { selector: 'p' })).toBeTruthy();
    // the CTA is gone with the empty state: the focus is on the title, not lost on the page
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Дежурства', level: 1 }));
  });

  it('creates a second schedule from the header and switches to it; focus back on the header button', async () => {
    const source = await openWith([PRIMARY_ONLY]);
    const button = screen.getByRole('button', { name: 'Новое расписание' });
    button.focus();
    fireEvent.click(button);
    fill('Frontend', ['Вы']);
    fireEvent.change(within(dialog()).getByRole('textbox', { name: 'Команда' }), { target: { value: 'Web' } });
    fireEvent.click(within(dialog()).getByRole('checkbox', { name: 'В это время только Critical' }));
    submit();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(source.state().schedules[1]?.layers[0]?.restrictions).toEqual([{ type: 'critical_only', from: '00:00', to: '08:00' }]);
    expect(source.state().schedules[1]?.team).toBe('Web');
    const switcher = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Расписание' });
    expect(switcher.selectedOptions[0]?.textContent).toBe('Frontend');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Новое расписание' }));
  });

  it('a try with problems marks every field, focuses the first one and sends nothing', async () => {
    const source = await openWith([]);
    fireEvent.click(screen.getByRole('button', { name: 'Создать расписание' }));
    fireEvent.change(within(dialog()).getByRole('textbox', { name: 'Смена, дней' }), { target: { value: '0' } });
    submit();
    const name = within(dialog()).getByRole('textbox', { name: 'Название' });
    await waitFor(() => expect(document.activeElement).toBe(name));
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(within(dialog()).getByText('Введите название.')).toBeTruthy();
    expect(within(dialog()).getByText('Целое число дней от 1 до 365.')).toBeTruthy();
    expect(within(dialog()).getByText('Добавьте хотя бы одного человека.')).toBeTruthy();
    expect(within(dialog()).getByRole('combobox', { name: 'Добавить в слой «Основной»' }).getAttribute('aria-invalid')).toBe('true');
    expect(source.calls).not.toContain('create');
  });

  it('a start date off the handoff day is refused at its field (Q-32)', async () => {
    const source = await openWith([]);
    fireEvent.click(screen.getByRole('button', { name: 'Создать расписание' }));
    fill('Backend', ['Вы']);
    fireEvent.change(within(dialog()).getByLabelText('Начало ротации'), { target: { value: '2026-11-26' } });
    submit();
    await waitFor(() => expect(document.activeElement).toBe(within(dialog()).getByLabelText('Начало ротации')));
    expect(within(dialog()).getByText('Дата должна приходиться на день передачи смены.')).toBeTruthy();
    expect(source.calls).not.toContain('create');
  });

  it('Q-40: the same people in the reserve without a lag are refused in the form, nothing is sent; a lag fixes it', async () => {
    const source = await openWith([]);
    fireEvent.click(screen.getByRole('button', { name: 'Создать расписание' }));
    fill('Backend', ['Вы', 'Игорь Савин']);
    fireEvent.click(within(dialog()).getByRole('checkbox', { name: 'Резервный слой' }));
    const reserve = within(dialog()).getByRole('group', { name: 'Резервный слой' });
    addTo(reserve, 'Добавить в слой «Резервный»', 'Вы');
    addTo(reserve, 'Добавить в слой «Резервный»', 'Игорь Савин');
    fireEvent.change(within(reserve).getByRole('textbox', { name: 'Сдвиг резерва, дней' }), { target: { value: '0' } });
    const alert = await within(dialog()).findByRole('alert');
    expect(alert.textContent).toMatch(/один человек окажется и в основном, и в резервном слое одновременно/);
    submit();
    expect(source.calls).not.toContain('create');
    fireEvent.change(within(reserve).getByRole('textbox', { name: 'Сдвиг резерва, дней' }), { target: { value: '7' } });
    await waitFor(() => expect(within(dialog()).queryByRole('alert')).toBeNull());
    submit();
    await waitFor(() => expect(source.calls).toContain('create'));
    expect(source.state().schedules[0]?.layers[1]).toMatchObject({ kind: 'secondary', members: ['u-you', 'u-igor'], offsetDays: 7, rotationDays: 7 });
  });

  it('Q-40 refused by the server (409): the reason in the form, the dialog stays for a change', async () => {
    const source = await openWith([], OWNER, { fail: (a) => (a === 'create' ? api('invalid_state', 409, 'body.layers') : null) });
    fireEvent.click(screen.getByRole('button', { name: 'Создать расписание' }));
    fill('Backend', ['Вы']);
    submit();
    expect(await within(dialog()).findByText(/Сервер не принял расписание: один человек оказался бы/)).toBeTruthy();
    expect(source.calls.filter((c) => c === 'create')).toHaveLength(1);
  });

  it('a validation error of the API is shown at the field it names, focused; editing the field clears it', async () => {
    let refuse: ApiError | null = api('validation_failed', 400, 'body.name');
    const source = await openWith([], OWNER, { fail: (a) => (a === 'create' ? refuse : null) });
    fireEvent.click(screen.getByRole('button', { name: 'Создать расписание' }));
    fill('Backend', ['Вы']);
    submit();
    expect(await within(dialog()).findByText('Сервер не принял данные: проверьте отмеченное поле.')).toBeTruthy();
    const name = within(dialog()).getByRole('textbox', { name: 'Название' });
    await waitFor(() => expect(document.activeElement).toBe(name));
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(within(dialog()).getByText('Сервер не принял это значение.')).toBeTruthy();
    fireEvent.change(name, { target: { value: 'Backend 2' } });
    expect(name.getAttribute('aria-invalid')).toBeNull();
    // a person the server does not know (left meanwhile): the members of that layer
    refuse = api('validation_failed', 400, 'body.layers[0].members[0]');
    submit();
    expect(await within(dialog()).findByText('Сервер не принял состав: кого-то из этих людей нет в компании.')).toBeTruthy();
    expect(within(dialog()).getByRole('combobox', { name: 'Добавить в слой «Основной»' }).getAttribute('aria-invalid')).toBe('true');
    expect(source.state().schedules).toHaveLength(0);
  });

  it('other refusals: forbidden, the limit; an unknown outcome reads the list again and keeps the dialog', async () => {
    let refuse: Error = api('forbidden', 403);
    const source = await openWith([], OWNER, { fail: (a) => (a === 'create' ? refuse : null) });
    fireEvent.click(screen.getByRole('button', { name: 'Создать расписание' }));
    fill('Backend', ['Вы']);
    submit();
    expect(await within(dialog()).findByText('Недостаточно прав для этого действия.')).toBeTruthy();
    refuse = api('limit_reached', 409);
    submit();
    expect(await within(dialog()).findByText('Достигнут предел числа расписаний компании.')).toBeTruthy();
    const lists = source.calls.filter((c) => c === 'list').length;
    refuse = api('internal', 503);
    submit();
    expect(await within(dialog()).findByText(/возможно, расписание уже создано/)).toBeTruthy();
    await waitFor(() => expect(source.calls.filter((c) => c === 'list').length).toBeGreaterThan(lists));
    expect(dialog()).toBeTruthy();
  });

  it('English', async () => {
    await openWith([], { role: 'owner', locale: 'en' });
    fireEvent.click(screen.getByRole('button', { name: 'Create a schedule' }));
    const d = screen.getByRole('dialog', { name: 'New schedule' });
    expect(within(d).getByRole('textbox', { name: 'Name' })).toBeTruthy();
    expect(within(d).getByRole('button', { name: 'Create schedule' })).toBeTruthy();
    expect(within(d).getByRole('combobox', { name: 'Add to the "Primary" layer' })).toBeTruthy();
  });
});

describe('adding and removing people of a layer (PATCH /schedules/{id}/layers/{kind})', () => {
  it('adds a person at the end and removes one; the whole list is saved in one PATCH', async () => {
    // everybody of the company is in the layer already: nothing to add, no picker
    await openWith([PRIMARY_ONLY]);
    expect(screen.queryByRole('combobox', { name: 'Добавить в ротацию' })).toBeNull();
    cleanup();
    const small: ScheduleRow = { ...PRIMARY_ONLY, layers: [{ kind: 'primary', rotationDays: 7, members: ['u-anna', 'u-you'], offsetDays: 0 }] };
    const s2 = await openWith([small]);
    // only the people not in the layer are offered
    expect([...screen.getByRole('combobox', { name: 'Добавить в ротацию' }).querySelectorAll('option')].map((o) => o.value)).toEqual(['', 'u-igor', 'u-mark']);
    addTo(document.body, 'Добавить в ротацию', 'Игорь Савин');
    expect(chipNames()).toEqual(['Аня Ковалёва', 'Вы', 'Игорь Савин']);
    expect(screen.getByText('В конец ротации добавлен участник: Игорь Савин.')).toBeTruthy();
    // the picker is empty again and keeps the focus
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Добавить в ротацию' }));
    fireEvent.click(screen.getByRole('button', { name: 'Убрать Аня Ковалёва' }));
    expect(chipNames()).toEqual(['Вы', 'Игорь Савин']);
    // the focus goes to the remove button of the person now in that place
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Убрать Вы' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    await waitFor(() => expect(s2.state().schedules[0]?.layers[0]?.members).toEqual(['u-you', 'u-igor']));
    expect(s2.calls.filter((c) => c === 'reorder')).toHaveLength(1);
    await screen.findByText('Ротация сохранена.', { selector: 'p' });
  });

  it('a person who left meanwhile is refused by the PATCH (400 at body.members[i]): said so, the data read again, the draft kept', async () => {
    const small: ScheduleRow = { ...PRIMARY_ONLY, layers: [{ kind: 'primary', rotationDays: 7, members: ['u-anna', 'u-you'], offsetDays: 0 }] };
    const source = await openWith([small], OWNER, { fail: (a) => (a === 'reorder' ? api('validation_failed', 400, 'body.members[2]') : null) });
    addTo(document.body, 'Добавить в ротацию', 'Марк Лебедев');
    const lists = source.calls.filter((c) => c === 'list').length;
    const people = source.calls.filter((c) => c === 'people').length;
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить ротацию' }));
    const banner = await screen.findByText('Сервер не принял порядок: в нём есть человек, которого нет в компании. Данные обновлены.');
    expect(banner.closest('[role="alert"]')).not.toBeNull();
    // the list and the people are read again (the person may be gone from the picker now); the draft stays for a change
    await waitFor(() => expect(source.calls.filter((c) => c === 'list').length).toBeGreaterThan(lists));
    await waitFor(() => expect(source.calls.filter((c) => c === 'people').length).toBeGreaterThan(people));
    expect(chipNames()).toEqual(['Аня Ковалёва', 'Вы', 'Марк Лебедев']);
    expect(screen.getByRole('button', { name: 'Убрать Марк Лебедев' })).toBeTruthy();
    expect(source.state().schedules[0]?.layers[0]?.members).toEqual(['u-anna', 'u-you']);
  });

  it('the last person cannot be removed; Cancel brings the saved list back', async () => {
    const one: ScheduleRow = { ...PRIMARY_ONLY, layers: [{ kind: 'primary', rotationDays: 7, members: ['u-anna', 'u-you'], offsetDays: 0 }] };
    const source = await openWith([one]);
    fireEvent.click(screen.getByRole('button', { name: 'Убрать Аня Ковалёва' }));
    const last = screen.getByRole<HTMLButtonElement>('button', { name: 'Убрать Вы' });
    expect(last.disabled).toBe(true);
    expect(screen.getByText('В слое должен остаться хотя бы один человек.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Отменить' }));
    expect(chipNames()).toEqual(['Аня Ковалёва', 'Вы']);
    expect(source.calls).not.toContain('reorder');
  });

  it('Q-40: adding to the primary layer a person who is in the reserve at that time blocks Save', async () => {
    // primary [you], reserve [igor]: adding Igor to the primary puts him on both in his primary week
    const pair: ScheduleRow = {
      ...SCHEDULE,
      layers: [
        { kind: 'primary', rotationDays: 7, members: ['u-you'], offsetDays: 0 },
        { kind: 'secondary', rotationDays: 7, members: ['u-igor'], offsetDays: 0 },
      ],
    };
    const source = await openWith([pair]);
    await waitFor(() => expect(source.calls.filter((c) => c === 'vacations')).toHaveLength(2));
    addTo(document.body, 'Добавить в слой «Основной»', 'Игорь Савин');
    expect(await screen.findByText(/С таким порядком один человек окажется и в основном, и в резервном/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Сохранить ротацию' }).disabled).toBe(true);
    expect(source.calls).not.toContain('reorder');
  });
});

// ---- the real HTTP source -------------------------------------------------------------------------------------------------------

const ID = {
  schedule: '0b000000-0000-4000-8000-000000000001',
  layer: '0b000000-0000-4000-8000-000000000002',
  anna: '0b000000-0000-4000-8000-0000000000a1',
  you: '0b000000-0000-4000-8000-0000000000a2',
  igor: '0b000000-0000-4000-8000-0000000000a3',
};
const member = (user_id: string, name: string) => ({ user_id, email: `${user_id.slice(-2)}@example.com`, name, role: 'engineer', env_scope: null, teams: [] });
interface Seen { method: string; path: string; body: unknown; key: string | null }

/**
 * A tiny API of R1. POST /schedules is idempotent as the real one: a key seen before answers its stored schedule again and stores
 * nothing. `create(n)` decides the n-th POST: a status, or 'stored-503' (stored, but the answer is lost as a 503).
 */
function server(create: (n: number) => number | 'stored-503') {
  const seen: Seen[] = [];
  let stored: { id: string }[] = [];
  const byKey = new Map<string, { id: string }>();
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchFn: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://dozor.test');
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const headers = new Headers(init?.headers);
    seen.push({ method, path: url.pathname, body, key: headers.get('Idempotency-Key') });
    const p = url.pathname;
    if (p === '/api/v1/schedules' && method === 'GET') return Promise.resolve(json(200, stored));
    if (p === '/api/v1/schedules' && method === 'POST') {
      const key = headers.get('Idempotency-Key') ?? '';
      const replay = byKey.get(key);
      if (replay !== undefined) return Promise.resolve(json(201, replay));
      const status = create(seen.filter((s) => s.method === 'POST').length);
      if (status !== 201 && status !== 'stored-503') return Promise.resolve(json(status, { error: { code: status === 503 ? 'unavailable' : 'validation_failed', message: 'm', field: 'body.timezone' } }));
      const b = body as { layers: { kind: string; rotation_days: number; members: string[]; offset_days: number; restrictions: unknown }[] } & Record<string, unknown>;
      // the first schedule has the id the timeline answers for; a second one (a duplicate) gets another
      const id = stored.length === 0 ? ID.schedule : `0b000000-0000-4000-8000-00000000000${String(stored.length + 2)}`;
      const row = { id, name: b['name'], team: b['team'], timezone: b['timezone'], anchor_date: b['anchor_date'], handoff_dow: b['handoff_dow'], handoff_time: b['handoff_time'], layers: b.layers.map((l) => ({ id: ID.layer, ...l, restriction_list: [] })) };
      stored = [...stored, row];
      byKey.set(key, row);
      return Promise.resolve(status === 'stored-503' ? json(503, { error: { code: 'unavailable', message: 'm' } }) : json(201, row));
    }
    if (/^\/api\/v1\/orgs\/[^/]+\/members$/.test(p)) return Promise.resolve(json(200, [member(ID.anna, 'Аня Ковалёва'), member(ID.you, 'Вы'), member(ID.igor, 'Игорь Савин')]));
    if (p === `/api/v1/schedules/${ID.schedule}/timeline`) {
      const seg = { user_id: ID.igor, starts_at: url.searchParams.get('from'), ends_at: url.searchParams.get('to'), source: 'layer' };
      return Promise.resolve(json(200, { layers: [{ layer_id: ID.layer, kind: 'primary', segments: [seg] }], warnings: [] }));
    }
    if (p === `/api/v1/schedules/${ID.schedule}/vacations`) return Promise.resolve(json(200, []));
    return Promise.resolve(json(404, { error: { code: 'not_found', message: `no route ${method} ${p}` } }));
  };
  return { fetchFn, seen, stored: () => stored };
}

describe('HTTP: POST /schedules', () => {
  it('stored but answered 503 from the empty state: the refresh brings the schedule, the dialog keeps its key, draft and banner; the retry stores nothing new', async () => {
    const s = server((n) => (n === 1 ? 'stored-503' : 201));
    await renderOnCallHttp(s.fetchFn, OWNER);
    fireEvent.click(await screen.findByRole('button', { name: 'Создать расписание' }));
    fireEvent.change(within(dialog()).getByRole('textbox', { name: 'Название' }), { target: { value: 'Backend' } });
    fireEvent.change(within(dialog()).getByRole('combobox', { name: 'Добавить в слой «Основной»' }), { target: { value: ID.you } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Добавить' }));
    const opened = dialog();
    submit();
    expect(await within(dialog()).findByText(/возможно, расписание уже создано/)).toBeTruthy();
    // the refresh brings the stored schedule: the page leaves the empty state behind the dialog
    await waitFor(() => expect(document.querySelector('.oncall-name')?.textContent).toBe('Backend'));
    expect(document.querySelector('.states-empty')).toBeNull();
    // the same dialog: not remounted, so the draft and the banner are still there
    expect(dialog()).toBe(opened);
    expect(within(dialog()).getByText(/возможно, расписание уже создано/)).toBeTruthy();
    expect(within(dialog()).getByRole<HTMLInputElement>('textbox', { name: 'Название' }).value).toBe('Backend');
    expect(within(within(dialog()).getByRole('list', { name: 'Участники слоя «Основной» по порядку' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Вы']);
    submit();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const posts = s.seen.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[1]?.key).toBe(posts[0]?.key);
    expect(s.stored()).toHaveLength(1);
    // one schedule: its name, no switcher
    expect(screen.queryByRole('combobox', { name: 'Расписание' })).toBeNull();
    expect(screen.getByText('Расписание «Backend» создано.', { selector: 'p' })).toBeTruthy();
  });

  it('sends the contract body with an Idempotency-Key, keeps the key for the retry of an unknown outcome, shows the stored schedule', async () => {
    const s = server((n) => (n === 1 ? 503 : 201));
    await renderOnCallHttp(s.fetchFn, OWNER);
    fireEvent.click(await screen.findByRole('button', { name: 'Создать расписание' }));
    fireEvent.change(within(dialog()).getByRole('textbox', { name: 'Название' }), { target: { value: 'Backend' } });
    for (const id of [ID.igor, ID.anna]) {
      fireEvent.change(within(dialog()).getByRole('combobox', { name: 'Добавить в слой «Основной»' }), { target: { value: id } });
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Добавить' }));
    }
    submit();
    expect(await within(dialog()).findByText(/возможно, расписание уже создано/)).toBeTruthy();
    submit();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const posts = s.seen.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0]?.path).toBe('/api/v1/schedules');
    expect(posts[0]?.key).toMatch(/.+/);
    expect(posts[1]?.key).toBe(posts[0]?.key);
    expect(posts[0]?.body).toEqual({
      name: 'Backend', team: null, timezone: 'Europe/Moscow', anchor_date: lastHandoffDate(Date.now(), 'Europe/Moscow', 5), handoff_dow: 5, handoff_time: '10:00',
      layers: [{ kind: 'primary', rotation_days: 7, members: [ID.igor, ID.anna], offset_days: 0, restrictions: null }],
    });
    await screen.findByRole('list', { name: 'Итог' });
    expect(chipNames()).toEqual(['Игорь Савин', 'Аня Ковалёва']);
  });

  it('a field refusal of the API (400 at body.timezone) marks the zone; a definite refusal renews the key', async () => {
    const s = server((n) => (n === 1 ? 400 : 201));
    await renderOnCallHttp(s.fetchFn, OWNER);
    fireEvent.click(await screen.findByRole('button', { name: 'Создать расписание' }));
    fireEvent.change(within(dialog()).getByRole('textbox', { name: 'Название' }), { target: { value: 'Backend' } });
    fireEvent.change(within(dialog()).getByRole('combobox', { name: 'Добавить в слой «Основной»' }), { target: { value: ID.you } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Добавить' }));
    submit();
    const zone = within(dialog()).getByRole('combobox', { name: 'Часовой пояс' });
    await waitFor(() => expect(zone.getAttribute('aria-invalid')).toBe('true'));
    expect(within(dialog()).getByText('Сервер не принял это значение.')).toBeTruthy();
    submit();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const posts = s.seen.filter((c) => c.method === 'POST');
    expect(posts[1]?.key).not.toBe(posts[0]?.key);
  });
});
