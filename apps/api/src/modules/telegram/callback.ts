// COPY of apps/worker/src/notifier/telegram/callback.ts (the API cannot import apps/worker); the shared test vector keeps them equal.
// The callback data of the «Беру» button: signed, single-purpose (ack only), bound to the company, the incident and, in a private chat,
// to the person the message was sent to. The worker signs it, the API (apps/api/src/modules/telegram/callback.ts, the same code and the
// same test vector) verifies it. Nothing is stored: the button can be pressed again, an ack is idempotent.
//
// Layout (Telegram allows 1..64 bytes of callback_data): base64url of 45 bytes = 60 characters
//   byte 0      kind: 0x01 ack in a chat of the company (any linked member may press), 0x02 ack in the private chat of one person
//   bytes 1-16  company id, bytes 17-32 incident id (the 16 bytes of the UUIDs)
//   bytes 33-44 the first 12 bytes of HMAC-SHA256(key, length-prefixed fields: DOMAIN, kind, company, incident, person or '')
// A forged or altered button fails the MAC; the MAC of a kind-2 button needs the id of the person, so it acks only as that person.
// TODO(T-053 follow-up): move to @dozor/crypto/hmac with a keyring label (dozor/v1/mac/telegram-callback) instead of TELEGRAM_CALLBACK_KEYS.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const CALLBACK_DOMAIN = 'dozor/telegram-callback/v1';
export const CALLBACK_KEY_BYTES = 32;
const MAC_BYTES = 12;
const DATA_BYTES = 1 + 16 + 16 + MAC_BYTES;
/** base64url of DATA_BYTES, without padding. */
export const CALLBACK_DATA_LENGTH = 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export const CALLBACK_KINDS = { chat: 0x01, personal: 0x02 } as const;
export type CallbackKind = keyof typeof CALLBACK_KINDS;

export interface CallbackClaim {
  readonly kind: CallbackKind;
  readonly orgId: string;
  readonly incidentId: string;
}

/** A signed claim: what the button says before the MAC is checked. */
export interface DecodedCallback extends CallbackClaim {
  readonly mac: Buffer;
}

function uuidBytes(id: string): Buffer {
  const lower = id.toLowerCase();
  if (!UUID.test(lower)) throw new TypeError('not a UUID');
  return Buffer.from(lower.replaceAll('-', ''), 'hex');
}

function uuidText(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function field(value: Buffer | string): Buffer[] {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return [length, bytes];
}

function macOf(key: Buffer, claim: CallbackClaim, userId: string | null): Buffer {
  const kind = Buffer.from([CALLBACK_KINDS[claim.kind]]);
  const fields = [CALLBACK_DOMAIN, kind, uuidBytes(claim.orgId), uuidBytes(claim.incidentId), userId === null ? '' : uuidBytes(userId)].flatMap(field);
  return createHmac('sha256', key).update(Buffer.concat(fields)).digest().subarray(0, MAC_BYTES);
}

function checkKey(key: Buffer): void {
  if (key.length !== CALLBACK_KEY_BYTES) throw new RangeError(`a callback key is ${CALLBACK_KEY_BYTES} bytes`);
}

/**
 * The callback data of a button. `userId`: the person of a private chat (kind personal), null for a chat of the company (kind chat).
 * Signed with the first key (the current one).
 */
export function signCallback(keys: readonly Buffer[], claim: CallbackClaim, userId: string | null): string {
  const key = keys[0];
  if (key === undefined) throw new RangeError('no callback key');
  checkKey(key);
  if ((claim.kind === 'personal') !== (userId !== null)) throw new TypeError('a personal button names its person, a chat button none');
  const data = Buffer.concat([Buffer.from([CALLBACK_KINDS[claim.kind]]), uuidBytes(claim.orgId), uuidBytes(claim.incidentId), macOf(key, claim, userId)]);
  return data.toString('base64url');
}

/** The claim of untrusted callback data, NOT verified yet. Null for anything that is not a button of ours. Never throws. */
export function decodeCallback(data: unknown): DecodedCallback | null {
  if (typeof data !== 'string' || data.length !== CALLBACK_DATA_LENGTH || !BASE64URL.test(data)) return null;
  const bytes = Buffer.from(data, 'base64url');
  if (bytes.length !== DATA_BYTES || bytes.toString('base64url') !== data) return null;
  const kindByte = bytes[0];
  const kind: CallbackKind | null = kindByte === CALLBACK_KINDS.chat ? 'chat' : kindByte === CALLBACK_KINDS.personal ? 'personal' : null;
  if (kind === null) return null;
  return { kind, orgId: uuidText(bytes.subarray(1, 17)), incidentId: uuidText(bytes.subarray(17, 33)), mac: Buffer.from(bytes.subarray(33)) };
}

/** True when one of `keys` signed the claim for `userId` (null for a chat button). Constant time per key; never throws. */
export function verifyCallback(keys: readonly Buffer[], decoded: DecodedCallback, userId: string | null): boolean {
  if ((decoded.kind === 'personal') !== (userId !== null)) return false;
  if (userId !== null && !UUID.test(userId.toLowerCase())) return false;
  let ok = false;
  for (const key of keys) {
    if (key.length !== CALLBACK_KEY_BYTES) continue;
    const expected = macOf(key, decoded, userId);
    // every key is compared, also after a match: the time does not tell which key signed
    if (decoded.mac.length === expected.length && timingSafeEqual(decoded.mac, expected)) ok = true;
  }
  return ok;
}
