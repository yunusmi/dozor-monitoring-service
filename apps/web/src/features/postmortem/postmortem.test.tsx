import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { NetworkError, TimeoutError } from '../../app/api/errors';
import { renderApp, snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakeIncidentsSource, sampleIncidents, uuid } from '../incidents/fake';
import { createFakePostmortemSource, SAMPLE_CONTEXT, SAMPLE_DAYS_AGO, SAMPLE_INCIDENT_ID, SAMPLE_POSTMORTEM, sampleContext, type FakeOptions } from './fake';
import feature from './feature';
import { blockCacheSize, clean, exportFileName, parseBlocks, renderInline, safeHref, toMarkdown } from './markdown';
import { PostmortemView } from './PostmortemPage';
import { isEditable, mayManage, transitions } from './rules';
import { EMPTY_SECTIONS, parseContext, parsePostmortem, putBodyIsValid, toPutBody, type PostmortemRecord } from './source';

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

const loaders = { ...probeLoaders, '/src/features/postmortem/feature.ts': () => import('./feature') };

async function mount(options: FakeOptions = {}, role: RoleOptions = ENGINEER) {
  const source = createFakePostmortemSource(options);
  const app = await renderProbe(<PostmortemView source={source} incidentId={SAMPLE_INCIDENT_ID} />, role);
  return { source, app };
}

const withBody = (patch: Partial<PostmortemRecord>): PostmortemRecord => ({ ...SAMPLE_POSTMORTEM, ...patch });
const notice = (): string => document.querySelector('.pm-notice')?.textContent ?? '';

describe('the screen in each status', () => {
  it('a draft: tag, facts, sections, tasks with owners, and the timeline of the incident', async () => {
    await mount();
    expect(await screen.findByRole('heading', { level: 1, name: 'Постмортем' })).toBeTruthy();
    expect(screen.getByText('Черновик')).toBeTruthy();
    expect(screen.getByText(/INC-143 · postgresql: connection refused/)).toBeTruthy();
    expect(screen.getByText('22 мин')).toBeTruthy();
    expect(screen.getByText('1:12')).toBeTruthy();
    for (const h of ['Что случилось', 'Почему', 'Что сработало хорошо и чему научились', 'Как восстановили']) expect(screen.getByRole('heading', { level: 2, name: h })).toBeTruthy();
    // an empty section the mockup does not show stays out
    expect(screen.queryByRole('heading', { name: 'Влияние' })).toBeNull();
    expect(screen.getByText('Вернуть пул external к 10, вынести в конфиг')).toBeTruthy();
    expect(await screen.findByText('Марк Л.')).toBeTruthy();
    const timeline = screen.getByRole('complementary');
    expect(within(timeline).getAllByRole('listitem')).toHaveLength(SAMPLE_CONTEXT.events.length);
    expect(within(timeline).getByText('Деплой external 2.8')).toBeTruthy();
  });

  it('draft -> review -> published; publishing asks first (focus on Cancel) and then the text is read-only', async () => {
    const { source } = await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Отправить на ревью' }));
    await waitFor(() => { expect(screen.getByText('На ревью')).toBeTruthy(); });
    expect(source.saves.at(-1)?.status).toBe('review');
    expect(notice()).toBe('Отправлено на ревью.');
    expect(screen.getByRole('button', { name: 'Вернуть в черновик' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Опубликовать' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Опубликовать постмортем?' });
    await waitFor(() => { expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Отмена' })); });
    expect(source.saves).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Опубликовать' }));
    await waitFor(() => { expect(screen.getByText('Опубликован')).toBeTruthy(); });
    expect(source.saves.at(-1)?.status).toBe('published');
    expect(screen.queryByRole('button', { name: 'Редактировать' })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText('Опубликованный постмортем нельзя изменить.')).toBeTruthy();
    // export stays
    expect(screen.getByRole('button', { name: 'Скачать .md' })).toBeTruthy();
  });

  it('review can go back to a draft', async () => {
    const { source } = await mount({ postmortem: withBody({ status: 'review' }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Вернуть в черновик' }));
    await waitFor(() => { expect(screen.getByText('Черновик')).toBeTruthy(); });
    expect(source.saves.at(-1)?.status).toBe('draft');
  });

  it('an unknown status of a newer server is shown and offers nothing', async () => {
    await mount({ postmortem: withBody({ status: 'archived' }) });
    expect(await screen.findByText('Другой статус')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Редактировать' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Отправить на ревью' })).toBeNull();
  });

  it('English', async () => {
    await mount({}, { ...ENGINEER, locale: 'en' });
    expect(await screen.findByRole('heading', { level: 1, name: 'Postmortem' })).toBeTruthy();
    expect(screen.getByText('Draft')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send for review' })).toBeTruthy();
    expect(screen.getByText('22 min')).toBeTruthy();
    expect(screen.getByText('Timeline from the incident', { selector: 'h2' })).toBeTruthy();
  });
});

describe('who may do what', () => {
  it('a viewer reads and exports, nothing else', async () => {
    await mount({}, { role: 'viewer', unrestrictedScope: true });
    await screen.findByRole('heading', { level: 1, name: 'Постмортем' });
    for (const name of ['Редактировать', 'Отправить на ревью', 'Опубликовать', 'Черновик ИИ']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole('button', { name: 'Скопировать Markdown' })).toBeTruthy();
  });

  it('an engineer limited to other environments gets nothing to change', async () => {
    await mount({ context: { ...SAMPLE_CONTEXT, envId: 'e-other' } }, { role: 'engineer', unrestrictedScope: false });
    await screen.findByRole('heading', { level: 1, name: 'Постмортем' });
    expect(screen.queryByRole('button', { name: 'Редактировать' })).toBeNull();
  });

  it('rules: deny by default', () => {
    expect(mayManage(undefined, { unrestrictedScope: true, envInScope: true })).toBe(false);
    expect(mayManage('owner', { unrestrictedScope: undefined, envInScope: false })).toBe(false);
    expect(mayManage('engineer', { unrestrictedScope: false, envInScope: true })).toBe(true);
    expect(transitions('draft')).toEqual(['review']);
    expect(transitions('review')).toEqual(['draft', 'published']);
    expect(transitions('published')).toEqual([]);
    expect(transitions('weird')).toEqual([]);
    expect(isEditable('published')).toBe(false);
  });
});

describe('the fake save and the incident flag (T-232)', () => {
  const input = { status: 'draft' as const, sections: EMPTY_SECTIONS, tasks: [] };
  it('a save sets has_postmortem of the incident in the incidents fake', async () => {
    const incidents = createFakeIncidentsSource(sampleIncidents(Date.now()), { postmortems: [] });
    const target = uuid(2);
    expect(incidents.rows().find((r) => r.id === target)?.has_postmortem).toBe(false);
    await createFakePostmortemSource({ incidents }).save(target, input);
    expect(incidents.rows().find((r) => r.id === target)?.has_postmortem).toBe(true);
  });
  it('a failed save leaves the flag alone', async () => {
    const incidents = createFakeIncidentsSource(sampleIncidents(Date.now()), { postmortems: [] });
    const source = createFakePostmortemSource({ incidents, fail: (action) => (action === 'save' ? new Error('x') : null) });
    await expect(source.save(uuid(2), input)).rejects.toThrow('x');
    expect(incidents.rows().some((r) => r.has_postmortem)).toBe(false);
  });
});

describe('the sample INC-143 moves with the calendar (T-297, T-444: fixed dates left the default 30-day list after 2026-12-24)', () => {
  const DAY = 86_400_000;
  // the default "30 days" of the incidents page: from the start of the UTC day 30 days ago (IncidentsPage periodStart)
  const listFrom = (now: number): number => Math.floor((now - 30 * DAY) / DAY) * DAY;

  it('on any day it lies inside the default list, in the past, at the 14:02 UTC of its summary', () => {
    for (const iso of ['2026-12-24T00:00:00.000Z', '2026-12-25T12:00:00.000Z', '2026-12-31T23:59:59.999Z', '2027-03-01T00:00:00.001Z', '2031-07-15T14:01:00.000Z']) {
      const now = Date.parse(iso);
      const context = sampleContext(now);
      expect(Date.parse(context.startedAt), iso).toBeGreaterThanOrEqual(listFrom(now));
      expect(Math.max(...context.events.map((e) => Date.parse(e.at))), iso).toBeLessThan(now);
      // the summary says "В 14:02": the start keeps that time of day (UTC, as the fixed sample had)
      expect(context.startedAt.slice(11, 16), iso).toBe('14:02');
      expect(SAMPLE_POSTMORTEM.sections.summary).toContain('14:02');
      // the timeline keeps its order and gaps: acknowledged 72 s and resolved 22 min after the start
      expect(Date.parse(context.ackedAt ?? '') - Date.parse(context.startedAt)).toBe(72_000);
      expect(Date.parse(context.resolvedAt ?? '') - Date.parse(context.startedAt)).toBe(22 * 60_000);
      expect(context.events.map((e) => e.at)).toEqual([...context.events.map((e) => e.at)].sort());
    }
  });

  it('the loaded sample is relative to now, and the incidents fake lists it in the default window next to its postmortem', async () => {
    const now = Date.now();
    // an instant of the day SAMPLE_CONTEXT was built for (module load); its own clock, not the real one, so a run across 00:00 UTC
    // compares two samples of the same day (T-455)
    const loaded = Date.parse(SAMPLE_CONTEXT.startedAt) + SAMPLE_DAYS_AGO * DAY;
    expect(SAMPLE_CONTEXT).toEqual(sampleContext(loaded));
    expect(Date.parse(SAMPLE_CONTEXT.startedAt)).toBeGreaterThan(now - (SAMPLE_DAYS_AGO + 1) * DAY);
    expect(Date.parse(SAMPLE_POSTMORTEM.updatedAt)).toBeGreaterThan(Date.parse(SAMPLE_CONTEXT.resolvedAt ?? ''));
    expect(Date.parse(SAMPLE_POSTMORTEM.updatedAt)).toBeLessThan(now);
    const incidents = createFakeIncidentsSource(undefined, { now: () => loaded });
    const page = await incidents.list({ view: 'all', envId: null, assignee: null, from: new Date(listFrom(now)).toISOString(), cursor: null, signal: new AbortController().signal });
    expect(page.items.find((i) => i.id === SAMPLE_INCIDENT_ID)).toMatchObject({ number: 143, started_at: SAMPLE_CONTEXT.startedAt, resolved_at: SAMPLE_CONTEXT.resolvedAt, has_postmortem: true });
  });
});

describe('editing', () => {
  it('edits a section and a task, saves with the status kept, and the screen shows the saved text', async () => {
    const { source } = await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Редактировать' }));
    const area = screen.getByRole('textbox', { name: /^Что случилось/ });
    fireEvent.change(area, { target: { value: 'Новый текст' } });
    fireEvent.change(screen.getByLabelText('Название задачи 2'), { target: { value: '  Поправить алерт  ' } });
    expect(screen.getByText('Изменения ещё не сохранены.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('textbox', { name: /^Что случилось/ })).toBeNull(); });
    const sent = source.saves.at(-1);
    expect(sent?.status).toBe('draft');
    expect(sent?.sections.summary).toBe('Новый текст');
    expect(sent?.tasks[1]?.title).toBe('Поправить алерт');
    expect(putBodyIsValid(sent ?? { status: 'draft', sections: EMPTY_SECTIONS, tasks: [] })).toBe(true);
    expect(screen.getByText('Новый текст')).toBeTruthy();
    expect(notice()).toBe('Изменения сохранены.');
  });

  it('submitting the form (Enter in a task title) does not save', async () => {
    const { source } = await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Редактировать' }));
    const form = screen.getByRole('form', { name: 'Редактировать' });
    fireEvent.submit(form);
    expect(source.saves).toHaveLength(0);
  });

  it('a task without a title is not sent', async () => {
    const { source } = await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Редактировать' }));
    fireEvent.click(screen.getByRole('button', { name: 'Добавить задачу' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Укажите название задачи')).toBeTruthy();
    expect(source.saves).toHaveLength(0);
  });

  it('removing a task and cancelling: dirty edits ask first, and Cancel of the dialog keeps editing', async () => {
    await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Редактировать' }));
    fireEvent.click(screen.getByRole('button', { name: 'Убрать задачу 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Отбросить изменения?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Продолжить правки' }));
    expect(screen.getAllByLabelText(/^Название задачи/)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Отбросить' }));
    await waitFor(() => { expect(screen.queryByRole('textbox', { name: /^Что случилось/ })).toBeNull(); });
    expect(screen.getByText('Вернуть пул external к 10, вынести в конфиг')).toBeTruthy();
  });

  it('an untouched editor cancels without asking', async () => {
    await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Редактировать' }));
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('textbox', { name: /^Что случилось/ })).toBeNull();
  });

  it('a task is ticked off from the view', async () => {
    const { source } = await mount();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Добавить проверку: занято подключений Postgres > 80%' }));
    await waitFor(() => { expect(source.saves).toHaveLength(1); });
    expect(source.saves[0]?.tasks.map((x) => x.done)).toEqual([true, true]);
  });

  it('a save that fails with an unknown outcome says "may already be saved", keeps the edits and re-reads', async () => {
    let fail = true;
    const { source } = await mount({ fail: (a) => (a === 'save' && fail ? new ApiError({ code: 'unknown_code', status: 503, message: 'x' }) : null) });
    fireEvent.click(await screen.findByRole('button', { name: 'Редактировать' }));
    fireEvent.change(screen.getByRole('textbox', { name: /^Что случилось/ }), { target: { value: 'Мои правки' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect((await screen.findByRole('alert')).textContent).toContain('возможно, изменение уже сохранено');
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Что случилось/ }).value).toBe('Мои правки');
    await waitFor(() => { expect(source.calls.filter((c) => c === 'get').length).toBeGreaterThanOrEqual(2); });
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('textbox', { name: /^Что случилось/ })).toBeNull(); });
  });

  it('a conflict and a refusal have their own words', async () => {
    let code = 409;
    await mount({ fail: (a) => (a === 'save' ? new ApiError({ code: code === 409 ? 'conflict' : 'forbidden', status: code, message: 'x' }) : null) });
    fireEvent.click(await screen.findByRole('button', { name: 'Редактировать' }));
    fireEvent.change(screen.getByRole('textbox', { name: /^Что случилось/ }), { target: { value: 'a' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect((await screen.findByRole('alert')).textContent).toContain('уже изменил кто-то другой');
    code = 403;
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('Недостаточно прав'); });
  });
});

describe('an unknown outcome of a save', () => {
  const cases: readonly [string, () => Error][] = [
    ['408', () => new ApiError({ code: 'unknown_code', status: 408, message: 'x' })],
    ['a network error that may have been applied', () => new NetworkError(new Error('x'), true)],
    ['a timeout', () => new TimeoutError(1000, true)],
    ['an unreadable 2xx', () => new ApiError({ code: 'invalid_response', status: 200, message: 'x', mayHaveBeenApplied: true })],
    ['idempotency_in_progress (a 409)', () => new ApiError({ code: 'idempotency_in_progress', status: 409, message: 'x' })],
  ];
  it.each(cases)('%s says "may already be saved", not "somebody else changed it"', async (_name, make) => {
    const { source } = await mount({ fail: (a) => (a === 'save' ? make() : null) });
    fireEvent.click(await screen.findByRole('button', { name: 'Редактировать' }));
    fireEvent.change(screen.getByRole('textbox', { name: /^Что случилось/ }), { target: { value: 'a' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('возможно, изменение уже сохранено');
    expect(alert.textContent).not.toContain('кто-то другой');
    await waitFor(() => { expect(source.calls.filter((c) => c === 'get').length).toBeGreaterThanOrEqual(2); });
  });
});

describe('AI draft', () => {
  it('asks before replacing text, fills the editor, and stores nothing until Save', async () => {
    const { source } = await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Черновик ИИ' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Заменить текст черновиком ИИ?' });
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Отмена' }));
    expect(source.draftKeys).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Заменить' }));
    await waitFor(() => { expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Что случилось/ }).value).toBe('Черновик ИИ: что случилось.'); });
    expect(source.draftKeys).toHaveLength(1);
    expect(source.saves).toHaveLength(0);
    expect(notice()).toContain('ИИ собрал черновик');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.saves).toHaveLength(1); });
    expect(source.saves[0]?.sections.rootCause).toBe('Черновик ИИ: причина.');
  });

  it('with no postmortem yet it runs at once; the mark "AI draft" stays on the filled sections only until they are edited', async () => {
    const { source } = await mount({ postmortem: null });
    fireEvent.click(await screen.findByRole('button', { name: 'Черновик ИИ' }));
    await waitFor(() => { expect(screen.getByText('Постмортем ещё не сохранён.')).toBeTruthy(); });
    expect(source.draftKeys).toHaveLength(1);
    expect(source.saves).toHaveLength(0);
    // the filled sections carry the mark, the empty ones do not, and the first edit removes it
    expect(screen.getAllByText('черновик ИИ')).toHaveLength(2);
    fireEvent.change(screen.getByRole('textbox', { name: /^Что случилось/ }), { target: { value: 'Мой текст' } });
    expect(screen.queryByText('черновик ИИ')).toBeNull();
  });

  it('keeps the tasks: 5 tasks, AI draft, replace, save, the 5 tasks are still there', async () => {
    const tasks = [1, 2, 3, 4, 5].map((n) => ({ title: `Задача ${String(n)}`, ownerId: null, done: n === 2 }));
    const { source } = await mount({ postmortem: withBody({ sections: EMPTY_SECTIONS, tasks }) });
    // only tasks, no text: the confirm still appears
    fireEvent.click(await screen.findByRole('button', { name: 'Черновик ИИ' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Заменить текст черновиком ИИ?' });
    expect(dialog.textContent).toContain('Задачи останутся');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Заменить' }));
    await waitFor(() => { expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Что случилось/ }).value).toBe('Черновик ИИ: что случилось.'); });
    expect(screen.getAllByLabelText(/^Название задачи/)).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.saves).toHaveLength(1); });
    expect(source.saves[0]?.tasks).toEqual(tasks);
  });

  it('keeps the tasks of an editor in progress too', async () => {
    const { source } = await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Редактировать' }));
    fireEvent.click(screen.getByRole('button', { name: 'Добавить задачу' }));
    fireEvent.change(screen.getByLabelText('Название задачи 3'), { target: { value: 'Новая' } });
    fireEvent.click(screen.getByRole('button', { name: 'Черновик ИИ' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Заменить' }));
    await waitFor(() => { expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Что случилось/ }).value).toBe('Черновик ИИ: что случилось.'); });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.saves).toHaveLength(1); });
    expect(source.saves[0]?.tasks.map((x) => x.title)).toEqual([SAMPLE_POSTMORTEM.tasks[0]?.title, SAMPLE_POSTMORTEM.tasks[1]?.title, 'Новая']);
  });

  it('the key of the action repeats after an unknown outcome and renews after success or a definite refusal', async () => {
    let step = 0;
    const answers = [new ApiError({ code: 'unknown_code', status: 503, message: 'x' }), null, new ApiError({ code: 'validation_failed', status: 400, message: 'x' }), null];
    const { source } = await mount({ postmortem: null, fail: (a) => (a === 'draft' ? (answers[step++] ?? null) : null) });
    const press = async (): Promise<void> => { fireEvent.click(await screen.findByRole('button', { name: 'Черновик ИИ' })); };
    await press();
    await screen.findByRole('alert');
    await new Promise((r) => setTimeout(r, 50));
    // unknown outcome: the same key on the retry
    await press();
    await waitFor(() => { expect(source.draftKeys).toHaveLength(2); });
    expect(source.draftKeys[1]).toBe(source.draftKeys[0]);
    // success: the editor opens, a replace asks first, and that is a NEW action with a new key
    await waitFor(() => { expect(screen.getByRole('textbox', { name: /^Что случилось/ })).toBeTruthy(); });
    fireEvent.click(screen.getByRole('button', { name: 'Черновик ИИ' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Заменить' }));
    await screen.findAllByRole('alert');
    expect(source.draftKeys).toHaveLength(3);
    expect(source.draftKeys[2]).not.toBe(source.draftKeys[1]);
    // a definite 4xx renews it as well
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Заменить' }));
    await waitFor(() => { expect(source.draftKeys).toHaveLength(4); });
    expect(source.draftKeys[3]).not.toBe(source.draftKeys[2]);
  });

  it('AI turned off: its own message, the form is untouched', async () => {
    await mount({ postmortem: null, fail: (a) => (a === 'draft' ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) });
    fireEvent.click(await screen.findByRole('button', { name: 'Черновик ИИ' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Черновик ИИ недоступен');
    expect(screen.getByText('Постмортема ещё нет')).toBeTruthy();
  });

  it('AI off in the incident (Q-13): no "Черновик ИИ" anywhere, the rest of the screen works', async () => {
    const off = { ...SAMPLE_CONTEXT, aiOff: true };
    await mount({ postmortem: null, context: off });
    expect(await screen.findByText('Постмортема ещё нет')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Черновик ИИ' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Начать черновик' }));
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Сохранить' })).toBeTruthy(); });
    expect(screen.queryByRole('button', { name: 'Черновик ИИ' })).toBeNull();
    cleanup();
    await mount({ context: off });
    expect(await screen.findByRole('button', { name: 'Редактировать' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Черновик ИИ' })).toBeNull();
  });

  it('409 ai_unavailable of the server (T-082) gets the same message', async () => {
    await mount({ postmortem: null, fail: (a) => (a === 'draft' ? new ApiError({ code: 'ai_unavailable', status: 409, message: 'x' }) : null) });
    fireEvent.click(await screen.findByRole('button', { name: 'Черновик ИИ' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Черновик ИИ недоступен');
    expect(screen.getByText('Постмортема ещё нет')).toBeTruthy();
  });
});

describe('empty, loading and error', () => {
  it('no postmortem: an engineer can start, a viewer is told', async () => {
    const { source } = await mount({ postmortem: null });
    expect(await screen.findByRole('heading', { level: 2, name: 'Постмортема ещё нет' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Начать черновик' }));
    // an empty editor, nothing stored yet
    expect(await screen.findByRole('textbox', { name: /^Что случилось/ })).toBeTruthy();
    expect(source.saves).toHaveLength(0);
    expect(screen.getByText('Постмортем ещё не сохранён.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.saves).toHaveLength(1); });
    expect(source.saves[0]?.status).toBe('draft');
    expect(putBodyIsValid(source.saves[0] ?? { status: 'draft', sections: EMPTY_SECTIONS, tasks: [] })).toBe(true);
    await waitFor(() => { expect(screen.queryByText('Постмортема ещё нет')).toBeNull(); });
  });

  it('no postmortem, a viewer', async () => {
    await mount({ postmortem: null }, { role: 'viewer', unrestrictedScope: true });
    expect(await screen.findByText('Постмортем для этого инцидента ещё не написан.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Начать черновик' })).toBeNull();
  });

  it('loading is announced', async () => {
    await mount({ delayMs: 60 });
    expect(await screen.findByText('Загружаем постмортем…')).toBeTruthy();
    await screen.findByRole('heading', { level: 1, name: 'Постмортем' });
  });

  it('an error shows the retry screen and retrying works', async () => {
    let fail = true;
    const { source } = await mount({ fail: (a) => (a === 'get' && fail ? new ApiError({ code: 'validation_failed', status: 400, message: 'x' }) : null) });
    const retry = await screen.findByRole('button', { name: /Повторить/ });
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByRole('heading', { level: 1, name: 'Постмортем' })).toBeTruthy();
    expect(source.calls.filter((c) => c === 'get').length).toBeGreaterThanOrEqual(2);
  });

  it('a missing incident gets the not-found screen', async () => {
    await mount({ fail: (a) => (a === 'context' ? new ApiError({ code: 'not_found', status: 404, message: 'x' }) : null) });
    expect(await screen.findByRole('heading', { level: 2, name: 'Такого инцидента нет' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'К инцидентам' })).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 1, name: 'Постмортем' })).toBeNull();
  });

  it('a 403 gets the forbidden screen', async () => {
    await mount({ fail: (a) => (a === 'get' ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) });
    expect(await screen.findByRole('heading', { level: 2, name: 'Нет доступа' })).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 1, name: 'Постмортем' })).toBeNull();
  });

  it('a failed refresh with data on screen is a banner, and the editor with its edits stays', async () => {
    let broken = false;
    const { app } = await mount({ fail: (a) => (broken && a === 'get' ? new ApiError({ code: 'validation_failed', status: 400, message: 'x' }) : null) });
    fireEvent.click(await screen.findByRole('button', { name: 'Редактировать' }));
    fireEvent.change(screen.getByRole('textbox', { name: /^Что случилось/ }), { target: { value: 'Мои правки' } });
    broken = true;
    await app.app.queryClient.invalidateQueries();
    expect(await screen.findByText(/Не удалось обновить данные/)).toBeTruthy();
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Что случилось/ }).value).toBe('Мои правки');
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() => { expect(screen.queryByText(/Не удалось обновить данные/)).toBeNull(); });
  });

  it('the route is registered through the loaders and open to a viewer', async () => {
    expect(feature.routes?.map((r) => [r.path, r.access])).toEqual([['/incidents/$incidentId/postmortem', { kind: 'role', minRole: 'viewer' }]]);
    const app = await renderApp({ path: `/incidents/${SAMPLE_INCIDENT_ID}/postmortem`, fake: { snapshot: snapshotWithRole('viewer', { unrestrictedScope: true }) }, boot: { loaders } });
    await waitFor(() => { expect(document.title).toContain('Постмортем'); });
    expect(screen.queryByRole('heading', { name: 'Нет доступа' })).toBeNull();
    app.unmount();
  });

  it('the names of members failing to load do not break the screen', async () => {
    await mount({ fail: (a) => (a === 'people' ? new Error('no') : null) });
    expect(await screen.findByText('Участник')).toBeTruthy();
    expect(await screen.findByText(/Имена участников недоступны/)).toBeTruthy();
  });
});

describe('text is never HTML', () => {
  const hostile = 'Привет <img src=x onerror="alert(1)"> <script>alert(2)</script>\n\n[клик](javascript:alert(3)) [ok](https://example.org/a?b=1) **жирный** `код`\n\n- пункт <b>1</b>';

  it('renders as text: no element from markup, no javascript: link, safe attributes on http links', async () => {
    await mount({ postmortem: withBody({ sections: { ...EMPTY_SECTIONS, summary: hostile } }) });
    await screen.findByText(/Привет/);
    const main = document.querySelector('.pm-main') as HTMLElement;
    expect(main.querySelector('img, script, b')).toBeNull();
    expect(main.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(main.textContent).toContain('<script>alert(2)</script>');
    const links = [...main.querySelectorAll('a')].filter((a) => !a.classList.contains('pm-back'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.org/a?b=1']);
    expect(links[0]?.getAttribute('rel')).toContain('noopener');
    expect(main.textContent).toContain('[клик](javascript:alert(3))');
    expect(main.querySelector('strong')?.textContent).toBe('жирный');
    expect(main.querySelector('code')?.textContent).toBe('код');
    expect(main.querySelectorAll('.pm-prose li')).toHaveLength(1);
  });

  it('a hostile title and timeline text stay text', async () => {
    await mount({ context: { ...SAMPLE_CONTEXT, title: '<img src=x onerror=alert(1)>', events: [{ id: 'x', at: SAMPLE_CONTEXT.startedAt, type: 'note', detail: '<svg onload=alert(1)>' }] } });
    await screen.findByRole('heading', { level: 1, name: 'Постмортем' });
    expect(document.querySelector('.pm-page img, .pm-page svg[onload]')).toBeNull();
    expect(document.querySelector('.pm-page')?.textContent).toContain('<svg onload=alert(1)>');
  });

  it('safeHref refuses mixed-case and other schemes, userinfo and whitespace', () => {
    for (const bad of ['JaVaScRiPt:alert(1)', 'vbscript:msgbox(1)', 'https://user:pw@example.org/', 'https://user@example.org/', ' https://example.org/', 'https://example.org/ ', 'https://exa mple.org/', 'ftp://example.org/', 'https://example.org/\u202Ex']) expect(safeHref(bad)).toBeNull();
    expect(safeHref('HTTPS://Example.org/Path')).toBe('https://example.org/Path');
  });

  it('clean drops invisible and bidi characters and keeps joiners, tabs and line breaks', () => {
    expect(clean('a\u00ADb\u061Cc\u180Ed\uFFF9e\uFFFBf\u{E0041}g\u{E007F}h\u200Bi')).toBe('abcdefghi');
    expect(clean('क\u200Dष \u200C\tx\ny')).toBe('क\u200Dष \u200C\tx\ny');
  });

  it('clean replaces a lone surrogate with U+FFFD and keeps a whole pair', () => {
    expect(clean('a\uD83Db')).toBe('a\uFFFDb');
    expect(clean('a\uDE00b')).toBe('a\uFFFDb');
    expect(clean('x\uD83D')).toBe('x\uFFFD');
    expect(clean('\uDE00\uD83D')).toBe('\uFFFD\uFFFD');
    expect(clean('ok \u{1F600} ok')).toBe('ok \u{1F600} ok');
  });

  it('a lone surrogate typed into a section or a task is replaced before the save', async () => {
    const { source } = await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Редактировать' }));
    fireEvent.change(screen.getByRole('textbox', { name: /^Что случилось/ }), { target: { value: 'cut \uD83D here' } });
    fireEvent.change(screen.getByLabelText('Название задачи 2'), { target: { value: 'task \uDE00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.saves).toHaveLength(1); });
    const sent = source.saves[0]!;
    expect(sent.sections.summary).toBe('cut \uFFFD here');
    expect(sent.tasks[1]?.title).toBe('task \uFFFD');
    expect(JSON.stringify(sent)).not.toMatch(/\\ud83d|\\ude00/i);
  });

  it('the parsed-text cache is dropped when the page closes', async () => {
    const { app } = await mount();
    await screen.findByRole('heading', { level: 1, name: 'Постмортем' });
    parseBlocks('a text that stays in the cache');
    expect(blockCacheSize()).toBeGreaterThan(0);
    app.unmount();
    expect(blockCacheSize()).toBe(0);
  });

  it('a 20 000 character line of "[" is parsed fast', () => {
    const line = '['.repeat(20_000);
    const start = performance.now();
    parseBlocks(line);
    void renderInline(line);
    void renderInline(`[${'a'.repeat(20_000)}](${'b'.repeat(20_000)}`);
    expect(performance.now() - start).toBeLessThan(1500);
  });

  it('parseBlocks is memoised per text', () => {
    expect(parseBlocks('same text')).toBe(parseBlocks('same text'));
  });

  it('unit: links, control characters, blocks', () => {
    expect(safeHref('javascript:alert(1)')).toBeNull();
    expect(safeHref('data:text/html,x')).toBeNull();
    expect(safeHref('//evil.example')).toBeNull();
    expect(safeHref('https://a.example/x')).toBe('https://a.example/x');
    expect(parseBlocks('a\u202Eb\u200B\n\n- x\n- y')).toEqual([{ kind: 'p', text: 'ab' }, { kind: 'ul', items: ['x', 'y'] }]);
    expect(renderInline('**a** and `b`').filter((x) => x !== null)).toHaveLength(3);
  });
});

describe('export', () => {
  it('copies Markdown of the saved postmortem', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await mount();
    await screen.findByText('Марк Л.');
    fireEvent.click(await screen.findByRole('button', { name: 'Скопировать Markdown' }));
    await waitFor(() => { expect(notice()).toBe('Markdown скопирован.'); });
    const text = String((writeText.mock.calls[0] as unknown[] | undefined)?.[0]);
    expect(text.startsWith('# INC-143 · postgresql: connection refused\n')).toBe(true);
    expect(text).toContain('## Что случилось');
    expect(text).toContain('- [x] Вернуть пул external к 10, вынести в конфиг — Марк Л.');
    expect(text).not.toContain('## Влияние');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('a refused clipboard points to the file', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true });
    await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Скопировать Markdown' }));
    await waitFor(() => { expect(notice()).toContain('Не удалось скопировать'); });
  });

  it('downloads a .md file named after the incident', async () => {
    const created: Blob[] = [];
    URL.createObjectURL = (b: Blob | MediaSource) => { created.push(b as Blob); return 'blob:x'; };
    URL.revokeObjectURL = () => undefined;
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
    await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Скачать .md' }));
    expect(names).toEqual(['INC-143-postmortem.md']);
    expect(await created[0]?.text()).toContain('# INC-143');
    expect(exportFileName(7.9)).toBe('INC-7-postmortem.md');
  });

  it('toMarkdown drops control characters and keeps a task on one line', () => {
    const md = toMarkdown(SAMPLE_CONTEXT, withBody({ tasks: [{ title: 'a\nb\u202E', ownerId: null, done: false }] }), {
      title: 'Draft', status: 'Status', sections: { summary: 'S', impact: 'I', rootCause: 'R', resolution: 'X', lessons: 'L' }, tasks: 'Tasks', noOwner: '-', ownerName: () => 'nobody',
    });
    expect(md).toContain('- [ ] a b — nobody');
    expect(md).not.toContain('\u202E');
  });
});

describe('the contract', () => {
  const uuid = (n: number): string => `0b0a5f1e-0000-4a6e-9a11-${String(n).padStart(12, '0')}`;

  it('reads a postmortem tolerantly: unknown status stays a string, missing sections are empty', () => {
    const rec = parsePostmortem({ id: uuid(1), incident_id: uuid(2), status: 'archived', body: { summary: 'x' }, tasks: [{ title: 't' }, { title: 'u', owner_id: uuid(3), done: true }], updated_at: '2026-11-24T15:00:00.000Z' });
    expect(rec.status).toBe('archived');
    expect(rec.sections).toEqual({ ...EMPTY_SECTIONS, summary: 'x' });
    expect(rec.tasks).toEqual([{ title: 't', ownerId: null, done: false }, { title: 'u', ownerId: uuid(3), done: true }]);
    expect(() => parsePostmortem({ id: 'no' })).toThrow();
  });

  it('reads the timeline of the incident: only note, message and title texts are kept', () => {
    const ctx = parseContext({
      id: uuid(1), number: 143, env_id: uuid(2), root_check_id: null, root_service_id: null, severity: 'critical', status: 'resolved', title: 'T', started_at: '2026-11-24T14:02:00.000Z',
      acked_at: null, acked_by: null, resolved_at: null, escalated: false, escalation_level: 0, manual: false, has_postmortem: false, last_notified_at: null, policy_id: null, escalate_at: null, ai_summary: null,
      events: [{ id: uuid(5), at: '2026-11-24T14:03:00.000Z', type: 'note', actor_id: null, data: { text: 'hello', secret: 'no' } }, { id: uuid(6), at: '2026-11-24T14:04:00.000Z', type: 'acked', actor_id: null, data: { text: 'ignored' } }],
      events_next_cursor: null, alerts: [],
    });
    expect(ctx.events.map((e) => e.detail)).toEqual(['hello', '']);
    expect(ctx.aiOff).toBe(false);
  });

  it('reads AI off from the AI state of the incident (T-082); any other state keeps the AI controls', () => {
    const detail = (aiSummary: unknown) => ({
      id: uuid(1), number: 143, env_id: uuid(2), root_check_id: null, root_service_id: null, severity: 'critical', status: 'resolved', title: 'T', started_at: '2026-11-24T14:02:00.000Z',
      acked_at: null, acked_by: null, resolved_at: null, escalated: false, escalation_level: 0, manual: false, has_postmortem: false, last_notified_at: null, policy_id: null, escalate_at: null, ai_summary: aiSummary,
      events: [], events_next_cursor: null, alerts: [],
    });
    expect(parseContext(detail({ state: 'unavailable', reason: 'company_off' })).aiOff).toBe(true);
    expect(parseContext(detail({ state: 'unavailable', reason: 'not_configured' })).aiOff).toBe(true);
    for (const other of [{ state: 'pending' }, { state: 'ready', happening: 'h' }, { state: 'failed' }, null]) expect(parseContext(detail(other)).aiOff).toBe(false);
  });

  it('the body sent is accepted by the contract schema, and an oversize section is not', () => {
    expect(putBodyIsValid({ status: 'review', sections: { ...EMPTY_SECTIONS, summary: 'x' }, tasks: [{ title: 't', ownerId: null, done: false }] })).toBe(true);
    expect(toPutBody({ status: 'draft', sections: EMPTY_SECTIONS, tasks: [] })).toEqual({ status: 'draft', body: {}, tasks: [] });
    expect(putBodyIsValid({ status: 'draft', sections: { ...EMPTY_SECTIONS, summary: 'x'.repeat(20_001) }, tasks: [] })).toBe(false);
  });
});
