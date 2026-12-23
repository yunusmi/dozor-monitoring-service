// T-433: G3 confirmation of a channel on the shared Telegram bot by a one-time code (API T-372, owner answer to Q-114): the flow from
// the form, the code with its expiry and the limit of wrong codes, the poll until the chat is confirmed, the form read again after it,
// the marker of unconfirmed channels in the list and the banner when such a channel gets Critical.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors, type TestAppOptions } from '../../app/test/helpers';
import { CHAT_PROOF_FALLBACK_MS, CHAT_PROOF_POLL_MS } from './chatProof';
import { createFakeAlertingSource, FAKE_BOT, type FakeAlertingSource } from './fake';
import { renderScreen, type Member } from './harness.test-utils';
import type { AlertingSource, ChatProofStateView } from './source';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
});

const ADMIN: Member = { role: 'admin' };
const SHARED = '00000000-0000-4000-8000-000000000002'; // "Telegram critical" of the fake: the shared bot, routed for Critical
const signal = () => new AbortController().signal;
const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };
const poll = () => vi.advanceTimersByTimeAsync(CHAT_PROOF_POLL_MS + 100);
/** The Telegram link opens a new tab, and its name says so (T-440). */
const OPEN_LINK = 'Добавить бота в группу (откроется в новой вкладке)';

async function open(member: Member = ADMIN, prepare: (s: FakeAlertingSource) => Promise<void> | void = () => undefined, wrap: (s: FakeAlertingSource) => AlertingSource = (s) => s, options: TestAppOptions = {}) {
  const source = createFakeAlertingSource();
  await prepare(source);
  await renderScreen('notifications', wrap(source), member, options);
  return source;
}

async function rowOf(name: string): Promise<HTMLElement> {
  const list = await screen.findByRole('list', { name: 'Каналы' });
  const row = within(list).getByText(name).closest('li');
  if (row === null) throw new Error(`no row ${name}`);
  return row;
}

/** Confirm the chat of a channel in the fake, as Telegram would (a code issued and posted). */
async function confirmed(source: FakeAlertingSource, id: string, chatId: string, title: string, chatType: 'group' | 'supergroup' | 'channel' = 'group') {
  await source.issueChatProof(id, signal());
  expect(source.postCode(id, { chatId, title, type: chatType })).toBe('confirmed');
}

async function openConfirm(name = 'Telegram critical') {
  fireEvent.click(within(await rowOf(name)).getByRole('button', { name: `Подтвердить чат канала ${name}` }));
  const d = await screen.findByRole('dialog', { name: `Канал «${name}»` });
  await within(d).findByRole('link', { name: OPEN_LINK });
  return d;
}

describe('G3 the flow from the form', () => {
  it('a new channel on the shared bot: created, then the code at once (link, command, expiry, the limit); the poll shows the confirmed chat', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const source = await open();
    const create = vi.spyOn(source, 'createChannel');
    const issue = vi.spyOn(source, 'issueChatProof');
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить канал' }));
    const add = await screen.findByRole('dialog', { name: 'Новый канал' });
    expect(within(add).getByText(/после сохранения чат нужно подтвердить одноразовым кодом/)).toBeTruthy();
    type(within(add).getByRole('textbox', { name: 'Название' }), 'Ночной чат');
    type(within(add).getByRole('textbox', { name: 'ID чата' }), '-1001');
    fireEvent.click(within(add).getByRole('button', { name: 'Добавить' }));

    const d = await screen.findByRole('dialog', { name: 'Канал «Ночной чат»' });
    expect(within(d).getByText('Канал «Ночной чат» добавлен. Подтвердите чат: до этого общий бот в него не пишет.')).toBeTruthy();
    const link = await within(d).findByRole('link', { name: OPEN_LINK });
    expect(create).toHaveBeenCalledTimes(1);
    expect(issue).toHaveBeenCalledTimes(1);
    const id = (await source.listChannels(signal())).find((c) => c.name === 'Ночной чат')?.id;
    if (id === undefined) throw new Error('created');
    expect(issue.mock.calls[0]?.[0]).toBe(id);
    const code = source.pendingCode(id);
    if (code === null) throw new Error('a code waits');
    expect(link.getAttribute('href')).toBe(`https://t.me/${FAKE_BOT}?startgroup=${code}`);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(within(d).getByRole('region', { name: 'Команда подтверждения чата' }).textContent).toBe(`/start@${FAKE_BOT} ${code}`);
    expect(within(d).getByText(/^Код действует до \d{2}:\d{2}, один раз\. После 5 неверных кодов для этого канала код перестанет действовать\.$/)).toBeTruthy();
    // the new-tab hint is for screen readers only: the visible label stays as it was
    expect(link.querySelector('.al-sr')?.textContent).toBe('(откроется в новой вкладке)');
    expect(within(d).getByText('Ждём, когда код появится в чате…')).toBeTruthy();
    // the list says it is new and the panel says the chat is not confirmed yet
    expect(await within(d).findByText(/^Чат не подтверждён: общий бот Дозора не пишет в него/)).toBeTruthy();

    expect(source.postCode(id, { chatId: '-100777', title: 'Ops <b>room</b>', type: 'supergroup' })).toBe('confirmed');
    await poll();
    await within(d).findByText('Чат подтверждён: «Ops <b>room</b>» (супергруппа). Теперь общий бот пишет в него.');
    // the title is data: never markup
    expect(d.querySelector('.al-proof b')).toBeNull();
    // the code is gone from the screen once used
    expect(within(d).queryByRole('link', { name: OPEN_LINK })).toBeNull();
    expect(document.body.innerHTML).not.toContain(code);
    // the form was read again: the chat id is the confirmed chat's, not the typed one
    await within(d).findByText('Настройки канала перечитаны: ID чата теперь -100777.');
    expect(within(d).getByRole<HTMLInputElement>('textbox', { name: 'ID чата' }).value).toBe('-100777');
  });

  it('a save after the confirmation keeps it: the PATCH carries the confirmed chat id, not the typed one (T-372 security review)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const source = await open();
    const update = vi.spyOn(source, 'updateChannel');
    const d = await openConfirm();
    expect(within(d).getByRole<HTMLInputElement>('textbox', { name: 'ID чата' }).value).toBe('-100200300');
    expect(within(d).getByRole<HTMLInputElement>('textbox', { name: 'ID топика' }).value).toBe('7');
    // the live region of the re-read is there, empty, before anything happens (a region mounted with its text may not be announced)
    const regionsBefore = within(d).getAllByRole('status');
    const reloadRegion = regionsBefore.find((r) => r.tagName === 'P' && r.textContent === '');
    // visually hidden while empty, so it takes no room in the form
    expect(reloadRegion?.className).toBe('al-sr');
    expect(source.postCode(SHARED, { chatId: '-100888', title: 'Night', type: 'group' })).toBe('confirmed');
    await poll();
    const said = await within(d).findByText('Настройки канала перечитаны: ID чата теперь -100888.');
    expect(said).toBe(reloadRegion);
    expect(said.className).toBe('al-quiet');
    // the chat moved: the server dropped the topic of the old chat, and the form shows that too
    expect(within(d).getByRole<HTMLInputElement>('textbox', { name: 'ID топика' }).value).toBe('');
    type(within(d).getByRole('textbox', { name: 'ID топика' }), '5');
    fireEvent.click(within(d).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(update).toHaveBeenCalledTimes(1); });
    expect(update.mock.calls[0]?.[1]).toEqual({ type: 'telegram', config: { chat_id: '-100888', topic_id: 5 } });
    await screen.findByText('Канал «Telegram critical» сохранён.');
    const after = (await source.listChatProofs(signal())).find((s) => s.channelId === SHARED);
    expect(after?.confirmed).toBe(true);
  });

  it('the form cannot be saved until the channel was read again; a failed read says why and is retried', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const source = await open();
    const list = vi.spyOn(source, 'listChannels');
    const update = vi.spyOn(source, 'updateChannel');
    const d = await openConfirm();
    type(within(d).getByRole('textbox', { name: 'Название' }), 'Ночь');
    list.mockRejectedValueOnce(new Error('network'));
    expect(source.postCode(SHARED, { chatId: '-100999', title: 'Night', type: 'group' })).toBe('confirmed');
    await poll();
    await within(d).findByText('Не удалось перечитать канал после подтверждения');
    expect(within(d).getByText(/в форме остался прежний ID чата/)).toBeTruthy();
    const save = within(d).getByRole('button', { name: 'Сохранить' });
    expect(save.hasAttribute('disabled')).toBe(true);
    expect(within(d).getByText('Сохранение станет доступно, когда канал будет перечитан')).toBeTruthy();
    fireEvent.click(save);
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(within(d).getByRole('button', { name: 'Повторить' }));
    await within(d).findByText('Настройки канала перечитаны: ID чата теперь -100999.');
    // what was typed in the name stays
    expect(within(d).getByRole<HTMLInputElement>('textbox', { name: 'Название' }).value).toBe('Ночь');
    fireEvent.click(within(d).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(update).toHaveBeenCalledTimes(1); });
    expect(update.mock.calls[0]?.[1]).toEqual({ type: 'telegram', name: 'Ночь' });
  });

  it('a chat confirmed before stays confirmed while a new code waits: not taken for a confirmation of the new code', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const source = await open(ADMIN, (s) => confirmed(s, SHARED, '-100500', 'Old room', 'supergroup'));
    fireEvent.click(within(await rowOf('Telegram critical')).getByRole('button', { name: 'Изменить канал Telegram critical' }));
    const d = await screen.findByRole('dialog', { name: 'Канал «Telegram critical»' });
    await within(d).findByText('Подтверждён чат «Old room» (супергруппа). Если это не ваш чат, получите новый код и отправьте его в свой.');
    fireEvent.click(within(d).getByRole('button', { name: 'Подтвердить другой чат' }));
    await within(d).findByRole('link', { name: OPEN_LINK });
    await poll();
    await poll();
    expect(within(d).getByRole('link', { name: OPEN_LINK })).toBeTruthy();
    expect(within(d).queryByText(/Теперь общий бот пишет в него/)).toBeNull();
    expect(source.postCode(SHARED, { chatId: '-100600', title: 'New room', type: 'group' })).toBe('confirmed');
    await poll();
    await within(d).findByText('Чат подтверждён: «New room» (группа). Теперь общий бот пишет в него.');
    await within(d).findByText('Настройки канала перечитаны: ID чата теперь -100600.');
  });

  it('typing another chat id of a channel on the shared bot warns that it needs a new code', async () => {
    await open();
    fireEvent.click(within(await rowOf('Telegram critical')).getByRole('button', { name: 'Изменить канал Telegram critical' }));
    const d = await screen.findByRole('dialog', { name: 'Канал «Telegram critical»' });
    expect(within(d).queryByText(/Другой ID чата снимет подтверждение/)).toBeNull();
    type(within(d).getByRole('textbox', { name: 'ID чата' }), '-100123');
    expect(within(d).getByText(/Другой ID чата снимет подтверждение/)).toBeTruthy();
    // a channel with its own bot has no confirmation at all
    fireEvent.click(within(d).getByRole('button', { name: 'Отмена' }));
    fireEvent.click(within(await rowOf('Telegram alerts')).getByRole('button', { name: 'Изменить канал Telegram alerts' }));
    const own = await screen.findByRole('dialog', { name: 'Канал «Telegram alerts»' });
    expect(within(own).queryByText('Подтверждение чата')).toBeNull();
    type(within(own).getByRole('textbox', { name: 'ID чата' }), '-100123');
    expect(within(own).queryByText(/Другой ID чата снимет подтверждение/)).toBeNull();
  });
});

describe('G3 a code that stops working', () => {
  it('voided by wrong codes: said, the code erased, a new one can be got', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const source = await open();
    const d = await openConfirm();
    const first = source.pendingCode(SHARED);
    for (let i = 0; i < 5; i += 1) expect(source.postCode(SHARED, { chatId: '-1', code: 'X'.repeat(60) })).toBe('refused');
    expect(source.pendingCode(SHARED)).toBeNull();
    await poll();
    await within(d).findByText(/^Код больше не действует: истёк срок, выдан более новый код или было слишком много неверных кодов/);
    expect(within(d).queryByRole('link', { name: OPEN_LINK })).toBeNull();
    expect(document.body.innerHTML).not.toContain(String(first));
    fireEvent.click(within(d).getByRole('button', { name: 'Получить новый код' }));
    const link = await within(d).findByRole('link', { name: OPEN_LINK });
    expect(link.getAttribute('href')).toContain(String(source.pendingCode(SHARED)));
  });

  it('replaced by a newer code issued elsewhere: this one is dead', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const source = await open();
    const d = await openConfirm();
    await vi.advanceTimersByTimeAsync(1000);
    await source.issueChatProof(SHARED, signal());
    await poll();
    await within(d).findByText(/^Код больше не действует/);
  });

  it('expired by the client clock: erased, and the poll stops', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // no readable expiry: the shorter fallback life, while the server's code would live longer
    const source = await open(ADMIN, () => undefined, (s) => ({ ...s, issueChatProof: (id, sig) => s.issueChatProof(id, sig).then((c) => ({ ...c, expiresAt: null })) }));
    const reads = vi.spyOn(source, 'listChatProofs');
    const d = await openConfirm();
    const code = source.pendingCode(SHARED);
    await vi.advanceTimersByTimeAsync(CHAT_PROOF_FALLBACK_MS - 5_000);
    expect(within(d).getByRole('link', { name: OPEN_LINK })).toBeTruthy();
    await vi.advanceTimersByTimeAsync(10_000);
    await within(d).findByText('Срок кода истёк, код стёрт. Получите новый.');
    expect(document.body.innerHTML).not.toContain(String(code));
    const count = reads.mock.calls.length;
    await vi.advanceTimersByTimeAsync(CHAT_PROOF_POLL_MS * 4);
    expect(reads.mock.calls.length).toBe(count);
  });

  it('hidden: the code leaves the screen and the poll stops', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const source = await open();
    const reads = vi.spyOn(source, 'listChatProofs');
    const d = await openConfirm();
    const code = source.pendingCode(SHARED);
    fireEvent.click(within(d).getByRole('button', { name: 'Скрыть код' }));
    expect(within(d).queryByRole('link', { name: OPEN_LINK })).toBeNull();
    expect(document.body.innerHTML).not.toContain(String(code));
    expect(within(d).getByRole('button', { name: 'Получить код подтверждения' })).toBeTruthy();
    const count = reads.mock.calls.length;
    await vi.advanceTimersByTimeAsync(CHAT_PROOF_POLL_MS * 3);
    expect(reads.mock.calls.length).toBe(count);
  });

  it('a read that started before the code and answers after it is not believed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let release: (() => void) | null = null;
    let first = true;
    const source = await open(ADMIN, () => undefined, (s) => ({
      ...s,
      listChatProofs: (sig) => {
        if (!first) return s.listChatProofs(sig);
        first = false;
        // the page's first read: held, and when it answers it says what was true before any code (nothing pending)
        const stale: readonly ChatProofStateView[] = [{ channelId: SHARED, confirmed: false, confirmedAt: null, chatTitle: null, chatType: null, codeExpiresAt: null }];
        return new Promise((resolve) => { release = () => { resolve(stale); }; });
      },
    }));
    fireEvent.click(within(await rowOf('Telegram critical')).getByRole('button', { name: 'Изменить канал Telegram critical' }));
    const d = await screen.findByRole('dialog', { name: 'Канал «Telegram critical»' });
    fireEvent.click(within(d).getByRole('button', { name: 'Получить код подтверждения' }));
    await within(d).findByRole('link', { name: OPEN_LINK });
    expect(release).not.toBeNull();
    (release as (() => void) | null)?.();
    await vi.advanceTimersByTimeAsync(50);
    await poll();
    expect(within(d).getByRole('link', { name: OPEN_LINK })).toBeTruthy();
    expect(within(d).queryByText(/Код больше не действует/)).toBeNull();
    expect(source.pendingCode(SHARED)).not.toBeNull();
  });

  it('StrictMode (double effects): one code is shown, the newest one', async () => {
    const source = await open(ADMIN, () => undefined, (s) => s, { strictMode: true });
    const d = await openConfirm();
    const link = within(d).getByRole('link', { name: OPEN_LINK });
    await waitFor(() => { expect(link.getAttribute('href')).toBe(`https://t.me/${FAKE_BOT}?startgroup=${String(source.pendingCode(SHARED))}`); });
    expect(within(d).getAllByRole('link', { name: OPEN_LINK })).toHaveLength(1);
  });
});

describe('G3 the code cannot be issued', () => {
  it.each([
    [new ApiError({ code: 'unavailable', status: 503, message: 'no shared bot' }), 'Общий бот Дозора не настроен на этом сервере.', false],
    [new ApiError({ code: 'forbidden', status: 403, message: 'no' }), 'Нет права подтверждать чат этого канала.', false],
    [new ApiError({ code: 'validation_failed', status: 400, message: 'own bot', field: 'body.channel_id' }), 'Этому каналу подтверждение не нужно: у него свой бот. Список обновлён.', true],
    [new ApiError({ code: 'not_found', status: 404, message: 'no such channel' }), 'Этого канала уже нет. Список обновлён.', true],
    [new Error('network'), 'Не удалось получить код. Попробуйте ещё раз.', false],
    [new TypeError('alerting: the chat confirmation code is not of the expected form'), 'Не удалось получить код. Попробуйте ещё раз.', false],
  ])('%s', async (error, text, rereads) => {
    const source = await open();
    vi.spyOn(source, 'issueChatProof').mockRejectedValueOnce(error);
    const row = await rowOf('Telegram critical');
    const list = vi.spyOn(source, 'listChannels');
    fireEvent.click(within(row).getByRole('button', { name: 'Подтвердить чат канала Telegram critical' }));
    const d = await screen.findByRole('dialog', { name: 'Канал «Telegram critical»' });
    expect((await within(d).findByRole('alert')).textContent).toBe(text);
    expect(within(d).queryByRole('link', { name: OPEN_LINK })).toBeNull();
    if (rereads) await waitFor(() => { expect(list).toHaveBeenCalled(); });
    else expect(list).not.toHaveBeenCalled();
  });
});

describe('G3 the list marks unconfirmed channels; Critical to such a channel is a problem', () => {
  it('the unconfirmed channel is marked, with the step to confirm it; the own-bot channel is not', async () => {
    await open();
    const row = await rowOf('Telegram critical');
    expect(await within(row).findByText('чат не подтверждён')).toBeTruthy();
    expect(within(row).getByText('Общий бот не пишет в этот чат, пока в нём не отправят код')).toBeTruthy();
    expect(within(row).getByRole('button', { name: 'Подтвердить чат канала Telegram critical' })).toBeTruthy();
    const own = await rowOf('Telegram alerts');
    expect(within(own).queryByText('чат не подтверждён')).toBeNull();
    expect(within(own).queryByRole('button', { name: /Подтвердить чат/ })).toBeNull();
  });

  it('Critical routed to it: a banner naming it; taking Critical off (an edit, unsaved) clears it', async () => {
    await open();
    await screen.findByText('Critical уходит в неподтверждённый чат');
    expect(screen.getByText('Общий бот Дозора не пишет в «Telegram critical», пока там не отправят одноразовый код. Откройте канал и подтвердите чат.')).toBeTruthy();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Critical в канал Telegram critical' }));
    await waitFor(() => { expect(screen.queryByText('Critical уходит в неподтверждённый чат')).toBeNull(); });
    // a Warning route to it is not this banner
    fireEvent.click(screen.getByRole('checkbox', { name: 'Warning в канал Telegram critical' }));
    expect(screen.queryByText(/неподтверждённ/)).toBeNull();
  });

  it('a confirmed chat: its title and type in the row, no marker, no banner', async () => {
    await open(ADMIN, (s) => confirmed(s, SHARED, '-100500', 'Ops room'));
    const row = await rowOf('Telegram critical');
    expect(await within(row).findByText('Чат подтверждён: «Ops room» (группа)')).toBeTruthy();
    expect(within(row).queryByText('чат не подтверждён')).toBeNull();
    expect(screen.queryByText('Critical уходит в неподтверждённый чат')).toBeNull();
    // its test still sends nothing, said in words that fit a confirmed chat
    fireEvent.click(within(row).getByRole('button', { name: 'Отправить тестовый алерт в канал Telegram critical' }));
    await screen.findByText(/Чат подтверждён: алерты общий бот пишет в него\./);
  });

  it('a disabled unconfirmed channel is marked but raises no banner (it gets nothing anyway)', async () => {
    await open(ADMIN, () => undefined, (s) => ({ ...s, listChannels: (sig) => s.listChannels(sig).then((l) => l.map((c) => (c.id === SHARED ? { ...c, enabled: false } : c))) }));
    expect(await within(await rowOf('Telegram critical')).findByText('чат не подтверждён')).toBeTruthy();
    expect(screen.queryByText('Critical уходит в неподтверждённый чат')).toBeNull();
  });

  it('states that cannot be read: no row is marked, the card says so once', async () => {
    await open(ADMIN, () => undefined, (s) => ({ ...s, listChatProofs: () => Promise.reject(new ApiError({ code: 'forbidden', status: 403, message: 'no' })) }));
    await screen.findByText('Не удалось узнать, подтверждены ли чаты общего бота.');
    expect(screen.queryByText('чат не подтверждён')).toBeNull();
    expect(screen.queryByText('Critical уходит в неподтверждённый чат')).toBeNull();
  });

  it('no channel on the shared bot: the states are not read at all', async () => {
    const source = createFakeAlertingSource();
    const reads = vi.spyOn(source, 'listChatProofs');
    await renderScreen('notifications', { ...source, listChannels: (sig) => source.listChannels(sig).then((l) => l.filter((c) => c.id !== SHARED)) }, ADMIN);
    await rowOf('Telegram alerts');
    expect(reads).not.toHaveBeenCalled();
  });

  it('a viewer sees the marker and the banner, without the step to confirm', async () => {
    await open({ role: 'viewer' });
    const row = await rowOf('Telegram critical');
    expect(await within(row).findByText('чат не подтверждён')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: /Подтвердить чат/ })).toBeNull();
    expect(await screen.findByText('Critical уходит в неподтверждённый чат')).toBeTruthy();
  });

  it('English', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const source = await open({ role: 'admin', locale: 'en' });
    const list = await screen.findByRole('list', { name: 'Channels' });
    const row = within(list).getByText('Telegram critical').closest('li') as HTMLElement;
    expect(await within(row).findByText('chat not confirmed')).toBeTruthy();
    expect(await screen.findByText('Critical goes to an unconfirmed chat')).toBeTruthy();
    expect(screen.getByText('The shared Dozor bot does not write to “Telegram critical” until a one-time code is posted there. Open the channel and confirm its chat.')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: 'Confirm the chat of the channel Telegram critical' }));
    const d = await screen.findByRole('dialog', { name: 'Channel “Telegram critical”' });
    await within(d).findByRole('link', { name: 'Add the bot to a group (opens in a new tab)' });
    expect(within(d).getByText(/^The code works until \d{2}:\d{2}, once\. After 5 wrong codes for this channel the code stops working\.$/)).toBeTruthy();
    expect(source.postCode(SHARED, { chatId: '-100700', title: 'Ops', type: 'channel' })).toBe('confirmed');
    await poll();
    await within(d).findByText('Chat confirmed: “Ops” (Telegram channel). The shared bot now writes to it.');
    await within(d).findByText('The channel was read again: the chat ID is now -100700.');
  });
});
