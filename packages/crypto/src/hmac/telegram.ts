// The secret of the Telegram webhook: set with setWebhook, returned in X-Telegram-Bot-Api-Secret-Token.
//
// A company bot (T-301): the secret_token of the webhook of channel C (path /api/v1/telegram/webhook/C) is
//   base64url(HMAC-SHA256(subkey dozor/v1/mac/telegram-webhook of the active keyring key, length-prefixed fields: domain, the 16 bytes of C)),
// 43 characters, not stored. It is NOT derived from TELEGRAM_WEBHOOK_SECRET (T-053), which Telegram sends as the header of every
// update of the shared bot: whoever sees one of those headers could have computed the secret of every company bot. A check accepts the
// secret under any key of the keyring: a webhook registered before a switch of the active key still passes; once its key is removed
// (keyring.ts step 4) it is refused until the channel is registered again (saved with its config, or tested).
import { randomBytes } from 'node:crypto';
import { base62, encodeFields, equalBytes, uuidBytes } from '../internal/bytes.ts';
import { hmacSha256, sha256 } from '../internal/primitives.ts';
import { activeSubkey, type Keyring, subkeyOf } from '../keyring/keyring.ts';
import { exposeText, Secret } from '../redact/secret.ts';

const WEBHOOK_LABEL = 'dozor/v1/mac/telegram-webhook';
const WEBHOOK_DOMAIN = Buffer.from('dozor/telegram-webhook/v2');
/** Length of the secret of a company bot's webhook (base64url of 32 bytes). */
export const TELEGRAM_WEBHOOK_SECRET_LENGTH = 43;

/** Telegram allows 1-256 characters of this alphabet; shorter than 32 is refused here as guessable. */
const EXPECTED = /^[A-Za-z0-9_-]{32,256}$/;
const MAX_RECEIVED_LENGTH = 256;

/** 256 random bits in the alphabet of Telegram. */
export function generateTelegramSecretToken(): Secret<string> {
  return new Secret(`dz_tg_${base62(randomBytes(32), 43)}`);
}

/** Constant time. False for a missing or repeated header and for an unusable expected secret, never throws. */
export function verifyTelegramSecretToken(received: unknown, expected: Secret<string>): boolean {
  const secret = exposeText(expected);
  if (secret === null || !EXPECTED.test(secret)) return false;
  if (typeof received !== 'string' || received.length > MAX_RECEIVED_LENGTH) return false;
  // Hashes have equal lengths, so the length of the secret does not show in the time either.
  return equalBytes(sha256(received), sha256(secret));
}

/** The secret_token for setWebhook of the bot of telegram channel `channelId`, under the active key. Throws TypeError for a non-UUID. */
export function telegramWebhookSecret(keyring: Keyring, channelId: string): Secret<string> {
  const channel = uuidBytes(channelId);
  if (channel === null) throw new TypeError('a telegram channel id is a UUID');
  return new Secret(hmacSha256(activeSubkey(keyring, WEBHOOK_LABEL), encodeFields([WEBHOOK_DOMAIN, channel])).toString('base64url'));
}

/**
 * Whether `received` (the header Telegram sent) is the secret of the webhook of `channelId` under any key of the keyring. Every key is
 * compared, also after a match. False for a missing, repeated or malformed header and a channel id that is not a UUID; never throws.
 */
export function verifyTelegramWebhookSecret(keyring: Keyring, channelId: unknown, received: unknown): boolean {
  const channel = uuidBytes(channelId);
  if (channel === null || typeof received !== 'string' || received.length > MAX_RECEIVED_LENGTH) return false;
  const input = encodeFields([WEBHOOK_DOMAIN, channel]);
  const got = sha256(received);
  let ok = false;
  for (const keyId of keyring.keyIds) {
    const key = subkeyOf(keyring, keyId, WEBHOOK_LABEL);
    if (key !== null && equalBytes(got, sha256(hmacSha256(key, input).toString('base64url')))) ok = true;
  }
  return ok;
}
