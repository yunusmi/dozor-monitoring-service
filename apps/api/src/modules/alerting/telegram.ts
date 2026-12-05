// The webhook of a company Telegram bot (INTERIM Q-11: a channel whose config names `bot_token: {secret}`). When such a channel is
// created or tested, Telegram must be told where to send the presses of «Беру»: `setWebhook` with
//   url             = <public API origin>/api/v1/telegram/webhook/<channel id>
//   secret_token    = webhookSecretFor(TELEGRAM_WEBHOOK_SECRET, channel id)      (apps/api/src/modules/telegram/secret.ts of T-053)
//   allowed_updates = ["callback_query", "message"]                              (T-053 review M3)
// T-053 is not in main yet: `TELEGRAM_BOTS` is this small interface, and the running API uses `pendingTelegramBots`, which registers
// nothing and says so. When T-053 lands, a real implementation (fetch to api.telegram.org with the token in the path, never logged)
// replaces it in module.ts; nothing else of this module changes.
import type { Secret as Hidden } from '@dozor/crypto/redact';

export const TELEGRAM_ALLOWED_UPDATES: readonly string[] = Object.freeze(['callback_query', 'message']);
export const telegramWebhookPath = (channelId: string): string => `/api/v1/telegram/webhook/${channelId.toLowerCase()}`;

export type RegisterResult = { readonly ok: true } | { readonly ok: false; readonly reason: 'not_configured' | 'refused' | 'unreachable' };

export interface TelegramBots {
  /** Whether a webhook can be registered at all (T-053 merged and TELEGRAM_WEBHOOK_SECRET set). */
  readonly enabled: boolean;
  /** `setWebhook` for the bot of this channel. Must end within its own time-out and stop when `signal` aborts; never throws. */
  register(channelId: string, botToken: Hidden<string>, signal: AbortSignal): Promise<RegisterResult>;
}

/** Until T-053: no webhook is registered (the presses of a company bot do not reach Dozor). */
export const pendingTelegramBots: TelegramBots = Object.freeze({
  enabled: false,
  register: () => Promise.resolve({ ok: false, reason: 'not_configured' } as const),
});
