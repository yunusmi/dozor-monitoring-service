import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { botOfPath, SECRET_HEADER, webhookGate, webhookSecretFor } from './secret.ts';
import { TelegramSettingsError, telegramSettingsFromEnv } from './settings.ts';

const MASTER = 'dz_tg_0123456789abcdefghijABCDEFGHIJ_-xyz';
const CHANNEL = '01890000-0000-7000-8000-0000000000a1';

function run(url: string, headers: Readonly<Record<string, string | readonly string[]>>, master: string | null = MASTER) {
  const out = { passed: false, status: 0, body: '' };
  const request = { url, headers } as unknown as IncomingMessage;
  const response = {
    headersSent: false,
    statusCode: 0,
    setHeader: () => undefined,
    end: (text: string) => {
      out.body = text;
      out.status = response.statusCode;
    },
  } as unknown as ServerResponse;
  webhookGate(master)(request, response, () => (out.passed = true));
  return out;
}

describe('webhook secret (X-Telegram-Bot-Api-Secret-Token)', () => {
  it('the right secret of the shared bot passes', () => {
    expect(run('/api/v1/telegram/webhook/shared', { [SECRET_HEADER]: MASTER }).passed).toBe(true);
  });

  it('a missing, wrong, repeated header or a webhook that is off is 401 unauthenticated, nothing passes', () => {
    for (const [headers, master] of [
      [{}, MASTER],
      [{ [SECRET_HEADER]: `${MASTER}x` }, MASTER],
      [{ [SECRET_HEADER]: MASTER.slice(0, -1) }, MASTER],
      [{ [SECRET_HEADER]: [MASTER, MASTER] }, MASTER],
      [{ [SECRET_HEADER]: `${MASTER}, ${MASTER}` }, MASTER],
      [{ [SECRET_HEADER]: MASTER }, null],
    ] as const) {
      const out = run('/api/v1/telegram/webhook/shared', headers, master);
      expect(out.passed).toBe(false);
      expect(out.status).toBe(401);
      expect(JSON.parse(out.body)).toMatchObject({ error: { code: 'unauthenticated' } });
    }
  });

  it('INTERIM Q-11: a company bot has its own derived secret; the secret of one bot does not open another', () => {
    const derived = webhookSecretFor(MASTER, CHANNEL);
    expect(derived).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(run(`/api/v1/telegram/webhook/${CHANNEL}`, { [SECRET_HEADER]: derived }).passed).toBe(true);
    expect(run(`/api/v1/telegram/webhook/${CHANNEL}`, { [SECRET_HEADER]: MASTER }).passed).toBe(false);
    expect(run('/api/v1/telegram/webhook/shared', { [SECRET_HEADER]: derived }).passed).toBe(false);
  });

  it('a path the gate cannot read fails closed', () => {
    for (const url of ['/api/v1/telegram/webhook/other', '/api/v1/telegram/webhook/%E0%A4%A', '/api/v1/telegram/webhook', '/x'.repeat(200)]) {
      expect(run(url, { [SECRET_HEADER]: MASTER }).passed, url).toBe(false);
    }
    expect(botOfPath('/API/V1/TELEGRAM/WEBHOOK/SHARED?x=1')).toBe('shared');
  });
});

describe('telegram settings of the API', () => {
  const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 3 + 1)).toString('base64');

  it('off without both variables; Q-48: a secret shorter than 32 characters is refused', () => {
    expect(telegramSettingsFromEnv({})).toEqual({ webhookSecret: null, callbackKeys: [] });
    expect(telegramSettingsFromEnv({ TELEGRAM_WEBHOOK_SECRET: MASTER, TELEGRAM_CALLBACK_KEYS: key }).webhookSecret).toBe(MASTER);
    expect(() => telegramSettingsFromEnv({ TELEGRAM_WEBHOOK_SECRET: 'short_secret', TELEGRAM_CALLBACK_KEYS: key })).toThrow(TelegramSettingsError);
    expect(() => telegramSettingsFromEnv({ TELEGRAM_WEBHOOK_SECRET: MASTER })).toThrow(TelegramSettingsError);
    expect(() => telegramSettingsFromEnv({ TELEGRAM_WEBHOOK_SECRET: `${MASTER}!`, TELEGRAM_CALLBACK_KEYS: key })).toThrow(TelegramSettingsError);
  });
});
