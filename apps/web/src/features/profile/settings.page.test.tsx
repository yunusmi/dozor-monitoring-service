// T-392 on the page: the rules editor with the M5 recovery switch, the connected devices, the Telegram link.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakeDesktopApi, createFakeProfileSource, SAMPLE_DEVICES, SAMPLE_ME, type FakeOptions } from './fake';
import { ProfileView } from './ProfilePage';
import { TELEGRAM_LINK_TTL_MS } from './source';

const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
type Code = ConstructorParameters<typeof ApiError>[0]['code'];
const fail = (code: Code, status: number) => new ApiError({ code, status, message: 'x' });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

async function mount(options: FakeOptions = {}, role: RoleOptions = OWNER) {
  const source = createFakeProfileSource(SAMPLE_ME, options);
  const app = await renderProbe(<ProfileView source={source} desktop={createFakeDesktopApi('default')} />, role);
  return { source, app };
}

const rulesSection = () => screen.findByRole('region', { name: 'Мои правила оповещения' });
const devicesSection = () => screen.findByRole('region', { name: 'Подключённые устройства' });

async function openEditor() {
  const section = await rulesSection();
  fireEvent.click(await within(section).findByRole('button', { name: 'Изменить' }));
  return section;
}
const severity = (section: HTMLElement, name: 'Критичные алерты' | 'Предупреждения') => within(section).getByRole('group', { name });

describe('X1 / M5 personal rules: editing', () => {
  it('changes a delay and saves the whole set; the page shows the saved rules', async () => {
    const { source } = await mount();
    const section = await openEditor();
    const critical = severity(section, 'Критичные алерты');
    const second = within(critical).getByRole('group', { name: 'Шаг 2' });
    expect(within(second).getByLabelText<HTMLSelectElement>('Канал').value).toBe('telegram');
    const delay = within(second).getByLabelText<HTMLInputElement>('Через, мин');
    expect(delay.value).toBe('2');
    fireEvent.change(delay, { target: { value: '1' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    await waitFor(() => { expect(source.savedRules).toHaveLength(1); });
    const sent = source.savedRules[0];
    expect(sent?.rules.map((r) => r.severity)).toEqual(['critical', 'warning']);
    expect(sent?.rules[0]?.steps).toEqual([{ channel: 'push', delaySeconds: 0 }, { channel: 'telegram', delaySeconds: 60 }, { channel: 'email', delaySeconds: 600 }]);
    // the warning rule went back unchanged, quiet hours and shift included
    expect(sent?.rules[1]).toEqual({ severity: 'warning', steps: [{ channel: 'push', delaySeconds: 0 }, { channel: 'email', delaySeconds: 900 }], quietHours: { from: '23:00', to: '07:00' }, onlyOnShift: true });
    expect(sent?.recovery).toBe(true);
    expect(await within(section).findByText('Telegram через 1 мин')).toBeTruthy();
    expect(within(section).getByRole('status').textContent).toBe('Правила сохранены.');
    expect(within(section).queryByRole('button', { name: 'Сохранить правила' })).toBeNull();
  });

  it('M5: the recovery switch is shown and sent', async () => {
    const { source } = await mount({ recovery: true });
    const section = await rulesSection();
    expect(await within(section).findByText('Recovery: приходит, когда сервис поднялся')).toBeTruthy();
    fireEvent.click(within(section).getByRole('button', { name: 'Изменить' }));
    const toggle = within(section).getByRole('switch', { name: /Recovery/ });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    await waitFor(() => { expect(source.savedRules).toHaveLength(1); });
    expect(source.savedRules[0]?.recovery).toBe(false);
    expect(await within(section).findByText('Recovery: не приходит')).toBeTruthy();
  });

  it('a server that does not report the switch: it is neither shown nor sent', async () => {
    const { source } = await mount({ recovery: null });
    const section = await openEditor();
    expect(within(section).queryByRole('switch', { name: /Recovery/ })).toBeNull();
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    await waitFor(() => { expect(source.savedRules).toHaveLength(1); });
    expect(source.savedRules[0] !== undefined && 'recovery' in source.savedRules[0]).toBe(false);
  });

  it('switching off the own warning rule removes it; adding steps stops at ten', async () => {
    const { source } = await mount();
    const section = await openEditor();
    const warning = severity(section, 'Предупреждения');
    fireEvent.click(within(warning).getByRole('switch', { name: 'Свои шаги оповещения' }));
    expect(within(warning).getByText('Выключено — оповещения идут по правилам компании.')).toBeTruthy();
    const critical = severity(section, 'Критичные алерты');
    const add = within(critical).getByRole('button', { name: 'Добавить шаг' });
    for (let i = 0; i < 7; i += 1) fireEvent.click(add);
    expect(within(critical).getAllByRole('group', { name: /^Шаг \d+$/ })).toHaveLength(10);
    expect(add.hasAttribute('disabled')).toBe(true);
    // the remove of each step is named by its number
    fireEvent.click(within(critical).getByRole('button', { name: 'Убрать шаг 10' }));
    expect(add.hasAttribute('disabled')).toBe(false);
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    await waitFor(() => { expect(source.savedRules).toHaveLength(1); });
    expect(source.savedRules[0]?.rules.map((r) => r.severity)).toEqual(['critical']);
    expect(source.savedRules[0]?.rules[0]?.steps).toHaveLength(9);
  });

  it('the last step cannot be removed', async () => {
    await mount({ rules: [{ severity: 'critical', steps: [{ channel: 'push', delaySeconds: 0 }], quietHours: null, onlyOnShift: false }] });
    const section = await openEditor();
    expect(within(severity(section, 'Критичные алерты')).getByRole('button', { name: 'Убрать шаг 1' }).hasAttribute('disabled')).toBe(true);
  });

  it('quiet hours and only-on-shift are switched on with the times of M5 and sent', async () => {
    const { source } = await mount({ rules: [{ severity: 'critical', steps: [{ channel: 'push', delaySeconds: 0 }], quietHours: null, onlyOnShift: false }] });
    const section = await openEditor();
    const critical = severity(section, 'Критичные алерты');
    fireEvent.click(within(critical).getByRole('switch', { name: 'Тихие часы' }));
    fireEvent.click(within(critical).getByRole('switch', { name: /Только в мою смену/ }));
    expect(within(critical).getByLabelText<HTMLInputElement>('С').value).toBe('00:00');
    fireEvent.change(within(critical).getByLabelText('До'), { target: { value: '07:30' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    await waitFor(() => { expect(source.savedRules).toHaveLength(1); });
    expect(source.savedRules[0]?.rules[0]).toMatchObject({ quietHours: { from: '00:00', to: '07:30' }, onlyOnShift: true });
  });

  it('a wrong field is marked and nothing is sent', async () => {
    const { source } = await mount();
    const section = await openEditor();
    const critical = severity(section, 'Критичные алерты');
    fireEvent.change(within(within(critical).getByRole('group', { name: 'Шаг 1' })).getByLabelText('Через, мин'), { target: { value: '90' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    expect(await within(section).findByText('Исправьте отмеченные поля.')).toBeTruthy();
    expect(within(critical).getByText('Число минут от 0 до 60.')).toBeTruthy();
    expect(within(within(critical).getByRole('group', { name: 'Шаг 1' })).getByLabelText('Через, мин').getAttribute('aria-invalid')).toBe('true');
    expect(source.calls).not.toContain('saveRules');
  });

  it('quiet hours that start and end at the same time are refused before sending', async () => {
    const { source } = await mount();
    const section = await openEditor();
    const warning = severity(section, 'Предупреждения');
    fireEvent.change(within(warning).getByLabelText('До'), { target: { value: '23:00' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    expect(await within(warning).findByText('Начало и конец совпадают.')).toBeTruthy();
    expect(source.calls).not.toContain('saveRules');
  });

  it('cancel drops the draft', async () => {
    const { source } = await mount();
    const section = await openEditor();
    fireEvent.click(within(severity(section, 'Предупреждения')).getByRole('switch', { name: 'Свои шаги оповещения' }));
    fireEvent.click(within(section).getByRole('button', { name: 'Отмена' }));
    expect(within(section).getAllByText('Push сразу')).toHaveLength(2);
    fireEvent.click(within(section).getByRole('button', { name: 'Изменить' }));
    expect(within(severity(section, 'Предупреждения')).getByRole('switch', { name: 'Свои шаги оповещения' }).getAttribute('aria-checked')).toBe('true');
    expect(source.calls).not.toContain('saveRules');
  });

  // CHANGED (T-460): the message no longer says the rules were reloaded into the form; a change is made first, so the save that did not
  // land is not mistaken for one that did (an unchanged draft is what the server holds either way)
  it('an unknown outcome says the rules may be saved and reloads them; the draft stays', async () => {
    const { source } = await mount({ fail: (a) => (a === 'saveRules' ? fail('internal', 503) : null) });
    const section = await openEditor();
    const delay = within(within(severity(section, 'Критичные алерты')).getByRole('group', { name: 'Шаг 2' })).getByLabelText<HTMLInputElement>('Через, мин');
    fireEvent.change(delay, { target: { value: '1' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    expect((await within(section).findByText(/правила могли уже сохраниться/)).textContent).toContain('Ваши изменения остались в форме, сохранить их ещё раз безопасно');
    await waitFor(() => { expect(source.calls.filter((c) => c === 'rules')).toHaveLength(2); });
    expect(within(section).getByRole('button', { name: 'Сохранить правила' })).toBeTruthy();
    expect(delay.value).toBe('1');
    // the re-read brought the same rules: nothing changed on the server, nothing to say about it
    expect(within(section).queryByText('Сохранённые правила изменились')).toBeNull();
  });

  it('T-460: an unknown outcome whose save did land ends the editor as a save does', async () => {
    const { source } = await mount();
    const save = source.saveRules.bind(source);
    // the PUT is applied and its answer is lost
    vi.spyOn(source, 'saveRules').mockImplementationOnce(async (write) => { await save(write); throw fail('internal', 503); });
    const section = await openEditor();
    fireEvent.change(within(within(severity(section, 'Критичные алерты')).getByRole('group', { name: 'Шаг 2' })).getByLabelText('Через, мин'), { target: { value: '1' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    expect(await within(section).findByText('Telegram через 1 мин')).toBeTruthy();
    expect(within(section).queryByRole('button', { name: 'Сохранить правила' })).toBeNull();
    expect(within(section).getByRole('status').textContent).toBe('Правила сохранены.');
    expect(within(section).queryByText(/могли уже сохраниться/)).toBeNull();
    expect(source.savedRules).toHaveLength(1);
  });

  it('T-460: the rules changed on the server while editing: said above the draft, which stays; "show the saved rules" closes it', async () => {
    const { source, app } = await mount();
    const section = await openEditor();
    const warning = severity(section, 'Предупреждения');
    fireEvent.click(within(warning).getByRole('switch', { name: 'Свои шаги оповещения' }));
    // another device saves other rules, and a background read brings them
    await source.saveRules({ rules: [{ severity: 'critical', steps: [{ channel: 'email', delaySeconds: 0 }], quietHours: null, onlyOnShift: false }], recovery: true });
    await act(async () => { await app.app.queryClient.invalidateQueries(); });
    const notice = await within(section).findByText('Сохранённые правила изменились');
    expect(notice.closest('[role="status"]')).not.toBeNull();
    // the draft is the person's: still as they left it
    expect(within(severity(section, 'Предупреждения')).getByRole('switch', { name: 'Свои шаги оповещения' }).getAttribute('aria-checked')).toBe('false');
    expect(within(section).getByRole('button', { name: 'Сохранить правила' })).toBeTruthy();
    // T-462: the action ends the editor, and its name says that the draft goes
    expect(within(section).queryByRole('button', { name: 'Показать сохранённые' })).toBeNull();
    fireEvent.click(within(section).getByRole('button', { name: 'Сбросить черновик и показать сохранённые' }));
    expect(await within(section).findByText('Почта сразу')).toBeTruthy();
    expect(within(section).queryByRole('button', { name: 'Сохранить правила' })).toBeNull();
  });

  it('T-462: the own save that landed while the member edited on is not "changed on the server"; a later change by others still is', async () => {
    const { source, app } = await mount();
    const save = source.saveRules.bind(source);
    // the PUT is applied and its answer is lost
    vi.spyOn(source, 'saveRules').mockImplementationOnce(async (write) => { await save(write); throw fail('internal', 503); });
    const section = await openEditor();
    const delay = within(within(severity(section, 'Критичные алерты')).getByRole('group', { name: 'Шаг 2' })).getByLabelText<HTMLInputElement>('Через, мин');
    fireEvent.change(delay, { target: { value: '1' } });
    // the re-read after the lost answer answers only when let go
    let release: () => void = () => undefined;
    const shut = new Promise<void>((resolve) => { release = resolve; });
    let answered = 0;
    const load = source.loadRules.bind(source);
    const held = vi.spyOn(source, 'loadRules').mockImplementation(async (signal) => { const answer = await load(signal); await shut; answered += 1; return answer; });
    try {
      fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
      expect(await within(section).findByText(/правила могли уже сохраниться/)).toBeTruthy();
      // the member edits on before the re-read arrives
      fireEvent.change(delay, { target: { value: '2' } });
    } finally {
      await act(async () => { release(); await Promise.resolve(); });
    }
    await waitFor(() => { expect(answered).toBeGreaterThan(0); });
    const mine = await within(section).findByText('Похоже, ваше сохранение дошло');
    expect(mine.closest('[role="status"]')).not.toBeNull();
    expect(within(section).queryByText('Сохранённые правила изменились')).toBeNull();
    // the "no answer" text gave way to the read; the editor and the newer edit stay
    expect(within(section).queryByText(/правила могли уже сохраниться/)).toBeNull();
    expect(delay.value).toBe('2');
    expect(within(section).getByRole('button', { name: 'Сохранить правила' })).toBeTruthy();
    expect(within(section).getByRole('button', { name: 'Сбросить черновик и показать сохранённые' })).toBeTruthy();
    // another device saves other rules: now the server changed beyond what the member sent
    held.mockRestore();
    await source.saveRules({ rules: [{ severity: 'critical', steps: [{ channel: 'email', delaySeconds: 0 }], quietHours: null, onlyOnShift: false }], recovery: true });
    await act(async () => { await app.app.queryClient.invalidateQueries(); });
    expect(await within(section).findByText('Сохранённые правила изменились')).toBeTruthy();
    expect(within(section).queryByText('Похоже, ваше сохранение дошло')).toBeNull();
    expect(delay.value).toBe('2');
  });

  it('T-462 review: after an own save that landed, a second save without an answer that did NOT land still says "no answer"', async () => {
    const { source } = await mount();
    const save = source.saveRules.bind(source);
    vi.spyOn(source, 'saveRules')
      // A is applied and its answer is lost
      .mockImplementationOnce(async (write) => { await save(write); throw fail('internal', 503); })
      // B never reaches the server
      .mockRejectedValueOnce(fail('internal', 503));
    const section = await openEditor();
    const delay = within(within(severity(section, 'Критичные алерты')).getByRole('group', { name: 'Шаг 2' })).getByLabelText<HTMLInputElement>('Через, мин');
    fireEvent.change(delay, { target: { value: '1' } });
    let release: () => void = () => undefined;
    const shut = new Promise<void>((resolve) => { release = resolve; });
    let answered = 0;
    const load = source.loadRules.bind(source);
    vi.spyOn(source, 'loadRules').mockImplementation(async (signal) => { const answer = await load(signal); await shut; answered += 1; return answer; });
    try {
      fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
      expect(await within(section).findByText(/правила могли уже сохраниться/)).toBeTruthy();
      fireEvent.change(delay, { target: { value: '2' } });
    } finally {
      await act(async () => { release(); await Promise.resolve(); });
    }
    expect(await within(section).findByText('Похоже, ваше сохранение дошло')).toBeTruthy();
    expect(within(section).queryByText(/правила могли уже сохраниться/)).toBeNull();
    // B: no answer again, and the server still holds A
    const before = answered;
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    await waitFor(() => { expect(answered).toBeGreaterThan(before); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    // the failure is B's: it is said, never read as a confirmation
    const alert = within(section).getByText(/правила могли уже сохраниться/);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    expect(source.savedRules).toHaveLength(1);
    expect(delay.value).toBe('2');
  });

  it('T-460: a failed re-read while editing keeps the draft open, not the error of the list', async () => {
    let down = false;
    const { source } = await mount({ fail: (a) => (down && (a === 'saveRules' || a === 'rules') ? fail('internal', 503) : null) });
    const section = await openEditor();
    const delay = within(within(severity(section, 'Критичные алерты')).getByRole('group', { name: 'Шаг 2' })).getByLabelText<HTMLInputElement>('Через, мин');
    fireEvent.change(delay, { target: { value: '1' } });
    down = true;
    const reads = source.calls.filter((c) => c === 'rules').length;
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    expect(await within(section).findByText(/правила могли уже сохраниться/)).toBeTruthy();
    // the re-read and its one retry fail too: the editor and its draft stay
    await waitFor(() => { expect(source.calls.filter((c) => c === 'rules').length).toBe(reads + 2); }, { timeout: 4_000 });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(within(section).queryByText('Правила не загрузились.')).toBeNull();
    expect(within(section).getByRole('button', { name: 'Сохранить правила' })).toBeTruthy();
    expect(delay.value).toBe('1');
  });

  it('a refusal of the server is explained; a forbidden change too', async () => {
    let code: Code = 'validation_failed';
    await mount({ fail: (a) => (a === 'saveRules' ? fail(code, code === 'forbidden' ? 403 : 400) : null) });
    const section = await openEditor();
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    expect(await within(section).findByText('Сервер не принял правила. Проверьте шаги и тихие часы.')).toBeTruthy();
    code = 'forbidden';
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    expect(await within(section).findByText('Нет прав менять правила в этой компании.')).toBeTruthy();
  });

  it('rules this client cannot read fully are shown but not editable (a save would drop them)', async () => {
    await mount({ unreadable: 1 });
    const section = await rulesSection();
    expect(await within(section).findByText(/здесь их можно только посмотреть/)).toBeTruthy();
    expect(within(section).queryByRole('button', { name: 'Изменить' })).toBeNull();
  });

  it('no rules yet: the editor creates the first one', async () => {
    const { source } = await mount({ rules: [] });
    const section = await rulesSection();
    expect(await within(section).findByText('Правил пока нет: оповещения идут по правилам компании.')).toBeTruthy();
    fireEvent.click(within(section).getByRole('button', { name: 'Изменить' }));
    fireEvent.click(within(severity(section, 'Критичные алерты')).getByRole('switch', { name: 'Свои шаги оповещения' }));
    fireEvent.click(within(section).getByRole('button', { name: 'Сохранить правила' }));
    await waitFor(() => { expect(source.savedRules).toHaveLength(1); });
    expect(source.savedRules[0]?.rules).toEqual([{ severity: 'critical', steps: [{ channel: 'push', delaySeconds: 0 }], quietHours: null, onlyOnShift: false }]);
  });

  it('in English', async () => {
    await mount({}, { ...OWNER, locale: 'en' });
    const section = await screen.findByRole('region', { name: 'My alert rules' });
    fireEvent.click(await within(section).findByRole('button', { name: 'Edit' }));
    expect(within(section).getByRole('group', { name: 'Critical alerts' })).toBeTruthy();
    expect(within(section).getByRole('switch', { name: /Recovery/ })).toBeTruthy();
  });
});

describe('X1 connected devices', () => {
  it('lists the devices with their platform and critical permission', async () => {
    await mount();
    const section = await devicesSection();
    const items = await within(section).findAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0] as HTMLElement).getByText('iPhone или iPad')).toBeTruthy();
    expect(within(items[0] as HTMLElement).getByText(/critical разрешены · был в сети/)).toBeTruthy();
    expect(within(items[1] as HTMLElement).getByText('Android')).toBeTruthy();
    expect(within(items[1] as HTMLElement).getByText('critical не разрешены')).toBeTruthy();
    expect(within(section).getByRole('link', { name: 'Сессии и устройства' }).getAttribute('href')).toBe('/settings/sessions');
  });

  it('removes a device after a confirmation', async () => {
    const { source } = await mount();
    const section = await devicesSection();
    fireEvent.click(await within(section).findByRole('button', { name: 'Отключить: iPhone или iPad' }));
    const confirm = within(section).getByRole('group', { name: 'Отключить: iPhone или iPad' });
    expect(within(confirm).getByText('Push на это устройство перестанут приходить. Отключить?')).toBeTruthy();
    expect(source.calls).not.toContain('removeDevice');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Да, отключить' }));
    await waitFor(() => { expect(within(section).getAllByRole('listitem')).toHaveLength(1); });
    expect(source.devices().map((d) => d.id)).toEqual([SAMPLE_DEVICES[1]?.id]);
    expect(within(section).getByRole('status').textContent).toBe('Устройство отключено.');
  });

  it('cancelling the confirmation removes nothing', async () => {
    const { source } = await mount();
    const section = await devicesSection();
    fireEvent.click(await within(section).findByRole('button', { name: 'Отключить: Android' }));
    fireEvent.click(within(section).getByRole('button', { name: 'Отмена' }));
    expect(within(section).getAllByRole('listitem')).toHaveLength(2);
    expect(source.calls).not.toContain('removeDevice');
  });

  it('a failed removal is explained and the device stays; an unknown outcome reloads the list', async () => {
    let failure: Error = fail('forbidden', 403);
    const { source } = await mount({ fail: (a) => (a === 'removeDevice' ? failure : null) });
    const section = await devicesSection();
    fireEvent.click(await within(section).findByRole('button', { name: 'Отключить: Android' }));
    fireEvent.click(within(section).getByRole('button', { name: 'Да, отключить' }));
    expect(await within(section).findByText('Не получилось отключить. Попробуйте ещё раз.')).toBeTruthy();
    expect(within(section).getAllByRole('listitem')).toHaveLength(2);
    failure = fail('internal', 502);
    const before = source.calls.filter((c) => c === 'devices').length;
    fireEvent.click(within(section).getByRole('button', { name: 'Да, отключить' }));
    expect(await within(section).findByText(/устройство могло уже отключиться/)).toBeTruthy();
    await waitFor(() => { expect(source.calls.filter((c) => c === 'devices').length).toBeGreaterThan(before); });
  });

  it('no devices: says how to connect one', async () => {
    await mount({ devices: [] });
    const section = await devicesSection();
    expect(await within(section).findByText('Пока ни одного. Покажите QR-код и отсканируйте его в приложении Dozor.')).toBeTruthy();
  });

  it('a list that does not load can be retried; the rest of the page works', async () => {
    let broken = true;
    await mount({ fail: (a) => (a === 'devices' && broken ? fail('internal', 500) : null) });
    const section = await devicesSection();
    expect(await within(section).findByText(/Список устройств не загрузился/, {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Показать QR-код' })).toBeTruthy();
    broken = false;
    fireEvent.click(within(section).getByRole('button', { name: 'Повторить' }));
    expect(await within(section).findAllByRole('listitem')).toHaveLength(2);
  });
});

describe('X1 Telegram link', () => {
  const LINK = /FAKELINK/;
  const contacts = () => screen.findByRole('region', { name: 'Как со мной связаться' });

  it('gets a link of the bot and opens it in a new tab, without writing it anywhere else', async () => {
    const { source, app } = await mount();
    const section = await contacts();
    fireEvent.click(within(section).getByRole('button', { name: 'Подключить Telegram' }));
    const open = await within(section).findByRole('link', { name: 'Открыть Telegram' });
    expect(open.getAttribute('href')).toMatch(/^https:\/\/t\.me\/dozor_demo_bot\?start=FAKELINK0001$/);
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toBe('noopener noreferrer');
    expect(within(section).getByText(/Ссылка действует до \d{1,2}:\d{2} и работает один раз/)).toBeTruthy();
    expect(source.telegramLinks()).toBe(1);
    // the link is in the href only: not as text, not in the stores, not in the caches
    expect(section.textContent).not.toMatch(LINK);
    const elsewhere = [
      document.title,
      JSON.stringify({ ...localStorage }),
      JSON.stringify({ ...sessionStorage }),
      window.location.href,
      ...app.app.queryClient.getQueryCache().getAll().map((q) => JSON.stringify(q.state.data)),
    ].join('\n');
    expect(elsewhere).not.toMatch(LINK);
  });

  it('hiding drops the link; it is gone after leaving the page', async () => {
    const { app } = await mount();
    const section = await contacts();
    fireEvent.click(within(section).getByRole('button', { name: 'Подключить Telegram' }));
    await within(section).findByRole('link', { name: 'Открыть Telegram' });
    fireEvent.click(within(section).getByRole('button', { name: 'Скрыть' }));
    expect(within(section).queryByRole('link', { name: 'Открыть Telegram' })).toBeNull();
    expect(document.body.innerHTML).not.toMatch(LINK);
    fireEvent.click(within(section).getByRole('button', { name: 'Подключить Telegram' }));
    await within(section).findByRole('link', { name: 'Открыть Telegram' });
    app.unmount();
    expect(document.body.innerHTML).not.toMatch(LINK);
  });

  it('erases the link when it expires', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mount({ telegramExpiresAt: () => null });
    const section = await contacts();
    fireEvent.click(within(section).getByRole('button', { name: 'Подключить Telegram' }));
    await within(section).findByRole('link', { name: 'Открыть Telegram' });
    await vi.advanceTimersByTimeAsync(TELEGRAM_LINK_TTL_MS - 5000);
    expect(within(section).getByRole('link', { name: 'Открыть Telegram' })).toBeTruthy();
    await vi.advanceTimersByTimeAsync(10_000);
    await waitFor(() => { expect(within(section).queryByRole('link', { name: 'Открыть Telegram' })).toBeNull(); });
    expect(within(section).getByText('Ссылка истекла и стёрта. Получите новую.')).toBeTruthy();
    expect(document.body.innerHTML).not.toMatch(LINK);
  });

  it('a server without the bot says so; another failure asks to retry', async () => {
    let failure = fail('unavailable', 503);
    await mount({ fail: (a) => (a === 'telegram' ? failure : null) });
    const section = await contacts();
    fireEvent.click(within(section).getByRole('button', { name: 'Подключить Telegram' }));
    expect(await within(section).findByText('Подключение Telegram на этом сервере не настроено.')).toBeTruthy();
    failure = fail('internal', 500);
    fireEvent.click(within(section).getByRole('button', { name: 'Подключить Telegram' }));
    expect(await within(section).findByText('Не получилось получить ссылку. Попробуйте ещё раз.')).toBeTruthy();
    expect(within(section).queryByRole('link', { name: 'Открыть Telegram' })).toBeNull();
  });
});
