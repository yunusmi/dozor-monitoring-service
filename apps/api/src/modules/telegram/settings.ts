// Settings of the Telegram webhook, read from the environment by module.ts. Messages name the variable, never a part of the value.
// PROVISIONAL (Q-24, where operator credentials live, is open), both variables, both optional and independent of each other (T-301):
//   TELEGRAM_WEBHOOK_SECRET  the secret_token of the shared Dozor bot's setWebhook, 32..256 characters of [A-Za-z0-9_-] (Q-48: at least
//                            32 bytes). It opens /webhook/shared only. Unset: that path answers 401. Since T-301 it is no longer the
//                            master of the company bots' secrets: those come from the keyring (@dozor/crypto telegramWebhookSecret).
//   TELEGRAM_CALLBACK_KEYS   LEGACY, verify only (T-301 rolling deploy): the keys of the T-053 «Беру» MAC, the list the workers of T-053
//                            had (base64 of 32 bytes, comma separated). Buttons sent by those workers still verify while it is set;
//                            the workers of T-301 sign under the keyring and no longer read it. Remove it from the API once the old
//                            buttons no longer matter (DECISIONS T-301); an old button then answers «Кнопка недействительна».
//   TELEGRAM_BOT_USERNAME    T-302: the username of the shared Dozor bot without `@` (Telegram: 5..32 of [A-Za-z0-9_], ending in
//                            `bot`), the bot of the link of me.telegram.link (`https://t.me/<username>?start=<code>`). The `/start`
//                            of that link reaches /webhook/shared, so the link is issued only while TELEGRAM_WEBHOOK_SECRET is set
//                            too; without either, me.telegram.link answers 503 `unavailable`.
// The webhooks of company bots need neither: their secrets and the MAC of new buttons come from the keyring (ENCRYPTION_KEY).
import { TELEGRAM_CALLBACK_LEGACY_KEY_BYTES } from '@dozor/crypto/hmac';

/** Injection token of the settings (module.ts). */
export const TELEGRAM_SETTINGS = Symbol('dozor.telegram.settings');

export class TelegramSettingsError extends Error {
  override readonly name = 'TelegramSettingsError';
}

export interface TelegramWebhookSettings {
  /** The secret of the shared bot's webhook; null: /webhook/shared answers 401. */
  readonly sharedBotSecret: string | null;
  /** LEGACY (T-053 buttons during the rolling deploy of T-301); empty: only buttons signed under the keyring verify. */
  readonly legacyCallbackKeys: readonly Buffer[];
  /** TELEGRAM_BOT_USERNAME (T-302), the shared bot of the link of a Telegram account; null: no link is issued. */
  readonly botUsername: string | null;
}

/** Telegram's rule for bot usernames: 5..32 characters, a letter first, `bot` at the end. */
export const BOT_USERNAME = /^[A-Za-z][A-Za-z0-9_]{1,28}[Bb][Oo][Tt]$/;

export const WEBHOOK_SECRET = /^[A-Za-z0-9_-]{32,256}$/;
const MAX_KEYS = 8;

function legacyKeys(value: string): Buffer[] {
  const items = value.split(',').map((item) => item.trim());
  if (items.length > MAX_KEYS) throw new TelegramSettingsError(`TELEGRAM_CALLBACK_KEYS: at most ${MAX_KEYS} keys`);
  return items.map((item, index) => {
    const bytes = Buffer.from(item, 'base64');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(item) || bytes.length !== TELEGRAM_CALLBACK_LEGACY_KEY_BYTES || bytes.every((b) => b === bytes[0])) {
      throw new TelegramSettingsError(`TELEGRAM_CALLBACK_KEYS: key ${index + 1} is not base64 of ${TELEGRAM_CALLBACK_LEGACY_KEY_BYTES} random bytes`);
    }
    return bytes;
  });
}

export function telegramSettingsFromEnv(env: Readonly<Record<string, string | undefined>>): TelegramWebhookSettings {
  const secret = env['TELEGRAM_WEBHOOK_SECRET'] ?? '';
  const callback = env['TELEGRAM_CALLBACK_KEYS'] ?? '';
  const username = env['TELEGRAM_BOT_USERNAME'] ?? '';
  if (secret !== '' && !WEBHOOK_SECRET.test(secret)) throw new TelegramSettingsError('TELEGRAM_WEBHOOK_SECRET: 32..256 characters of A-Z a-z 0-9 _ - (Q-48)');
  if (username !== '' && !BOT_USERNAME.test(username)) {
    throw new TelegramSettingsError('TELEGRAM_BOT_USERNAME: the username of the bot without @, 5..32 characters of A-Z a-z 0-9 _, ending in bot');
  }
  return {
    sharedBotSecret: secret === '' ? null : secret,
    legacyCallbackKeys: callback.trim() === '' ? [] : legacyKeys(callback),
    botUsername: username === '' ? null : username,
  };
}
