// 6-digit codes from email. A million variants: a plain hash would be reversed at once, so the stored form is an HMAC
// under a subkey of the keyring, bound to the purpose, the user and the address.
import { randomInt } from 'node:crypto';
import { encodeFields, equalBytes, utf8Bytes, uuidBytes } from '../internal/bytes.ts';
import { hmacSha256 } from '../internal/primitives.ts';
import { activeSubkey, type Keyring, subkeyOf } from '../keyring/keyring.ts';
import { Secret } from '../redact/secret.ts';

export const EMAIL_CODE_PURPOSES = ['verify-email', 'change-email', 'login'] as const;
export type EmailCodePurpose = (typeof EMAIL_CODE_PURPOSES)[number];

export interface EmailCodeContext {
  readonly purpose: EmailCodePurpose;
  readonly userId: string;
  /** The address the code was sent to, so that it cannot confirm another one. The letter case is ignored. */
  readonly email: string;
}

export interface IssuedEmailCode {
  readonly code: Secret<string>;
  /** `v1.<key id>.<base64url of HMAC-SHA256>`, at most 128 characters. */
  readonly stored: string;
}

const CODE = /^[0-9]{6}$/;
const STORED = /^v1\.([a-z0-9][a-z0-9_-]{0,31})\.([A-Za-z0-9_-]{43})$/;
const MAX_EMAIL_LENGTH = 320;

function macInput(context: EmailCodeContext, code: string): Buffer | null {
  const user = uuidBytes(context.userId);
  if (user === null || !EMAIL_CODE_PURPOSES.includes(context.purpose)) return null;
  if (typeof context.email !== 'string' || context.email.length > MAX_EMAIL_LENGTH) return null;
  const email = utf8Bytes(context.email.toLowerCase());
  if (email === null || email.length === 0) return null;
  return encodeFields([Buffer.from('dozor/email-code/v1'), Buffer.from(context.purpose), user, email, Buffer.from(code)]);
}

/** Throws TypeError for an invalid context. randomInt rejects out-of-range draws, so there is no modulo bias. */
export function issueEmailCode(keyring: Keyring, context: EmailCodeContext): IssuedEmailCode {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const input = macInput(context, code);
  if (input === null) throw new TypeError('invalid email code context');
  const mac = hmacSha256(activeSubkey(keyring, 'dozor/v1/mac/email-code'), input).toString('base64url');
  return { code: new Secret(code), stored: `v1.${keyring.activeKeyId}.${mac}` };
}

/**
 * Constant-time check of an untrusted code. False for anything malformed, never throws on untrusted input.
 * Expiry, the attempt limit and one-time use belong to the caller.
 */
export function verifyEmailCode(keyring: Keyring, context: EmailCodeContext, code: unknown, stored: unknown): boolean {
  if (typeof code !== 'string' || typeof stored !== 'string' || !CODE.test(code)) return false;
  const [, keyId, mac] = STORED.exec(stored) ?? [];
  const input = macInput(context, code);
  if (keyId === undefined || mac === undefined || input === null) return false;
  const key = subkeyOf(keyring, keyId, 'dozor/v1/mac/email-code');
  return key !== null && equalBytes(hmacSha256(key, input), Buffer.from(mac, 'base64url'));
}
