// The webhook secret of a company Telegram bot (T-301): derived per channel under the keyring label dozor/v1/mac/telegram-webhook.
import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseKeyring } from '../keyring/index.ts';
import { TELEGRAM_WEBHOOK_SECRET_LENGTH, telegramWebhookSecret, verifyTelegramSecretToken, verifyTelegramWebhookSecret } from './index.ts';

const CHANNEL = '01890000-0000-7000-8000-0000000000a1';
const OTHER = '01890000-0000-7000-8000-0000000000a2';
const key1 = randomBytes(32).toString('base64');
const key2 = randomBytes(32).toString('base64');
const onlyK1 = parseKeyring(`k1:active:${key1}`);

describe('telegramWebhookSecret', () => {
  // Part of the registered webhooks: a change makes every company bot's webhook refuse until it is registered again.
  it('known answer: base64url of HMAC-SHA256 under HKDF(master, "dozor/crypto/v1", "dozor/v1/mac/telegram-webhook") of the fields', () => {
    const master = createHash('sha256').update('dozor test fixture').digest();
    const fixed = parseKeyring(`k1:active:${master.toString('base64')}`);
    const subkey = Buffer.from(hkdfSync('sha256', master, Buffer.from('dozor/crypto/v1'), Buffer.from('dozor/v1/mac/telegram-webhook'), 32));
    const field = (bytes: Buffer): Buffer => Buffer.concat([u32(bytes.length), bytes]);
    const input = Buffer.concat([field(Buffer.from('dozor/telegram-webhook/v2')), field(Buffer.from(CHANNEL.replaceAll('-', ''), 'hex'))]);
    const expected = createHmac('sha256', subkey).update(input).digest('base64url');
    expect(telegramWebhookSecret(fixed, CHANNEL).expose()).toBe(expected);
    expect(expected).toHaveLength(TELEGRAM_WEBHOOK_SECRET_LENGTH);
  });

  it('one secret per channel, in the alphabet Telegram allows, also usable by the shared-bot check (32..256 characters)', () => {
    const secret = telegramWebhookSecret(onlyK1, CHANNEL);
    expect(secret.expose()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secret.expose()).not.toBe(telegramWebhookSecret(onlyK1, OTHER).expose());
    expect(telegramWebhookSecret(onlyK1, CHANNEL.toUpperCase()).expose()).toBe(secret.expose());
    expect(verifyTelegramSecretToken(secret.expose(), secret)).toBe(true);
    // a Secret: it does not show in a log line or JSON
    expect(JSON.stringify({ secret })).not.toContain(secret.expose());
  });

  it('depends on the key: another keyring gives another secret', () => {
    expect(telegramWebhookSecret(onlyK1, CHANNEL).expose()).not.toBe(telegramWebhookSecret(parseKeyring(`k1:active:${key2}`), CHANNEL).expose());
  });

  it('refuses a channel id that is not a UUID', () => {
    for (const bad of ['shared', '', 'x'.repeat(36), '00000000-0000-0000-0000-000000000000']) expect(() => telegramWebhookSecret(onlyK1, bad)).toThrow(TypeError);
  });
});

describe('verifyTelegramWebhookSecret', () => {
  it('accepts the secret of the channel only', () => {
    const secret = telegramWebhookSecret(onlyK1, CHANNEL).expose();
    expect(verifyTelegramWebhookSecret(onlyK1, CHANNEL, secret)).toBe(true);
    expect(verifyTelegramWebhookSecret(onlyK1, CHANNEL.toUpperCase(), secret)).toBe(true);
    expect(verifyTelegramWebhookSecret(onlyK1, OTHER, secret)).toBe(false);
    for (let i = 0; i < secret.length; i += 1) {
      const other = secret[i] === 'a' ? 'b' : 'a';
      expect(verifyTelegramWebhookSecret(onlyK1, CHANNEL, secret.slice(0, i) + other + secret.slice(i + 1))).toBe(false);
    }
    for (const wrong of [secret.slice(1), `${secret}x`, ` ${secret}`, `${secret}, ${secret}`, 'x'.repeat(100_000)]) {
      expect(verifyTelegramWebhookSecret(onlyK1, CHANNEL, wrong)).toBe(false);
    }
  });

  it('rotation: a secret registered under the old active key passes at every step until the key is removed', () => {
    const before = telegramWebhookSecret(onlyK1, CHANNEL).expose();
    const added = parseKeyring(`k1:active:${key1},k2:decrypt:${key2}`);
    const switched = parseKeyring(`k1:decrypt:${key1},k2:active:${key2}`);
    const removed = parseKeyring(`k2:active:${key2}`);
    expect(verifyTelegramWebhookSecret(added, CHANNEL, before)).toBe(true);
    expect(verifyTelegramWebhookSecret(switched, CHANNEL, before)).toBe(true);
    expect(verifyTelegramWebhookSecret(removed, CHANNEL, before)).toBe(false);
    const after = telegramWebhookSecret(switched, CHANNEL).expose();
    expect(after).not.toBe(before);
    expect(verifyTelegramWebhookSecret(removed, CHANNEL, after)).toBe(true);
    // an instance still on step 1 accepts what a switched one registered
    expect(verifyTelegramWebhookSecret(added, CHANNEL, after)).toBe(true);
  });

  it('false for anything malformed, never throws', () => {
    const secret = telegramWebhookSecret(onlyK1, CHANNEL).expose();
    for (const received of [undefined, null, '', 1, {}, [secret], telegramWebhookSecret(onlyK1, CHANNEL)]) {
      expect(verifyTelegramWebhookSecret(onlyK1, CHANNEL, received)).toBe(false);
    }
    for (const channel of [undefined, null, 'shared', 42, {}, '00000000-0000-0000-0000-000000000000']) {
      expect(verifyTelegramWebhookSecret(onlyK1, channel, secret)).toBe(false);
    }
  });
});

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}
