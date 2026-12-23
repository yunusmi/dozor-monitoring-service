// T-429: the handover of a schedule in R1 (PATCH /schedules/{id} with the version of the handover): the pure checks of the section, the
// refusals of the API, the section in the settings dialog on the fake source, and the real HTTP source.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeOnCallSource, SAMPLE_PEOPLE, SAMPLE_SCHEDULES, type FakeOptions } from './fake';
import { checkHandoff, handoffDraftOf, handoffFailure, handoffFieldOf } from './handoff';
import { renderOnCall, renderOnCallHttp, type Member } from './harness.test-utils';
import { mayHaveBeenApplied } from './OverrideDialog';
import { handoffOf, scheduleHandoffBody, type HandoffInput, type ScheduleRow } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
});

// Thursday 2026-12-03 12:00 Moscow; the rotation starts Friday 27 Nov 10:00 (the R1 mockup)
const NOW = Date.parse('2026-12-03T09:00:00Z');
const clock = () => NOW;
const OWNER: Member = { role: 'owner' };
const SCHEDULE = SAMPLE_SCHEDULES[0];
if (SCHEDULE === undefined) throw new Error('fixture');
const PRIMARY = SCHEDULE.layers[0];
if (PRIMARY === undefined) throw new Error('fixture');
const PRIMARY_ONLY: ScheduleRow = { ...SCHEDULE, layers: [PRIMARY] };
const FRIDAY: HandoffInput = { handoffDow: 5, handoffTime: '10:00' };

describe('the section (pure)', () => {
  it('the stored handover is the draft; unchanged is not sent, a change is', () => {
    expect(handoffDraftOf(handoffOf(SCHEDULE))).toEqual({ dow: 5, time: '10:00' });
    // an answer with seconds is read as whole minutes (the contract answers HH:MM)
    expect(handoffOf({ ...SCHEDULE, handoffTime: '10:00:00' })).toEqual(FRIDAY);
    expect(checkHandoff({ dow: 5, time: '10:00' }, FRIDAY)).toEqual({ fields: {}, input: FRIDAY, changed: false });
    expect(checkHandoff({ dow: 1, time: '10:00' }, FRIDAY)).toEqual({ fields: {}, input: { handoffDow: 1, handoffTime: '10:00' }, changed: true });
    expect(checkHandoff({ dow: 5, time: '09:30' }, FRIDAY)).toMatchObject({ input: { handoffDow: 5, handoffTime: '09:30' }, changed: true });
  });

  it('a weekday 1..7 and a whole minute HH:MM; anything else is marked at its field and nothing is sent', () => {
    for (const dow of [0, 8, 1.5, Number.NaN]) expect(checkHandoff({ dow, time: '10:00' }, FRIDAY), String(dow)).toMatchObject({ fields: { dow: 'create_day' }, input: null });
    for (const time of ['', '9:00', '24:00', '10:60', '10:00:00', 'десять']) expect(checkHandoff({ dow: 5, time }, FRIDAY), time).toMatchObject({ fields: { time: 'create_time' }, input: null });
    expect(checkHandoff({ dow: 0, time: '' }, FRIDAY).fields).toEqual({ dow: 'create_day', time: 'create_time' });
  });

  it('the body: the new day and time and the version as read', () => {
    expect(scheduleHandoffBody({ handoffDow: 1, handoffTime: '09:00' }, FRIDAY)).toEqual({ handoff_dow: 1, handoff_time: '09:00', expected: { handoff_dow: 5, handoff_time: '10:00' } });
  });
});

describe('the refusals of the API', () => {
  const api = (code: ConstructorParameters<typeof ApiError>[0]['code'], status: number, field?: string) => new ApiError({ code, status, message: 'x', field });

  it('each refusal has its own words; those that may come from changed data read the data again', () => {
    expect(handoffFailure(api('conflict', 409, 'body.expected'), mayHaveBeenApplied)).toEqual({ key: 'handoffConflict', field: null, refresh: true });
    expect(handoffFailure(api('invalid_state', 409, 'body.handoff_dow'), mayHaveBeenApplied)).toEqual({ key: 'handoffRefused', field: null, refresh: true });
    expect(handoffFailure(api('validation_failed', 400, 'body.handoff_time'), mayHaveBeenApplied)).toEqual({ key: 'handoffValidation', field: 'time', refresh: false });
    expect(handoffFailure(api('validation_failed', 400, 'body.handoff_dow'), mayHaveBeenApplied)).toEqual({ key: 'handoffValidation', field: 'dow', refresh: false });
    expect(handoffFailure(api('validation_failed', 400, 'body'), mayHaveBeenApplied)).toEqual({ key: 'handoffValidation', field: null, refresh: false });
    expect(handoffFailure(api('not_found', 404), mayHaveBeenApplied)).toEqual({ key: 'orderGone', field: null, refresh: true });
    for (const code of ['forbidden', 'insufficient_scope', 'env_scope_denied'] as const) expect(handoffFailure(api(code, 403), mayHaveBeenApplied)).toEqual({ key: 'failForbidden', field: null, refresh: false });
    expect(handoffFailure(api('rate_limited', 429), mayHaveBeenApplied)).toEqual({ key: 'failGeneric', field: null, refresh: false });
    expect(handoffFailure(new Error('boom'), mayHaveBeenApplied)).toEqual({ key: 'failGeneric', field: null, refresh: false });
    expect(handoffFailure(api('internal', 503), mayHaveBeenApplied)).toEqual({ key: 'failMaybe', field: null, refresh: true });
  });

  it('the fields a server path names: the day and the time only', () => {
    for (const other of [undefined, 'body', 'body.expected', 'body.expected.handoff_dow', 'body.handoff_dowX']) expect(handoffFieldOf(other), String(other)).toBeNull();
  });
});

// ---- the section in the dialog on the fake source ----------------------------------------------------------------------------------

async function openFake(schedules: readonly ScheduleRow[], options: FakeOptions = {}, member: Member = OWNER) {
  const source = createFakeOnCallSource(schedules, SAMPLE_PEOPLE, { now: clock, ...options });
  await renderOnCall(source, member, clock);
  await screen.findByRole('list', { name: member.locale === 'en' ? 'Result' : 'Итог' });
  return source;
}
const dialog = () => screen.getByRole('dialog');
const openSettings = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Настройки смены: слой «Основной»' }));
  return screen.findByRole('dialog', { name: 'Настройки слоя «Основной»' });
};
const day = () => within(dialog()).getByRole<HTMLSelectElement>('combobox', { name: 'День передачи смены' });
const time = () => within(dialog()).getByLabelText<HTMLInputElement>('Время передачи');
const saveHandoff = () => within(dialog()).getByRole('button', { name: 'Сохранить передачу' });

describe('the section (fake source)', () => {
  it('shows the stored handover and the warning (from the next handover, past shifts redraw); Save is off until a change', async () => {
    await openFake([PRIMARY_ONLY]);
    await openSettings();
    expect([day().value, time().value]).toEqual(['5', '10:00']);
    expect(within(dialog()).getByRole('group', { name: 'Передача смены' })).toBeTruthy();
    expect(within(dialog()).getByText(/Новые день и время действуют с ближайшей передачи: текущая смена продлится или сократится до неё.*Прошлые смены на графике будут перерисованы\. При сдвиге резерва .*если кто-то попадёт в оба слоя сразу, изменение не сохранится\./)).toBeTruthy();
    expect(saveHandoff().hasAttribute('disabled')).toBe(true);
    fireEvent.change(day(), { target: { value: '1' } });
    expect(saveHandoff().hasAttribute('disabled')).toBe(false);
  });

  it('a new day and time are saved with the version read; the dialog stays open, the board follows, the layer settings are untouched', async () => {
    const source = await openFake([PRIMARY_ONLY]);
    expect(screen.getByText('каждые 7 дн., пт 10:00')).toBeTruthy();
    await openSettings();
    fireEvent.change(within(dialog()).getByRole('textbox', { name: 'Смена, дней' }), { target: { value: '3' } });
    fireEvent.change(day(), { target: { value: '1' } });
    fireEvent.change(time(), { target: { value: '09:30' } });
    fireEvent.click(saveHandoff());
    expect(await within(dialog()).findByText('Передача смены сохранена.')).toBeTruthy();
    expect(source.state().schedules[0]).toMatchObject({ handoffDow: 1, handoffTime: '09:30', anchorDate: '2026-11-30' });
    expect(source.calls.filter((c) => c === 'handoff')).toHaveLength(1);
    expect(await screen.findByText('каждые 7 дн., пн 09:30')).toBeTruthy();
    // the draft of the layer is kept, nothing of it was sent; the section shows the stored handover and has nothing to save
    expect(within(dialog()).getByRole<HTMLInputElement>('textbox', { name: 'Смена, дней' }).value).toBe('3');
    expect(source.calls).not.toContain('settings');
    expect([day().value, time().value]).toEqual(['1', '09:30']);
    expect(saveHandoff().hasAttribute('disabled')).toBe(true);
    expect(within(dialog()).queryByText(/Передачу смены изменили, пока вы её редактировали/)).toBeNull();
  });

  it('Enter in the handover (a submit of its form) saves the handover only, never the settings of the layer', async () => {
    const source = await openFake([PRIMARY_ONLY]);
    await openSettings();
    fireEvent.change(within(dialog()).getByRole('textbox', { name: 'Смена, дней' }), { target: { value: '3' } });
    fireEvent.change(time(), { target: { value: '09:30' } });
    // the section is a form of its own, not a part of the layer's form (named by the dialog title)
    const own = time().closest('form');
    if (own === null) throw new Error('the handover has no form');
    expect(own).not.toBe(within(dialog()).getByRole('form', { name: 'Настройки слоя «Основной»' }));
    expect(own.contains(within(dialog()).getByRole('textbox', { name: 'Смена, дней' }))).toBe(false);
    fireEvent.submit(own);
    expect(await within(dialog()).findByText('Передача смены сохранена.')).toBeTruthy();
    expect(source.calls.filter((c) => c === 'handoff')).toHaveLength(1);
    expect(source.calls).not.toContain('settings');
    expect(source.state().schedules[0]).toMatchObject({ handoffDow: 5, handoffTime: '09:30' });
    expect(within(dialog()).getByRole<HTMLInputElement>('textbox', { name: 'Смена, дней' }).value).toBe('3');
  });

  it('a time the section refuses is marked after a try and nothing is sent', async () => {
    const source = await openFake([PRIMARY_ONLY]);
    await openSettings();
    fireEvent.change(time(), { target: { value: '' } });
    fireEvent.click(saveHandoff());
    expect(await within(dialog()).findByText('Укажите время в формате ЧЧ:ММ.')).toBeTruthy();
    expect(source.calls).not.toContain('handoff');
  });

  it('somebody moved it meanwhile: 409 conflict, the section shows the stored handover and says so; a new save goes', async () => {
    const source = await openFake([PRIMARY_ONLY]);
    await openSettings();
    fireEvent.change(day(), { target: { value: '3' } });
    // another editor
    await source.updateHandoff(PRIMARY_ONLY.id, { handoffDow: 2, handoffTime: '08:00' }, FRIDAY);
    fireEvent.click(saveHandoff());
    expect(await within(dialog()).findByText(/Передачу смены изменили на сервере/)).toBeTruthy();
    await waitFor(() => expect([day().value, time().value]).toEqual(['2', '08:00']));
    fireEvent.change(day(), { target: { value: '3' } });
    fireEvent.click(saveHandoff());
    await waitFor(() => expect(source.state().schedules[0]?.handoffDow).toBe(3));
    expect(source.calls.filter((c) => c === 'handoff')).toHaveLength(3);
  });

  it('refusals of the server: Q-40 seen only there, an unknown outcome; the section stays for a retry', async () => {
    let failure: Error | null = new ApiError({ code: 'invalid_state', status: 409, message: 'x', field: 'body.handoff_dow' });
    const source = await openFake([PRIMARY_ONLY], { fail: (a) => (a === 'handoff' ? failure : null) });
    await openSettings();
    fireEvent.change(day(), { target: { value: '1' } });
    fireEvent.click(saveHandoff());
    expect(await within(dialog()).findByText(/Сервер не принял новую передачу: один человек оказался бы/)).toBeTruthy();
    failure = new ApiError({ code: 'unavailable', status: 503, message: 'x' });
    fireEvent.click(saveHandoff());
    expect(await within(dialog()).findByText(/возможно, изменение уже сохранено/)).toBeTruthy();
    failure = null;
    fireEvent.click(saveHandoff());
    await waitFor(() => expect(source.state().schedules[0]?.handoffDow).toBe(1));
  });

  it('English', async () => {
    await openFake([PRIMARY_ONLY], {}, { role: 'owner', locale: 'en' });
    fireEvent.click(screen.getByRole('button', { name: 'Shift settings: the "Primary" layer' }));
    const d = await screen.findByRole('dialog', { name: 'Settings of the "Primary" layer' });
    expect(within(d).getByRole('group', { name: 'Handoff' })).toBeTruthy();
    expect(within(d).getByRole<HTMLSelectElement>('combobox', { name: 'Handoff day' }).value).toBe('5');
    expect(within(d).getByText(/The new day and time apply from the next handoff.*Past shifts on the timeline are redrawn\. With a reserve lag, .*if one person would be on both layers at once, the change is refused\./)).toBeTruthy();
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

/** An API of one schedule; a PATCH of the schedule stores the handover, moves the anchor and turns the list as the server answers. */
function httpStub() {
  const seen: { method: string; path: string; body: unknown }[] = [];
  let head = { anchor_date: '2026-11-27', handoff_dow: 5, handoff_time: '10:00', members: [ID.anna, ID.you] };
  const stored = () => ({
    id: ID.schedule, name: 'Backend', team: null, timezone: 'Europe/Moscow', anchor_date: head.anchor_date, handoff_dow: head.handoff_dow, handoff_time: head.handoff_time,
    layers: [{ id: ID.layer, kind: 'primary', rotation_days: 7, members: head.members, offset_days: 0, restrictions: null, restriction_list: [] }],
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
    if (p === `/api/v1/schedules/${ID.schedule}` && method === 'PATCH') {
      const b = body as { handoff_dow: number; handoff_time: string };
      head = { anchor_date: '2026-11-30', handoff_dow: b.handoff_dow, handoff_time: b.handoff_time, members: [ID.you, ID.anna] };
      return Promise.resolve(json(200, stored()));
    }
    return Promise.resolve(json(404, { error: { code: 'not_found', message: `no route ${method} ${p}` } }));
  };
  return { seen, fetchFn };
}

describe('HTTP: the real source', () => {
  it('sends PATCH /schedules/{id} with the day, the time and the version read; shows the answer (the turned list)', async () => {
    const { seen, fetchFn } = httpStub();
    await renderOnCallHttp(fetchFn, OWNER);
    await screen.findByRole('list', { name: 'Итог' });
    await openSettings();
    fireEvent.change(day(), { target: { value: '1' } });
    fireEvent.change(time(), { target: { value: '09:00' } });
    fireEvent.click(saveHandoff());
    expect(await within(dialog()).findByText('Передача смены сохранена.')).toBeTruthy();
    expect(seen.filter((c) => c.method === 'PATCH')).toEqual([
      { method: 'PATCH', path: `/api/v1/schedules/${ID.schedule}`, body: { handoff_dow: 1, handoff_time: '09:00', expected: { handoff_dow: 5, handoff_time: '10:00' } } },
    ]);
    expect(await screen.findByText('каждые 7 дн., пн 09:00')).toBeTruthy();
  });
});
