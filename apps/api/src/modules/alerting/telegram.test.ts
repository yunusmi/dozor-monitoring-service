// The test message of a company bot (T-333, telegram.ts): the chat as the worker reads it, one sendMessage to the fixed origin with the
// fixed text, the answer reduced to a class; never the token in an answer.
import { Secret } from '@dozor/crypto/redact';
import { describe, expect, it } from 'vitest';
import { type RegisterFetch, sendOutcome, sendTelegramTest, TELEGRAM_TEST_TEXT, telegramChatOf, testMessageBody } from './telegram.ts';

const TOKEN = '123456:ABCdefGhIJKlmnoPQRstuVWXyz0123456';
const live = (): AbortSignal => new AbortController().signal;

type Init = Parameters<RegisterFetch>[1];

function fakeFetch(answer: { status: number; body: string } | Error): { fetch: RegisterFetch; calls: { url: string; init: Init }[] } {
  const calls: { url: string; init: Init }[] = [];
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ url, init });
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve({ status: answer.status, text: () => Promise.resolve(answer.body) });
    },
  };
}

describe('telegramChatOf', () => {
  it('reads a numeric chat id or an @username, with an optional forum topic', () => {
    expect(telegramChatOf({ chat_id: '-1001234567890' })).toEqual({ chatId: '-1001234567890', topicId: null });
    expect(telegramChatOf({ chat_id: '@dozor_ops', topic_id: 7 })).toEqual({ chatId: '@dozor_ops', topicId: 7 });
    expect(telegramChatOf({ chat_id: '42', topic_id: null })).toEqual({ chatId: '42', topicId: null });
    expect(telegramChatOf({ chat_id: '42', topic_id: 2_147_483_647 })).toEqual({ chatId: '42', topicId: 2_147_483_647 });
  });

  it('refuses anything the worker would not send to (fails closed)', () => {
    for (const config of [
      null,
      [],
      'chat',
      {},
      { chat_id: 42 },
      { chat_id: '' },
      { chat_id: '0' },
      { chat_id: '-0' },
      { chat_id: '0123' },
      { chat_id: 'general' },
      { chat_id: '@abc' },
      { chat_id: '@1abcd' },
      { chat_id: `@${'a'.repeat(33)}` },
      { chat_id: '1'.repeat(21) },
      { chat_id: '42\n' },
      { chat_id: '42', topic_id: 0 },
      { chat_id: '42', topic_id: -1 },
      { chat_id: '42', topic_id: 1.5 },
      { chat_id: '42', topic_id: Number.NaN },
      { chat_id: '42', topic_id: 2_147_483_648 },
      { chat_id: '42', topic_id: '7' },
    ]) {
      expect(telegramChatOf(config)).toBeNull();
    }
  });
});

describe('sendOutcome', () => {
  it('ok only for a 2xx whose answer says ok: true', () => {
    expect(sendOutcome(200, '{"ok":true,"result":{}}')).toEqual({ ok: true });
    expect(sendOutcome(200, '{"ok":false}')).toEqual({ ok: false, reason: 'unreachable' });
    expect(sendOutcome(200, 'not json')).toEqual({ ok: false, reason: 'unreachable' });
    expect(sendOutcome(200, '')).toEqual({ ok: false, reason: 'unreachable' });
  });

  it('the token refused (401, 404), the chat refused (400, 403), wait (429), anything else unreachable', () => {
    expect(sendOutcome(401, '{}')).toEqual({ ok: false, reason: 'token_refused' });
    expect(sendOutcome(404, '{}')).toEqual({ ok: false, reason: 'token_refused' });
    expect(sendOutcome(400, '{}')).toEqual({ ok: false, reason: 'chat_refused' });
    expect(sendOutcome(403, '{}')).toEqual({ ok: false, reason: 'chat_refused' });
    expect(sendOutcome(429, '{}')).toEqual({ ok: false, reason: 'rate_limited' });
    for (const status of [302, 409, 500, 502, 0, Number.NaN]) expect(sendOutcome(status, '{"ok":true}')).toEqual({ ok: false, reason: 'unreachable' });
  });
});

describe('sendTelegramTest', () => {
  it('one sendMessage of the fixed text to the chat and topic, at the origin given, no redirects', async () => {
    const f = fakeFetch({ status: 200, body: '{"ok":true}' });
    const chat = { chatId: '-100500', topicId: 9 };
    expect(await sendTelegramTest(new Secret(TOKEN), chat, live(), { apiOrigin: 'http://127.0.0.1:1', fetch: f.fetch })).toEqual({ ok: true });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url).toBe(`http://127.0.0.1:1/bot${TOKEN}/sendMessage`);
    expect(f.calls[0]?.init.redirect).toBe('error');
    expect(f.calls[0]?.init.method).toBe('POST');
    expect(JSON.parse(f.calls[0]?.init.body ?? '')).toEqual({ chat_id: '-100500', message_thread_id: 9, text: TELEGRAM_TEST_TEXT, link_preview_options: { is_disabled: true } });
    expect(f.calls[0]?.init.body).not.toContain(TOKEN);
  });

  it('a chat without a topic sends no message_thread_id', () => {
    expect(testMessageBody({ chatId: '@dozor_ops', topicId: null })).not.toHaveProperty('message_thread_id');
  });

  it('a token not of the BotFather form is refused without a request', async () => {
    for (const token of ['', 'abc', `${TOKEN}/../x`, '123456:short', `123456:${'a'.repeat(30)}?x=1`]) {
      const f = fakeFetch({ status: 200, body: '{"ok":true}' });
      expect(await sendTelegramTest(new Secret(token), { chatId: '42', topicId: null }, live(), { fetch: f.fetch })).toEqual({ ok: false, reason: 'token_refused' });
      expect(f.calls).toEqual([]);
    }
  });

  it('a failed request (its error carries the URL and so the token) is unreachable, the error dropped', async () => {
    const f = fakeFetch(new TypeError(`fetch failed: https://api.telegram.org/bot${TOKEN}/sendMessage`));
    const result = await sendTelegramTest(new Secret(TOKEN), { chatId: '42', topicId: null }, live(), { fetch: f.fetch });
    expect(result).toEqual({ ok: false, reason: 'unreachable' });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('passes an abort on: the caller stopping the test stops the request', async () => {
    const f = fakeFetch({ status: 200, body: '{"ok":true}' });
    const stop = new AbortController();
    stop.abort();
    await sendTelegramTest(new Secret(TOKEN), { chatId: '42', topicId: null }, stop.signal, { fetch: f.fetch });
    expect(f.calls[0]?.init.signal.aborted).toBe(true);
  });
});
