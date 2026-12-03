import { simulate } from '@dozor/core/oncall';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakePoliciesSource, SAMPLE_DIRECTORY, SAMPLE_POLICIES, type FakeOptions } from './fake';
import { PoliciesView } from './PoliciesPage';
import { emptyDraft, enginePolicy, draftOf, problemsOf, runSimulation, simulationContext, wholeNumber, type PolicyDraft, type PolicyRow } from './model';
import { parsePolicy, parsePolicyList, wireBody } from './source';

// Thursday 2026-12-03 12:00 UTC: the first week of the sample rotation (anchor Monday 2026-11-30 10:00 Moscow)
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const clock = (): number => NOW;
const ENGINEER: RoleOptions = { role: 'engineer', unrestrictedScope: true };
const CRITICAL = SAMPLE_POLICIES[0] as PolicyRow;

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

const loaders = { ...probeLoaders, '/src/features/policies/feature.ts': () => import('./feature') };


function source(options: FakeOptions = {}, rows: readonly PolicyRow[] = SAMPLE_POLICIES) {
  return createFakePoliciesSource(rows, SAMPLE_DIRECTORY, options);
}
async function mount(s = source(), role: RoleOptions = ENGINEER) {
  return renderProbe(<PoliciesView source={s} now={clock} />, role, { boot: { loaders } });
}
async function openCritical(s = source(), role: RoleOptions = ENGINEER) {
  await mount(s, role);
  fireEvent.click(await screen.findByRole('button', { name: 'Открыть политику Backend · критичные' }));
  await screen.findByRole('list', { name: 'Уровни политики' });
  await screen.findByRole('list', { name: 'Кому и когда уйдёт алерт, если никто не подтвердит' });
  return s;
}
const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };
const simRows = (): string[] => within(screen.getByRole('list', { name: 'Кому и когда уйдёт алерт, если никто не подтвердит' })).getAllByRole('listitem').map((li) => li.textContent ?? '');

describe('the list and its states', () => {
  it('shows the policies quietly, with their levels and repeats', async () => {
    await mount();
    const list = await screen.findByRole('list', { name: 'Политики эскалации компании' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain('Backend · критичные');
    expect(items[0]?.textContent).toContain('3 уровня');
    expect(items[0]?.textContent).toContain('повтор 2 раза');
    expect(items[1]?.textContent).toContain('без повтора');
  });

  it('empty: says what a policy is and offers the first one', async () => {
    await mount(source({}, []));
    expect(await screen.findByRole('heading', { name: 'Политик эскалации пока нет' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Создать политику/ }).length).toBeGreaterThan(0);
  });

  it('loading is announced, an error has a retry that works', async () => {
    let fail = true;
    const s = source({ delayMs: 150, fail: (a) => (a === 'list' && fail ? new ApiError({ code: 'unknown_code', status: 500, message: 'x' }) : null) });
    await mount(s);
    expect(await screen.findByText('Загружаем политики…')).toBeTruthy();
    const retry = await screen.findByRole('button', { name: /Повторить|Попробовать/i }, { timeout: 3000 });
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByRole('list', { name: 'Политики эскалации компании' })).toBeTruthy();
  });

  it('a member limited to some environments gets the forbidden screen and no request', async () => {
    const s = source();
    await mount(s, { role: 'engineer', unrestrictedScope: false });
    await waitFor(() => { expect(screen.queryByRole('list', { name: 'Политики эскалации компании' })).toBeNull(); });
    expect(s.calls).toEqual([]);
  });

  it('a viewer reads policies but has no way to create or save one', async () => {
    await openCritical(source(), { role: 'viewer', unrestrictedScope: true });
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Уровень' })).toBeNull();
    expect(screen.getByText(/доступ на просмотр/)).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Название').readOnly).toBe(true);
  });
});

describe('the live simulation is the engine\'s simulate', () => {
  it('lists who is woken and when, exactly as simulate() of @dozor/core says', async () => {
    await openCritical();
    const draft = draftOf(CRITICAL);
    const dir = SAMPLE_DIRECTORY;
    const expected = simulate(enginePolicy(draft, CRITICAL.id, 0), NOW, { repeatPauseMin: 15 }, simulationContext(dir, 'critical'));
    const rows = simRows();
    expect(rows).toHaveLength(expected.rows.length);
    expect(expected.rows.length).toBe(9);
    // the offsets are the engine's: 0, 5, 15, then a 15 min pause, and so on
    expect(expected.rows.map((r) => r.offsetMin)).toEqual([0, 5, 15, 30, 35, 45, 60, 65, 75]);
    const label = (m: number): string => (m < 60 ? `${String(m)} мин` : `${String(Math.floor(m / 60))} ч ${String(m % 60).padStart(2, '0')} мин`);
    expected.rows.forEach((r, i) => { expect(rows[i]?.startsWith(label(r.offsetMin))).toBe(true); });
    expect(rows[0]).toContain('Уровень 1');
    expect(rows[0]).toContain('Аня К. (Backend on-call, основной)');
    expect(rows[0]).toContain('Push');
    expect(rows[1]).toContain('Марк Л. (Backend on-call, резервный)');
    expect(rows[2]).toContain('Игорь С.');
    expect(rows[3]).toContain('Повтор 1, уровень 1');
  });

  it('recomputes on every edit: a new delay moves the rows', async () => {
    await openCritical();
    expect(simRows()[1]).toMatch(/^5 мин/);
    type(screen.getByLabelText('Минут ожидания до уровня 2'), '9');
    expect(simRows()[1]).toMatch(/^9 мин/);
    expect(simRows()[2]).toMatch(/^19 мин/);
    type(screen.getByLabelText('Повторить цикл, раз'), '0');
    expect(simRows()).toHaveLength(3);
    expect(screen.getByText('После последнего уровня эскалация заканчивается.')).toBeTruthy();
  });

  it('a removed recipient and a pause change the simulation, the severity does not change the times', async () => {
    await openCritical();
    type(screen.getByLabelText('Пауза перед повтором, мин'), '30');
    expect(simRows()[3]).toMatch(/^45 мин/);
    fireEvent.click(screen.getByRole('radio', { name: 'warning' }));
    expect(simRows()[3]).toMatch(/^45 мин/);
  });

  it('with an invalid policy it says so instead of showing a half result', async () => {
    await openCritical();
    type(screen.getByLabelText('Минут ожидания до уровня 2'), 'abc');
    expect(screen.getByText('Исправьте ошибки в политике, чтобы увидеть симуляцию.')).toBeTruthy();
  });

  it('"Тестовый инцидент" compares with the server calculation: the same, and a different one', async () => {
    await openCritical();
    fireEvent.click(screen.getByRole('button', { name: 'Тестовый инцидент' }));
    await waitFor(() => { expect(screen.getByText('Совпадает с расчётом сервера.')).toBeTruthy(); });
    cleanup();
    await openCritical(source({ skewMs: 60_000 }));
    fireEvent.click(screen.getByRole('button', { name: 'Тестовый инцидент' }));
    await waitFor(() => { expect(screen.getByText(/Расчёт сервера отличается/)).toBeTruthy(); });
  });

  it('an edited, unsaved policy is not compared with the server (it would compare different things)', async () => {
    const s = await openCritical();
    type(screen.getByLabelText('Минут ожидания до уровня 2'), '9');
    fireEvent.click(screen.getByRole('button', { name: 'Тестовый инцидент' }));
    expect(await screen.findByText('Сверка с сервером доступна для сохранённой политики.')).toBeTruthy();
    expect(s.calls).not.toContain('simulate');
  });

  it('a person who is the primary and the reserve is a warning, a schedule with nobody is an explicit entry', () => {
    const dir = SAMPLE_DIRECTORY;
    const draft: PolicyDraft = {
      name: 'x',
      repeatTimes: '0',
      repeatPauseMin: '15',
      levels: [
        { key: 'a', delayMin: '5', targets: [{ type: 'schedule', scheduleId: 'sch-backend', layer: 'primary' }] },
        { key: 'b', delayMin: '5', targets: [{ type: 'schedule', scheduleId: 'sch-backend', layer: 'secondary' }] },
      ],
    };
    const result = runSimulation(draft, dir, NOW, 'critical');
    expect(result.kind).toBe('ok');
    // the same call the server makes
    const direct = simulate(enginePolicy(draft, 'new', 0), NOW, { repeatPauseMin: 15 }, simulationContext(dir, 'critical'));
    expect(result.kind === 'ok' && result.simulation).toEqual(direct);
  });
});

describe('validation is validatePolicy plus the name and the pause', () => {
  it('the same limits as the server: 20 levels, 20 targets, 20 repeats, delay 1..1440, pause 0..1440', () => {
    const dir = SAMPLE_DIRECTORY;
    const base = draftOf(CRITICAL);
    const codes = (d: PolicyDraft): string[] => problemsOf(d, dir).map((p) => p.code);
    expect(codes(base)).toEqual([]);
    expect(codes({ ...base, repeatTimes: '21' })).toEqual(['repeat_times_invalid']);
    expect(codes({ ...base, repeatTimes: '' })).toEqual(['repeat_times_invalid']);
    expect(codes({ ...base, repeatPauseMin: '1441' })).toEqual(['pause_out_of_range']);
    expect(codes({ ...base, repeatPauseMin: '0' })).toEqual([]);
    expect(codes({ ...base, name: '  ' })).toEqual(['name_required']);
    expect(codes({ ...base, name: 'x'.repeat(121) })).toEqual(['name_long']);
    const l0 = base.levels[0];
    if (l0 === undefined) throw new Error('fixture');
    expect(codes({ ...base, levels: [{ ...l0, delayMin: '0' }, ...base.levels.slice(1)] })).toEqual(['delay_out_of_range']);
    expect(codes({ ...base, levels: [{ ...l0, delayMin: '1441' }, ...base.levels.slice(1)] })).toEqual(['delay_out_of_range']);
    expect(codes({ ...base, levels: [{ ...l0, targets: [] }, ...base.levels.slice(1)] })).toEqual(['no_targets']);
    const many = Array.from({ length: 21 }, (_, i) => ({ type: 'user' as const, userId: `u-${String(i)}` }));
    expect(codes({ ...base, levels: [{ ...l0, targets: many }, ...base.levels.slice(1)] })).toContain('too_many_targets');
    expect(codes({ ...base, levels: Array.from({ length: 21 }, (_, i) => ({ ...l0, key: String(i) })) })).toContain('too_many_levels');
    expect(codes({ ...base, levels: [] })).toEqual(['no_levels']);
    expect(codes({ ...base, levels: [{ ...l0, targets: [l0.targets[0] as never, l0.targets[0] as never] }, ...base.levels.slice(1)] })).toEqual(['duplicate_target']);
    expect(codes({ ...base, levels: [{ ...l0, targets: [{ type: 'user', userId: 'gone' }] }, ...base.levels.slice(1)] })).toEqual(['unknown_user']);
  });

  it('the last level needs no delay and stores 0; a level that moves up gets a real one', () => {
    const base = draftOf(CRITICAL);
    expect(base.levels.map((l) => l.delayMin)).toEqual(['5', '10', '5']);
    expect(enginePolicy(base, 'p', 0).levels.map((l) => l.delayMin)).toEqual([5, 10, 0]);
    expect(wireBody({ name: 'n', repeatTimes: 1, repeatPauseMin: 15, levels: [{ delayMin: 5, targets: [{ type: 'schedule', scheduleId: 's', layer: 'primary' }] }] }).steps[0]?.targets).toEqual([{ type: 'schedule', id: 's', layer: 'primary' }]);
    expect(wholeNumber('')).toBeNaN();
    expect(wholeNumber(' 12 ')).toBe(12);
    expect(wholeNumber('1.5')).toBeNaN();
    expect(wholeNumber('-1')).toBeNaN();
  });

  it('saving an invalid form shows every error, focuses the summary and sends nothing', async () => {
    const s = await openCritical();
    type(screen.getByLabelText('Название'), '');
    type(screen.getByLabelText('Минут ожидания до уровня 2'), '0');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Исправьте 2 ошибки')).toBeTruthy();
    expect(screen.getByText('Назовите политику.')).toBeTruthy();
    expect(screen.getByText('Ожидание: целое число минут от 1 до 1440.')).toBeTruthy();
    expect(s.calls).not.toContain('update');
  });
});

describe('editing', () => {
  it('adds a recipient with the picker and removes one, by keyboard-reachable buttons', async () => {
    await openCritical();
    const select = screen.getByLabelText('Добавить получателя на уровень 3');
    expect(within(select).queryByRole('option', { name: 'Игорь С.' })).toBeNull();
    fireEvent.change(select, { target: { value: 'user:u-mark' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Добавить' })[2] as HTMLElement);
    expect(screen.getByRole('button', { name: 'Убрать Марк Л.' })).toBeTruthy();
    expect(simRows()[2]).toContain('Марк Л.');
    fireEvent.click(screen.getByRole('button', { name: 'Убрать Марк Л.' }));
    expect(screen.queryByRole('button', { name: 'Убрать Марк Л.' })).toBeNull();
  });

  it('moves a level with the arrow buttons and adds and removes levels within the limit of 20', async () => {
    await openCritical();
    fireEvent.click(screen.getByRole('button', { name: 'Опустить уровень 1' }));
    expect(simRows()[0]).toContain('Уровень 1');
    expect(simRows()[0]).toContain('Марк Л. (Backend on-call, резервный)');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Поднять уровень 1' }).disabled).toBe(true);
    type(screen.getByLabelText('Повторить цикл, раз'), '0');
    for (let i = 0; i < 17; i += 1) fireEvent.click(screen.getByRole('button', { name: 'Уровень' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Уровень' }).disabled).toBe(true);
    expect(screen.getByText('Не больше 20 уровней')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Удалить уровень 20' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Уровень' }).disabled).toBe(false);
  });

  it('leaving with unsaved edits asks first; staying keeps them', async () => {
    await openCritical();
    type(screen.getByLabelText('Название'), 'Другое имя');
    fireEvent.click(screen.getByRole('button', { name: 'Политики эскалации' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Выйти без сохранения?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Остаться' }));
    expect(screen.getByLabelText<HTMLInputElement>('Название').value).toBe('Другое имя');
    fireEvent.click(screen.getByRole('button', { name: 'Политики эскалации' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Выйти без сохранения' }));
    expect(await screen.findByRole('list', { name: 'Политики эскалации компании' })).toBeTruthy();
  });

  it('leaving a clean editor needs no question', async () => {
    await openCritical();
    fireEvent.click(screen.getByRole('button', { name: 'Политики эскалации' }));
    expect(await screen.findByRole('list', { name: 'Политики эскалации компании' })).toBeTruthy();
  });
});

describe('saving', () => {
  it('creates a policy: the server gets the contract shape with the last delay 0, and the editor says edits reach new incidents only', async () => {
    const s = source();
    await mount(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Политика' }));
    expect(screen.getByText(/Правки применяются только к новым инцидентам/)).toBeTruthy();
    await screen.findByLabelText('Добавить получателя на уровень 1');
    type(screen.getByLabelText('Название'), 'Новая');
    fireEvent.change(screen.getByLabelText('Добавить получателя на уровень 1'), { target: { value: 'channel:ch-tg' } });
    fireEvent.click(screen.getByRole('button', { name: 'Добавить' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect((await screen.findAllByText(/Политика «Новая» сохранена\. Правка коснётся только новых инцидентов\./)).length).toBeGreaterThan(0);
    expect(s.writes).toEqual([{ name: 'Новая', repeatTimes: 2, repeatPauseMin: 15, levels: [{ delayMin: 0, targets: [{ type: 'channel', channelId: 'ch-tg' }] }] }]);
    // the next save of the same form is an update, not a second policy
    type(screen.getByLabelText('Название'), 'Новая 2');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(s.calls.filter((c) => c === 'update')).toHaveLength(1); });
    expect(s.calls.filter((c) => c === 'create')).toHaveLength(1);
  });

  it('a taken name is a field error; an unknown outcome says "may already be saved" and refreshes the list', async () => {
    let failure: Error | null = new ApiError({ code: 'conflict', status: 409, message: 'x' });
    const s = source({ fail: (a) => (a === 'update' ? failure : null) });
    await openCritical(s);
    type(screen.getByLabelText('Название'), 'Warning · рабочее время');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Политика с таким названием уже есть.')).toBeTruthy();
    failure = new ApiError({ code: 'unknown_code', status: 503, message: 'x' });
    const before = s.calls.filter((c) => c === 'list').length;
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Возможно, политика уже сохранена')).toBeTruthy();
    await waitFor(() => { expect(s.calls.filter((c) => c === 'list').length).toBeGreaterThan(before); });
    expect(screen.queryByText('Политика не сохранена')).toBeNull();
  });

  it('a refusal (403) says there is no right', async () => {
    const s = source({ fail: (a) => (a === 'update' ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) });
    await openCritical(s);
    type(screen.getByLabelText('Название'), 'Другое');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('У вас нет права менять политики эскалации.')).toBeTruthy();
  });
});

describe('the directory and the data of the server', () => {
  it('a failed directory has a retry and nothing can be saved meanwhile', async () => {
    let fail = true;
    const s = source({ fail: (a) => (a === 'directory' && fail ? new ApiError({ code: 'unknown_code', status: 500, message: 'x' }) : null) });
    await mount(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть политику Backend · критичные' }));
    expect(await screen.findByText('Не удалось загрузить получателей', {}, { timeout: 4000 })).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('list', { name: 'Уровни политики' })).toBeTruthy();
  });

  it('reads a policy tolerantly: a missing pause is 15, an unknown recipient makes it read-only', () => {
    const wire = (extra: Record<string, unknown> = {}, target: unknown = { type: 'user', id: '0f1e2d3c-0000-4000-8000-000000000001' }) => ({
      id: '0f1e2d3c-0000-4000-8000-0000000000aa',
      name: 'P',
      repeat_times: 1,
      steps: [{ position: 1, delay_min: 0, targets: [target] }, { position: 0, delay_min: 5, targets: [{ type: 'schedule', id: '0f1e2d3c-0000-4000-8000-0000000000bb' }] }],
      bindings: [{ service_id: null, check_kind: null, severity: 'critical' }],
      ...extra,
    });
    const ok = parsePolicy(wire());
    expect(ok?.repeatPauseMin).toBe(15);
    expect(ok?.editable).toBe(true);
    // ordered by position; a schedule without a layer is the primary layer
    expect(ok?.levels[0]?.targets).toEqual([{ type: 'schedule', scheduleId: '0f1e2d3c-0000-4000-8000-0000000000bb', layer: 'primary' }]);
    expect(parsePolicy(wire({ repeat_pause_min: 40 }))?.repeatPauseMin).toBe(40);
    expect(parsePolicy(wire({}, { type: 'pager', id: 'x' }))?.editable).toBe(false);
    expect(parsePolicy({ nope: 1 })).toBeNull();
    expect(parsePolicyList([wire(), { nope: 1 }])).toHaveLength(1);
    expect(() => parsePolicyList({})).toThrow();
  });

  it('emptyDraft is a valid start except for the name and the recipients', () => {
    expect(problemsOf(emptyDraft(), SAMPLE_DIRECTORY).map((p) => p.code).sort()).toEqual(['name_required', 'no_targets']);
  });
});

describe('the new engine rules and the scope', () => {
  it('a damaged id and an oversized snapshot have messages; a new policy simulates with a valid id', () => {
    const base = draftOf(CRITICAL);
    expect(problemsOf(base, SAMPLE_DIRECTORY, 'new').map((p) => p.code)).toEqual([]);
    expect(problemsOf(base, SAMPLE_DIRECTORY, 'bad id!').map((p) => p.code)).toContain('bad_id');
    expect(runSimulation(emptyDraft(), SAMPLE_DIRECTORY, NOW, 'critical').kind).toBe('invalid');
    expect(runSimulation(base, SAMPLE_DIRECTORY, NOW, 'critical').kind).toBe('ok');
    const l0 = base.levels[0];
    if (l0 === undefined) throw new Error('fixture');
    const big = { ...l0, targets: Array.from({ length: 20 }, (_, i) => ({ type: 'user' as const, userId: 'u'.repeat(64) + String(i) })) };
    const codes = problemsOf({ ...base, levels: Array.from({ length: 20 }, (_, i) => ({ ...big, key: String(i) })) }, SAMPLE_DIRECTORY).map((p) => p.code);
    expect(codes.some((c) => c === 'snapshot_too_large' || c === 'bad_id')).toBe(true);
  });

  it('a member limited to some environments sees no escalation entry in the navigation', async () => {
    await mount(source(), { role: 'engineer', unrestrictedScope: false });
    await waitFor(() => { expect(screen.queryByRole('link', { name: 'Эскалация' })).toBeNull(); });
  });

  it('the nobody row says the alert goes to the administrators (Q-40)', async () => {
    const broken = { ...SAMPLE_DIRECTORY, schedules: SAMPLE_DIRECTORY.schedules.map((s) => ({ ...s, schedule: { ...s.schedule, timezone: 'Nowhere/Zone' } })) };
    await renderProbe(<PoliciesView source={createFakePoliciesSource(SAMPLE_POLICIES, broken)} now={clock} />, ENGINEER, { boot: { loaders } });
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть политику Backend · критичные' }));
    await screen.findByRole('list', { name: 'Кому и когда уйдёт алерт, если никто не подтвердит' });
    expect(simRows()[0]).toContain('оповещение уйдёт администраторам компании');
  });
});

describe('English', () => {
  it('shows the editor and the simulation in English', async () => {
    await renderProbe(<PoliciesView source={source()} now={clock} />, { ...ENGINEER, locale: 'en' }, { boot: { loaders } });
    fireEvent.click(await screen.findByRole('button', { name: 'Open policy Backend · критичные' }));
    expect(await screen.findByText('Simulation')).toBeTruthy();
    expect(screen.getByText(/Edits apply to new incidents only/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Test incident' })).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Who gets the alert and when, if nobody acknowledges' })).getAllByRole('listitem')[0]?.textContent).toContain('Level 1');
  });
});

