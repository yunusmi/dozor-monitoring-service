// The code of a «Подключить Telegram» link (T-302): https://t.me/<bot>?start=<code>. Issued by the API to a signed-in person
// (POST /api/v1/me/telegram/link), sent back by Telegram as `/start <code>` from the person's private chat with the shared bot; the
// webhook then links that Telegram account to the person named in the code. Single-purpose (its own keyring label and domain), bound to
// the person, expires. Single use is NOT a property of the code: the API keeps a ledger of issued and used links (apps/api telegram
// link.ts); `linkId` is the key of that ledger.
//
// Layout (Telegram allows 1..64 characters of [A-Za-z0-9_-] in a start parameter): base64url of 45 bytes = 60 characters
//   byte 0      format 0x31 (link code, v1)
//   bytes 1-16  the person (the 16 bytes of the user id)
//   bytes 17-24 the link id: 8 random bytes, unique per issue (the ledger key)
//   bytes 25-28 expiry, unix seconds, uint32 big endian
//   bytes 29-44 the first 16 bytes of HMAC-SHA256(subkey dozor/v1/mac/telegram-link, length-prefixed fields: domain, byte 0, person,
//               link id, expiry)
// A forged or altered code fails the MAC: nobody without the keyring can name another person, another link id or a later expiry.
//
// Keys. Signed under the active keyring key and verified under every key of the keyring (rotation of ENCRYPTION_KEY, keyring.ts): a code
// issued before a switch still verifies until its key is removed. Codes live minutes, so a rotation never meets a usable one in practice.
import { randomBytes } from 'node:crypto';
import { encodeFields, equalBytes, uuidBytes } from '../internal/bytes.ts';
import { hmacSha256 } from '../internal/primitives.ts';
import { activeSubkey, type Keyring, subkeyOf } from '../keyring/keyring.ts';
import { Secret } from '../redact/secret.ts';

const LABEL = 'dozor/v1/mac/telegram-link';
const DOMAIN = Buffer.from('dozor/telegram-link/v1');
const FORMAT = 0x31;
const LINK_ID_BYTES = 8;
const MAC_BYTES = 16;
const CODE_BYTES = 1 + 16 + LINK_ID_BYTES + 4 + MAC_BYTES;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_SECONDS = 2 ** 32 - 1;

/** base64url of the 45 bytes, without padding; within the 64 characters of a Telegram start parameter. */
export const TELEGRAM_LINK_CODE_LENGTH = 60;
/** The longest life a code may have; a longer one is refused when signed and when verified (a code is a bearer credential). */
export const TELEGRAM_LINK_MAX_TTL_MS = 24 * 60 * 60_000;

export interface TelegramLinkIssue {
  /** The start parameter. A bearer credential until it is used or expires: never logged or stored. */
  readonly code: Secret<string>;
  /** 16 lower-case hex characters; not secret (the code needs the MAC too). */
  readonly linkId: string;
  /** Whole seconds: exactly the expiry the code carries. */
  readonly expiresAtMs: number;
}

export type TelegramLinkCheck =
  | { readonly status: 'valid'; readonly userId: string; readonly linkId: string; readonly expiresAtMs: number }
  /** Signed by us for `userId`, but at or after its expiry. */
  | { readonly status: 'expired'; readonly userId: string; readonly linkId: string }
  /** Anything else: malformed, forged, altered, signed under a key no longer in the keyring, an impossible expiry. */
  | { readonly status: 'invalid' };

const INVALID: TelegramLinkCheck = { status: 'invalid' };

function uuidText(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function macInput(user: Uint8Array, linkId: Uint8Array, expiry: Uint8Array): Buffer {
  return encodeFields([DOMAIN, Buffer.from([FORMAT]), user, linkId, expiry]);
}

/**
 * A new code for `userId`, valid for `ttlMs` from `nowMs` (the expiry is rounded down to a whole second). `random`: the link id, for
 * tests only (8 bytes). Throws TypeError for a user id that is not a UUID, a TTL outside (0, TELEGRAM_LINK_MAX_TTL_MS] or a time that
 * is not a finite number.
 */
export function signTelegramLinkCode(
  keyring: Keyring,
  input: { readonly userId: string; readonly nowMs: number; readonly ttlMs: number },
  random: Uint8Array = randomBytes(LINK_ID_BYTES),
): TelegramLinkIssue {
  const user = uuidBytes(input.userId);
  if (user === null) throw new TypeError('the person of a link code is a UUID');
  if (!Number.isFinite(input.nowMs) || input.nowMs < 0) throw new TypeError('the time of a link code is a finite number');
  if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0 || input.ttlMs > TELEGRAM_LINK_MAX_TTL_MS) throw new TypeError('the life of a link code is 1 ms..24 h');
  if (!(random instanceof Uint8Array) || random.length !== LINK_ID_BYTES) throw new TypeError(`a link id is ${LINK_ID_BYTES} bytes`);
  const seconds = Math.floor((input.nowMs + input.ttlMs) / 1000);
  if (seconds <= Math.floor(input.nowMs / 1000) || seconds > MAX_SECONDS) throw new TypeError('the expiry of a link code is out of range');
  const linkId = Buffer.from(random);
  const expiry = Buffer.alloc(4);
  expiry.writeUInt32BE(seconds);
  const mac = hmacSha256(activeSubkey(keyring, LABEL), macInput(user, linkId, expiry)).subarray(0, MAC_BYTES);
  const code = Buffer.concat([Buffer.from([FORMAT]), user, linkId, expiry, mac]).toString('base64url');
  return { code: new Secret(code), linkId: linkId.toString('hex'), expiresAtMs: seconds * 1000 };
}

/**
 * Checks untrusted start parameter `code` at `nowMs`: the MAC under every key of the keyring (every key is compared, also after a match),
 * then the expiry (valid while `nowMs` is before it; an expiry further than TELEGRAM_LINK_MAX_TTL_MS ahead is invalid). `expired` is
 * reported only for a code we signed. Never throws; a time that is not a finite number makes every code invalid.
 */
export function verifyTelegramLinkCode(keyring: Keyring, code: unknown, nowMs: number): TelegramLinkCheck {
  if (typeof code !== 'string' || code.length !== TELEGRAM_LINK_CODE_LENGTH || !BASE64URL.test(code)) return INVALID;
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return INVALID;
  const bytes = Buffer.from(code, 'base64url');
  if (bytes.length !== CODE_BYTES || bytes.toString('base64url') !== code || bytes[0] !== FORMAT) return INVALID;
  const user = bytes.subarray(1, 17);
  const linkId = bytes.subarray(17, 17 + LINK_ID_BYTES);
  const expiry = bytes.subarray(17 + LINK_ID_BYTES, 21 + LINK_ID_BYTES);
  const mac = bytes.subarray(21 + LINK_ID_BYTES);
  const userId = uuidText(user);
  if (uuidBytes(userId) === null) return INVALID;
  const input = macInput(user, linkId, expiry);
  let ok = false;
  for (const keyId of keyring.keyIds) {
    const key = subkeyOf(keyring, keyId, LABEL);
    if (key !== null && equalBytes(hmacSha256(key, input).subarray(0, MAC_BYTES), mac)) ok = true;
  }
  if (!ok) return INVALID;
  const expiresAtMs = expiry.readUInt32BE() * 1000;
  if (expiresAtMs - nowMs > TELEGRAM_LINK_MAX_TTL_MS) return INVALID;
  const id = linkId.toString('hex');
  if (nowMs >= expiresAtMs) return { status: 'expired', userId, linkId: id };
  return { status: 'valid', userId, linkId: id, expiresAtMs };
}
