import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { PREVIEW_ROWS, selectionFingerprint } from './CopyDialog';
import { createFormatters } from '../../app/i18n/format';
import { formatRestoreDeadline, restoreDeadline } from './ArchiveSection';
import { createFakeEnvironmentsSource, SAMPLE_ARCHIVED, SAMPLE_ENVIRONMENTS, type FakeOptions } from './fake';
import { renderEnvironments, type Member } from './harness.test-utils';
import { cleanName, keyProblem, nameProblem, normalizeName, rightsOf, rulePatternProblem, suggestKey } from './names';
import { readInUse, readServerProblem } from './useEnvironments';
import { createHttpEnvironmentsSource, parseEnvironmentList } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const OWNER: Member = { role: 'owner' };
const PROD = SAMPLE_ENVIRONMENTS[0];
const STAGING = SAMPLE_ENVIRONMENTS[1];
const DEV = SAMPLE_ENVIRONMENTS[2];
if (PROD === undefined || STAGING === undefined || DEV === undefined) throw new Error('fixture');

function setup(member: Member = OWNER, options: FakeOptions = {}, rows = SAMPLE_ENVIRONMENTS) {
  const source = createFakeEnvironmentsSource(rows, options);
  return { source, ready: renderEnvironments(source, member) };
}

async function open(member: Member = OWNER, options: FakeOptions = {}) {
  const { source, ready } = setup(member, options);
  const app = await ready;
  await screen.findByRole('heading', { name: member.locale === 'en' ? 'Environments' : 'Окружения', level: 1 });
  await screen.findByRole('list', { name: member.locale === 'en' ? 'Environments of the company' : 'Окружения компании' });
  return { source, app };
}

const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };
const field = (name: string | RegExp): HTMLInputElement => within(screen.getByRole('dialog')).getByRole<HTMLInputElement>('textbox', { name });

async function openCopy(fromName = 'production') {
  fireEvent.click(await screen.findByRole('button', { name: `Копировать окружение ${fromName}` }));
  return screen.findByRole('dialog', { name: 'Копия окружения' });
}
function fillCopy(name = 'Preview EU', from = '{service}.padelapp.club', to = 'eu.{service}.padelapp.club'): void {
  type(field(/Название новой копии/), name);
  type(field('Было'), from);
  type(field('Станет'), to);
}
const previewButton = (): HTMLElement => within(screen.getByRole('dialog')).getByRole('button', { name: /Показать превью|Обновить превью/ });
const applyButton = (): HTMLButtonElement => within(screen.getByRole('dialog')).getByRole<HTMLButtonElement>('button', { name: 'Создать копию' });
const PREVIEW_LIST = 'Пересчитанные адреса сервисов';

describe('the list and its three states', () => {
  it('shows every environment with a quiet summary; only an open incident carries the accent', async () => {
    await open();
    const list = screen.getByRole('list', { name: 'Окружения компании' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toContain('11 сервисов');
    expect(items[0]?.textContent).toContain('41 проверка');
    expect(items[0]?.textContent).toContain('1 открытый инцидент');
    expect(items[1]?.textContent).toContain('копия production');
    expect(items[1]?.textContent).not.toContain('инцидент');
    expect(items[1]?.querySelector('.dz-tag-accent')).toBeNull();
    expect(items[0]?.querySelector('.dz-tag-accent')).not.toBeNull();
  });

  it('loading: says so and offers no actions yet', async () => {
    const { ready } = setup(OWNER, { delayMs: 40 });
    await ready;
    expect(await screen.findByText('Загружаем окружения…')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Новое окружение' })).toBeNull();
    await screen.findByRole('list', { name: 'Окружения компании' });
    expect(screen.queryByText('Загружаем окружения…')).toBeNull();
  });

  it('error: an alert with a retry that asks again and recovers', async () => {
    let failing = true;
    const { ready } = setup(OWNER, { fail: (c) => (c === 'list' && failing ? new Error('boom') : null) });
    await ready;
    const alert = await screen.findByRole('alert', {}, { timeout: 4000 });
    expect(alert.textContent).toContain('Не удалось загрузить окружения');
    failing = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Повторить' }));
    await screen.findByRole('list', { name: 'Окружения компании' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('empty: says what to do next; the owner gets the button, a viewer only the explanation', async () => {
    await setup(OWNER, {}, []).ready;
    expect(await screen.findByText('Окружений пока нет')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Новое окружение' }).length).toBeGreaterThan(0);
    cleanup();
    await setup({ role: 'viewer' }, {}, []).ready;
    expect(await screen.findByText('Окружений пока нет')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Новое окружение' })).toBeNull();
    expect(screen.getByText(/создают владелец и администратор/)).toBeTruthy();
  });

  it('English: heading, rows and buttons', async () => {
    await open({ role: 'owner', locale: 'en' });
    expect(screen.getAllByText('11 services').length).toBe(2);
    expect(screen.getByRole('button', { name: 'New environment' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Archive environment staging' })).toBeTruthy();
  });

  it('the feature adds its route', async () => {
    const { app } = await open();
    expect(app.app.registry.routes.some((r) => r.path === '/settings/environments')).toBe(true);
  });
});

describe('roles and environment scope: deny by default', () => {
  it('rightsOf: only owner and admin WITHOUT a limited scope; everything unknown is denied', () => {
    expect(rightsOf({ role: 'owner', unrestrictedScope: true }).canManage).toBe(true);
    expect(rightsOf({ role: 'admin', unrestrictedScope: true }).canManage).toBe(true);
    expect(rightsOf({ role: 'admin', unrestrictedScope: false }).canManage).toBe(false);
    expect(rightsOf({ role: 'owner', unrestrictedScope: false }).canManage).toBe(false);
    expect(rightsOf({ role: 'engineer', unrestrictedScope: true }).canManage).toBe(false);
    expect(rightsOf({ role: 'viewer', unrestrictedScope: true }).canManage).toBe(false);
    expect(rightsOf({ role: 'superuser', unrestrictedScope: true }).canManage).toBe(false);
    expect(rightsOf({ role: undefined, unrestrictedScope: true }).canManage).toBe(false);
    expect(rightsOf(null).canManage).toBe(false);
  });

  it.each(['viewer', 'engineer'])('%s sees the list and no way to change it', async (role) => {
    await open({ role });
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    for (const name of [/Новое окружение/, /Копировать/, /Переименовать/, /Архивировать/]) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByText(/Вам они доступны для просмотра/)).toBeTruthy();
  });

  it('an unknown role cannot even open the screen (the route is denied) and nothing is loaded', async () => {
    const { source, ready } = setup({ role: 'something-new' });
    await ready;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(screen.queryByRole('heading', { name: 'Окружения', level: 1 })).toBeNull();
    expect(source.calls.list).toBe(0);
    // the guard logs the refusal; that is the expected outcome here
    takeUnexpectedErrors();
  });

  it('an admin with a limited scope sees only their environments, even if the server sent more, and cannot create or copy', async () => {
    await open({ role: 'admin', unrestrictedScope: false, environments: [{ id: DEV.id, key: DEV.key, name: DEV.name }] });
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toContain('development');
    expect(screen.queryByRole('button', { name: /Новое окружение|Копировать|Переименовать|в архив/ })).toBeNull();
    expect(screen.getByText('Вам доступны только ваши окружения.')).toBeTruthy();
  });

  it('an administrator without a limit may do everything; production is not offered for deletion', async () => {
    await open({ role: 'admin' });
    expect(screen.getByRole('button', { name: 'Новое окружение' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Копировать окружение production' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Переименовать окружение production' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Отправить в архив окружение production' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Отправить в архив окружение staging' })).toBeTruthy();
  });
});

describe('unique names', () => {
  it('normalizeName: case, outer and doubled spaces do not make a new name', () => {
    expect(normalizeName('  Staging   EU ')).toBe('staging eu');
    expect(cleanName('  Staging   EU ')).toBe('Staging EU');
    expect(nameProblem('STAGING', SAMPLE_ENVIRONMENTS)).toBe('taken');
    expect(nameProblem(' staging ', SAMPLE_ENVIRONMENTS)).toBe('taken');
    expect(nameProblem('Staging 2', SAMPLE_ENVIRONMENTS)).toBeNull();
    expect(nameProblem('   ', SAMPLE_ENVIRONMENTS)).toBe('required');
    expect(nameProblem('staging', SAMPLE_ENVIRONMENTS, STAGING.id)).toBeNull();
    expect(keyProblem('staging', SAMPLE_ENVIRONMENTS)).toBe('taken');
    expect(keyProblem('Staging', SAMPLE_ENVIRONMENTS)).toBe('invalid');
    expect(keyProblem('', SAMPLE_ENVIRONMENTS)).toBe('required');
    expect(suggestKey('Staging EU')).toBe('staging-eu');
    expect(suggestKey('Тест')).toBe('');
  });

  it('create: a taken name is refused on the client and nothing is sent; the field is linked to its error', async () => {
    const { source } = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Новое окружение' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новое окружение' });
    type(field('Название'), '  STAGING ');
    const error = await within(dialog).findByText('Окружение с таким названием уже есть');
    expect(field('Название').getAttribute('aria-invalid')).toBe('true');
    expect(field('Название').getAttribute('aria-describedby')?.split(' ')).toContain(error.closest('[id]')?.id);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать окружение' }));
    expect(source.calls.creates).toEqual([]);
  });

  it('create: a free name creates the environment, the list refreshes, the dialog closes and the news is announced', async () => {
    const { source } = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Новое окружение' }));
    const dialog = await screen.findByRole('dialog');
    type(field('Название'), 'Preview EU');
    expect(field(/Ключ для API/).value).toBe('preview-eu');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать окружение' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.calls.creates).toEqual([{ name: 'Preview EU', key: 'preview-eu' }]);
    expect(await screen.findByText('Окружение «Preview EU» создано')).toBeTruthy();
    expect(await screen.findByText('Preview EU')).toBeTruthy();
  });

  it('the SERVER conflict is shown on the field too (another admin was faster)', async () => {
    const { source } = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Новое окружение' }));
    const dialog = await screen.findByRole('dialog');
    type(field('Название'), 'Sandbox');
    await source.create({ name: 'sandbox', key: 'sandbox-x' }, 'k-1234567890');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать окружение' }));
    expect(await within(dialog).findByText('Окружение с таким названием уже есть')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(field('Название').getAttribute('aria-invalid')).toBe('true');
  });

  it('rename: the own name is not a clash, another environment name is', async () => {
    const { source } = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Переименовать окружение staging' }));
    const dialog = await screen.findByRole('dialog', { name: 'Переименовать окружение' });
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Сохранить имя' }).disabled).toBe(true);
    type(field('Название'), 'Development');
    expect(await within(dialog).findByText('Окружение с таким названием уже есть')).toBeTruthy();
    type(field('Название'), 'Staging EU');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить имя' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.calls.renames).toEqual([{ id: STAGING.id, name: 'Staging EU' }]);
    expect(await screen.findByText('Окружение переименовано в «Staging EU»')).toBeTruthy();
  });

  it('a failed save (not a conflict) shows an alert and keeps the form', async () => {
    await open(OWNER, { fail: (c) => (c === 'create' ? new ApiError({ code: 'validation_failed', status: 400, message: 'x' }) : null) });
    fireEvent.click(screen.getByRole('button', { name: 'Новое окружение' }));
    const dialog = await screen.findByRole('dialog');
    type(field('Название'), 'Sandbox');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать окружение' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Не получилось сохранить');
    expect(field('Название').value).toBe('Sandbox');
  });
});

describe('delete confirmation', () => {
  it('asks first, says what is lost, and only the confirm button deletes', async () => {
    const { source } = await open();
    const opener = screen.getByRole('button', { name: 'Отправить в архив окружение staging' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('alertdialog', { name: 'Архивировать окружение «staging»?' });
    expect(source.calls.removes).toEqual([]);
    const text = dialog.textContent ?? '';
    // Q-65: archive wording, what happens at once, the 30-day restore and what is erased after it
    expect(text).toContain('его проверки перестанут выполняться');
    expect(text).toContain('окружение архивировано');
    expect(text).toContain('Восстановить его можно в течение 30 дней');
    expect(text).toContain('Через 30 дней будут стёрты результаты');
    expect(text).toContain('Журнал аудита остаётся');
    // it is an archive: nothing says it is lost for good now
    expect(text).not.toContain('нельзя отменить');
    // the safe choice has the focus first
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Отмена' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(source.calls.removes).toEqual([]);
    expect(document.activeElement).toBe(opener);

    fireEvent.click(opener);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Архивировать окружение' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(source.calls.removes).toEqual([STAGING.id]);
    expect(await screen.findByText(/Окружение «staging» в архиве/)).toBeTruthy();
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Отправить в архив окружение staging' })).toBeNull(); });
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
  });

  it('a failed delete keeps the dialog with an alert', async () => {
    await open(OWNER, { fail: (c) => (c === 'remove' ? new ApiError({ code: 'validation_failed', status: 400, message: 'x' }) : null) });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить в архив окружение staging' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Архивировать окружение' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Не получилось сохранить');
  });
});

describe('the copy dialog: preview (dry run) before apply', () => {
  it('Apply is locked until a preview of this very selection; the preview marks addresses by the matched flag', async () => {
    const { source } = await open();
    const dialog = await openCopy();
    fillCopy();
    expect(applyButton().disabled).toBe(true);
    expect(within(dialog).getByText('Применить можно после превью с этим выбором.')).toBeTruthy();
    expect(source.calls.previews).toEqual([]);

    fireEvent.click(previewButton());
    const list = await within(dialog).findByRole('list', { name: PREVIEW_LIST });
    expect(source.calls.previews).toEqual([
      { name: 'Preview EU', key: 'preview-eu', rewrite: { from: '{service}.padelapp.club', to: 'eu.{service}.padelapp.club' }, copy: { checks: true, rules: true, secrets: false, oncall: false } },
    ]);
    const rows = within(list).getAllByRole('listitem');
    expect(rows.map((r) => r.getAttribute('data-matched'))).toEqual(['false', 'true', 'true']);
    expect(rows[0]?.textContent).toContain('legacy-crm');
    expect(rows[0]?.textContent).toContain('править вручную');
    expect(rows[1]?.textContent).toContain('https://eu.gateway.padelapp.club');
    expect(rows[1]?.textContent).toContain('по правилу');
    expect(within(dialog).getByText('Правило подошло не ко всем адресам')).toBeTruthy();
    expect(within(dialog).getByText('3 сервиса: по правилу 2, вручную 1')).toBeTruthy();
    expect(source.calls.copies).toEqual([]);
    expect(source.rows()).toHaveLength(3);
    expect(applyButton().disabled).toBe(false);
  });

  it('changing ANY part of the selection takes the preview away and locks Apply again', async () => {
    const { source } = await open();
    const dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    await within(dialog).findByRole('list', { name: PREVIEW_LIST });
    expect(applyButton().disabled).toBe(false);

    const changes: (() => void)[] = [
      () => { type(field(/Название новой копии/), 'Preview EU 2'); },
      () => { type(field('Было'), '{service}.padelapp.com'); },
      () => { type(field('Станет'), 'x.{service}.padelapp.club'); },
      () => { fireEvent.click(within(dialog).getByRole('checkbox', { name: /Секреты/ })); },
      () => { fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Дежурства' })); },
      () => { fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Проверки и условия' })); },
      () => { fireEvent.change(within(dialog).getByRole('combobox', { name: 'Копировать из' }), { target: { value: DEV.id } }); },
    ];
    for (const change of changes) {
      change();
      expect(applyButton().disabled).toBe(true);
      expect(within(dialog).queryByRole('list', { name: PREVIEW_LIST })).toBeNull();
      expect(within(dialog).getByRole('status').textContent).toContain('Выбор изменился');
      fireEvent.click(applyButton());
      expect(source.calls.copies).toEqual([]);
      fireEvent.click(previewButton());
      await within(dialog).findByRole('list', { name: PREVIEW_LIST });
      expect(applyButton().disabled).toBe(false);
    }
  });

  it('changing a value and changing it BACK matches the old preview again (the same selection)', async () => {
    await open();
    const dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    await within(dialog).findByRole('list', { name: PREVIEW_LIST });
    type(field('Станет'), 'other.{service}.padelapp.club');
    expect(applyButton().disabled).toBe(true);
    type(field('Станет'), 'eu.{service}.padelapp.club');
    expect(applyButton().disabled).toBe(false);
  });

  it('selectionFingerprint differs for every part of the request', () => {
    const base = { name: 'a', key: 'a', rewrite: { from: 'x', to: 'y' }, copy: { checks: true, rules: true, secrets: false, oncall: false } };
    const prints = new Set([
      selectionFingerprint('s1', base),
      selectionFingerprint('s2', base),
      selectionFingerprint('s1', { ...base, name: 'b' }),
      selectionFingerprint('s1', { ...base, key: 'b' }),
      selectionFingerprint('s1', { ...base, rewrite: { from: 'z', to: 'y' } }),
      selectionFingerprint('s1', { ...base, rewrite: { from: 'x', to: 'z' } }),
      selectionFingerprint('s1', { ...base, copy: { ...base.copy, checks: false } }),
      selectionFingerprint('s1', { ...base, copy: { ...base.copy, rules: false } }),
      selectionFingerprint('s1', { ...base, copy: { ...base.copy, secrets: true } }),
      selectionFingerprint('s1', { ...base, copy: { ...base.copy, oncall: true } }),
    ]);
    expect(prints.size).toBe(10);
  });

  it('Enter (form submit) asks for the preview and never applies', async () => {
    const { source } = await open();
    const dialog = await openCopy();
    fillCopy();
    const form = dialog.querySelector('form');
    if (form === null) throw new Error('no form');
    fireEvent.submit(form);
    await within(dialog).findByRole('list', { name: PREVIEW_LIST });
    fireEvent.submit(form);
    await waitFor(() => { expect(source.calls.previews).toHaveLength(2); });
    expect(source.calls.copies).toEqual([]);
  });

  it('Apply after the preview sends the previewed request once, closes the dialog and shows the new environment', async () => {
    const { source } = await open();
    const dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    await within(dialog).findByRole('list', { name: PREVIEW_LIST });
    const previewed = source.calls.previews[0];
    fireEvent.click(applyButton());
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.calls.copies).toHaveLength(1);
    expect(source.calls.copies[0]?.sourceId).toBe(PROD.id);
    expect(source.calls.copies[0]?.request).toEqual(previewed);
    expect(source.calls.copies[0]?.key.length).toBeGreaterThanOrEqual(8);
    expect(await screen.findByText('Копия «Preview EU» создана')).toBeTruthy();
    expect((await screen.findByText('Preview EU')).closest('li')?.textContent).toContain('копия production');
  });

  it('a taken name is refused before any call', async () => {
    const { source } = await open();
    const dialog = await openCopy();
    fillCopy('Staging');
    expect(await within(dialog).findByText('Окружение с таким названием уже есть')).toBeTruthy();
    fireEvent.click(previewButton());
    expect(source.calls.previews).toEqual([]);
    expect(applyButton().disabled).toBe(true);
  });

  it('invalid rewrite patterns are reported on their fields and block the preview', async () => {
    const { source } = await open();
    const dialog = await openCopy();
    fillCopy('Preview EU', 'Bad Host!', 'ok.{service}.example.com');
    expect(await within(dialog).findByText(/Шаблон: латиница, цифры, точки, дефисы и \{service\}/)).toBeTruthy();
    expect(field('Было').getAttribute('aria-invalid')).toBe('true');
    fireEvent.click(previewButton());
    expect(source.calls.previews).toEqual([]);
  });

  it('the defaults are the spec ones: checks and rules on, secrets and on-call off', async () => {
    await open();
    const dialog = await openCopy();
    const box = (name: string | RegExp): boolean => within(dialog).getByRole<HTMLInputElement>('checkbox', { name }).checked;
    expect([box('Проверки и условия'), box('Правила и пороги'), box(/Секреты/), box('Дежурства')]).toEqual([true, true, false, false]);
  });

  it('loading then error: Apply stays locked, an alert with a retry shows, nothing is created; retry recovers', async () => {
    let failing = true;
    const { source } = await open(OWNER, { delayMs: 30, fail: (c) => (c === 'preview' && failing ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    const dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    expect(await within(dialog).findByText('Считаем адреса…', { selector: '[role="status"]' })).toBeTruthy();
    expect(applyButton().disabled).toBe(true);
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Не удалось построить превью');
    expect(source.calls.copies).toEqual([]);
    failing = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Повторить' }));
    await within(dialog).findByRole('list', { name: PREVIEW_LIST });
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(applyButton().disabled).toBe(false);
  });

  it('an empty source: the preview says only the environment is copied, and Apply works', async () => {
    await open(OWNER, { services: [] });
    const dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    expect(await within(dialog).findByText('В источнике нет сервисов: скопируется только само окружение.')).toBeTruthy();
    expect(applyButton().disabled).toBe(false);
  });

  it('a big preview draws a capped list and says how many are left', async () => {
    const services = Array.from({ length: PREVIEW_ROWS + 30 }, (_, i) => [`svc-${String(i)}`, `https://svc-${String(i)}.padelapp.club`] as const);
    await open(OWNER, { services });
    const dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    const list = await within(dialog).findByRole('list', { name: PREVIEW_LIST });
    expect(within(list).getAllByRole('listitem')).toHaveLength(PREVIEW_ROWS);
    expect(within(dialog).getByText('и ещё 30')).toBeTruthy();
  });

  it('English labels', async () => {
    await open({ role: 'owner', locale: 'en' });
    fireEvent.click(screen.getByRole('button', { name: 'Copy environment production' }));
    const dialog = await screen.findByRole('dialog', { name: 'Copy an environment' });
    expect(within(dialog).getByRole('button', { name: 'Show preview' })).toBeTruthy();
    expect(within(dialog).getByRole('textbox', { name: 'From' })).toBeTruthy();
    expect(within(dialog).getByText('In the rule {service} stands for the service name: a host matching "From" becomes the host of "To".')).toBeTruthy();
  });
});

describe('dialog focus and keyboard', () => {
  it('the focus moves into the dialog, Tab stays inside, Escape closes and the focus returns to the trigger', async () => {
    await open();
    const trigger = screen.getByRole('button', { name: 'Копировать окружение production' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Копия окружения' });
    expect(document.activeElement).toBe(within(dialog).getByRole('combobox', { name: 'Копировать из' }));
    for (const el of within(dialog).getAllByRole('textbox')) expect(el.getAttribute('aria-labelledby') ?? el.getAttribute('aria-label')).toBeTruthy();

    const stops = Array.from(dialog.querySelectorAll<HTMLElement>('button, input, select')).filter((e) => !e.hasAttribute('disabled') && e.tabIndex >= 0 && !e.hidden);
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (first === undefined || last === undefined) throw new Error('no tab stops');
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    first.focus();
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(document.activeElement).toBe(trigger);
  });

  it('the create dialog starts in its first field, and Cancel returns the focus to the button that opened it', async () => {
    await open();
    const trigger = screen.getByRole('button', { name: 'Новое окружение' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Новое окружение' });
    expect(document.activeElement).toBe(field('Название'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(document.activeElement).toBe(trigger);
  });
});

describe('the address rule', () => {
  it('rulePatternProblem: braces only as one {service}; the same-host rule needs it on both sides', () => {
    expect(rulePatternProblem('{service}.padelapp.club')).toBeNull();
    expect(rulePatternProblem('eu.{service}.padelapp.club')).toBeNull();
    expect(rulePatternProblem('padelapp.club')).toBe('needsService');
    expect(rulePatternProblem('{service}.{service}.club')).toBe('needsService');
    expect(rulePatternProblem('{service}.{env}.club')).toBe('braces');
    expect(rulePatternProblem('{{service}}.club')).toBe('braces');
    expect(rulePatternProblem('{service.club')).toBe('braces');
    expect(rulePatternProblem('Bad Host!')).toBe('invalid');
  });

  it('a "to" without {service} would give every service one host: refused with its own message and no preview', async () => {
    const { source } = await open();
    const dialog = await openCopy();
    fillCopy('Preview EU', '{service}.padelapp.club', 'one-host.padelapp.club');
    expect(await within(dialog).findByText(/нужен ровно один \{service\}, не больше и не меньше/)).toBeTruthy();
    expect(field('Станет').getAttribute('aria-invalid')).toBe('true');
    fireEvent.click(previewButton());
    expect(source.calls.previews).toEqual([]);
  });

  it('a "from" without {service} and stray braces are refused too', async () => {
    const { source } = await open();
    const dialog = await openCopy();
    fillCopy('Preview EU', 'padelapp.club', 'eu.{service}.padelapp.club');
    expect(await within(dialog).findByText(/В шаблоне «Было» нужен ровно один/)).toBeTruthy();
    type(field('Было'), '{service}.{env}.club');
    expect(await within(dialog).findByText(/другие фигурные скобки нельзя/)).toBeTruthy();
    fireEvent.click(previewButton());
    expect(source.calls.previews).toEqual([]);
  });
});

describe('an unknown outcome is not a refusal', () => {
  it('create: a lost answer says the change may be saved, refreshes the list, and never says "not accepted"', async () => {
    const { source } = await open(OWNER, { fail: (c) => (c === 'create' ? new Error('network') : null) });
    const before = source.calls.list;
    fireEvent.click(screen.getByRole('button', { name: 'Новое окружение' }));
    const dialog = await screen.findByRole('dialog');
    type(field('Название'), 'Sandbox');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать окружение' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Изменение могло уже сохраниться');
    expect(alert.textContent).not.toContain('не принял');
    await waitFor(() => { expect(source.calls.list).toBeGreaterThan(before); });
  });

  it('T-462: the list re-read after a lost answer does not lock the dialog; the name typed during it stays and Cancel works', async () => {
    const { source } = await open(OWNER, { fail: (c) => (c === 'create' ? new Error('network') : null) });
    fireEvent.click(screen.getByRole('button', { name: 'Новое окружение' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новое окружение' });
    type(field('Название'), 'Sandbox');
    // from now on every read of the list answers only when let go
    let release: () => void = () => undefined;
    const shut = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    let answered = 0;
    const list = source.list.bind(source);
    vi.spyOn(source, 'list').mockImplementation(async (signal) => { asked += 1; const answer = await list(signal); await shut; answered += 1; return answer; });
    try {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Создать окружение' }));
      expect((await within(dialog).findByRole('alert')).textContent).toContain('Изменение могло уже сохраниться');
      await waitFor(() => { expect(asked).toBeGreaterThan(0); });
      // the read is still under way: nothing in the dialog is busy or disabled
      expect(within(dialog).queryByRole('button', { name: 'Сохраняем…' })).toBeNull();
      expect(within(dialog).getByRole('button', { name: 'Создать окружение' }).getAttribute('aria-busy')).toBeNull();
      expect(within(dialog).getByRole('button', { name: 'Отмена' }).hasAttribute('disabled')).toBe(false);
      type(field('Название'), 'Sandbox 2');
    } finally {
      await act(async () => { release(); await Promise.resolve(); });
    }
    await waitFor(() => { expect(answered).toBeGreaterThan(0); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(field('Название').value).toBe('Sandbox 2');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.calls.creates).toHaveLength(1);
  });

  it('copy: a 5xx on apply says the copy may exist, refreshes the list, and the retry keeps the same Idempotency-Key', async () => {
    let failing = true;
    const { source } = await open(OWNER, { fail: (c) => (c === 'copy' && failing ? new ApiError({ code: 'internal', status: 503, message: 'x' }) : null) });
    const dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    await within(dialog).findByRole('list', { name: PREVIEW_LIST });
    const before = source.calls.list;
    fireEvent.click(applyButton());
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Изменение могло уже сохраниться');
    await waitFor(() => { expect(source.calls.list).toBeGreaterThan(before); });
    failing = false;
    fireEvent.click(applyButton());
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.calls.copies).toHaveLength(2);
    expect(source.calls.copies[1]?.key).toBe(source.calls.copies[0]?.key);
  });

  it('delete: a lost answer says it may be deleted already', async () => {
    await open(OWNER, { fail: (c) => (c === 'remove' ? new Error('network') : null) });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить в архив окружение staging' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Архивировать окружение' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Изменение могло уже сохраниться');
  });

  it('a preview that fails with 403 says "no right", with no retry', async () => {
    await open(OWNER, { fail: (c) => (c === 'preview' ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) });
    const dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('У вас нет права строить превью копии.');
    expect(within(alert).queryByRole('button', { name: 'Повторить' })).toBeNull();
    expect(applyButton().disabled).toBe(true);
  });

  it('readServerProblem classifies by code and status', () => {
    expect(readServerProblem(new ApiError({ code: 'conflict', status: 409, message: 'x', field: 'key' }))).toEqual({ kind: 'conflict', field: 'key' });
    expect(readServerProblem(new ApiError({ code: 'env_scope_denied', status: 403, message: 'x' }))).toEqual({ kind: 'forbidden', scopeDenied: true });
    expect(readServerProblem(new ApiError({ code: 'validation_failed', status: 400, message: 'x' }))).toEqual({ kind: 'other' });
    expect(readServerProblem(new ApiError({ code: 'internal', status: 500, message: 'x' }))).toEqual({ kind: 'unknown' });
    expect(readServerProblem(new ApiError({ code: 'invalid_response', status: 200, message: 'x', mayHaveBeenApplied: true }))).toEqual({ kind: 'unknown' });
    expect(readServerProblem(new Error('network'))).toEqual({ kind: 'unknown' });
  });
});

describe('races in the copy dialog', () => {
  it('a preview still in flight when the selection changes never unlocks Apply', async () => {
    const { source } = await open(OWNER, { delayMs: 60 });
    const dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    await waitFor(() => { expect(source.calls.previews).toHaveLength(1); });
    // the selection changes while the answer is on its way
    type(field('Станет'), 'other.{service}.padelapp.club');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(applyButton().disabled).toBe(true);
    expect(within(dialog).queryByRole('list', { name: PREVIEW_LIST })).toBeNull();
    fireEvent.click(applyButton());
    expect(source.calls.copies).toEqual([]);
  });

  it('a double click on Apply sends one request, or the same Idempotency-Key', async () => {
    const { source } = await open(OWNER, { delayMs: 30 });
    const dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    await within(dialog).findByRole('list', { name: PREVIEW_LIST });
    fireEvent.click(applyButton());
    fireEvent.click(applyButton());
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(new Set(source.calls.copies.map((c) => c.key)).size).toBe(1);
    expect(source.calls.copies.length).toBeLessThanOrEqual(2);
  });

  it('the preview list is a keyboard stop with a name', async () => {
    await open();
    const dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    const list = await within(dialog).findByRole('list', { name: PREVIEW_LIST });
    expect(list.tabIndex).toBe(0);
  });
});

describe('the HTTP source (assumed paths, one place to change)', () => {
  const envJson = { id: PROD.id, name: 'n', key: 'n', oncall_enabled: false, copied_from: null, created_at: '2026-11-01T10:00:00.000Z' };
  const body = { name: 'Preview', key: 'preview', rewrite: { from: '{service}.a.b', to: 'x.{service}.a.b' }, copy: { checks: true, rules: true, secrets: false, oncall: false } };

  it('list, create, rename, delete, preview (dry_run=true, own key) and copy (the action key)', async () => {
    let keys = 0;
    const calls: Record<string, unknown>[] = [];
    const answers: unknown[] = [
      [{ ...envJson, summary: { services: 1, checks: 2, open_incidents: 0 } }],
      envJson,
      envJson,
      undefined,
      { items: [{ service_id: PROD.id, service_name: 'gw', from_url: 'https://gw.a.b', to_url: 'https://x.gw.a.b', matched: true }] },
      envJson,
      { items: [] },
    ];
    const api = {
      newIdempotencyKey: () => `preview-key-${String((keys += 1))}-12345`,
      request: (o: { method?: string; path: string; query?: unknown; body?: unknown; idempotencyKey?: string; parse: (raw: unknown) => unknown }) => {
        calls.push({ method: o.method ?? 'GET', path: o.path, ...(o.query === undefined ? {} : { query: o.query }), ...(o.body === undefined ? {} : { body: o.body }), ...(o.idempotencyKey === undefined ? {} : { key: o.idempotencyKey }) });
        return Promise.resolve(o.parse(answers.shift()));
      },
    };
    const http = createHttpEnvironmentsSource(api as never);
    const rows = await http.list(new AbortController().signal);
    expect(rows[0]?.summary).toEqual({ services: 1, checks: 2, openIncidents: 0 });
    await http.create({ name: 'n', key: 'n' }, 'create-key-12345');
    await http.rename('a/b', 'x');
    await http.remove('a b');
    expect((await http.previewCopy(PROD.id, body)).items[0]?.matched).toBe(true);
    await http.copy(PROD.id, body, 'copy-key-123456');
    await http.previewCopy(PROD.id, body);
    expect(calls).toEqual([
      { method: 'GET', path: '/environments' },
      { method: 'POST', path: '/environments', body: { name: 'n', key: 'n' }, key: 'create-key-12345' },
      { method: 'PATCH', path: '/environments/a%2Fb', body: { name: 'x' } },
      { method: 'DELETE', path: '/environments/a%20b' },
      { method: 'POST', path: `/environments/${PROD.id}/copy`, query: { dry_run: true }, body, key: 'preview-key-1-12345' },
      { method: 'POST', path: `/environments/${PROD.id}/copy`, body, key: 'copy-key-123456' },
      { method: 'POST', path: `/environments/${PROD.id}/copy`, query: { dry_run: true }, body, key: 'preview-key-2-12345' },
    ]);
  });

  it('parseEnvironmentList: a malformed summary is "no data", not zero; a body that is not a list, or a row off the contract, is an error', () => {
    expect(parseEnvironmentList([{ ...envJson, summary: { services: -1 } }])[0]?.summary).toBeNull();
    expect(parseEnvironmentList([envJson])[0]?.summary).toBeNull();
    // T-350: the served summary goes through the contract; a fraction, a text or a missing count is "no data" too
    expect(parseEnvironmentList([{ ...envJson, summary: { services: 1.5, checks: 2, open_incidents: 0 } }])[0]?.summary).toBeNull();
    expect(parseEnvironmentList([{ ...envJson, summary: { services: '1', checks: 2, open_incidents: 0 } }])[0]?.summary).toBeNull();
    expect(parseEnvironmentList([{ ...envJson, summary: { services: 1, checks: 2 } }])[0]?.summary).toBeNull();
    expect(parseEnvironmentList([{ ...envJson, summary: { services: 0, checks: 0, open_incidents: 3, later: true } }])[0]?.summary).toEqual({ services: 0, checks: 0, openIncidents: 3 });
    expect(() => parseEnvironmentList({ items: [] })).toThrow();
    expect(() => parseEnvironmentList([{ name: 'no id' }])).toThrow();
  });
});

describe('T-115: the session follows every change of the environment set', () => {
  const E_PROD = '00000000-0000-4000-8000-0000000000b1';
  const E_STAGE = '00000000-0000-4000-8000-0000000000b2';

  /** The server side of the session: environments of the first company, as the next bootstrap will answer them. */
  function setSessionEnvironments(app: Awaited<ReturnType<typeof open>>['app'], names: readonly string[]): void {
    const base = app.fake.state.snapshot ?? snapshotWithRole('owner');
    const [first, ...rest] = base.companies;
    if (first === undefined) throw new Error('fixture');
    const environments = names.map((key, i) => ({ id: `00000000-0000-4000-8000-0000000000b${i + 1}`, key, name: key }));
    app.fake.state.snapshot = { ...base, companies: [{ ...first, environments }, ...rest] };
  }
  const loads = (app: Awaited<ReturnType<typeof open>>['app']): number => app.fake.loads;
  const envNames = (app: Awaited<ReturnType<typeof open>>['app']): string[] => {
    const state = app.app.services.session.getState();
    return state.status === 'authenticated' ? (state.company?.environments ?? []).map((e) => e.key) : [];
  };

  it('create, rename, copy and archive each reload the session; the new set is in useSession', async () => {
    const { app } = await open();
    expect(envNames(app)).toEqual(['production', 'staging']);

    let before = loads(app);
    setSessionEnvironments(app, ['production', 'staging', 'sandbox']);
    fireEvent.click(screen.getByRole('button', { name: 'Новое окружение' }));
    let dialog = await screen.findByRole('dialog');
    type(field('Название'), 'Sandbox');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать окружение' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(loads(app)).toBeGreaterThan(before);
    expect(envNames(app)).toEqual(['production', 'staging', 'sandbox']);

    before = loads(app);
    fireEvent.click(screen.getByRole('button', { name: 'Переименовать окружение staging' }));
    dialog = await screen.findByRole('dialog');
    type(field('Название'), 'Stage 2');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить имя' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(loads(app)).toBeGreaterThan(before);

    before = loads(app);
    dialog = await openCopy();
    fillCopy();
    fireEvent.click(previewButton());
    await within(dialog).findByRole('list', { name: PREVIEW_LIST });
    fireEvent.click(applyButton());
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(loads(app)).toBeGreaterThan(before);

    before = loads(app);
    setSessionEnvironments(app, ['production', 'sandbox']);
    fireEvent.click(screen.getByRole('button', { name: 'Отправить в архив окружение Stage 2' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Архивировать окружение' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(loads(app)).toBeGreaterThan(before);
    expect(envNames(app)).toEqual(['production', 'sandbox']);
  });

  it('an archived environment that is selected falls back to another one and its cached queries are removed', async () => {
    // this tab is on staging (the stored choice is read at the first load)
    localStorage.setItem('dozor.scope', JSON.stringify({ companyId: '00000000-0000-4000-8000-0000000000a1', envId: E_STAGE }));
    const { app } = await open();
    const { session } = app.app.services;
    expect((session.getState() as { environment: { id: string } }).environment.id).toBe(E_STAGE);
    const KEY = ['dozor', '00000000-0000-4000-8000-0000000000a1', E_STAGE, 'incidents', 'list'];
    const OTHER = ['dozor', '00000000-0000-4000-8000-0000000000a1', E_PROD, 'incidents', 'list'];
    const WHOLE = ['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'x'];
    app.app.queryClient.setQueryData(KEY, 'stage');
    app.app.queryClient.setQueryData(OTHER, 'prod');
    app.app.queryClient.setQueryData(WHOLE, 'whole');
    setSessionEnvironments(app, ['production']);

    fireEvent.click(await screen.findByRole('button', { name: 'Отправить в архив окружение staging' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Архивировать окружение' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });

    const state = session.getState();
    expect(state.status === 'authenticated' && state.environment?.id).toBe(E_PROD);
    expect(app.app.queryClient.getQueryData(KEY)).toBeUndefined();
    expect(app.app.queryClient.getQueryData(OTHER)).toBe('prod');
    expect(app.app.queryClient.getQueryData(WHOLE)).toBe('whole');
  });

  const COMPANY = '00000000-0000-4000-8000-0000000000a1';
  const seedCache = (app: Awaited<ReturnType<typeof open>>['app']) => {
    const staging = ['dozor', COMPANY, E_STAGE, 'incidents', 'list'];
    const prod = ['dozor', COMPANY, E_PROD, 'incidents', 'list'];
    const whole = ['dozor', COMPANY, 'all', 'members', 'list'];
    app.app.queryClient.setQueryData(staging, 'stage');
    app.app.queryClient.setQueryData(prod, 'prod');
    app.app.queryClient.setQueryData(whole, 'whole');
    return { staging, prod, whole };
  };

  it('another tab archives the environment: the snapshot effect drops exactly its cached queries, nobody called refresh()', async () => {
    const { app } = await open();
    const keys = seedCache(app);
    setSessionEnvironments(app, ['production']);
    await app.app.services.session.load();
    expect(app.app.queryClient.getQueryData(keys.staging)).toBeUndefined();
    expect(app.app.queryClient.getQueryData(keys.prod)).toBe('prod');
    expect(app.app.queryClient.getQueryData(keys.whole)).toBe('whole');
  });

  it('a load that supersedes the one of the archive still drops the cache; a restore (same id) then starts clean', async () => {
    const { app } = await open();
    const { session } = app.app.services;
    const keys = seedCache(app);
    setSessionEnvironments(app, ['production']);
    // the first load is aborted by the second: the "before/after" of one load would see nothing
    const first = session.load();
    const second = session.load();
    await Promise.all([first, second]);
    expect(app.app.queryClient.getQueryData(keys.staging)).toBeUndefined();
    setSessionEnvironments(app, ['production', 'staging']);
    await session.load();
    expect(app.app.queryClient.getQueryData(keys.staging)).toBeUndefined();
    expect(app.app.queryClient.getQueryData(keys.prod)).toBe('prod');
  });

  it('a failed session reload does not fail the write that already happened', async () => {
    const { app } = await open();
    app.fake.state.error = new Error('network');
    fireEvent.click(screen.getByRole('button', { name: 'Новое окружение' }));
    const dialog = await screen.findByRole('dialog');
    type(field('Название'), 'Sandbox');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать окружение' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(await screen.findByText('Окружение «Sandbox» создано')).toBeTruthy();
    expect(envNames(app)).toEqual(['production', 'staging']);
    // the failed probe was reported by the session, not thrown at the user
    const reported = takeUnexpectedErrors();
    expect(reported.length).toBeGreaterThan(0);
    expect(String(reported[0])).toContain('network');
  });
});

describe('Q-65: archive, 409 reasons, restore', () => {
  const archivedOptions = (): ReturnType<typeof createFakeEnvironmentsSource> => createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, {}, SAMPLE_ARCHIVED);

  async function openWith(source: ReturnType<typeof createFakeEnvironmentsSource>, member: Member = OWNER) {
    const app = await renderEnvironments(source, member);
    await screen.findByRole('list', { name: 'Окружения компании' });
    return app;
  }
  const askArchive = async (name = 'staging'): Promise<HTMLElement> => {
    fireEvent.click(screen.getByRole('button', { name: `Отправить в архив окружение ${name}` }));
    return screen.findByRole('alertdialog');
  };
  const confirmArchive = (dialog: HTMLElement): void => { fireEvent.click(within(dialog).getByRole('button', { name: 'Архивировать окружение' })); };

  it('a 409 names what depends on the environment and what to reassign; the dialog stays', async () => {
    const source = createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, { fail: (c) => (c === 'remove' ? new ApiError({ code: 'conflict', status: 409, message: 'x', field: 'agents' }) : null) });
    await openWith(source);
    const dialog = await askArchive();
    confirmArchive(dialog);
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Архивировать пока нельзя');
    expect(alert.textContent).toContain('агенты, привязанные только к нему: привяжите их к другому окружению');
    expect(alert.textContent).not.toContain('участники, приглашения или токены');
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  });

  it('a 409 without a readable field blames both reasons; "agents,scopes" names both', async () => {
    for (const field of [undefined, 'agents,scopes']) {
      const source = createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, { fail: (c) => (c === 'remove' ? new ApiError({ code: 'conflict', status: 409, message: 'x', field }) : null) });
      await openWith(source);
      const dialog = await askArchive();
      confirmArchive(dialog);
      const alert = await within(dialog).findByRole('alert');
      expect(alert.textContent).toContain('агенты, привязанные только к нему');
      expect(alert.textContent).toContain('участники, приглашения или токены, у которых доступно только оно');
      cleanup();
    }
  });

  it('readInUse: only a 409 conflict blames; the field picks the reasons', () => {
    expect(readInUse(new ApiError({ code: 'conflict', status: 409, message: 'x', field: 'scopes' }))).toEqual({ agents: false, scopes: true });
    expect(readInUse(new ApiError({ code: 'validation_failed', status: 400, message: 'x' }))).toBeNull();
    expect(readInUse(new Error('x'))).toBeNull();
  });

  it('after a lost answer the retry gets 404, which counts as done: the dialog closes and the news is announced', async () => {
    let calls = 0;
    const source = createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, { fail: (c) => {
      if (c !== 'remove') return null;
      calls += 1;
      return calls === 1 ? new Error('network') : new ApiError({ code: 'not_found', status: 404, message: 'gone' });
    } });
    await openWith(source);
    const dialog = await askArchive();
    confirmArchive(dialog);
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Изменение могло уже сохраниться');
    confirmArchive(dialog);
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(await screen.findByText(/Окружение «staging» в архиве/)).toBeTruthy();
  });

  const notFound = (call: string) => (c: string) => (c === call ? new ApiError({ code: 'not_found', status: 404, message: 'x' }) : null);

  it('restore announces the news and ends the busy state while the session reload is still pending', async () => {
    const app = await openWith(archivedOptions());
    // a deferred session load: it is asked for, and stays unanswered until the test lets it go
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const real = app.fake.load.bind(app.fake);
    let asked = 0;
    let answered = 0;
    vi.spyOn(app.fake, 'load').mockImplementation(async (signal) => {
      asked += 1;
      await gate;
      const snapshot = await real(signal);
      answered += 1;
      return snapshot;
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Восстановить окружение sandbox' }));
    expect(await screen.findByText('Окружение «sandbox» восстановлено')).toBeTruthy();
    await waitFor(() => { expect(asked).toBeGreaterThan(0); });
    // the reload has not answered yet, and still the news is out and the button is free
    expect(answered).toBe(0);
    expect(app.app.services.session.getState().status).toBe('authenticated');
    expect(screen.queryByRole('button', { name: 'Восстановление…' })).toBeNull();
    release();
    await waitFor(() => { expect(answered).toBeGreaterThan(0); });
  });

  it('a restored row leaves the archived list before the news, so a second Restore click cannot meet a 404', async () => {
    const source = archivedOptions();
    const app = await openWith(source);
    // keep the reload (and so the refetch of the list) away: only the cache edit can remove the row
    const real = app.fake.load.bind(app.fake);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(app.fake, 'load').mockImplementation(async (signal) => { await gate; return real(signal); });
    const listArchived = vi.spyOn(source, 'listArchived');
    const button = await screen.findByRole('button', { name: 'Восстановить окружение sandbox' });
    fireEvent.click(button);
    expect(await screen.findByText('Окружение «sandbox» восстановлено')).toBeTruthy();
    fireEvent.click(button);
    await waitFor(() => { expect(screen.queryByRole('list', { name: 'Архивные окружения' })).toBeNull(); });
    expect(source.calls.restores).toEqual([SAMPLE_ARCHIVED[0]?.id]);
    expect(screen.queryByText(/Этого окружения больше нет/)).toBeNull();
    expect(listArchived).toHaveBeenCalledTimes(1);
    release();
  });

  it('rename of an environment that is gone (404 not_found): the list and the session reload, the banner says it may be archived', async () => {
    const source = createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, { fail: notFound('rename') });
    const app = await openWith(source);
    const lists = source.calls.list;
    const loads = app.fake.loads;
    fireEvent.click(screen.getByRole('button', { name: 'Переименовать окружение staging' }));
    const dialog = await screen.findByRole('dialog');
    type(field('Название'), 'Stage 2');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить имя' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Окружения больше нет');
    expect(alert.textContent).toContain('Возможно, его уже архивировали. Список обновлён: проверьте его.');
    await waitFor(() => { expect(source.calls.list).toBeGreaterThan(lists); expect(app.fake.loads).toBeGreaterThan(loads); });
  });

  it('create that answers 404 keeps the generic refusal and reloads nothing', async () => {
    const source = createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, { fail: notFound('create') });
    const app = await openWith(source);
    const lists = source.calls.list;
    const loads = app.fake.loads;
    fireEvent.click(screen.getByRole('button', { name: 'Новое окружение' }));
    const dialog = await screen.findByRole('dialog');
    type(field('Название'), 'Sandbox');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать окружение' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Не получилось сохранить');
    expect(alert.textContent).not.toContain('архивировали');
    expect(source.calls.list).toBe(lists);
    expect(app.fake.loads).toBe(loads);
  });

  it('copy: a 404 on apply and on the preview both reload and say the environment may be archived', async () => {
    for (const call of ['copy', 'preview']) {
      const { app, source } = await open(OWNER, { fail: notFound(call) });
      const dialog = await openCopy();
      fillCopy();
      const lists = source.calls.list;
      const loads = app.fake.loads;
      if (call === 'preview') {
        fireEvent.click(previewButton());
        await within(dialog).findByText(/Исходного окружения больше нет/);
      } else {
        // the preview of this fake passes, only the apply fails
        fireEvent.click(previewButton());
        await within(dialog).findByRole('list', { name: PREVIEW_LIST });
        fireEvent.click(applyButton());
        const alert = await within(dialog).findByRole('alert');
        expect(alert.textContent).toContain('Окружения больше нет');
        expect(alert.textContent).toContain('Возможно, его уже архивировали. Список обновлён: проверьте его.');
      }
      await waitFor(() => { expect(source.calls.list).toBeGreaterThan(lists); expect(app.fake.loads).toBeGreaterThan(loads); });
      cleanup();
    }
  });

  it('409 idempotency_in_progress is an unknown outcome, not a refusal', () => {
    expect(readServerProblem(new ApiError({ code: 'idempotency_in_progress', status: 409, message: 'x' }))).toEqual({ kind: 'unknown' });
    expect(readServerProblem(new ApiError({ code: 'not_found', status: 404, message: 'x' }))).toEqual({ kind: 'gone', notFound: true });
  });

  it('a 5xx or 408 is unknown even when it carries the code conflict, not_found or forbidden', () => {
    expect(readServerProblem(new ApiError({ code: 'conflict', status: 503, message: 'x', field: 'key' }))).toEqual({ kind: 'unknown' });
    expect(readServerProblem(new ApiError({ code: 'not_found', status: 502, message: 'x' }))).toEqual({ kind: 'unknown' });
    expect(readServerProblem(new ApiError({ code: 'forbidden', status: 500, message: 'x' }))).toEqual({ kind: 'unknown' });
    expect(readServerProblem(new ApiError({ code: 'not_found', status: 408, message: 'x' }))).toEqual({ kind: 'unknown' });
    // a settled answer keeps its meaning
    expect(readServerProblem(new ApiError({ code: 'conflict', status: 409, message: 'x', field: 'key' }))).toEqual({ kind: 'conflict', field: 'key' });
  });

  it('formatRestoreDeadline: one call in the configured zone; the year only when it is not the current one in that zone (ru and en)', () => {
    const deadline = new Date('2026-12-31T21:30:00.000Z'); // 2027-01-01 00:30 in Moscow, still 2026 in UTC
    const ruMsk = createFormatters('ru', 'Europe/Moscow');
    const enMsk = createFormatters('en', 'Europe/Moscow');
    const enUtc = createFormatters('en', 'UTC');
    const beforeNewYear = new Date('2026-12-31T20:00:00.000Z'); // 2026 in both zones
    const afterNewYearInMoscow = new Date('2026-12-31T21:10:00.000Z'); // 2027 in Moscow, 2026 in UTC
    expect(formatRestoreDeadline(ruMsk, deadline, beforeNewYear)).toMatch(/^1 янв\.? 2027 г\.?,? 00:30$/);
    expect(formatRestoreDeadline(enMsk, deadline, beforeNewYear)).toMatch(/^Jan 1, 2027,? (at )?00:30$/);
    // the same moment in UTC is 21:30 on 31 Dec 2026: the same year as "now", so no year
    expect(formatRestoreDeadline(enUtc, deadline, beforeNewYear)).toMatch(/^Dec 31,? (at )?21:30$/);
    // "now" is already 2027 in Moscow although it is 2026 in UTC: compared in the zone, the deadline carries no year
    expect(formatRestoreDeadline(ruMsk, deadline, afterNewYearInMoscow)).toMatch(/^1 янв\.?,? 00:30$/);
    expect(formatRestoreDeadline(createFormatters('ru', 'Europe/Moscow'), new Date('2026-12-20T10:00:00.000Z'), beforeNewYear)).toMatch(/^20 дек\.?,? 13:00$/);
  });

  it('the archive shows the year of a deadline that falls in another year, in the zone of the profile', async () => {
    const row = { ...SAMPLE_ARCHIVED[0] as never as typeof DEV, archivedAt: '2026-12-01T21:30:00.000Z' };
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-04T10:00:00.000Z') });
    try {
      await openWith(createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, {}, [row]));
      const list = await screen.findByRole('list', { name: 'Архивные окружения' });
      expect(list.textContent).toMatch(/1\s+янв\.?\s+2027/);
      expect(list.textContent).toContain('00:30');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the archive lists archived environments with the date until which they can be restored', async () => {
    await openWith(archivedOptions());
    const list = await screen.findByRole('list', { name: 'Архивные окружения' });
    expect(within(list).getByText('sandbox')).toBeTruthy();
    // archived 2026-11-20 + 30 days
    expect(list.textContent).toContain('можно восстановить до');
    expect(list.textContent).toMatch(/20\s+дек/);
    // the time too: archived 10:00 UTC (the test zone policy decides the hour shown)
    expect(list.textContent).toMatch(/\d{2}:\d{2}/);
  });

  it('restore: the environment returns to the list, the archive empties, the session reloads', async () => {
    const source = archivedOptions();
    const app = await openWith(source);
    const before = app.fake.loads;
    fireEvent.click(await screen.findByRole('button', { name: 'Восстановить окружение sandbox' }));
    expect(await screen.findByText('Окружение «sandbox» восстановлено')).toBeTruthy();
    expect(source.calls.restores).toEqual([SAMPLE_ARCHIVED[0]?.id]);
    await waitFor(() => { expect(screen.queryByRole('list', { name: 'Архивные окружения' })).toBeNull(); });
    expect(within(screen.getByRole('list', { name: 'Окружения компании' })).getByText('sandbox')).toBeTruthy();
    expect(app.fake.loads).toBeGreaterThan(before);
  });

  it('restore that meets a taken name says so and keeps the row; a 404 says the environment is gone', async () => {
    const taken = createFakeEnvironmentsSource([...SAMPLE_ENVIRONMENTS, { ...SAMPLE_ENVIRONMENTS[2] as never as typeof DEV, id: '00000000-0000-4000-8000-000000000999', name: 'Sandbox', key: 'sandbox-2' }], {}, SAMPLE_ARCHIVED);
    await openWith(taken);
    fireEvent.click(await screen.findByRole('button', { name: 'Восстановить окружение sandbox' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Такое название или ключ теперь у другого окружения');
    expect(screen.getByRole('button', { name: 'Восстановить окружение sandbox' })).toBeTruthy();
    cleanup();

    const expired = createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, { fail: (c) => (c === 'restore' ? new ApiError({ code: 'not_found', status: 404, message: 'x' }) : null) }, SAMPLE_ARCHIVED);
    await openWith(expired);
    fireEvent.click(await screen.findByRole('button', { name: 'Восстановить окружение sandbox' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Этого окружения больше нет');
  });

  it('the archive is loading, then fails with a retry; those who may not manage never ask for it', async () => {
    let failing = true;
    const source = createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, { fail: (c) => (c === 'archived' && failing ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) }, SAMPLE_ARCHIVED);
    const listArchived = vi.spyOn(source, 'listArchived');
    await openWith(source);
    const alert = await screen.findByText('Не удалось загрузить архив', {}, { timeout: 5000 });
    expect(alert).toBeTruthy();
    failing = false;
    fireEvent.click(within(alert.closest('[role="alert"]') as HTMLElement).getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('list', { name: 'Архивные окружения' })).toBeTruthy();
    cleanup();

    listArchived.mockClear();
    await openWith(archivedOptions(), { role: 'viewer' });
    expect(screen.queryByRole('list', { name: 'Архивные окружения' })).toBeNull();
    expect(listArchived).not.toHaveBeenCalled();
  });

  it('restoreDeadline: 30 days after the archive time; an unknown time promises no date', () => {
    expect(restoreDeadline({ ...SAMPLE_ARCHIVED[0] as never as typeof DEV, archivedAt: '2026-11-20T10:00:00.000Z' })?.toISOString()).toBe('2026-12-20T10:00:00.000Z');
    expect(restoreDeadline({ ...DEV, archivedAt: null })).toBeNull();
  });
});

// T-377 D8 (from T-375; axe label-content-name-mismatch, WCAG 2.5.3 Label in Name): the archive button said «В архив» and was named
// "Архивировать окружение …". axe takes every text node of a button as its visible label, keeps letters and digits only, and wants
// those words as a contiguous run of the accessible name; the same rule is applied here to the three row buttons.
describe('a11y: the row buttons keep their visible text inside their names (T-377 D8)', () => {
  const words = (s: string): string[] => s.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter((w) => w !== '');
  function labelInName(visible: string, name: string): boolean {
    const label = words(visible);
    const all = words(name);
    if (label.length === 0) return true;
    for (let i = 0; i + label.length <= all.length; i++) if (label.every((w, j) => all[i + j] === w)) return true;
    return false;
  }

  it('the rule is not vacuous: the old archive name fails it', () => {
    expect(labelInName('В архив', 'Архивировать окружение staging')).toBe(false);
    expect(labelInName('В архив', 'Отправить в архив окружение staging')).toBe(true);
    expect(labelInName('Archive', 'Archive environment staging')).toBe(true);
  });

  const cases = [
    { locale: 'ru', visible: ['Копировать', 'Переименовать', 'В архив'], name: (env: string) => [`Копировать окружение ${env}`, `Переименовать окружение ${env}`, `Отправить в архив окружение ${env}`] },
    { locale: 'en', visible: ['Copy', 'Rename', 'Archive'], name: (env: string) => [`Copy environment ${env}`, `Rename environment ${env}`, `Archive environment ${env}`] },
  ] as const;
  for (const c of cases) {
    it(`copy, rename and archive of a row (${c.locale})`, async () => {
      await open({ role: 'owner', locale: c.locale });
      const list = screen.getByRole('list', { name: c.locale === 'ru' ? 'Окружения компании' : 'Environments of the company' });
      const row = within(list).getAllByRole('listitem').find((li) => li.querySelector('.env-row-name')?.textContent === STAGING?.name);
      if (row === undefined) throw new Error('no staging row');
      const buttons = within(row).getAllByRole('button');
      const named: { name: string; text: string }[] = [];
      within(row).queryAllByRole('button', { name: (name, el) => { named.push({ name, text: el.textContent ?? '' }); return true; } });
      expect(buttons).toHaveLength(3);
      expect(named.map((b) => b.text)).toEqual(c.visible);
      expect(named.map((b) => b.name)).toEqual(c.name(STAGING?.name ?? '?'));
      for (const b of named) expect(labelInName(b.text, b.name), `${b.text} in ${b.name}`).toBe(true);
    });
  }
});
