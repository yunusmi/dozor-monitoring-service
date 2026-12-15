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
