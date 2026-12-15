// Settings of the Telegram sender, read from the environment by the composition (worker config, follow-up of T-053). Messages name the
// variable and the problem, never a part of the value.
//
// PROVISIONAL (Q-24, where operator credentials live, is open), every variable here:
//   TELEGRAM_BOT_TOKEN       optional: the token of the shared Dozor bot. INTERIM Q-11 (one shared bot or a bot per company is open):
//                            a company channel whose config names `bot_token: {secret: <name>}` sends with that company bot (the value
//                            is an encrypted secret of the company, as the mockups show `telegram-bot-token`); every other channel and
//                            every personal contact sends with the shared bot. Without it only channels with their own bot are served.
//   PUBLIC_URL               optional: the origin of the web app (as the API's), for the «Открыть» button; https only (Telegram refuses
//                            other URLs in a button). Without it the message has no «Открыть» button.
// TELEGRAM_CALLBACK_KEYS (T-053) is no longer read (T-301): the «Беру» buttons are signed under the keyring (ENCRYPTION_KEY, keyring label
// dozor/v1/mac/telegram-callback, @dozor/crypto signTelegramCallback); the API keeps the old list for a while to verify buttons already sent.

export class TelegramSettingsError extends Error {
  override readonly name = 'TelegramSettingsError';
}

export interface TelegramSettings {
  /** The shared Dozor bot, or null. INTERIM Q-11. */
  readonly sharedBotToken: string | null;
  /** Origin of the web app (`https://app.example`), or null: no «Открыть» button. */
  readonly openUrlBase: string | null;
}

/** `<bot id>:<secret>` as BotFather issues it; nothing else ever reaches the path of a request. */
export const BOT_TOKEN = /^[0-9]{5,20}:[A-Za-z0-9_-]{30,80}$/;
function origin(value: string | undefined): string | null {
  if (value === undefined || value.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new TelegramSettingsError('PUBLIC_URL: not a URL');
  }
  if (url.origin === 'null' || `${url.origin}/` !== url.href.replace(/\/?$/, '/')) throw new TelegramSettingsError('PUBLIC_URL: an origin only (scheme, host, port)');
  // Telegram refuses a button with an http or a loopback URL: the message would fail. Such a deployment gets no «Открыть» button.
  if (url.protocol !== 'https:') return null;
  return url.origin;
}

export function telegramSettingsFromEnv(env: Readonly<Record<string, string | undefined>>): TelegramSettings {
  const token = env['TELEGRAM_BOT_TOKEN'];
  let sharedBotToken: string | null = null;
  if (token !== undefined && token !== '') {
    if (!BOT_TOKEN.test(token)) throw new TelegramSettingsError('TELEGRAM_BOT_TOKEN: not a bot token (<id>:<secret>)');
    sharedBotToken = token;
  }
  return { sharedBotToken, openUrlBase: origin(env['PUBLIC_URL']) };
}
