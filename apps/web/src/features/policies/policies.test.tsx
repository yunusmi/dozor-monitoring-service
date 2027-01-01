import { MAX_SNAPSHOT_JSON_BYTES, simulate, snapshotBytes } from '@dozor/core/oncall';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakePoliciesSource, SAMPLE_DIRECTORY, SAMPLE_POLICIES, type FakeOptions } from './fake';
import { PoliciesView } from './PoliciesPage';
import { issueText } from './present';
import { emptyDraft, enginePolicy, draftOf, problemsOf, runSimulation, simulationContext, wholeNumber, type PolicyDraft, type PolicyRow, type ScheduleOption } from './model';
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
let lastApp: Awaited<ReturnType<typeof mount>> | null = null;
async function openCritical(s = source(), role: RoleOptions = ENGINEER) {
  lastApp = await mount(s, role);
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

  it('a member limited to some environments VIEWS policies read-only, without the company lists or names (Q-51 item 3)', async () => {
    const s = source();
    lastApp = await mount(s, { role: 'engineer', unrestrictedScope: false });
    expect(await screen.findByRole('list', { name: 'Политики эскалации компании' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Политика' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Открыть политику Backend · критичные' }));
    await screen.findByRole('list', { name: 'Уровни политики' });
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Уровень' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Убрать / })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Тестовый инцидент' })).toBeNull();
    expect(screen.getByText(/не показываются при доступе, ограниченном окружениями/)).toBeTruthy();
    expect(screen.queryByText('Аня К.')).toBeNull();
    expect(screen.getAllByText('Получатель').length).toBeGreaterThan(0);
    expect(s.calls).not.toContain('directory');
    // and the route itself is open to this member (no redirect to the forbidden screen)
    const router = lastApp?.app.router;
    if (router === undefined) throw new Error('no app');
    await router.navigate({ to: '/settings/escalation' } as never);
    expect(router.state.location.pathname).toBe('/settings/escalation');
  });

  it('an unknown role gets nothing and no request (deny by default)', async () => {
    const s = source();
    await mount(s, { role: 'superuser', unrestrictedScope: true });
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

describe("the live simulation is the engine's simulate", () => {
  it('a viewer may run the test incident: it reads, it does not change', async () => {
    const s = await openCritical(source(), { role: 'viewer', unrestrictedScope: true });
    fireEvent.click(screen.getByRole('button', { name: 'Тестовый инцидент' }));
    await waitFor(() => { expect(screen.getByText(/совпадают с расчётом сервера/)).toBeTruthy(); });
    expect(s.calls.filter((c) => c === 'update' || c === 'create')).toEqual([]);
  });

  it('lists who gets the alert and when, exactly as simulate() of @dozor/core says', async () => {
    await openCritical();
    const draft = draftOf(CRITICAL);
    const dir = SAMPLE_DIRECTORY;
    const expected = simulate(enginePolicy(draft, CRITICAL.id, 1), NOW, { repeatPauseMin: 15 }, simulationContext(dir, 'critical'));
    const rows = simRows();
    expect(rows).toHaveLength(expected.rows.length);
    expect(expected.rows.length).toBe(9);
    // the offsets are the engine's: 0, 5, 15, then a 15 min pause, and so on
    expect(expected.rows.map((r) => r.offsetMin)).toEqual([0, 5, 15, 30, 35, 45, 60, 65, 75]);
    const label = (m: number): string => (m < 60 ? `${String(m)} мин` : `${String(Math.floor(m / 60))} ч ${String(m % 60).padStart(2, '0')} мин`);
    expected.rows.forEach((r, i) => { expect(rows[i]?.startsWith(label(r.offsetMin))).toBe(true); });
    // every row: the people and channels the engine resolved are the ones shown, by name
    expected.rows.forEach((r, i) => {
      expect(rows[i]).toContain(r.cycle === 0 ? `Уровень ${String(r.level)}` : `Повтор ${String(r.cycle)}, уровень ${String(r.level)}`);
      for (const rc of r.recipients) {
        if (rc.type === 'user') expect(rows[i]).toContain(dir.people.find((p) => p.id === rc.userId)?.name ?? 'NOT FOUND');
        else if (rc.type === 'channel') expect(rows[i]).toContain(dir.channels.find((c) => c.id === rc.channelId)?.name ?? 'NOT FOUND');
        else throw new Error('nobody in the sample');
      }
    });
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
    await waitFor(() => { expect(screen.getByText(/совпадают с расчётом сервера/)).toBeTruthy(); });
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

  it('the sample rotation resolves to the people the schedule names', () => {
    const dir = SAMPLE_DIRECTORY;
    const draft: PolicyDraft = {
      name: 'x',
      repeatTimes: '0',
      repeatPauseMin: '15',
      levels: [
        { key: 'a', delayMin: '5', targets: [{ type: 'schedule', scheduleId: 'sch-backend', layer: 'primary' }] },
        { key: 'b', delayMin: '5', targets: [{ type: 'schedule', scheduleId: 'sch-backend', layer: 'secondary' }] },
      ],
      // where it applies does not matter to the simulation: no bindings and no choice yet still simulates
      bindings: [],
      appliesNowhere: false,
    };
    const result = runSimulation(draft, dir, NOW, 'critical');
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') throw new Error('not ok');
    // fixed expectations of the sample rotation (Thursday of week 0: Аня primary, Марк reserve), not the engine against itself
    expect(result.simulation.rows.map((r) => r.offsetMin)).toEqual([0, 5]);
    const names = result.simulation.rows.map((r) => r.recipients.map((x) => (x.type === 'user' ? x.userId : '-')));
    expect(names).toEqual([['u-anya'], ['u-mark']]);
    expect(result.simulation.warnings).toEqual([]);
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
    expect(enginePolicy(base, 'p', 1).levels.map((l) => l.delayMin)).toEqual([5, 10, 0]);
    expect(wireBody({ name: 'n', repeatTimes: 1, repeatPauseMin: 15, levels: [{ delayMin: 5, targets: [{ type: 'schedule', scheduleId: 's', layer: 'primary' }] }], bindings: [] }).steps[0]?.targets).toEqual([{ type: 'schedule', id: 's', layer: 'primary' }]);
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
    // the focus follows the person: the same arrow on the card's new place, announced politely
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Опустить уровень 2' }));
    expect(screen.getByText('Уровень 1 перемещён на позицию 2')).toBeTruthy();
    // to the very end: the down arrow is off there, so the focus goes to the other arrow
    fireEvent.click(screen.getByRole('button', { name: 'Опустить уровень 2' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Поднять уровень 3' }));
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
    fireEvent.click(screen.getByRole('button', { name: 'Правило' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Правило 1 Серьёзность' }), { target: { value: 'critical' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect((await screen.findAllByText(/Политика «Новая» сохранена\. Правка коснётся только новых инцидентов\./)).length).toBeGreaterThan(0);
    expect(s.writes).toEqual([{ name: 'Новая', repeatTimes: 2, repeatPauseMin: 15, levels: [{ delayMin: 0, targets: [{ type: 'channel', channelId: 'ch-tg' }] }], bindings: [{ serviceId: null, checkKind: null, severity: 'critical' }] }]);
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

  it('T-462: the list re-read after an unknown outcome does not keep the save busy; the retry goes out, the name typed meanwhile stays', async () => {
    let failure: Error | null = new ApiError({ code: 'unknown_code', status: 503, message: 'x' });
    const s = source({ fail: (a) => (a === 'update' ? failure : null) });
    await openCritical(s);
    const name = screen.getByLabelText<HTMLInputElement>('Название');
    type(name, 'Другое');
    // from now on every read of the list answers only when let go
    let release: () => void = () => undefined;
    const shut = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    const list = s.list.bind(s);
    vi.spyOn(s, 'list').mockImplementation(async (signal) => { asked += 1; const answer = await list(signal); await shut; return answer; });
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
      expect(await screen.findByText('Возможно, политика уже сохранена')).toBeTruthy();
      await waitFor(() => { expect(asked).toBeGreaterThan(0); });
      // the read is still under way: the save is not busy
      expect(screen.queryByRole('button', { name: 'Сохраняем…' })).toBeNull();
      const save = screen.getByRole('button', { name: 'Сохранить' });
      expect(save.getAttribute('aria-busy')).toBeNull();
      type(name, 'Другое 2');
      failure = null;
      fireEvent.click(save);
      await waitFor(() => { expect(s.calls.filter((c) => c === 'update')).toHaveLength(2); });
    } finally {
      await act(async () => { release(); await Promise.resolve(); });
    }
    expect((await screen.findAllByText(/Политика «Другое 2» сохранена/)).length).toBeGreaterThan(0);
    expect(name.value).toBe('Другое 2');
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
    expect(await screen.findByText('Не удалось загрузить получателей и сервисы', {}, { timeout: 4000 })).toBeTruthy();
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
    // The worst case the limits allow (20 levels x 20 schedule recipients, ids of 64 characters) is still inside the bound of the stored copy:
    // snapshot_too_large cannot be produced from valid parts today. The code is the engine's defence, and it has its own message.
    const ids = Array.from({ length: 400 }, (_, i) => `${'s'.repeat(60)}${String(i).padStart(4, '0')}`);
    const dir = { ...SAMPLE_DIRECTORY, schedules: ids.map((id) => ({ id, name: id, schedule: { ...(SAMPLE_DIRECTORY.schedules[0] as ScheduleOption).schedule, id } })) };
    const level = (k: number) => ({ ...l0, key: String(k), delayMin: '1440', targets: ids.slice(k * 20, k * 20 + 20).map((scheduleId) => ({ type: 'schedule' as const, scheduleId, layer: 'secondary' as const })) });
    const worst: PolicyDraft = { ...base, repeatTimes: '20', repeatPauseMin: '1440', levels: Array.from({ length: 20 }, (_, k) => level(k)) };
    expect(problemsOf(worst, dir)).toEqual([]);
    const snap = snapshotBytes({ policyId: 'p'.repeat(64), version: 1, repeatTimes: 20, repeatPauseMin: 1440, levels: enginePolicy(worst, 'p', 1).levels.map((lv, i, all) => ({ delayMin: i === all.length - 1 ? 0 : lv.delayMin, targets: [...lv.targets] })) });
    expect(snap).toBeLessThanOrEqual(MAX_SNAPSHOT_JSON_BYTES);
    expect(issueText('snapshot_too_large', (k: string) => k)).toBe('issue_snapshot_too_large');
    expect(issueText('bad_id', (k: string) => k)).toBe('issue_bad_id');
  });

  const BROKEN = { ...SAMPLE_DIRECTORY, schedules: SAMPLE_DIRECTORY.schedules.map((s) => ({ ...s, schedule: { ...s.schedule, timezone: 'Nowhere/Zone' } })) };

  it('nobody on call: the simulation pages the admins and the owner, and says why (Q-40)', async () => {
    await renderProbe(<PoliciesView source={createFakePoliciesSource(SAMPLE_POLICIES, BROKEN)} now={clock} />, ENGINEER, { boot: { loaders } });
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть политику Backend · критичные' }));
    await screen.findByRole('list', { name: 'Кому и когда уйдёт алерт, если никто не подтвердит' });
    const first = simRows()[0] ?? '';
    expect(first).toContain('Аня К. · администраторам, потому что на дежурстве никого нет (расписание настроено неверно)');
    expect(first).toContain('Игорь С. · администраторам');
    expect(first).not.toContain('Марк Л.');
    expect(first).not.toContain('алерт никому не уйдёт');
  });

  it('the same in English', async () => {
    await renderProbe(<PoliciesView source={createFakePoliciesSource(SAMPLE_POLICIES, BROKEN)} now={clock} />, { ...ENGINEER, locale: 'en' }, { boot: { loaders } });
    fireEvent.click(await screen.findByRole('button', { name: 'Open policy Backend · критичные' }));
    await screen.findByRole('list', { name: 'Who gets the alert and when, if nobody acknowledges' });
    expect(within(screen.getByRole('list', { name: 'Who gets the alert and when, if nobody acknowledges' })).getAllByRole('listitem')[0]?.textContent).toContain('to admins, because nobody is on call (the schedule is misconfigured)');
  });

  it('simulationContext hands the admin and owner ids to the engine; a company without admins keeps the nobody entry', async () => {
    expect(simulationContext(SAMPLE_DIRECTORY, 'critical')).toMatchObject({ onNobody: 'notify_admins', admins: ['u-anya', 'u-igor'] });
    const noAdmins = { ...BROKEN, people: BROKEN.people.map((p) => ({ ...p, role: 'engineer' })) };
    await renderProbe(<PoliciesView source={createFakePoliciesSource(SAMPLE_POLICIES, noAdmins)} now={clock} />, ENGINEER, { boot: { loaders } });
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть политику Backend · критичные' }));
    await screen.findByRole('list', { name: 'Кому и когда уйдёт алерт, если никто не подтвердит' });
    expect(simRows()[0]).toContain('администраторов компании для оповещения нет');
  });

  it('reads the version of a policy (an older server without it: 1)', () => {
    const wire = (extra: Record<string, unknown> = {}) => ({ id: '0f1e2d3c-0000-4000-8000-0000000000aa', name: 'P', repeat_times: 0, steps: [{ position: 0, delay_min: 0, targets: [{ type: 'user', id: '0f1e2d3c-0000-4000-8000-000000000001' }] }], bindings: [], ...extra });
    expect(parsePolicy(wire({ version: 7 }))?.version).toBe(7);
    expect(parsePolicy(wire())?.version).toBe(1);
    expect(SAMPLE_POLICIES.map((p) => p.version)).toEqual([3, 1]);
  });
});

describe('leaving, focus and the rest of the review', () => {
  it('leaving through the router (sidebar, Ctrl+K, browser back) from a changed editor asks first; Stay has the focus and keeps the edit', async () => {
    await openCritical();
    type(screen.getByLabelText('Название'), 'Правка');
    const router = lastApp?.app.router;
    if (router === undefined) throw new Error('no app');
    void router.navigate({ to: '/settings/escalation' } as never);
    const dialog = await screen.findByRole('alertdialog', { name: 'Выйти без сохранения?' });
    const stay = within(dialog).getByRole('button', { name: 'Остаться' });
    await waitFor(() => { expect(document.activeElement).toBe(stay); });
    // the destructive choice is the quiet one
    expect(within(dialog).getByRole('button', { name: 'Выйти без сохранения' }).className).toContain('ghost');
    fireEvent.click(stay);
    expect(screen.getByLabelText<HTMLInputElement>('Название').value).toBe('Правка');
    expect(router.state.location.pathname).toBe('/probe');
    void router.navigate({ to: '/settings/escalation' } as never);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Выйти без сохранения' }));
    await waitFor(() => { expect(router.state.location.pathname).toBe('/settings/escalation'); });
  });

  it('a clean editor is left through the router without a question', async () => {
    await openCritical();
    const router = lastApp?.app.router;
    if (router === undefined) throw new Error('no app');
    await router.navigate({ to: '/settings/escalation' } as never);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('the editor puts the focus on its heading, and closing returns it to the policy that was opened', async () => {
    await openCritical();
    await waitFor(() => { expect(document.activeElement?.tagName).toBe('H1'); });
    fireEvent.click(screen.getByRole('button', { name: 'Политики эскалации' }));
    await waitFor(() => { expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Открыть политику Backend · критичные' })); });
  });

  it('the comparison with the server is dropped when the form is edited, and a start with milliseconds still matches', async () => {
    const s = source();
    await mount(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть политику Backend · критичные' }));
    await screen.findByRole('list', { name: 'Кому и когда уйдёт алерт, если никто не подтвердит' });
    fireEvent.click(screen.getByRole('button', { name: 'Тестовый инцидент' }));
    await waitFor(() => { expect(screen.getByText(/совпадают с расчётом сервера/)).toBeTruthy(); });
    type(screen.getByLabelText('Название'), 'Правка');
    expect(screen.queryByText(/совпадают с расчётом сервера/)).toBeNull();
    // the server takes whole seconds: a clock with milliseconds must not read as a difference
    cleanup();
    await renderProbe(<PoliciesView source={source()} now={() => NOW + 789} />, ENGINEER, { boot: { loaders } });
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть политику Backend · критичные' }));
    await screen.findByRole('list', { name: 'Кому и когда уйдёт алерт, если никто не подтвердит' });
    fireEvent.click(screen.getByRole('button', { name: 'Тестовый инцидент' }));
    await waitFor(() => { expect(screen.getByText(/совпадают с расчётом сервера/)).toBeTruthy(); });
  });

  it('"fix the errors" has a way to see them, and saving while the lists load says why nothing happened', async () => {
    await openCritical();
    type(screen.getByLabelText('Минут ожидания до уровня 2'), 'abc');
    expect(screen.queryByText('Ожидание: целое число минут от 1 до 1440.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Показать ошибки' }));
    expect(await screen.findByText('Ожидание: целое число минут от 1 до 1440.')).toBeTruthy();
    expect(screen.getByLabelText('Минут ожидания до уровня 2').getAttribute('aria-describedby')).not.toBeNull();
    cleanup();
    const slow = source({ delayMs: 300 });
    await mount(slow);
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть политику Backend · критичные' }));
    await screen.findByRole('button', { name: 'Сохранить' });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(screen.getAllByText(/ещё не загружен: сохранить пока нельзя/).length).toBeGreaterThan(0);
    expect(slow.calls).not.toContain('update');
  });

  it('a stored delay of 0 on a level that is not the last stays 0 and is shown as the error it is', () => {
    const row: PolicyRow = { ...CRITICAL, levels: [{ delayMin: 0, targets: CRITICAL.levels[0]?.targets ?? [] }, ...CRITICAL.levels.slice(1)] };
    expect(draftOf(row).levels.map((l) => l.delayMin)).toEqual(['0', '10', '5']);
    expect(problemsOf(draftOf(row), SAMPLE_DIRECTORY).map((p) => p.code)).toEqual(['delay_out_of_range']);
  });
});

describe('what a failed save means', () => {
  async function fillNew(s: ReturnType<typeof source>): Promise<void> {
    await mount(s);
    fireEvent.click(await screen.findByRole('button', { name: 'Политика' }));
    await screen.findByLabelText('Добавить получателя на уровень 1');
    type(screen.getByLabelText('Название'), 'Новая');
    fireEvent.change(screen.getByLabelText('Добавить получателя на уровень 1'), { target: { value: 'channel:ch-tg' } });
    fireEvent.click(screen.getByRole('button', { name: 'Добавить' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Пока нигде не применять' }));
  }

  it('409 idempotency_in_progress is an unknown outcome: "may already be saved", and the retry reuses the key', async () => {
    let failure: Error | null = new ApiError({ code: 'idempotency_in_progress', status: 409, message: 'x' });
    const s = source({ fail: (a) => (a === 'create' ? failure : null) });
    await fillNew(s);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Возможно, политика уже сохранена')).toBeTruthy();
    expect(screen.queryByText('Политика не сохранена')).toBeNull();
    failure = null;
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(s.keys).toHaveLength(2); });
    expect(s.keys[1]).toBe(s.keys[0]);
  });

  it('a conflict or a refusal that may have been applied is not shown as definite; a plain conflict is the name', async () => {
    const maybe = new ApiError({ code: 'conflict', status: 409, message: 'x', mayHaveBeenApplied: true });
    const s = source({ fail: (a) => (a === 'create' ? maybe : null) });
    await fillNew(s);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Возможно, политика уже сохранена')).toBeTruthy();
    expect(screen.queryByText('Политика с таким названием уже есть.')).toBeNull();
    cleanup();
    const plain = source({ fail: (a) => (a === 'create' ? new ApiError({ code: 'conflict', status: 409, message: 'x' }) : null) });
    await fillNew(plain);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Политика с таким названием уже есть.')).toBeTruthy();
    expect(screen.queryByText('Возможно, политика уже сохранена')).toBeNull();
    const forbidden = new ApiError({ code: 'forbidden', status: 403, message: 'x', mayHaveBeenApplied: true });
    cleanup();
    const f = source({ fail: (a) => (a === 'create' ? forbidden : null) });
    await fillNew(f);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Возможно, политика уже сохранена')).toBeTruthy();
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

