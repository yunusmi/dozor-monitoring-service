import { createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { telegramWebhookSecret } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { describe, expect, it } from 'vitest';
import { botOf, botOfPath, SECRET_HEADER, webhookGate, type WebhookKeys } from './secret.ts';
import { TelegramSettingsError, telegramSettingsFromEnv } from './settings.ts';

const MASTER = 'dz_tg_0123456789abcdefghijABCDEFGHIJ_-xyz';
const CHANNEL = '01890000-0000-7000-8000-0000000000a1';
const OTHER_CHANNEL = '01890000-0000-7000-8000-0000000000a2';
const key1 = randomBytes(32).toString('base64');
const key2 = randomBytes(32).toString('base64');
const KEYRING = parseKeyring(`k1:active:${key1}`);
const KEYS: WebhookKeys = { sharedBotSecret: MASTER, keyring: KEYRING };

function run(url: string, headers: Readonly<Record<string, string | readonly string[]>>, keys: WebhookKeys = KEYS) {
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
  webhookGate(keys)(request, response, () => (out.passed = true));
  return out;
}

describe('webhook secret (X-Telegram-Bot-Api-Secret-Token)', () => {
  it('the right secret of the shared bot passes', () => {
    expect(run('/api/v1/telegram/webhook/shared', { [SECRET_HEADER]: MASTER }).passed).toBe(true);
  });

  it('a missing, wrong, repeated header or a shared bot without TELEGRAM_WEBHOOK_SECRET is 401 unauthenticated, nothing passes', () => {
    for (const [headers, keys] of [
      [{}, KEYS],
      [{ [SECRET_HEADER]: `${MASTER}x` }, KEYS],
      [{ [SECRET_HEADER]: MASTER.slice(0, -1) }, KEYS],
      [{ [SECRET_HEADER]: [MASTER, MASTER] }, KEYS],
      [{ [SECRET_HEADER]: `${MASTER}, ${MASTER}` }, KEYS],
      [{ [SECRET_HEADER]: MASTER }, { ...KEYS, sharedBotSecret: null }],
      [{ [SECRET_HEADER]: '' }, { ...KEYS, sharedBotSecret: null }],
    ] as const) {
      const out = run('/api/v1/telegram/webhook/shared', headers, keys);
      expect(out.passed).toBe(false);
      expect(out.status).toBe(401);
      expect(JSON.parse(out.body)).toMatchObject({ error: { code: 'unauthenticated' } });
    }
  });

  it('T-301: a company bot has its own secret from the keyring, not from TELEGRAM_WEBHOOK_SECRET; one bot\'s secret opens no other path', () => {
    const derived = telegramWebhookSecret(KEYRING, CHANNEL).expose();
    expect(derived).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(run(`/api/v1/telegram/webhook/${CHANNEL}`, { [SECRET_HEADER]: derived }).passed).toBe(true);
    expect(run(`/api/v1/telegram/webhook/${CHANNEL.toUpperCase()}`, { [SECRET_HEADER]: derived }).passed).toBe(true);
    // without TELEGRAM_WEBHOOK_SECRET the company bots still work: their secrets need the keyring only
    expect(run(`/api/v1/telegram/webhook/${CHANNEL}`, { [SECRET_HEADER]: derived }, { ...KEYS, sharedBotSecret: null }).passed).toBe(true);
    expect(run(`/api/v1/telegram/webhook/${CHANNEL}`, { [SECRET_HEADER]: MASTER }).passed).toBe(false);
    expect(run(`/api/v1/telegram/webhook/${OTHER_CHANNEL}`, { [SECRET_HEADER]: derived }).passed).toBe(false);
    expect(run('/api/v1/telegram/webhook/shared', { [SECRET_HEADER]: derived }).passed).toBe(false);
    expect(run(`/api/v1/telegram/webhook/${CHANNEL}`, { [SECRET_HEADER]: [derived, derived] }).passed).toBe(false);
    expect(run(`/api/v1/telegram/webhook/${CHANNEL}`, {}).passed).toBe(false);
  });

  it('T-053 review I3: whoever knows TELEGRAM_WEBHOOK_SECRET cannot compute a company bot\'s secret any more', () => {
    // the T-053 derivation: HMAC(TELEGRAM_WEBHOOK_SECRET, "dozor/telegram-webhook/v1\n" + channel id)
    const old = createHmac('sha256', MASTER).update(`dozor/telegram-webhook/v1\n${CHANNEL}`).digest('base64url');
    expect(run(`/api/v1/telegram/webhook/${CHANNEL}`, { [SECRET_HEADER]: old }).passed).toBe(false);
  });

  it('rotation of ENCRYPTION_KEY: a webhook registered under the old active key passes until that key is removed', () => {
    const registered = telegramWebhookSecret(KEYRING, CHANNEL).expose();
    const switched = parseKeyring(`k1:decrypt:${key1},k2:active:${key2}`);
    const removed = parseKeyring(`k2:active:${key2}`);
    expect(run(`/api/v1/telegram/webhook/${CHANNEL}`, { [SECRET_HEADER]: registered }, { ...KEYS, keyring: switched }).passed).toBe(true);
    expect(run(`/api/v1/telegram/webhook/${CHANNEL}`, { [SECRET_HEADER]: registered }, { ...KEYS, keyring: removed }).passed).toBe(false);
  });

  it('a path the gate cannot read fails closed', () => {
    for (const url of ['/api/v1/telegram/webhook/other', '/api/v1/telegram/webhook/%E0%A4%A', '/api/v1/telegram/webhook', '/x'.repeat(200), undefined]) {
      expect(run(url ?? '', { [SECRET_HEADER]: MASTER }).passed, url).toBe(false);
    }
    expect(botOfPath('/API/V1/TELEGRAM/WEBHOOK/SHARED?x=1')).toBe('shared');
    expect(botOfPath(`/api/v1/telegram/webhook/${CHANNEL.toUpperCase()}/`)).toBe(CHANNEL);
    expect(botOfPath(undefined)).toBeNull();
    expect(botOf('Shared')).toBe('shared');
    for (const bad of ['', 'other', `${CHANNEL}x`, CHANNEL.slice(1)]) expect(botOf(bad)).toBeNull();
  });
});

describe('telegram settings of the API', () => {
  const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 3 + 1)).toString('base64');
  const key2b = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 5 + 2)).toString('base64');

  it('both optional and independent (T-301); Q-48: a secret shorter than 32 characters is refused', () => {
    expect(telegramSettingsFromEnv({})).toEqual({ sharedBotSecret: null, legacyCallbackKeys: [], botUsername: null });
    expect(telegramSettingsFromEnv({ TELEGRAM_WEBHOOK_SECRET: MASTER })).toEqual({ sharedBotSecret: MASTER, legacyCallbackKeys: [], botUsername: null });
    const legacy = telegramSettingsFromEnv({ TELEGRAM_CALLBACK_KEYS: `${key}, ${key2b}` });
    expect(legacy.sharedBotSecret).toBeNull();
    expect(legacy.legacyCallbackKeys.map((k) => k.toString('base64'))).toEqual([key, key2b]);
    expect(telegramSettingsFromEnv({ TELEGRAM_WEBHOOK_SECRET: '', TELEGRAM_CALLBACK_KEYS: '  ' })).toEqual({ sharedBotSecret: null, legacyCallbackKeys: [], botUsername: null });
  });

  it('TELEGRAM_BOT_USERNAME (T-302): the username of a bot, without @; unset or empty is null', () => {
    expect(telegramSettingsFromEnv({ TELEGRAM_BOT_USERNAME: 'dozor_bot' }).botUsername).toBe('dozor_bot');
    expect(telegramSettingsFromEnv({ TELEGRAM_BOT_USERNAME: 'DozorAlertsBot' }).botUsername).toBe('DozorAlertsBot');
    expect(telegramSettingsFromEnv({ TELEGRAM_BOT_USERNAME: `a${'b'.repeat(28)}bot` }).botUsername).toHaveLength(32);
    expect(telegramSettingsFromEnv({ TELEGRAM_BOT_USERNAME: '' }).botUsername).toBeNull();
    for (const bad of ['@dozor_bot', 'dozor', 'abot', `a${'b'.repeat(29)}bot`, '1dozor_bot', 'dozor-bot', 'dozor bot', 'dozor_bot/x', 'dozor_bot?start=x']) {
      expect(() => telegramSettingsFromEnv({ TELEGRAM_BOT_USERNAME: bad }), bad).toThrow(/^TELEGRAM_BOT_USERNAME:/);
    }
  });

  it('a bad value names the variable, never the value', () => {
    const secret = 'Sup3rSecretValue';
    for (const [env, name] of [
      [{ TELEGRAM_WEBHOOK_SECRET: 'short_secret' }, 'TELEGRAM_WEBHOOK_SECRET'],
      [{ TELEGRAM_WEBHOOK_SECRET: `${MASTER}!` }, 'TELEGRAM_WEBHOOK_SECRET'],
      [{ TELEGRAM_CALLBACK_KEYS: Buffer.from(secret).toString('base64') }, 'TELEGRAM_CALLBACK_KEYS'],
      [{ TELEGRAM_CALLBACK_KEYS: `${key},${secret}` }, 'TELEGRAM_CALLBACK_KEYS'],
      [{ TELEGRAM_CALLBACK_KEYS: Buffer.alloc(32, 7).toString('base64') }, 'TELEGRAM_CALLBACK_KEYS'],
      [{ TELEGRAM_CALLBACK_KEYS: Array.from({ length: 9 }, () => key).join(',') }, 'TELEGRAM_CALLBACK_KEYS'],
      [{ TELEGRAM_BOT_USERNAME: secret }, 'TELEGRAM_BOT_USERNAME'],
    ] as const) {
      let message = '';
      try {
        telegramSettingsFromEnv(env);
      } catch (error) {
        expect(error).toBeInstanceOf(TelegramSettingsError);
        message = error instanceof Error ? error.message : '';
      }
      expect(message.startsWith(`${name}:`), name).toBe(true);
      expect(message).not.toContain(secret);
    }
  });
});
