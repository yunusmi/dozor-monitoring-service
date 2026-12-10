// The webhook of a company Telegram bot (INTERIM Q-11: a channel whose config names `bot_token: {secret}`). When such a channel is
// created, its config changed, or tested, Telegram is told where to send the presses of «Беру»: one `setWebhook` with
//   url             = <PUBLIC_URL>/api/v1/telegram/webhook/<channel id>
//   secret_token    = webhookSecretFor(TELEGRAM_WEBHOOK_SECRET, channel id)      (telegram/secret.ts of T-053, see `channelSecret`)
//   allowed_updates = ["callback_query", "message"]                              (T-053 review M3)
// The request goes to https://api.telegram.org only (a constant; tests pass a fake origin), redirects are refused, and nothing of the
// request or the answer is logged or returned: the path holds the token. Errors become one of three codes.
//
// ASSUMPTION: PUBLIC_URL (auth/settings.ts) is also the public origin of the API: the mobile app is paired with it as its server
// (me.controller.ts, QR payload) and calls `<PUBLIC_URL>/api/v1/...`. Telegram takes https webhooks only, so without PUBLIC_URL, with an
// http one, or without TELEGRAM_WEBHOOK_SECRET nothing is registered (`pendingTelegramBots`).
import type { Secret as Hidden } from '@dozor/crypto/redact';
import { webhookSecretFor } from '../telegram/secret.ts';
import { telegramSettingsFromEnv } from '../telegram/settings.ts';

export const TELEGRAM_API_ORIGIN = 'https://api.telegram.org';
export const TELEGRAM_ALLOWED_UPDATES: readonly string[] = Object.freeze(['callback_query', 'message']);
/** The BotFather form (the same as the worker's BOT_TOKEN): anything else never becomes a part of a request path. */
export const BOT_TOKEN = /^[0-9]{5,20}:[A-Za-z0-9_-]{30,80}$/;
/** One setWebhook, connection to answer. */
export const REGISTER_TIMEOUT_MS = 10_000;
const MAX_ANSWER_CHARS = 64 * 1024;

export const telegramWebhookPath = (channelId: string): string => `/api/v1/telegram/webhook/${channelId.toLowerCase()}`;

/**
 * The secret_token of the webhook of a channel's bot. The ONE call of the derivation in this module: T-301 moves it to a keyring label
 * of its own, and only this function changes.
 */
export function channelSecret(master: string, channelId: string): string {
  return webhookSecretFor(master, channelId);
}

export type RegisterFailure = 'not_configured' | 'refused' | 'unreachable';
export type RegisterResult = { readonly ok: true } | { readonly ok: false; readonly reason: RegisterFailure };

export interface TelegramBots {
  /** Whether a webhook can be registered at all (TELEGRAM_WEBHOOK_SECRET and an https PUBLIC_URL). */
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
  /** TELEGRAM_WEBHOOK_SECRET: the master of the per-bot secrets. */
  readonly master: string;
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
    return { url: `${this.#o.publicOrigin}${telegramWebhookPath(channelId)}`, secret_token: channelSecret(this.#o.master, channelId), allowed_updates: TELEGRAM_ALLOWED_UPDATES };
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

/** The registrar of the running API: real when TELEGRAM_WEBHOOK_SECRET and an https PUBLIC_URL are set, else nothing is registered. */
export function telegramBotsFromEnv(env: Readonly<Record<string, string | undefined>>): TelegramBots {
  const master = telegramSettingsFromEnv(env).webhookSecret;
  const publicOrigin = httpsOrigin(env['PUBLIC_URL']);
  return master === null || publicOrigin === null ? pendingTelegramBots : new HttpTelegramBots({ master, publicOrigin });
}
