// Settings of the Telegram webhook, read from the environment by module.ts. Messages name the variable, never a part of the value.
// PROVISIONAL (Q-24, where operator credentials live, is open), both variables:
//   TELEGRAM_WEBHOOK_SECRET  the secret_token of the shared Dozor bot's setWebhook, 32..256 characters of [A-Za-z0-9_-] (Q-48: at least
//                            32 bytes). It is also the master of the per-bot secrets of company bots (INTERIM Q-11, secret.ts).
//   TELEGRAM_CALLBACK_KEYS   the keys of the «Беру» callback MAC, the same list as the worker's (base64 of 32 bytes, comma separated).
// Without both the webhook answers every request 401 (fail closed); the rest of the API is not affected.
import { CALLBACK_KEY_BYTES } from './callback.ts';

/** Injection token of the settings (module.ts). */
export const TELEGRAM_SETTINGS = Symbol('dozor.telegram.settings');

export class TelegramSettingsError extends Error {
  override readonly name = 'TelegramSettingsError';
}

export interface TelegramWebhookSettings {
  /** null: the webhook is off. */
  readonly webhookSecret: string | null;
  readonly callbackKeys: readonly Buffer[];
}

export const WEBHOOK_SECRET = /^[A-Za-z0-9_-]{32,256}$/;
const MAX_KEYS = 8;

function keys(value: string): Buffer[] {
  const items = value.split(',').map((item) => item.trim());
  if (items.length > MAX_KEYS) throw new TelegramSettingsError(`TELEGRAM_CALLBACK_KEYS: at most ${MAX_KEYS} keys`);
  return items.map((item, index) => {
    const bytes = Buffer.from(item, 'base64');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(item) || bytes.length !== CALLBACK_KEY_BYTES || bytes.every((b) => b === bytes[0])) {
      throw new TelegramSettingsError(`TELEGRAM_CALLBACK_KEYS: key ${index + 1} is not base64 of ${CALLBACK_KEY_BYTES} random bytes`);
    }
    return bytes;
  });
}

export function telegramSettingsFromEnv(env: Readonly<Record<string, string | undefined>>): TelegramWebhookSettings {
  const secret = env['TELEGRAM_WEBHOOK_SECRET'] ?? '';
  const callback = env['TELEGRAM_CALLBACK_KEYS'] ?? '';
  if (secret === '' && callback === '') return { webhookSecret: null, callbackKeys: [] };
  if (!WEBHOOK_SECRET.test(secret)) throw new TelegramSettingsError('TELEGRAM_WEBHOOK_SECRET: 32..256 characters of A-Z a-z 0-9 _ - (Q-48)');
  if (callback === '') throw new TelegramSettingsError('TELEGRAM_CALLBACK_KEYS: required with TELEGRAM_WEBHOOK_SECRET');
  return { webhookSecret: secret, callbackKeys: keys(callback) };
}
