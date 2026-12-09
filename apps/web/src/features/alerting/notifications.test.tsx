// G3 notifications (T-341): adding, editing, testing and deleting channels, the forbidden and empty states, and what the screen
// does NOT show (delivery counters, deletion) while the API has no endpoint for them.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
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
    expect(within(d).getByText('Тестовая отправка работает только по https на порт 443.')).toBeTruthy();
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
    type(within(d).getByRole('combobox', { name: 'Секрет для подписи HMAC' }), 'other-key');
    expect(within(d).getByText('Чтобы изменить подпись, введите URL ещё раз')).toBeTruthy();
    type(url, 'https://hooks.example.test/new');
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

  it('a failed delivery shows the server sentence as data; a success is said plainly', async () => {
    const { source } = await open();
    const test = vi.spyOn(source, 'testChannel').mockResolvedValueOnce({ ok: false, error: '<b>the webhook did not answer</b>' });
    const list = await screen.findByRole('list', { name: 'Каналы' });
    fireEvent.click(within(list).getByRole('button', { name: 'Отправить тестовый алерт в канал Telegram alerts' }));
    await screen.findByText('Тестовый алерт не доставлен: Telegram alerts.');
    expect(screen.getByText('Ответ сервера: <b>the webhook did not answer</b>')).toBeTruthy();
    expect(document.querySelector('.al-notice b')).toBeNull();
    test.mockResolvedValueOnce({ ok: true, error: null });
    fireEvent.click(within(list).getByRole('button', { name: 'Отправить тестовый алерт в канал Telegram alerts' }));
    await screen.findByText('Тестовый алерт отправлен: Telegram alerts.');
    expect(screen.queryByText(/Ответ сервера/)).toBeNull();
  });
});

describe('G3 delete a channel', () => {
  it('no DELETE in the API: no delete button at all', async () => {
    await open();
    await screen.findByRole('button', { name: 'Изменить канал Email' });
    expect(screen.queryByRole('button', { name: /Удалить канал/ })).toBeNull();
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
      .mockRejectedValueOnce(new ApiError({ code: 'conflict', status: 409, message: 'no' }))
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

  it('no channels: "nobody learns about an outage" with the one next step for an admin, none for a viewer', async () => {
    const none = (s: AlertingSource): AlertingSource => ({ ...s, listChannels: () => Promise.resolve([]) });
    await open(ADMIN, none);
    await screen.findByText('Некуда отправлять алерты');
    expect(screen.getAllByText('Подключите канал, иначе о сбое никто не узнает.').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Добавить канал' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Добавить канал' }));
    await dialog('Новый канал');
    cleanup();
    await open(VIEWER, none);
    await screen.findByText('Некуда отправлять алерты');
    expect(screen.queryByRole('button', { name: 'Добавить канал' })).toBeNull();
  });

  it('a viewer reads only: no add, edit, test or delete, and the forms are disabled', async () => {
    await open(VIEWER, (s) => s, { withDelete: true });
    await screen.findByRole('list', { name: 'Каналы' });
    expect(screen.getByText(/Вам они доступны для просмотра/)).toBeTruthy();
    for (const name of [/Добавить канал/, /Изменить канал/, /Удалить канал/, /тестовый алерт/i]) expect(screen.queryByRole('button', { name })).toBeNull();
    expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Critical в канал Push' })).disabled).toBe(true);
    expect((await screen.findByRole<HTMLInputElement>('textbox', { name: 'Время (ЧЧ:ММ)' })).disabled).toBe(true);
  });

  it('delivery: the fixed policy, and no counters (no endpoint serves them)', async () => {
    await open();
    await screen.findByText('Макс. попыток');
    expect(screen.getByText('Надёжная доставка')).toBeTruthy();
    for (const text of [/В очереди/, /Истекло за/, /Ошибок/]) expect(screen.queryByText(text)).toBeNull();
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
