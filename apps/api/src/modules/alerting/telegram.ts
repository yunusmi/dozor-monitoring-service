// The webhook of a company Telegram bot (INTERIM Q-11: a channel whose config names `bot_token: {secret}`). When such a channel is
// created, its config changed, or tested, Telegram is told where to send the presses of «Беру»: one `setWebhook` with
//   url             = <PUBLIC_URL>/api/v1/telegram/webhook/<channel id>
//   secret_token    = telegramWebhookSecret(keyring, channel id)                   (@dozor/crypto/hmac, T-301, see `channelSecret`)
//   allowed_updates = ["callback_query", "message"]                              (T-053 review M3)
// The request goes to https://api.telegram.org only (a constant; tests pass a fake origin), redirects are refused, and nothing of the
// request or the answer is logged or returned: the path holds the token. Errors become one of three codes.
//
// ASSUMPTION: PUBLIC_URL (auth/settings.ts) is also the public origin of the API: the mobile app is paired with it as its server
// (me.controller.ts, QR payload) and calls `<PUBLIC_URL>/api/v1/...`. Telegram takes https webhooks only, so without PUBLIC_URL, with an
// http one nothing is registered (`pendingTelegramBots`). TELEGRAM_WEBHOOK_SECRET is not needed (T-301): it is the shared bot's only.
import { telegramWebhookSecret } from '@dozor/crypto/hmac';
import type { Keyring } from '@dozor/crypto/keyring';
import type { Secret as Hidden } from '@dozor/crypto/redact';

export const TELEGRAM_API_ORIGIN = 'https://api.telegram.org';
export const TELEGRAM_ALLOWED_UPDATES: readonly string[] = Object.freeze(['callback_query', 'message']);
/** The BotFather form (the same as the worker's BOT_TOKEN): anything else never becomes a part of a request path. */
export const BOT_TOKEN = /^[0-9]{5,20}:[A-Za-z0-9_-]{30,80}$/;
/** One setWebhook, connection to answer. */
export const REGISTER_TIMEOUT_MS = 10_000;
const MAX_ANSWER_CHARS = 64 * 1024;

export const telegramWebhookPath = (channelId: string): string => `/api/v1/telegram/webhook/${channelId.toLowerCase()}`;

/**
 * The secret_token of the webhook of a channel's bot (T-301): keyring label dozor/v1/mac/telegram-webhook, active key; the API's webhook
 * gate (telegram/secret.ts) accepts it under any key of the keyring. The ONE call of the derivation in this module.
 */
export function channelSecret(keyring: Keyring, channelId: string): string {
  return telegramWebhookSecret(keyring, channelId).expose();
}

export type RegisterFailure = 'not_configured' | 'refused' | 'unreachable';
export type RegisterResult = { readonly ok: true } | { readonly ok: false; readonly reason: RegisterFailure };

export interface TelegramBots {
  /** Whether a webhook can be registered at all (an https PUBLIC_URL; the secrets come from the keyring, T-301). */
  readonly enabled: boolean;
  /** `setWebhook` for the bot of this channel. Ends within REGISTER_TIMEOUT_MS, stops when `signal` aborts; never throws. */
  register(channelId: string, botToken: Hidden<string>, signal: AbortSignal): Promise<RegisterResult>;
}

/** Nothing is registered (the presses of a company bot do not reach Dozor); the reason is logged by the caller. */
export const pendingTelegramBots: TelegramBots = Object.freeze({
  enabled: false,
  register: () => Promise.resolve({ ok: false, reason: 'not_configured' } as const),
});

/** The part of fetch the registrar uses (tests pass globalThis.fetch with a fake origin). */
export type RegisterFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: 'error' },
) => Promise<Pick<Response, 'status' | 'text'>>;

export interface HttpTelegramBotsOptions {
  /** The keyring of the API: the per-bot secrets (T-301). */
  readonly keyring: Keyring;
  /** https origin the API is reached at from the Internet (PUBLIC_URL). */
  readonly publicOrigin: string;
  /** TELEGRAM_API_ORIGIN; tests pass the origin of a fake. */
  readonly apiOrigin?: string;
  readonly fetch?: RegisterFetch;
}

export class HttpTelegramBots implements TelegramBots {
  readonly enabled = true;
  readonly #o: Required<HttpTelegramBotsOptions>;

  constructor(options: HttpTelegramBotsOptions) {
    this.#o = { apiOrigin: TELEGRAM_API_ORIGIN, fetch: globalThis.fetch, ...options };
  }

  /** The body of setWebhook for a channel (no token in it). */
  webhookRequest(channelId: string): { url: string; secret_token: string; allowed_updates: readonly string[] } {
    return { url: `${this.#o.publicOrigin}${telegramWebhookPath(channelId)}`, secret_token: channelSecret(this.#o.keyring, channelId), allowed_updates: TELEGRAM_ALLOWED_UPDATES };
  }

  async register(channelId: string, botToken: Hidden<string>, signal: AbortSignal): Promise<RegisterResult> {
    const token = botToken.expose();
    if (!BOT_TOKEN.test(token)) return { ok: false, reason: 'refused' };
    let body: string;
    try {
      body = JSON.stringify(this.webhookRequest(channelId));
    } catch {
      return { ok: false, reason: 'refused' };
    }
    try {
      const answer = await this.#o.fetch(`${this.#o.apiOrigin}/bot${token}/setWebhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(REGISTER_TIMEOUT_MS)]),
        redirect: 'error',
      });
      const text = (await answer.text()).slice(0, MAX_ANSWER_CHARS);
      if (answer.status >= 200 && answer.status < 300 && answerOk(text)) return { ok: true };
      return { ok: false, reason: answer.status >= 400 && answer.status < 500 ? 'refused' : 'unreachable' };
    } catch {
      // The error of fetch may carry the URL (and so the token): it is dropped, only the class is kept.
      return { ok: false, reason: 'unreachable' };
    }
  }
}

function answerOk(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && Reflect.get(parsed, 'ok') === true;
  } catch {
    return false;
  }
}

// ---- the test message of a company bot (T-333) ----
//
// `POST /channels/{id}/test` of a channel with a bot of its own: the bot sends TELEGRAM_TEST_TEXT to the saved chat (and topic). Only a
// company bot: the bot belongs to the company (its token is a secret of the company), so it reaches only chats the company added it to.
// The shared Dozor bot never sends a test (the API has no token of it, T-372, channel-test.ts). One sendMessage, the same guards as setWebhook: the
// token checked against the BotFather form before it becomes a part of the path, redirects refused, nothing of the request or the
// answer logged or returned (the path holds the token, the answer may echo the chat).

/** The text of a test: fixed, Russian like every company channel (DECISIONS T-264), nothing of the company, the caller or the chat. */
export const TELEGRAM_TEST_TEXT = 'Dozor: тестовое сообщение. Канал уведомлений работает.';
/** The chat of a channel as the worker reads it (notifier/telegram format.ts CHAT_ID): a numeric id or an @username. */
export const TELEGRAM_CHAT_ID = /^(?:-?[1-9][0-9]{0,19}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;
/** The largest forum topic id (contracts TelegramConfig topic_id). */
export const TELEGRAM_MAX_TOPIC = 2_147_483_647;
/** One sendMessage, connection to answer. */
export const SEND_TIMEOUT_MS = 10_000;

export interface TelegramChat {
  readonly chatId: string;
  readonly topicId: number | null;
}

/** The chat and topic of a stored telegram config, or null when they are not of the form the worker sends to. */
export function telegramChatOf(config: unknown): TelegramChat | null {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return null;
  const chatId: unknown = Reflect.get(config, 'chat_id');
  const topicId: unknown = Reflect.get(config, 'topic_id');
  if (typeof chatId !== 'string' || !TELEGRAM_CHAT_ID.test(chatId)) return null;
  if (topicId === undefined || topicId === null) return { chatId, topicId: null };
  if (typeof topicId !== 'number' || !Number.isSafeInteger(topicId) || topicId < 1 || topicId > TELEGRAM_MAX_TOPIC) return null;
  return { chatId, topicId };
}

/**
 * Why a test message was not sent: the token refused (401, 404: Telegram knows no such bot), the chat refused (400, 403: no such chat,
 * the bot is not in it or was removed), Telegram asks to wait (429), or no answer, a 5xx or anything else.
 */
export type SendFailure = 'token_refused' | 'chat_refused' | 'rate_limited' | 'unreachable';
export type SendResult = { readonly ok: true } | { readonly ok: false; readonly reason: SendFailure };

export interface TelegramSendOptions {
  /** TELEGRAM_API_ORIGIN; tests pass the origin of a fake. */
  readonly apiOrigin?: string;
  readonly fetch?: RegisterFetch;
}

/** The body of the sendMessage of a test (no token in it). */
export function testMessageBody(chat: TelegramChat): Record<string, unknown> {
  return {
    chat_id: chat.chatId,
    ...(chat.topicId === null ? {} : { message_thread_id: chat.topicId }),
    text: TELEGRAM_TEST_TEXT,
    link_preview_options: { is_disabled: true },
  };
}

/** The class of a sendMessage answer. */
export function sendOutcome(status: number, text: string): SendResult {
  if (status >= 200 && status < 300) return answerOk(text) ? { ok: true } : { ok: false, reason: 'unreachable' };
  if (status === 401 || status === 404) return { ok: false, reason: 'token_refused' };
  if (status === 400 || status === 403) return { ok: false, reason: 'chat_refused' };
  if (status === 429) return { ok: false, reason: 'rate_limited' };
  return { ok: false, reason: 'unreachable' };
}

/** One test message of a company bot to the chat of its channel. Ends within SEND_TIMEOUT_MS, stops when `signal` aborts; never throws. */
export async function sendTelegramTest(botToken: Hidden<string>, chat: TelegramChat, signal: AbortSignal, options: TelegramSendOptions = {}): Promise<SendResult> {
  const token = botToken.expose();
  if (!BOT_TOKEN.test(token)) return { ok: false, reason: 'token_refused' };
  const fetch = options.fetch ?? globalThis.fetch;
  try {
    const answer = await fetch(`${options.apiOrigin ?? TELEGRAM_API_ORIGIN}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(testMessageBody(chat)),
      signal: AbortSignal.any([signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]),
      redirect: 'error',
    });
    return sendOutcome(answer.status, (await answer.text()).slice(0, MAX_ANSWER_CHARS));
  } catch {
    // The error of fetch may carry the URL (and so the token): it is dropped, only the class is kept.
    return { ok: false, reason: 'unreachable' };
  }
}

/** The https origin of PUBLIC_URL, or null (absent, unreadable, or not https: Telegram refuses other webhooks). */
export function httpsOrigin(value: string | undefined): string | null {
  if (value === undefined || value === '') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.origin : null;
  } catch {
    return null;
  }
}

/** The registrar of the running API: real with an https PUBLIC_URL (the secrets come from the keyring), else nothing is registered. */
export function telegramBotsFromEnv(env: Readonly<Record<string, string | undefined>>, keyring: Keyring): TelegramBots {
  const publicOrigin = httpsOrigin(env['PUBLIC_URL']);
  return publicOrigin === null ? pendingTelegramBots : new HttpTelegramBots({ keyring, publicOrigin });
}
