// The secret of the Telegram webhook: set with setWebhook, returned in X-Telegram-Bot-Api-Secret-Token.
import { randomBytes } from 'node:crypto';
import { base62, equalBytes } from '../internal/bytes.ts';
import { sha256 } from '../internal/primitives.ts';
import { exposeText, Secret } from '../redact/secret.ts';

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
