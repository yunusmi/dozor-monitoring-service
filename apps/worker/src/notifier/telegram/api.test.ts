import { describe, expect, it } from 'vitest';
import { boundedText, callTelegram, chatProblemOf, readAnswer, TELEGRAM_API_ORIGIN, type TelegramFetch } from './api.ts';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ';

interface Call {
  readonly url: string;
  readonly init: Parameters<TelegramFetch>[1];
}

function fakeFetch(answer: (call: Call) => Promise<{ status: number; body: string; headers?: Record<string, string> }>): { fetch: TelegramFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: TelegramFetch = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    const { status, body, headers = {} } = await answer(call);
    return new Response(body, { status, headers });
  };
  return { fetch, calls };
}

function error(status: number, description: string, parameters: Record<string, unknown> = {}) {
  const result = readAnswer(status, JSON.stringify({ ok: false, error_code: status, description, parameters }), null);
  if (result.kind !== 'error') throw new Error('not an error answer');
  return result;
}

describe('callTelegram', () => {
  it('posts JSON to api.telegram.org only, with the method in the path and redirects refused', async () => {
    const { fetch, calls } = fakeFetch(() => Promise.resolve({ status: 200, body: '{"ok":true,"result":{"message_id":7}}' }));
    const result = await callTelegram(fetch, TOKEN, 'sendMessage', { chat_id: '-100', text: 'x' }, new AbortController().signal);
    expect(result).toEqual({ kind: 'ok', messageId: 7 });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(new URL(call?.url ?? '').origin).toBe(TELEGRAM_API_ORIGIN);
    expect(call?.url).toBe(`${TELEGRAM_API_ORIGIN}/bot${TOKEN}/sendMessage`);
    expect(call?.init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' } });
    expect(JSON.parse(call?.init.body ?? '')).toEqual({ chat_id: '-100', text: 'x' });
  });

  it('a token that is not of the BotFather form never reaches a URL', async () => {
    const { fetch, calls } = fakeFetch(() => Promise.resolve({ status: 200, body: '{"ok":true}' }));
    for (const bad of ['', '123:short', `${TOKEN}/../x`, '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ@evil.example', 'abc:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ']) {
      expect(await callTelegram(fetch, bad, 'sendMessage', {}, new AbortController().signal)).toEqual({ kind: 'network', reason: 'bad_token' });
    }
    expect(calls).toHaveLength(0);
  });

  it('a thrown fetch becomes a code (its message, which may hold the URL with the token, is dropped); a timeout is a timeout', async () => {
    const thrown = fakeFetch(() => Promise.reject(new TypeError(`fetch failed ${TELEGRAM_API_ORIGIN}/bot${TOKEN}/sendMessage`)));
    const result = await callTelegram(thrown.fetch, TOKEN, 'sendMessage', {}, new AbortController().signal);
    expect(result).toEqual({ kind: 'network', reason: 'connection' });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    const slow = fakeFetch(
      ({ init }) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    expect(await callTelegram(slow.fetch, TOKEN, 'sendMessage', {}, new AbortController().signal, 20)).toEqual({ kind: 'network', reason: 'timeout' });
    const stopped = new AbortController();
    stopped.abort();
    expect(await callTelegram(slow.fetch, TOKEN, 'sendMessage', {}, stopped.signal)).toEqual({ kind: 'network', reason: 'aborted' });
  });

  it('an answer that is not JSON or too large is an error result, not a throw', async () => {
    const html = fakeFetch(() => Promise.resolve({ status: 502, body: '<html>Bad Gateway</html>' }));
    expect(await callTelegram(html.fetch, TOKEN, 'sendMessage', {}, new AbortController().signal)).toMatchObject({ kind: 'error', status: 502, errorCode: null });
    const huge = fakeFetch(() => Promise.resolve({ status: 200, body: 'x'.repeat(70_000) }));
    expect(await callTelegram(huge.fetch, TOKEN, 'sendMessage', {}, new AbortController().signal)).toEqual({ kind: 'network', reason: 'answer_unreadable' });
  });

  it('stops reading an answer once it passes the bound: the rest of an endless stream is never pulled, the stream is cancelled', async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024).fill(120));
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(await boundedText(endless, 4096)).toBeNull();
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(8);
    expect(await boundedText(new Response('{"ok":true}').body)).toBe('{"ok":true}');
    expect(await boundedText(new Response(new Uint8Array([0xff, 0xfe])).body)).toBeNull();
    expect(await boundedText(null)).toBe('');
  });
});

describe('readAnswer', () => {
  it('429 carries retry_after of the parameters, else of the Retry-After header', () => {
    expect(error(429, 'Too Many Requests: retry after 31', { retry_after: 31 })).toMatchObject({ kind: 'error', status: 429, retryAfterS: 31 });
    expect(readAnswer(429, '{"ok":false}', '12')).toMatchObject({ retryAfterS: 12 });
    expect(readAnswer(429, '{"ok":false}', 'soon')).toMatchObject({ retryAfterS: null });
  });

  it('ok false with a 200 status is still an error', () => {
    expect(readAnswer(200, '{"ok":false,"description":"x"}', null)).toMatchObject({ kind: 'error', status: 200 });
  });
});

describe('chatProblemOf (X8 «Telegram не принимает»)', () => {
  it('maps the refusals of a chat to the problems of the banner', () => {
    expect(chatProblemOf(error(403, 'Forbidden: bot was kicked from the supergroup chat'))).toBe('bot_removed');
    expect(chatProblemOf(error(403, 'Forbidden: bot was blocked by the user'))).toBe('bot_removed');
    expect(chatProblemOf(error(400, 'Bad Request: chat not found'))).toBe('chat_not_found');
    expect(chatProblemOf(error(400, 'Bad Request: message thread not found'))).toBe('topic_not_found');
    expect(chatProblemOf(error(400, 'Bad Request: group chat was upgraded to a supergroup chat', { migrate_to_chat_id: -1001 }))).toBe('chat_migrated');
    expect(chatProblemOf(error(400, 'Bad Request: not enough rights to send text messages to the chat'))).toBe('no_rights');
    expect(chatProblemOf(error(401, 'Unauthorized'))).toBe('bot_token_invalid');
    expect(chatProblemOf(error(404, 'Not Found'))).toBe('bot_token_invalid');
  });

  it('other errors are no problem of the chat', () => {
    expect(chatProblemOf(error(400, "Bad Request: can't parse entities: Unsupported start tag"))).toBeNull();
    expect(chatProblemOf(error(409, 'Conflict'))).toBeNull();
    expect(chatProblemOf(error(500, 'Internal Server Error'))).toBeNull();
  });
});
