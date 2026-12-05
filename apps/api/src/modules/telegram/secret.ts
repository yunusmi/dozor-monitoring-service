// The secret of the webhook: Telegram sends the secret_token of setWebhook in X-Telegram-Bot-Api-Secret-Token. An Express middleware of
// this module checks it BEFORE the pipeline reads anything (an authenticator may not read the body, and the handler sees no headers):
// a missing, repeated or wrong header, a webhook that is off, or a path it cannot read is 401, always the same answer.
//
// The path names the bot (INTERIM Q-11): `/api/v1/telegram/webhook/shared` for the Dozor bot, whose secret is TELEGRAM_WEBHOOK_SECRET
// itself, and `/api/v1/telegram/webhook/<channel id>` for the bot of a company channel, whose secret is derived from it
// (webhookSecretFor), so no per-bot secret is stored. The comparison is constant time (@dozor/crypto verifyTelegramSecretToken).
import { createHmac } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { verifyTelegramSecretToken } from '@dozor/crypto/hmac';
import { Secret } from '@dozor/crypto/redact';
import { ApiError, mapError, sendError } from '../../app/index.ts';

export const SECRET_HEADER = 'x-telegram-bot-api-secret-token';
export const SHARED_BOT = 'shared';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PATH = /^\/api\/v1\/telegram\/webhook\/([^/?#]+)\/?(?:[?#].*)?$/i;

/** The secret_token to give setWebhook for `bot` (`shared` or a channel id). A company bot's is HMAC(master, bot): 43 characters. */
export function webhookSecretFor(master: string, bot: string): string {
  const name = bot.toLowerCase();
  if (name === SHARED_BOT) return master;
  if (!UUID.test(name)) throw new TypeError('a bot is `shared` or a channel id');
  return createHmac('sha256', master).update(`dozor/telegram-webhook/v1\n${name}`).digest('base64url');
}

/** The bot named by the path of a webhook request, or null. */
export function botOfPath(url: string | undefined): string | null {
  if (url === undefined || url.length > 300) return null;
  const match = PATH.exec(url);
  let bot: string;
  try {
    bot = decodeURIComponent(match?.[1] ?? '').toLowerCase();
  } catch {
    return null;
  }
  return bot === SHARED_BOT || UUID.test(bot) ? bot : null;
}

/** True when the request carries exactly one secret header and it is the secret of the bot of its path. */
export function webhookAllowed(request: Pick<IncomingMessage, 'url' | 'headers'>, master: string | null): boolean {
  if (master === null) return false;
  const bot = botOfPath(request.url);
  if (bot === null) return false;
  const received: unknown = request.headers[SECRET_HEADER];
  return verifyTelegramSecretToken(received, new Secret(webhookSecretFor(master, bot)));
}

/** The middleware on the routes of the webhook controller. */
export function webhookGate(master: string | null): (request: IncomingMessage, response: ServerResponse, next: () => void) => void {
  return (request, response, next) => {
    if (webhookAllowed(request, master)) {
      next();
      return;
    }
    sendError(response, mapError(new ApiError('unauthenticated', 'not a request of Telegram')));
  };
}
