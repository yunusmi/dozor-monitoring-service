// The secret of the webhook: Telegram sends the secret_token of setWebhook in X-Telegram-Bot-Api-Secret-Token. An Express middleware of
// this module checks it BEFORE the pipeline reads anything (an authenticator may not read the body, and the handler sees no headers):
// a missing, repeated or wrong header, a path it cannot read, or the shared bot's path without TELEGRAM_WEBHOOK_SECRET is 401, always
// the same answer.
//
// The path names the bot (INTERIM Q-11): `/api/v1/telegram/webhook/shared` for the Dozor bot, whose secret is TELEGRAM_WEBHOOK_SECRET,
// and `/api/v1/telegram/webhook/<channel id>` for the bot of a company channel, whose secret is derived from the keyring per channel
// (T-301, @dozor/crypto telegramWebhookSecret: keyring label dozor/v1/mac/telegram-webhook; any key of the keyring is accepted, so a
// rotation does not cut registered webhooks off before the old key is removed). Nothing is stored. The comparisons are constant time.
// The path only opens the gate: the handler also requires that the channel is a telegram channel of the company of the button (ack.ts).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { verifyTelegramSecretToken, verifyTelegramWebhookSecret } from '@dozor/crypto/hmac';
import type { Keyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { ApiError, mapError, sendError } from '../../app/index.ts';

export const SECRET_HEADER = 'x-telegram-bot-api-secret-token';
export const SHARED_BOT = 'shared';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PATH = /^\/api\/v1\/telegram\/webhook\/([^/?#]+)\/?(?:[?#].*)?$/i;

/** What the gate checks a header against. */
export interface WebhookKeys {
  /** TELEGRAM_WEBHOOK_SECRET, or null: the shared bot's path is closed. */
  readonly sharedBotSecret: string | null;
  /** The keyring of the API: the secrets of company bots. */
  readonly keyring: Keyring;
}

/** `shared` or a channel id in lower case, or null for anything else. */
export function botOf(value: string): string | null {
  const bot = value.toLowerCase();
  return bot === SHARED_BOT || UUID.test(bot) ? bot : null;
}

/** The bot named by the path of a webhook request, or null. */
export function botOfPath(url: string | undefined): string | null {
  if (url === undefined || url.length > 300) return null;
  const match = PATH.exec(url);
  let bot: string;
  try {
    bot = decodeURIComponent(match?.[1] ?? '');
  } catch {
    return null;
  }
  return botOf(bot);
}

/** True when the request carries exactly one secret header and it is the secret of the bot of its path. */
export function webhookAllowed(request: Pick<IncomingMessage, 'url' | 'headers'>, keys: WebhookKeys): boolean {
  const bot = botOfPath(request.url);
  if (bot === null) return false;
  const received: unknown = request.headers[SECRET_HEADER];
  if (bot === SHARED_BOT) return keys.sharedBotSecret !== null && verifyTelegramSecretToken(received, new Secret(keys.sharedBotSecret));
  return verifyTelegramWebhookSecret(keys.keyring, bot, received);
}

/** The middleware on the routes of the webhook controller. */
export function webhookGate(keys: WebhookKeys): (request: IncomingMessage, response: ServerResponse, next: () => void) => void {
  return (request, response, next) => {
    if (webhookAllowed(request, keys)) {
      next();
      return;
    }
    sendError(response, mapError(new ApiError('unauthenticated', 'not a request of Telegram')));
  };
}
