import { describe, expect, it } from 'vitest';
import { TelegramSettingsError, telegramSettingsFromEnv } from './settings.ts';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ';
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 3)).toString('base64');
const KEY2 = Buffer.from(Array.from({ length: 32 }, (_, i) => 255 - i * 5)).toString('base64');

describe('telegramSettingsFromEnv', () => {
  it('reads the shared bot, the callback keys (first signs) and the https origin of the web app', () => {
    const settings = telegramSettingsFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CALLBACK_KEYS: `${KEY}, ${KEY2}`, PUBLIC_URL: 'https://app.dozor.example' });
    expect(settings.sharedBotToken).toBe(TOKEN);
    expect(settings.callbackKeys.map((k) => k.toString('base64'))).toEqual([KEY, KEY2]);
    expect(settings.openUrlBase).toBe('https://app.dozor.example');
  });

  it('without a shared bot (INTERIM Q-11: company bots only) and without an https web app (no «Открыть»)', () => {
    const settings = telegramSettingsFromEnv({ TELEGRAM_CALLBACK_KEYS: KEY, PUBLIC_URL: 'http://127.0.0.1:5173' });
    expect(settings.sharedBotToken).toBeNull();
    expect(settings.openUrlBase).toBeNull();
  });

  it('refuses a malformed token, missing or weak keys, a URL with a path; the message never holds the value', () => {
    const cases: Record<string, string | undefined>[] = [
      { TELEGRAM_BOT_TOKEN: 'not-a-token', TELEGRAM_CALLBACK_KEYS: KEY },
      { TELEGRAM_BOT_TOKEN: TOKEN },
      { TELEGRAM_CALLBACK_KEYS: Buffer.alloc(16, 9).toString('base64') },
      { TELEGRAM_CALLBACK_KEYS: Buffer.alloc(32, 9).toString('base64') },
      { TELEGRAM_CALLBACK_KEYS: `${KEY},%%%` },
      { TELEGRAM_CALLBACK_KEYS: KEY, PUBLIC_URL: 'https://app.dozor.example/path' },
      { TELEGRAM_CALLBACK_KEYS: KEY, PUBLIC_URL: 'not a url' },
    ];
    for (const env of cases) {
      let thrown: unknown;
      try {
        telegramSettingsFromEnv(env);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, JSON.stringify(Object.keys(env))).toBeInstanceOf(TelegramSettingsError);
      const message = (thrown as Error).message;
      for (const value of Object.values(env)) if (value !== undefined && value.length > 8) expect(message).not.toContain(value);
    }
  });
});
