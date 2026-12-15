// The callback data of the «Беру» button of a Telegram message (T-301; T-053 had a copy of this codec in the worker and in the API).
// Signed by the worker, checked by the API; nothing is stored: the button can be pressed again, an ack is idempotent. Single-purpose
// (ack only), bound to the company, the incident and, in a private chat, to the person the message was sent to.
//
// Layout (Telegram allows 1..64 bytes of callback_data): base64url of 45 bytes = 60 characters
//   byte 0      format and kind: 0x11 chat of the company (any linked member may press), 0x12 private chat of one person (T-301, keyring);
//               0x01 / 0x02 the same kinds of the T-053 format (LEGACY, keys of TELEGRAM_CALLBACK_KEYS, see below)
//   bytes 1-16  company id, bytes 17-32 incident id (the 16 bytes of the UUIDs)
//   bytes 33-44 the first 12 bytes of HMAC-SHA256(key, length-prefixed fields: domain, byte 0, company, incident, person or nothing)
// A forged or altered button fails the MAC; the MAC of a personal button needs the id of the person, so it acks only as that person.
//
// Keys. The T-301 format is signed under the subkey dozor/v1/mac/telegram-callback of the active keyring key and verified under the
// subkey of every key of the keyring (rotation of ENCRYPTION_KEY, keyring.ts: a button signed before a switch still verifies until its
// key is removed in step 4; then it answers «Кнопка недействительна» and the person acks in the app).
//
// LEGACY (rolling deploy of T-301): buttons already sent by a worker of T-053 carry the old format and a MAC under a key of
// TELEGRAM_CALLBACK_KEYS. The API passes those keys as `legacyKeys` while the variable is still set; they verify the old format only,
// and the keyring verifies the new format only (no button of one format passes under the keys of the other). Removing the variable from
// the API ends them; the branch is deleted with it (DECISIONS T-301).
import { encodeFields, equalBytes, uuidBytes } from '../internal/bytes.ts';
import { hmacSha256 } from '../internal/primitives.ts';
import { activeSubkey, type Keyring, subkeyOf } from '../keyring/keyring.ts';

const LABEL = 'dozor/v1/mac/telegram-callback';
const DOMAIN = Buffer.from('dozor/telegram-callback/v2');
const LEGACY_DOMAIN = Buffer.from('dozor/telegram-callback/v1');
const MAC_BYTES = 12;
const DATA_BYTES = 1 + 16 + 16 + MAC_BYTES;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** base64url of the 45 bytes, without padding. */
export const TELEGRAM_CALLBACK_DATA_LENGTH = 60;
/** Length of a key of TELEGRAM_CALLBACK_KEYS (LEGACY, T-053). */
export const TELEGRAM_CALLBACK_LEGACY_KEY_BYTES = 32;

const KINDS = { chat: 0x11, personal: 0x12 } as const;
const LEGACY_KINDS = { chat: 0x01, personal: 0x02 } as const;

export type TelegramCallbackKind = keyof typeof KINDS;
/** `keyring`: signed under the keyring (T-301); `legacy`: a button of a T-053 worker, verified only with the legacy keys. */
export type TelegramCallbackFormat = 'keyring' | 'legacy';

export interface TelegramCallbackClaim {
  readonly kind: TelegramCallbackKind;
  readonly orgId: string;
  readonly incidentId: string;
}

/** What the button says before the MAC is checked. */
export interface DecodedTelegramCallback extends TelegramCallbackClaim {
  readonly format: TelegramCallbackFormat;
  readonly mac: Buffer;
}

function uuidText(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function kindByte(format: TelegramCallbackFormat, kind: TelegramCallbackKind): number {
  return (format === 'keyring' ? KINDS : LEGACY_KINDS)[kind];
}

/** The MAC input, or null when an id is not a UUID (then nothing verifies). */
function macInput(format: TelegramCallbackFormat, claim: TelegramCallbackClaim, userId: string | null): Buffer | null {
  const org = uuidBytes(claim.orgId);
  const incident = uuidBytes(claim.incidentId);
  const person = userId === null ? Buffer.alloc(0) : uuidBytes(userId);
  if (org === null || incident === null || person === null) return null;
  return encodeFields([format === 'keyring' ? DOMAIN : LEGACY_DOMAIN, Buffer.from([kindByte(format, claim.kind)]), org, incident, person]);
}

/**
 * The callback data of a button, under the active keyring key. `userId`: the person of a private chat (kind personal), null for a chat
 * of the company (kind chat). Throws TypeError for an id that is not a UUID or a person given to the wrong kind of button.
 */
export function signTelegramCallback(keyring: Keyring, claim: TelegramCallbackClaim, userId: string | null): string {
  if (claim.kind !== 'chat' && claim.kind !== 'personal') throw new TypeError('a button is of kind chat or personal');
  if ((claim.kind === 'personal') !== (userId !== null)) throw new TypeError('a personal button names its person, a chat button none');
  const org = uuidBytes(claim.orgId);
  const incident = uuidBytes(claim.incidentId);
  const input = macInput('keyring', claim, userId);
  if (org === null || incident === null || input === null) throw new TypeError('the ids of a button are UUIDs');
  const mac = hmacSha256(activeSubkey(keyring, LABEL), input).subarray(0, MAC_BYTES);
  return Buffer.concat([Buffer.from([KINDS[claim.kind]]), org, incident, mac]).toString('base64url');
}

/** The claim of untrusted callback data, NOT verified yet. Null for anything that is not a button of ours. Never throws. */
export function decodeTelegramCallback(data: unknown): DecodedTelegramCallback | null {
  if (typeof data !== 'string' || data.length !== TELEGRAM_CALLBACK_DATA_LENGTH || !BASE64URL.test(data)) return null;
  const bytes = Buffer.from(data, 'base64url');
  if (bytes.length !== DATA_BYTES || bytes.toString('base64url') !== data) return null;
  let found: { format: TelegramCallbackFormat; kind: TelegramCallbackKind } | null = null;
  for (const format of ['keyring', 'legacy'] as const) {
    for (const kind of ['chat', 'personal'] as const) if (bytes[0] === kindByte(format, kind)) found = { format, kind };
  }
  if (found === null) return null;
  return { ...found, orgId: uuidText(bytes.subarray(1, 17)), incidentId: uuidText(bytes.subarray(17, 33)), mac: Buffer.from(bytes.subarray(33)) };
}

/**
 * True when the claim was signed for `userId` (null for a chat button): a keyring button under any key of the keyring, a legacy button
 * under any of `legacyKeys` (TELEGRAM_CALLBACK_KEYS while the API still has it; keys of another length are skipped). Every key is
 * compared, also after a match, so the time does not tell which key signed. False for anything malformed; never throws.
 */
export function verifyTelegramCallback(
  keyring: Keyring,
  decoded: DecodedTelegramCallback,
  userId: string | null,
  legacyKeys: readonly Uint8Array[] = [],
): boolean {
  if ((decoded.kind === 'personal') !== (userId !== null)) return false;
  if (!(decoded.mac instanceof Uint8Array) || decoded.mac.length !== MAC_BYTES) return false;
  if (decoded.format !== 'keyring' && decoded.format !== 'legacy') return false;
  if (decoded.kind !== 'chat' && decoded.kind !== 'personal') return false;
  const input = macInput(decoded.format, decoded, userId);
  if (input === null) return false;
  let ok = false;
  if (decoded.format === 'keyring') {
    for (const keyId of keyring.keyIds) {
      const key = subkeyOf(keyring, keyId, LABEL);
      if (key !== null && equalBytes(hmacSha256(key, input).subarray(0, MAC_BYTES), decoded.mac)) ok = true;
    }
    return ok;
  }
  for (const key of legacyKeys) {
    if (!(key instanceof Uint8Array) || key.length !== TELEGRAM_CALLBACK_LEGACY_KEY_BYTES) continue;
    if (equalBytes(hmacSha256(key, input).subarray(0, MAC_BYTES), decoded.mac)) ok = true;
  }
  return ok;
}
