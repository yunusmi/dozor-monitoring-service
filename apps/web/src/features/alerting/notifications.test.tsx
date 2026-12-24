// G3 notifications (T-341, T-345): adding, editing, testing and deleting channels, the test of every channel, the delivery counters,
// and the forbidden and empty states.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeAlertingSource, type FakeOptions } from './fake';
import { renderScreen, type Member } from './harness.test-utils';
import type { AlertingSource } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
});

const ADMIN: Member = { role: 'admin' };
const VIEWER: Member = { role: 'viewer' };

async function open(member: Member = ADMIN, wrap: (s: AlertingSource) => AlertingSource = (s) => s, options: FakeOptions = {}) {
  const source = wrap(createFakeAlertingSource(options));
  const app = await renderScreen('notifications', source, member);
  return { source, app };
}

const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };
const dialog = (name: string | RegExp) => screen.findByRole('dialog', { name });

async function openAdd() {
  fireEvent.click(await screen.findByRole('button', { name: 'Добавить канал' }));
  return dialog('Новый канал');
}

describe('G3 email template preview', () => {
  it('renders only the chosen saved template on sample data and sends only on explicit request', async () => {
    const { source } = await open();
    const send = vi.spyOn(source, 'testChannel').mockResolvedValue({ ok: true, error: null });
    let finish!: () => void;
    const slow = new Promise<Awaited<ReturnType<AlertingSource['getTemplate']>>>((resolve) => {
      finish = () => { resolve({ event: 'warning', channel: 'email', body: 'old', updated_at: null }); };
    });
    const get = vi.spyOn(source, 'getTemplate').mockReturnValueOnce(slow).mockResolvedValueOnce({
      event: 'critical', channel: 'email', body: '<b>{{service.name}}</b> {{incident.started_at | time}} {{check.error}}', updated_at: null,
    });
    const title = 'Предпросмотр письма для канала Email';
    fireEvent.click(await screen.findByRole('button', { name: title }));
    const d = within(await dialog(title));
    const select = d.getByLabelText('Событие');
    const button = d.getByRole('button', { name: 'Отправить тестовое письмо' });
    expect(get).not.toHaveBeenCalled();
    type(select, 'warning');
    expect(button.hasAttribute('disabled')).toBe(true);
    type(select, 'critical');
    await d.findByText('gateway');
    await act(async () => { finish(); await slow; });
    const preview = d.getByRole('group', { name: 'Результат шаблона на примере данных' });
    expect(preview.textContent).toContain('00:12');
    expect(preview.textContent).toContain('<upstream timeout>');
    expect(preview.querySelector('upstream')).toBeNull();
    expect(preview.textContent).not.toContain('old');
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => { expect(send).toHaveBeenCalledWith(expect.any(String), 'critical'); });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not send on load failure, empty body or cancel', async () => {
    const { source } = await open({ role: 'admin', locale: 'en' });
    const send = vi.spyOn(source, 'testChannel');
    vi.spyOn(source, 'getTemplate').mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      event: 'digest', channel: 'email', body: '', updated_at: null,
    });
    const title = 'Email preview for channel Email';
    fireEvent.click(await screen.findByRole('button', { name: title }));
    const d = within(await dialog(title));
    type(d.getByLabelText('Event'), 'digest');
    const retry = await d.findByRole('button', { name: 'Retry' });
    const button = d.getByRole('button', { name: 'Send test email' });
    expect(button.hasAttribute('disabled')).toBe(true);
    fireEvent.click(retry);
    await d.findByText('The template is empty, nothing to show.');
    expect(button.hasAttribute('disabled')).toBe(true);
    fireEvent.click(d.getByRole('button', { name: 'Cancel' }));
    expect(send).not.toHaveBeenCalled();
  });
});

describe('G3 add a channel', () => {
  it('telegram: errors only after a try; the bot token is a secret NAME; the new channel joins the list and the matrix', async () => {
    const { source } = await open();
    const create = vi.spyOn(source, 'createChannel');
    const d = await openAdd();
    // nothing typed yet: no error is shouted
    expect(within(d).queryByText('Укажите значение')).toBeNull();
    fireEvent.click(within(d).getByRole('button', { name: 'Добавить' }));
    expect(within(d).getAllByText('Укажите значение')).toHaveLength(2); // name and chat id
    expect(within(d).getByText('Исправьте отмеченные поля, чтобы сохранить')).toBeTruthy();
    expect(create).not.toHaveBeenCalled();

    type(within(d).getByRole('textbox', { name: 'Название' }), 'Ночная смена');
    type(within(d).getByRole('textbox', { name: 'ID чата' }), '-1003809253047');
    type(within(d).getByRole('textbox', { name: 'ID топика' }), '0');
    expect(within(d).getByText('Целое число от 1 до 2147483647')).toBeTruthy();
    type(within(d).getByRole('textbox', { name: 'ID топика' }), '4');
    const token = within(d).getByRole('combobox', { name: 'Секрет с токеном своего бота' });
    type(token, '123456:AAE-token-value');
    expect(within(d).getByText(/Имя секрета: латиница/)).toBeTruthy();
    type(token, 'tg-bot');
    // the names of the secrets are offered, never values
    await waitFor(() => { expect(document.querySelectorAll('datalist option')).toHaveLength(2); });
    fireEvent.click(within(d).getByRole('button', { name: 'Добавить' }));
    await waitFor(() => { expect(create).toHaveBeenCalledTimes(1); });
    expect(create.mock.calls[0]?.[0]).toEqual({ type: 'telegram', name: 'Ночная смена', enabled: true, config: { chat_id: '-1003809253047', topic_id: 4, bot_token: { secret: 'tg-bot' } } });
    await screen.findByText('Канал «Ночная смена» добавлен.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await screen.findByRole('checkbox', { name: 'Critical в канал Ночная смена' })).toBeTruthy();
  });

  it('webhook: a URL with credentials is refused; the HMAC key is a name; the list shows the host only', async () => {
    const { source } = await open();
    const create = vi.spyOn(source, 'createChannel');
    const d = await openAdd();
    fireEvent.change(within(d).getByRole('combobox', { name: 'Тип' }), { target: { value: 'webhook' } });
    type(within(d).getByRole('textbox', { name: 'Название' }), 'Slack');
    const url = within(d).getByRole('textbox', { name: 'URL' });
    type(url, 'https://user:pw@hooks.example.test/x');
    expect(within(d).getByText('Нужен адрес http(s) без логина и пароля')).toBeTruthy();
    expect(url.getAttribute('aria-invalid')).toBe('true');
    expect(within(d).getByText('Тестовая отправка работает только по https на публичный адрес.')).toBeTruthy();
    type(url, 'https://hooks.example.test/services/T0/B0/TOKEN');
    type(within(d).getByRole('combobox', { name: 'Секрет для подписи HMAC' }), 'hook-hmac');
    fireEvent.click(within(d).getByRole('button', { name: 'Добавить' }));
    await waitFor(() => { expect(create).toHaveBeenCalledTimes(1); });
    expect(create.mock.calls[0]?.[0].config).toEqual({ url: 'https://hooks.example.test/services/T0/B0/TOKEN', hmac_secret: { secret: 'hook-hmac' } });
    await screen.findByText('Канал «Slack» добавлен.');
    const list = screen.getByRole('list', { name: 'Каналы' });
    expect(within(list).getAllByText(/hooks\.example\.test/).length).toBeGreaterThan(0);
    expect(list.textContent).not.toContain('TOKEN');
  });

  it('email: a bad address, a repeat and more than 20 are said in words', async () => {
    await open();
    const d = await openAdd();
    fireEvent.change(within(d).getByRole('combobox', { name: 'Тип' }), { target: { value: 'email' } });
    const field = within(d).getByRole('textbox', { name: 'Адреса' });
    type(field, 'ops@example.test, not-an-address');
    expect(within(d).getByText('Неверный адрес: not-an-address')).toBeTruthy();
    type(field, 'ops@example.test\nOPS@example.test');
    expect(within(d).getByText('Адрес повторяется: OPS@example.test')).toBeTruthy();
    type(field, Array.from({ length: 21 }, (_, i) => `u${i}@example.test`).join(','));
    expect(within(d).getByText('Не больше 20 адресов')).toBeTruthy();
  });

  it('push has nothing to set; cancel closes without a request', async () => {
    const { source } = await open();
    const create = vi.spyOn(source, 'createChannel');
    const d = await openAdd();
    fireEvent.change(within(d).getByRole('combobox', { name: 'Тип' }), { target: { value: 'push' } });
    expect(within(d).getByText(/Настраивать здесь нечего/)).toBeTruthy();
    fireEvent.click(within(d).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(create).not.toHaveBeenCalled();
  });

  it('a refused secret is marked on its field (server path), and the limit is said', async () => {
    const { source } = await open();
    vi.spyOn(source, 'createChannel')
      .mockRejectedValueOnce(new ApiError({ code: 'validation_failed', status: 422, message: 'no', field: 'body.config.bot_token.secret' }))
      .mockRejectedValueOnce(new ApiError({ code: 'limit_reached', status: 409, message: 'no' }));
    const d = await openAdd();
    type(within(d).getByRole('textbox', { name: 'Название' }), 'T');
    type(within(d).getByRole('textbox', { name: 'ID чата' }), '-1');
    type(within(d).getByRole('combobox', { name: 'Секрет с токеном своего бота' }), 'missing-secret');
    fireEvent.click(within(d).getByRole('button', { name: 'Добавить' }));
    await within(d).findByText('Сервер не принял это значение');
    expect(within(d).getByRole('combobox', { name: 'Секрет с токеном своего бота' }).getAttribute('aria-invalid')).toBe('true');
    expect(within(d).getByText('Не удалось сохранить')).toBeTruthy();
    // a change of the field clears the server's mark
    type(within(d).getByRole('combobox', { name: 'Секрет с токеном своего бота' }), 'tg-bot');
    expect(within(d).queryByText('Сервер не принял это значение')).toBeNull();
    fireEvent.click(within(d).getByRole('button', { name: 'Добавить' }));
    await within(d).findByText('У компании уже наибольшее число каналов.');
  });

  it('the server mark of a field goes with its answer: a later failure of another kind does not keep it', async () => {
    const { source } = await open();
    vi.spyOn(source, 'createChannel')
      .mockRejectedValueOnce(new ApiError({ code: 'validation_failed', status: 422, message: 'no', field: 'body.config.bot_token.secret' }))
      .mockRejectedValueOnce(new Error('network'));
    const d = await openAdd();
    type(within(d).getByRole('textbox', { name: 'Название' }), 'T');
    type(within(d).getByRole('textbox', { name: 'ID чата' }), '-1');
    const secret = within(d).getByRole('combobox', { name: 'Секрет с токеном своего бота' });
    type(secret, 'missing-secret');
    fireEvent.click(within(d).getByRole('button', { name: 'Добавить' }));
    await within(d).findByText('Сервер не принял это значение');
    expect(secret.getAttribute('aria-invalid')).toBe('true');
    // the same form again (the field untouched): no answer this time, so nothing says the server refused the field
    fireEvent.click(within(d).getByRole('button', { name: 'Добавить' }));
    await within(d).findByText('Возможно, уже сохранено');
    expect(within(d).queryByText('Сервер не принял это значение')).toBeNull();
    expect(secret.getAttribute('aria-invalid')).not.toBe('true');
  });

  it('no answer: "may be saved", the list is read again, and the retry carries the SAME key', async () => {
    const { source } = await open();
    const list = vi.spyOn(source, 'listChannels');
    const create = vi.spyOn(source, 'createChannel').mockRejectedValueOnce(new Error('network'));
    const d = await openAdd();
    fireEvent.change(within(d).getByRole('combobox', { name: 'Тип' }), { target: { value: 'push' } });
    type(within(d).getByRole('textbox', { name: 'Название' }), 'Phones');
    const before = list.mock.calls.length;
    fireEvent.click(within(d).getByRole('button', { name: 'Добавить' }));
    await within(d).findByText('Возможно, уже сохранено');
    await waitFor(() => { expect(list.mock.calls.length).toBeGreaterThan(before); });
    fireEvent.click(within(d).getByRole('button', { name: 'Добавить' }));
    await screen.findByText('Канал «Phones» добавлен.');
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]?.[1]).toBe(create.mock.calls[0]?.[1]);
  });

  it('T-462: the list re-read after no answer does not keep the save busy: the retry goes out while it runs, the typed name stays', async () => {
    const { source } = await open();
    const create = vi.spyOn(source, 'createChannel').mockRejectedValueOnce(new Error('network'));
    const d = await openAdd();
    fireEvent.change(within(d).getByRole('combobox', { name: 'Тип' }), { target: { value: 'push' } });
    type(within(d).getByRole('textbox', { name: 'Название' }), 'Phones');
    // from now on every read of the channels answers only when let go
    let release: () => void = () => undefined;
    const shut = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    const list = source.listChannels.bind(source);
    vi.spyOn(source, 'listChannels').mockImplementation(async (signal) => { asked += 1; const answer = await list(signal); await shut; return answer; });
    try {
      fireEvent.click(within(d).getByRole('button', { name: 'Добавить' }));
      await within(d).findByText('Возможно, уже сохранено');
      await waitFor(() => { expect(asked).toBeGreaterThan(0); });
      const add = within(d).getByRole('button', { name: 'Добавить' });
      expect(add.getAttribute('aria-busy')).toBeNull();
      type(within(d).getByRole('textbox', { name: 'Название' }), 'Phones 2');
      fireEvent.click(add);
      await waitFor(() => { expect(create).toHaveBeenCalledTimes(2); });
      // the retry of the same action carries the same key, and the name typed during the read
      expect(create.mock.calls[1]?.[1]).toBe(create.mock.calls[0]?.[1]);
      expect(create.mock.calls[1]?.[0].name).toBe('Phones 2');
    } finally {
      await act(async () => { release(); await Promise.resolve(); });
    }
    await screen.findByText('Канал «Phones 2» добавлен.');
  });

  it('a 403 on save says it is not allowed', async () => {
    const { source } = await open();
    vi.spyOn(source, 'createChannel').mockRejectedValue(new ApiError({ code: 'forbidden', status: 403, message: 'no' }));
    const d = await openAdd();
    fireEvent.change(within(d).getByRole('combobox', { name: 'Тип' }), { target: { value: 'push' } });
    type(within(d).getByRole('textbox', { name: 'Название' }), 'P');
    fireEvent.click(within(d).getByRole('button', { name: 'Добавить' }));
    await within(d).findByText('У вас нет права менять эти настройки.');
  });
});

describe('G3 edit a channel', () => {
  it('the name alone is a PATCH without the config; unchanged cannot be saved', async () => {
    const { source } = await open();
    const update = vi.spyOn(source, 'updateChannel');
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить канал Email' }));
    const d = await dialog('Канал «Email»');
    expect(within(d).queryByRole('combobox', { name: 'Тип' })).toBeNull();
    expect((within(d).getByRole<HTMLTextAreaElement>('textbox', { name: 'Адреса' })).value).toBe('ops@example.test');
    const save = within(d).getByRole('button', { name: 'Сохранить' });
    expect(save.hasAttribute('disabled')).toBe(true);
    expect(within(d).getByText('Изменений нет')).toBeTruthy();
    type(within(d).getByRole('textbox', { name: 'Название' }), 'Почта дежурных');
    fireEvent.click(save);
    await waitFor(() => { expect(update).toHaveBeenCalledTimes(1); });
    expect(update.mock.calls[0]).toEqual([expect.stringMatching(/4$/), { type: 'email', name: 'Почта дежурных' }]);
    await screen.findByText('Канал «Почта дежурных» сохранён.');
  });

  it('webhook: the stored URL is never shown; a new signature needs the URL again', async () => {
    const { source } = await open();
    const update = vi.spyOn(source, 'updateChannel');
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить канал Webhook' }));
    const d = await dialog('Канал «Webhook»');
    const url = within(d).getByRole<HTMLInputElement>('textbox', { name: 'URL' });
    expect(url.value).toBe('');
    expect(d.textContent).not.toContain('token=FAKE');
    expect(within(d).getByText(/Сохранённый адрес не показывается \(hooks\.example\.test\)/)).toBeTruthy();
    // empty keeps the stored URL: not required until the config changes
    expect(url.getAttribute('aria-required')).toBeNull();
    type(within(d).getByRole('combobox', { name: 'Секрет для подписи HMAC' }), 'other-key');
    expect(within(d).getByText('Чтобы изменить подпись, введите URL ещё раз')).toBeTruthy();
    // asked again: required, also for a screen reader
    expect(url.getAttribute('aria-required')).toBe('true');
    type(url, 'https://hooks.example.test/new');
    expect(url.getAttribute('aria-required')).toBe('true');
    fireEvent.click(within(d).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(update).toHaveBeenCalledTimes(1); });
    expect(update.mock.calls[0]?.[1]).toEqual({ type: 'webhook', config: { url: 'https://hooks.example.test/new', hmac_secret: { secret: 'other-key' } } });
  });

  it('a channel deleted meanwhile: the dialog says so and the list is read again', async () => {
    const { source } = await open();
    const list = vi.spyOn(source, 'listChannels');
    vi.spyOn(source, 'updateChannel').mockRejectedValue(new ApiError({ code: 'not_found', status: 404, message: 'no' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить канал Push' }));
    const d = await dialog('Канал «Push»');
    type(within(d).getByRole('textbox', { name: 'Название' }), 'Phones');
    const before = list.mock.calls.length;
    fireEvent.click(within(d).getByRole('button', { name: 'Сохранить' }));
    await within(d).findByText('Этого канала уже нет. Список обновлён.');
    await waitFor(() => { expect(list.mock.calls.length).toBeGreaterThan(before); });
  });
});

describe('G3 channel dialog: keyboard and focus', () => {
  it('edit: the focus starts on the name; Escape closes without a request and the focus returns to the edit button', async () => {
    const { source } = await open();
    const update = vi.spyOn(source, 'updateChannel');
    const opener = await screen.findByRole('button', { name: 'Изменить канал Email' });
    opener.focus();
    fireEvent.click(opener);
    const d = await dialog('Канал «Email»');
    const name = within(d).getByRole('textbox', { name: 'Название' });
    await waitFor(() => { expect(document.activeElement).toBe(name); });
    type(name, 'Почта дежурных');
    fireEvent.keyDown(name, { key: 'Escape' });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(update).not.toHaveBeenCalled();
    await waitFor(() => { expect(document.activeElement).toBe(opener); });
    // nothing was saved: the list keeps the old name
    expect(within(screen.getByRole('list', { name: 'Каналы' })).getByText('Email')).toBeTruthy();
  });

  it('add: the focus starts on the type; Escape closes without a request and the focus returns to the add button', async () => {
    const { source } = await open();
    const create = vi.spyOn(source, 'createChannel');
    const opener = await screen.findByRole('button', { name: 'Добавить канал' });
    opener.focus();
    fireEvent.click(opener);
    const d = await dialog('Новый канал');
    await waitFor(() => { expect(document.activeElement).toBe(within(d).getByRole('combobox', { name: 'Тип' })); });
    type(within(d).getByRole('textbox', { name: 'Название' }), 'Ночная смена');
    fireEvent.keyDown(within(d).getByRole('textbox', { name: 'Название' }), { key: 'Escape' });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(create).not.toHaveBeenCalled();
    await waitFor(() => { expect(document.activeElement).toBe(opener); });
  });

  it('after a save the focus returns to the edit button of the saved channel', async () => {
    await open();
    const opener = await screen.findByRole('button', { name: 'Изменить канал Push' });
    opener.focus();
    fireEvent.click(opener);
    const d = await dialog('Канал «Push»');
    type(within(d).getByRole('textbox', { name: 'Название' }), 'Телефоны');
    fireEvent.click(within(d).getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Канал «Телефоны» сохранён.');
    await waitFor(() => { expect(document.activeElement?.getAttribute('aria-label')).toBe('Изменить канал Телефоны'); });
  });
});

describe('G3 channel test', () => {
  it('the shared Telegram bot sends nothing, and the screen says why (before and after the click)', async () => {
    await open();
    const list = await screen.findByRole('list', { name: 'Каналы' });
    const row = within(list).getByText('Telegram critical').closest('li') as HTMLElement;
    expect(within(row).getByText(/общий бот Дозора/)).toBeTruthy();
    expect(within(row).getByText('Общий бот: тест не отправляется')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: 'Отправить тестовый алерт в канал Telegram critical' }));
    await screen.findByText(/Тест не отправлен: «Telegram critical» работает через общий бот Дозора/);
    // the server's English sentence is not repeated for this case
    expect(screen.queryByText(/Ответ сервера/)).toBeNull();
  });

  const TEST_TG = 'Отправить тестовый алерт в канал Telegram alerts';
  const reasonLine = (): string | null => document.querySelector('.al-notice .al-reason')?.textContent ?? null;

  it('a failed delivery says the reason in our words; a success is said plainly', async () => {
    const { source } = await open();
    const test = vi.spyOn(source, 'testChannel').mockResolvedValueOnce({ ok: false, error: 'the webhook did not answer' });
    const list = await screen.findByRole('list', { name: 'Каналы' });
    fireEvent.click(within(list).getByRole('button', { name: TEST_TG }));
    await screen.findByText('Тестовый алерт не доставлен: Telegram alerts.');
    expect(reasonLine()).toBe('Вебхук не ответил.');
    test.mockResolvedValueOnce({ ok: true, error: null });
    fireEvent.click(within(list).getByRole('button', { name: TEST_TG }));
    await screen.findByText('Тестовый алерт отправлен: Telegram alerts.');
    expect(reasonLine()).toBeNull();
  });

  it.each([
    ['Telegram refused the message: check the chat id and that the bot is in the chat', 'Telegram отклонил сообщение: проверьте ID чата и добавлен ли бот в чат.'],
    ['  a test of this channel was sent a moment ago: wait a minute before the next one ', 'Тест этого канала только что отправлен: подождите минуту.'],
    ['the test took too long', 'Тест занял слишком много времени.'],
    ['other test letters are being sent right now: try again later', 'Сейчас отправляются другие тестовые письма: попробуйте позже.'],
    // a sentence this version does not know (a newer server), markup included: never shown, a generic text instead
    ['<b>the webhook exploded</b>', 'Сервер сообщил причину, которую эта версия приложения не знает. Обновите страницу.'],
    ['The webhook did not answer', 'Сервер сообщил причину, которую эта версия приложения не знает. Обновите страницу.'],
  ])('the server sentence %j is never shown in the Russian screen', async (error, text) => {
    const { source } = await open();
    vi.spyOn(source, 'testChannel').mockResolvedValueOnce({ ok: false, error });
    fireEvent.click(within(await screen.findByRole('list', { name: 'Каналы' })).getByRole('button', { name: TEST_TG }));
    await screen.findByText('Тестовый алерт не доставлен: Telegram alerts.');
    expect(reasonLine()).toBe(text);
    expect(document.body.textContent).not.toContain(error.trim());
    expect(document.querySelector('.al-notice b')).toBeNull();
  });

  // the refusal of a webhook address names the ports the server allows (API webhook-ports.ts webhookRefusal, T-450, T-451)
  const REFUSED = (where: string): string => `the address of the webhook is not allowed for a test (https ${where}to a public address only)`;
  const RU_REFUSED_ALLOWED = 'Адрес вебхука не подходит для теста: нужен https, публичный адрес и разрешённый порт.';
  const RU_OTHER = 'Сервер сообщил причину, которую эта версия приложения не знает. Обновите страницу.';
  it.each([
    // any port (the default, also in production)
    [REFUSED(''), 'Адрес вебхука не подходит для теста: нужен https и публичный адрес.'],
    // exactly 443: the sentence before T-450, word for word; one port is said in the singular (T-453)
    ['the address of the webhook is not allowed for a test (https on port 443 to a public address only)', 'Адрес вебхука не подходит для теста: нужен https и публичный адрес, разрешённый порт: 443.'],
    [` ${REFUSED('on ports 443, 8000-8100 ')} `, 'Адрес вебхука не подходит для теста: нужен https и публичный адрес, разрешённые порты: 443, 8000-8100.'],
    [REFUSED('on ports 8000-8100 '), 'Адрес вебхука не подходит для теста: нужен https и публичный адрес, разрешённые порты: 8000-8100.'],
    // "on port" names one port only, never a list or a range; not a port at all: not named
    [REFUSED('on port 443, 8443 '), RU_REFUSED_ALLOWED],
    [REFUSED('on port 8000-8100 '), RU_REFUSED_ALLOWED],
    [REFUSED('on port 0 '), RU_REFUSED_ALLOWED],
    // too long to name
    [REFUSED('on the allowed ports '), RU_REFUSED_ALLOWED],
    // the frame with ports this version cannot read: still the refusal, the ports not named
    [REFUSED('on ports 0, 70000 '), RU_REFUSED_ALLOWED],
    [REFUSED('on ports 9000-8000 '), RU_REFUSED_ALLOWED],
    [REFUSED(`on ports ${'1, '.repeat(80)}2 `), RU_REFUSED_ALLOWED],
    [REFUSED('on ports <b>443</b> '), RU_REFUSED_ALLOWED],
    // not the frame: the generic text
    ['the address of the webhook is not allowed for a test (https on port 443', RU_OTHER],
    ['the address of the webhook is not allowed for a test (https to a public address', RU_OTHER],
    ['The address of the webhook is not allowed for a test (https to a public address only)', RU_OTHER],
  ])('the refusal %j is said in our words', async (error, text) => {
    const { source } = await open();
    vi.spyOn(source, 'testChannel').mockResolvedValueOnce({ ok: false, error });
    fireEvent.click(within(await screen.findByRole('list', { name: 'Каналы' })).getByRole('button', { name: TEST_TG }));
    await screen.findByText('Тестовый алерт не доставлен: Telegram alerts.');
    expect(reasonLine()).toBe(text);
    expect(document.body.textContent).not.toContain(error.trim());
    expect(document.querySelector('.al-notice b')).toBeNull();
  });

  it.each([
    [REFUSED(''), 'The webhook address is not allowed for a test: https to a public address only.'],
    [REFUSED('on port 8443 '), 'The webhook address is not allowed for a test: https to a public address only, allowed port: 8443.'],
    [REFUSED('on ports 443, 8443 '), 'The webhook address is not allowed for a test: https to a public address only, allowed ports: 443, 8443.'],
    [REFUSED('on the allowed ports '), 'The webhook address is not allowed for a test: https to a public address on an allowed port only.'],
  ])('English: the refusal %j has its own English text', async (error, text) => {
    const { source } = await open({ ...ADMIN, locale: 'en' });
    vi.spyOn(source, 'testChannel').mockResolvedValueOnce({ ok: false, error });
    fireEvent.click(within(await screen.findByRole('list', { name: 'Channels' })).getByRole('button', { name: 'Send a test alert to the channel Telegram alerts' }));
    await screen.findByText('Test alert was not delivered: Telegram alerts.');
    expect(reasonLine()).toBe(text);
  });

  it('no reason from the server: no reason line', async () => {
    const { source } = await open();
    vi.spyOn(source, 'testChannel').mockResolvedValueOnce({ ok: false, error: null });
    fireEvent.click(within(await screen.findByRole('list', { name: 'Каналы' })).getByRole('button', { name: TEST_TG }));
    await screen.findByText('Тестовый алерт не доставлен: Telegram alerts.');
    expect(reasonLine()).toBeNull();
  });

  it('English: the reason has its own English text', async () => {
    const { source } = await open({ ...ADMIN, locale: 'en' });
    vi.spyOn(source, 'testChannel').mockResolvedValueOnce({ ok: false, error: 'mail is not configured on this server' });
    fireEvent.click(within(await screen.findByRole('list', { name: 'Channels' })).getByRole('button', { name: 'Send a test alert to the channel Telegram alerts' }));
    await screen.findByText('Test alert was not delivered: Telegram alerts.');
    expect(reasonLine()).toBe('Mail is not set up on this server.');
  });

  it('the reason line goes with its notice: a later add, edit or save notice does not keep it', async () => {
    const { source } = await open();
    vi.spyOn(source, 'testChannel').mockResolvedValue({ ok: false, error: 'the webhook did not answer' });
    const list = await screen.findByRole('list', { name: 'Каналы' });
    const failed = async (): Promise<void> => {
      fireEvent.click(within(list).getByRole('button', { name: TEST_TG }));
      await screen.findByText('Тестовый алерт не доставлен: Telegram alerts.');
      expect(reasonLine()).toBe('Вебхук не ответил.');
    };
    // opening "add" clears the notice and its reason
    await failed();
    fireEvent.click(screen.getByRole('button', { name: 'Добавить канал' }));
    const add = await dialog('Новый канал');
    expect(reasonLine()).toBeNull();
    fireEvent.click(within(add).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    // the notice of a save replaces both
    await failed();
    fireEvent.click(within(list).getByRole('button', { name: 'Изменить канал Push' }));
    const d = await dialog('Канал «Push»');
    expect(reasonLine()).toBeNull();
    type(within(d).getByRole('textbox', { name: 'Название' }), 'Телефоны');
    fireEvent.click(within(d).getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Канал «Телефоны» сохранён.');
    expect(reasonLine()).toBeNull();
    expect(screen.queryByText('Вебхук не ответил.')).toBeNull();
  });
});

describe('G3 test of every channel (header button)', () => {
  const ALL = 'Отправить тестовый алерт во все включённые каналы';

  it('tests every enabled channel at once and lists the result per channel; the shared bot is said in our words', async () => {
    const { source } = await open();
    const all = vi.spyOn(source, 'testAllChannels');
    fireEvent.click(await screen.findByRole('button', { name: ALL }));
    // the fake: four enabled channels, the shared-bot one is not sent, the disabled webhook is not tested
    await screen.findByText('Тестовый алерт: отправлен в 3 из 4.');
    expect(all).toHaveBeenCalledTimes(1);
    const results = screen.getByRole('list', { name: 'Тестовый алерт по каналам' });
    expect(within(results).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      '«Telegram alerts»: отправлен',
      '«Telegram critical»: не отправлен, общий бот Дозора',
      '«Push»: отправлен',
      '«Email»: отправлен',
    ]);
    expect(screen.queryByText(/Ответ сервера/)).toBeNull();
  });

  it('a failed channel says the reason in our words; channels over the cap are counted; an unknown id is shown as it came', async () => {
    const { source } = await open();
    const [first] = await source.listChannels(new AbortController().signal);
    if (first === undefined) throw new Error('fake channels');
    const gone = '00000000-0000-4000-8000-000000000999';
    vi.spyOn(source, 'testAllChannels').mockResolvedValueOnce({
      results: [
        { channelId: first.id, ok: false, error: 'Telegram asked to wait before the next message: try again later' },
        { channelId: gone, ok: true, error: null },
        // a sentence this version does not know: a generic text, never the English or its markup
        { channelId: '00000000-0000-4000-8000-000000000998', ok: false, error: '<b>something new</b>' },
        // a test that threw on the server (TEST_ALL_FAILED of the API)
        { channelId: '00000000-0000-4000-8000-000000000997', ok: false, error: 'the test could not be run' },
      ],
      notTested: 3,
    });
    fireEvent.click(await screen.findByRole('button', { name: ALL }));
    await screen.findByText('Тестовый алерт: отправлен в 1 из 4.');
    expect(screen.getByText('«Telegram alerts»: не доставлен')).toBeTruthy();
    const reasons = [...document.querySelectorAll('.al-test-all .al-reason')].map((e) => e.textContent);
    expect(reasons).toEqual([
      'Telegram просит подождать перед следующим сообщением: попробуйте позже.',
      'Сервер сообщил причину, которую эта версия приложения не знает. Обновите страницу.',
      'Тест не удалось запустить.',
    ]);
    expect(document.body.textContent).not.toContain('something new');
    expect(document.querySelector('.al-test-all b')).toBeNull();
    expect(screen.getByText(`«${gone}»: отправлен`)).toBeTruthy();
    expect(screen.getByText('Ещё 3 канала не проверены: за один раз проверяется ограниченное число каналов.')).toBeTruthy();
  });

  it.each([
    [new ApiError({ code: 'rate_limited', status: 429, message: 'busy' }), 'Сервер не стал отправлять тестовый алерт. Возможно, другой тест ещё идёт: попробуйте через минуту.'],
    [new ApiError({ code: 'forbidden', status: 403, message: 'no' }), 'Нет права отправлять тестовый алерт.'],
    [new Error('network'), 'Неизвестно, дошёл ли тестовый алерт: сервер не ответил.'],
  ])('a failure is said without results (%s)', async (error, text) => {
    const { source } = await open();
    vi.spyOn(source, 'testAllChannels').mockRejectedValueOnce(error);
    fireEvent.click(await screen.findByRole('button', { name: ALL }));
    expect((await screen.findByRole('alert')).textContent).toBe(text);
    expect(screen.queryByRole('list', { name: 'Тестовый алерт по каналам' })).toBeNull();
  });

  it('a later single test or an edit clears the report of the test of every channel', async () => {
    await open();
    fireEvent.click(await screen.findByRole('button', { name: ALL }));
    await screen.findByText('Тестовый алерт: отправлен в 3 из 4.');
    fireEvent.click(within(screen.getByRole('list', { name: 'Каналы' })).getByRole('button', { name: 'Отправить тестовый алерт в канал Push' }));
    await screen.findByText('Тестовый алерт отправлен: Push.');
    expect(screen.queryByText('Тестовый алерт: отправлен в 3 из 4.')).toBeNull();
  });

  it('no enabled channel: no header test button (nothing to test); no channel at all: neither', async () => {
    const off = (s: AlertingSource): AlertingSource => ({ ...s, listChannels: (sig) => s.listChannels(sig).then((l) => l.map((c) => ({ ...c, enabled: false }))) });
    await open(ADMIN, off);
    await screen.findByRole('button', { name: 'Добавить канал' });
    expect(screen.queryByRole('button', { name: ALL })).toBeNull();
    cleanup();
    await open(ADMIN, (s) => ({ ...s, listChannels: () => Promise.resolve([]) }));
    await screen.findByText('Некуда отправлять алерты');
    expect(screen.queryByRole('button', { name: ALL })).toBeNull();
  });
});

describe('G3 delete a channel', () => {
  it('a source without deleteChannel (an older server): no delete button at all', async () => {
    await open(ADMIN, (s) => s, { withDelete: false });
    await screen.findByRole('button', { name: 'Изменить канал Email' });
    expect(screen.queryByRole('button', { name: /Удалить канал/ })).toBeNull();
  });

  it('the fake (and the HTTP source) delete by default: the button is there for an admin', async () => {
    await open();
    expect(await screen.findByRole('button', { name: 'Удалить канал Email' })).toBeTruthy();
  });

  it('a channel an escalation policy names: the 409 says so in our words, the policy names as data; the channel stays', async () => {
    const { source } = await open();
    const sentence = 'escalation policies send to this channel: "<i>Night</i>"; remove it from their steps first';
    vi.spyOn(source as Required<AlertingSource>, 'deleteChannel').mockRejectedValueOnce(new ApiError({ code: 'conflict', status: 409, message: sentence, field: 'escalation_policies' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить канал Push' }));
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Удалить' }));
    await within(confirm).findByText(/Канал «Push» нельзя удалить: в него отправляют политики эскалации/);
    expect(confirm.querySelector('.al-reason')?.textContent).toBe('Политики: "<i>Night</i>".');
    // the server's English is not shown, and the names are text, not markup
    expect(confirm.textContent).not.toContain('escalation policies');
    expect(confirm.textContent).not.toContain('Ответ сервера');
    expect(confirm.querySelector('i')).toBeNull();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Отмена' }));
    expect(within(await screen.findByRole('list', { name: 'Каналы' })).getByRole('button', { name: 'Изменить канал Push' })).toBeTruthy();
  });

  const refusal = (message: string, field?: string): ApiError => new ApiError({ code: 'conflict', status: 409, message, ...(field === undefined ? {} : { field }) });
  it.each([
    [refusal('escalation policies send to this channel: "A", "B", "C", "D", "E" and 2 more; remove it from their steps first', 'escalation_policies'), /в него отправляют политики эскалации/, 'Политики: "A", "B", "C", "D", "E" и ещё 2.'],
    [refusal('the routing sends these events to this channel: critical, escalation; change the routing first', 'routes'), /Канал «Push» нельзя удалить: маршрутизация отправляет в него события/, 'События: Critical, Эскалация.'],
    // a sentence this version cannot read: the kind by the field, nothing of the server's English
    [refusal('policies of a newer server still use it', 'escalation_policies'), /в него отправляют политики эскалации/, null],
    [refusal('the routing sends these events to this channel: critical, sms; change the routing first', 'routes'), /маршрутизация отправляет в него события/, null],
    // neither the sentence nor the field: a plain refusal, not "policies"
    [refusal('something else is in the way'), /^Не удалось удалить канал «Push»\.$/, null],
  ])('a refused deletion %# is said in our words', async (error, text, detail) => {
    const { source } = await open();
    vi.spyOn(source as Required<AlertingSource>, 'deleteChannel').mockRejectedValueOnce(error);
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить канал Push' }));
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Удалить' }));
    const alert = await within(confirm).findByRole('alert');
    expect(alert.firstChild?.textContent).toMatch(text);
    expect(alert.querySelector('.al-reason')?.textContent ?? null).toBe(detail);
    expect(alert.textContent).not.toContain(error.message);
  });

  it('English: the refusal of a deletion has its own English text', async () => {
    const { source } = await open({ ...ADMIN, locale: 'en' });
    vi.spyOn(source as Required<AlertingSource>, 'deleteChannel').mockRejectedValueOnce(
      refusal('escalation policies send to this channel: "Night" and 1 more; remove it from their steps first', 'escalation_policies'),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Delete the channel Push' }));
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }));
    const alert = await within(confirm).findByRole('alert');
    expect(alert.textContent).toBe('The channel “Push” cannot be deleted: escalation policies send to it. Remove it from their steps and try again.Policies: "Night" and 1 more.');
  });

  it('with a source that can delete: confirm first; cancel keeps; delete removes the channel and its column', async () => {
    const { source } = await open(ADMIN, (s) => s, { withDelete: true });
    const del = vi.spyOn(source as Required<AlertingSource>, 'deleteChannel');
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить канал Email' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Удалить канал «Email»?' });
    expect(document.activeElement?.textContent).toBe('Отмена');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(del).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Удалить канал Email' }));
    const again = await screen.findByRole('alertdialog', { name: 'Удалить канал «Email»?' });
    fireEvent.click(within(again).getByRole('button', { name: 'Удалить' }));
    await screen.findByText('Канал «Email» удалён.');
    expect(within(screen.getByRole('list', { name: 'Каналы' })).queryByText('Email')).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Эскалация в канал Email' })).toBeNull();
  });

  it('a refused deletion says so and keeps the dialog; an unknown one reads the list again', async () => {
    const { source } = await open(ADMIN, (s) => s, { withDelete: true });
    const remove = source.deleteChannel;
    if (remove === undefined) throw new Error('fake with delete');
    const spy = vi.spyOn(source as Required<AlertingSource>, 'deleteChannel')
      .mockRejectedValueOnce(new ApiError({ code: 'validation_failed', status: 400, message: 'no' }))
      .mockRejectedValueOnce(new Error('network'));
    const list = vi.spyOn(source, 'listChannels');
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить канал Push' }));
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Удалить' }));
    await within(confirm).findByText('Не удалось удалить канал «Push».');
    const before = list.mock.calls.length;
    fireEvent.click(within(confirm).getByRole('button', { name: 'Удалить' }));
    await within(confirm).findByText('Неизвестно, удалён ли канал «Push». Список обновлён.');
    await waitFor(() => { expect(list.mock.calls.length).toBeGreaterThan(before); });
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('G3 states', () => {
  it.each([
    ['forbidden', 403],
    ['env_scope_denied', 403],
    ['insufficient_scope', 403],
  ] as const)('a %s refusal of the reads is "no access", without a retry', async (code, status) => {
    const refuse = (): Promise<never> => Promise.reject(new ApiError({ code, status, message: 'no' }));
    await open(ADMIN, (s) => ({ ...s, listChannels: refuse, getDigest: refuse }));
    await waitFor(() => { expect(screen.getAllByText('Нет доступа')).toHaveLength(2); });
    expect(screen.getAllByText('У вас нет права смотреть эти настройки.')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Добавить канал' })).toBeNull();
  });

  it('a refused routes read is "no access" in its card only', async () => {
    await open(ADMIN, (s) => ({ ...s, getRoutes: () => Promise.reject(new ApiError({ code: 'forbidden', status: 403, message: 'no' })) }));
    await screen.findByText('Нет доступа');
    expect(screen.getByRole('list', { name: 'Каналы' })).toBeTruthy();
  });

  it('any other read failure offers a retry that recovers', async () => {
    let fail = true;
    await open(ADMIN, (s) => ({ ...s, listChannels: (sig) => (fail ? Promise.reject(new ApiError({ code: 'internal', status: 500, message: 'no' })) : s.listChannels(sig)) }));
    const retry = (await screen.findAllByRole('button', { name: 'Повторить' }, { timeout: 4000 }))[0] as HTMLElement;
    expect(screen.queryByText('Нет доступа')).toBeNull();
    fail = false;
    fireEvent.click(retry);
    await screen.findByRole('list', { name: 'Каналы' });
  });

  it('loading is said while the channels load', async () => {
    await open(ADMIN, (s) => ({ ...s, listChannels: (sig) => new Promise((r) => setTimeout(r, 50)).then(() => s.listChannels(sig)) }));
    expect((await screen.findAllByText('Загружаем…')).length).toBeGreaterThan(0);
    await screen.findByRole('list', { name: 'Каналы' });
  });

  it('X7 no channels: "nobody learns about an outage" with the one next step for an admin, none for a viewer', async () => {
    const none = (s: AlertingSource): AlertingSource => ({ ...s, listChannels: () => Promise.resolve([]) });
    await open(ADMIN, none);
    const empty = (await screen.findByRole('heading', { level: 2, name: 'Некуда отправлять алерты' })).closest('section');
    if (empty === null) throw new Error('no empty state');
    expect(empty.textContent).toContain('Подключите Telegram, email или приложение — иначе о сбое никто не узнает.');
    // the one step of the mockup; the header does not offer a second "add" next to it
    expect(within(empty).getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Добавить канал' })).toBeNull();
    fireEvent.click(within(empty).getByRole('button', { name: 'Настроить уведомления' }));
    await dialog('Новый канал');
    cleanup();
    await open(VIEWER, none);
    const quiet = (await screen.findByRole('heading', { level: 2, name: 'Некуда отправлять алерты' })).closest('section');
    if (quiet === null) throw new Error('no empty state');
    expect(within(quiet).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Настроить уведомления' })).toBeNull();
  });

  it('X7 no channels in English', async () => {
    await open({ ...ADMIN, locale: 'en' }, (s) => ({ ...s, listChannels: () => Promise.resolve([]) }));
    const empty = (await screen.findByRole('heading', { level: 2, name: 'Nowhere to send alerts' })).closest('section');
    if (empty === null) throw new Error('no empty state');
    expect(empty.textContent).toContain('Connect Telegram, email or the app, otherwise nobody learns about an outage.');
    expect(within(empty).getByRole('button', { name: 'Set up notifications' })).toBeTruthy();
  });

  it('the message templates (N5, not in the settings menu) are linked from the page, for a viewer too', async () => {
    const { app } = await open(VIEWER);
    const link = await screen.findByRole('link', { name: 'Шаблоны сообщений' });
    expect(link.getAttribute('href')).toBe('/settings/templates');
    // the kit's ghost button look (ButtonLink), with its icon hidden from screen readers
    expect(link.classList.contains('dz-btn')).toBe(true);
    expect(link.classList.contains('dz-btn-ghost')).toBe(true);
    expect(link.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    // a router link: the click stays in the app (no page load)
    expect(fireEvent.click(link)).toBe(false);
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/settings/templates'); });
  });

  it('a viewer reads only: no add, edit, test or delete, and the forms are disabled', async () => {
    await open(VIEWER, (s) => s, { withDelete: true });
    await screen.findByRole('list', { name: 'Каналы' });
    expect(screen.getByText(/Вам они доступны для просмотра/)).toBeTruthy();
    for (const name of [/Добавить канал/, /Изменить канал/, /Удалить канал/, /тестовый алерт/i]) expect(screen.queryByRole('button', { name })).toBeNull();
    expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Critical в канал Push' })).disabled).toBe(true);
    expect((await screen.findByRole<HTMLInputElement>('textbox', { name: 'Время (ЧЧ:ММ)' })).disabled).toBe(true);
  });

  it('delivery: the fixed policy and the company totals of the window; a lower bound is said', async () => {
    const { source } = await open();
    await screen.findByText('Макс. попыток');
    expect(screen.getByText('Надёжная доставка')).toBeTruthy();
    // the fake: 1 queued (Telegram alerts), 2 expired (Telegram critical), 1 error (Webhook)
    expect(await screen.findByText('В очереди: 1 · Истекло за 24 ч: 2 · Ошибок: 1')).toBeTruthy();
    expect(screen.getByText('Всего по компании, включая личные контакты участников.')).toBeTruthy();
    expect(screen.queryByText(/Не меньше показанного/)).toBeNull();
    cleanup();
    const truncated = { ...(await source.getDeliveryStats(new AbortController().signal)), truncated: true, windowHours: 12 };
    await open(ADMIN, (s) => ({ ...s, getDeliveryStats: () => Promise.resolve(truncated) }));
    expect(await screen.findByText('В очереди: 1 · Истекло за 12 ч: 2 · Ошибок: 1')).toBeTruthy();
    expect(screen.getByText(/Не меньше показанного/)).toBeTruthy();
  });

  it('counters in each channel row; a channel the counters do not know (added after the read) shows none', async () => {
    const { source } = await open();
    const real = await source.getDeliveryStats(new AbortController().signal);
    const withoutPush = new Map(real.byChannel);
    for (const c of await source.listChannels(new AbortController().signal)) if (c.name === 'Push') withoutPush.delete(c.id);
    cleanup();
    await open(ADMIN, (s) => ({ ...s, getDeliveryStats: () => Promise.resolve({ ...real, byChannel: withoutPush }) }));
    const list = await screen.findByRole('list', { name: 'Каналы' });
    const rowOf = (name: string): HTMLElement => within(list).getByRole('button', { name: `Изменить канал ${name}` }).closest('li') as HTMLElement;
    await waitFor(() => { expect(within(rowOf('Telegram alerts')).getByText('В очереди: 1 · Истекло за 24 ч: 0 · Ошибок: 0')).toBeTruthy(); });
    expect(within(rowOf('Telegram critical')).getByText('В очереди: 0 · Истекло за 24 ч: 2 · Ошибок: 0')).toBeTruthy();
    expect(within(rowOf('Webhook')).getByText('В очереди: 0 · Истекло за 24 ч: 0 · Ошибок: 1')).toBeTruthy();
    expect(within(rowOf('Push')).queryByText(/В очереди/)).toBeNull();
    // screen readers hear what the numbers are
    expect(within(rowOf('Webhook')).getByText('Доставка за 24 ч:', { exact: false })).toBeTruthy();
  });

  it('counters that cannot be read: the channels still work, the card says so, no number is made up', async () => {
    await open(ADMIN, (s) => ({ ...s, getDeliveryStats: () => Promise.reject(new ApiError({ code: 'forbidden', status: 403, message: 'no' })) }));
    await screen.findByRole('list', { name: 'Каналы' });
    expect(await screen.findByText('Счётчики доставки сейчас недоступны.')).toBeTruthy();
    expect(screen.queryByText(/В очереди/)).toBeNull();
  });

  it('a viewer sees the counters too (reading is `view`), but no test button', async () => {
    await open(VIEWER);
    expect(await screen.findByText('В очереди: 1 · Истекло за 24 ч: 2 · Ошибок: 1')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Отправить тестовый алерт во все включённые каналы' })).toBeNull();
  });

  it('English', async () => {
    await renderScreen('notifications', createFakeAlertingSource(), { role: 'admin', locale: 'en' });
    fireEvent.click(await screen.findByRole('button', { name: 'Add a channel' }));
    const d = await dialog('New channel');
    fireEvent.click(within(d).getByRole('button', { name: 'Add' }));
    expect(within(d).getAllByText('Enter a value').length).toBeGreaterThan(0);
    expect(within(d).getByRole('textbox', { name: 'Chat ID' })).toBeTruthy();
    fireEvent.click(within(d).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Reliable delivery')).toBeTruthy();
  });
});
