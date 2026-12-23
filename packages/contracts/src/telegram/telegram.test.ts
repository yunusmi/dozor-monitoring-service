// The X8 banner route is company-wide like the channels list (T-301, T-303 review): a member limited to some environments is refused.
import { actionReach } from '@dozor/core/config';
import { describe, expect, it } from 'vitest';
import { channelsDeliveryStats, channelsList } from '../channels/index.ts';
import { telegramProblems } from './index.ts';

describe('telegram.problems', () => {
  it('has the action of the channels list, and that action reaches the whole company (no limited member)', () => {
    expect(telegramProblems.action).toBe(channelsList.action);
    expect(telegramProblems.action).toBe(channelsDeliveryStats.action);
    expect(actionReach(telegramProblems.action ?? '')).toBe('company');
  });
});

describe('telegram.chatProof (T-372)', () => {
  it('issues as an admin of the channels and lists to whoever may view the channels list, company-wide', async () => {
    const { telegramChatProofIssue, telegramChatProofList } = await import('./index.ts');
    const { channelsCreate } = await import('../channels/index.ts');
    expect(telegramChatProofIssue.action).toBe(channelsCreate.action);
    expect(telegramChatProofIssue.minRole).toBe('admin');
    expect(telegramChatProofList.action).toBe(channelsList.action);
    expect(actionReach(telegramChatProofIssue.action ?? '')).toBe('company');
    expect(actionReach(telegramChatProofList.action ?? '')).toBe('company');
  });

  it('never stores the answer of an issue for a replay (the code is a bearer credential)', async () => {
    const { telegramChatProofIssue } = await import('./index.ts');
    expect(telegramChatProofIssue.storeResponse).toBe(false);
  });

  it('takes only a channel id: a chat id or anything else in the body is refused', async () => {
    const { ChatProofRequest } = await import('./index.ts');
    const id = '0190a000-0000-7000-8000-000000000001';
    expect(ChatProofRequest.parse({ channel_id: id })).toEqual({ channel_id: id });
    expect(ChatProofRequest.safeParse({ channel_id: id, chat_id: '-100123' }).success).toBe(false);
    expect(ChatProofRequest.safeParse({}).success).toBe(false);
  });
});

describe('telegram.webhook update (T-372)', () => {
  it('reads a channel post like a message and never refuses an update for a malformed one', async () => {
    const { TelegramUpdate } = await import('./index.ts');
    const post = { message_id: 3, chat: { id: -1001234567890, type: 'channel' }, text: '/start code' };
    expect(TelegramUpdate.parse({ update_id: 1, channel_post: post }).channel_post).toEqual(post);
    const broken = TelegramUpdate.parse({ update_id: 1, channel_post: { message_id: 3, chat: { id: 'x' } } });
    expect(broken.channel_post).toBeUndefined();
    expect(TelegramUpdate.parse({ update_id: 1, channel_post: { ...post, text: 'x'.repeat(4097) } }).channel_post).toBeUndefined();
  });

  it('marks a forwarded post whatever the form of the forward field, and keeps the chat title without refusing an odd one', async () => {
    const { TelegramUpdate } = await import('./index.ts');
    const post = { message_id: 3, chat: { id: -100123, type: 'supergroup', title: 'Ops' }, text: '/start code' };
    const plain = TelegramUpdate.parse({ update_id: 1, message: post }).message;
    expect(plain?.chat.title).toBe('Ops');
    expect(plain?.is_automatic_forward).toBeUndefined();
    for (const key of ['forward_origin', 'forward_from', 'forward_from_chat', 'forward_sender_name', 'forward_date'] as const) {
      for (const value of [{ type: 'user', date: 1 }, 'x', 17, false, null, []]) {
        const read = TelegramUpdate.parse({ update_id: 1, message: { ...post, [key]: value } }).message;
        expect(read?.[key], `${key} ${JSON.stringify(value)}`).toBe(true);
        expect(read?.text).toBe('/start code');
      }
      expect(TelegramUpdate.parse({ update_id: 1, message: post }).message?.[key]).toBeUndefined();
    }
    expect(TelegramUpdate.parse({ update_id: 1, message: { ...post, is_automatic_forward: true } }).message?.is_automatic_forward).toBe(true);
    expect(TelegramUpdate.parse({ update_id: 1, message: { ...post, is_automatic_forward: 'yes' } }).message?.is_automatic_forward).toBe(true);
    expect(TelegramUpdate.parse({ update_id: 1, message: { ...post, is_automatic_forward: false } }).message?.is_automatic_forward).toBe(false);
    const odd = TelegramUpdate.parse({ update_id: 1, channel_post: { ...post, chat: { ...post.chat, title: 'x'.repeat(5000) } } }).channel_post;
    expect(odd?.text).toBe('/start code');
    expect(odd?.chat.title).toBeUndefined();
  });

  it('lists the title and the type of a confirmed chat as plain bounded text', async () => {
    const { ChatProofState } = await import('./index.ts');
    const item = { channel_id: '0190a000-0000-7000-8000-0000000000bb', confirmed: true, confirmed_at: '2026-12-23T12:00:00.000Z', chat_title: 'Ops', chat_type: 'supergroup', code_expires_at: null };
    expect(ChatProofState.safeParse(item).success).toBe(true);
    expect(ChatProofState.safeParse({ ...item, chat_title: null, chat_type: null }).success).toBe(true);
    expect(ChatProofState.safeParse({ ...item, chat_type: 'private' }).success).toBe(false);
    expect(ChatProofState.safeParse({ ...item, chat_title: 'x'.repeat(129) }).success).toBe(false);
  });
});

describe('telegram.webhook answer (T-302)', () => {
  it('keeps the fields of each method: the answer of a press, the reply to /start, the empty answer', async () => {
    const { WebhookAnswer } = await import('./index.ts');
    const press = { method: 'answerCallbackQuery', callback_query_id: 'q', text: 'ok', show_alert: false };
    const reply = { method: 'sendMessage', chat_id: 7001, text: 'Telegram подключён' };
    expect(WebhookAnswer.parse(press)).toEqual(press);
    expect(WebhookAnswer.parse(reply)).toEqual(reply);
    expect(WebhookAnswer.parse({})).toEqual({});
    // a reply out of bounds is no reply: it falls through to the empty answer (the texts of the API are fixed and short)
    expect(WebhookAnswer.parse({ ...reply, text: 'x'.repeat(201) })).toEqual({});
  });
});
