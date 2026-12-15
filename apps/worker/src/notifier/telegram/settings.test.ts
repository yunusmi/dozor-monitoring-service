import { describe, expect, it } from 'vitest';
import { TelegramSettingsError, telegramSettingsFromEnv } from './settings.ts';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ';
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 3)).toString('base64');

describe('telegramSettingsFromEnv', () => {
  it('reads the shared bot and the https origin of the web app', () => {
    const settings = telegramSettingsFromEnv({ TELEGRAM_BOT_TOKEN: TOKEN, PUBLIC_URL: 'https://app.dozor.example' });
    expect(settings).toEqual({ sharedBotToken: TOKEN, openUrlBase: 'https://app.dozor.example' });
  });

  it('without a shared bot (INTERIM Q-11: company bots only) and without an https web app (no «Открыть»)', () => {
    expect(telegramSettingsFromEnv({ PUBLIC_URL: 'http://127.0.0.1:5173' })).toEqual({ sharedBotToken: null, openUrlBase: null });
    expect(telegramSettingsFromEnv({})).toEqual({ sharedBotToken: null, openUrlBase: null });
  });

  it('T-301: TELEGRAM_CALLBACK_KEYS is not read any more (the buttons are signed under the keyring), also when it is malformed', () => {
    for (const value of [KEY, 'nonsense', '']) {
      expect(telegramSettingsFromEnv({ TELEGRAM_CALLBACK_KEYS: value })).toEqual({ sharedBotToken: null, openUrlBase: null });
    }
  });

  it('refuses a malformed token, a URL with a path; the message never holds the value', () => {
    const cases: Record<string, string | undefined>[] = [
      { TELEGRAM_BOT_TOKEN: 'not-a-token' },
      { TELEGRAM_BOT_TOKEN: `12345:${'x'.repeat(10)}` },
      { PUBLIC_URL: 'https://app.dozor.example/path' },
      { PUBLIC_URL: 'not a url' },
    ];
    for (const env of cases) {
      let thrown: unknown;
      try {
        telegramSettingsFromEnv(env);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, JSON.stringify(Object.keys(env))).toBeInstanceOf(TelegramSettingsError);
      const message = thrown instanceof Error ? thrown.message : '';
      for (const value of Object.values(env)) if (value !== undefined && value.length > 8) expect(message).not.toContain(value);
    }
  });
});
