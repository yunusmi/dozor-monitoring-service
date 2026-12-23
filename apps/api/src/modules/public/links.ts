// Tokens of the links in subscription mails. A token never reaches a log.
//
// v2 (T-270, issued since): `v2.<payload>.<secret>`, payload = purpose (1 byte), company id, page id, subscriber id (16 bytes each),
// secret = 32 bytes; both base64url, canonical. The API checks a v2 token against the HASH stored on the subscriber (migration 0004-12),
// never against a key, so a link outlives any change of STATUS_LINK_KEYS and any rename of the page's slug (the page is found by
// company and page id of the token, not by the slug of the path). Only hashes are stored (SHA-256 under the domain HASH_DOMAIN of the
// whole token), compared in constant time; a hash of one purpose sits in the column of that purpose only.
//   - confirm: the secret is random. The hash and its issue time are written by the subscribe request (`subscribers.confirm_hash`,
//     `confirm_issued_at`): the newest request's link is the only one that confirms (an older mail of the same pending address answers
//     token_invalid, as the newest choice of components wins); it expires after CONFIRM_TTL_SECONDS; a stop clears it.
//   - unsubscribe: the secret is HMAC-SHA256 under the first key of STATUS_LINK_KEYS of the payload, so the worker, which mails it with
//     every update, makes the same link again without storing it. Its hash is written to `unsubscribe_links` (one row per hash, the
//     newest UNSUBSCRIBE_HASHES of a subscriber kept) in the transaction that precedes the mail, so a link is checkable before it leaves.
//     A new first key adds one more hash per subscriber; hashes of earlier keys stay, so their links keep working after the key is gone.
//     It does not expire.
// v1 (T-090 to T-270, verify only): `v1.<payload>.<mac>`, payload = purpose, page id, subscriber id, issue time (seconds), MAC =
// HMAC-SHA256 under a key of STATUS_LINK_KEYS (PROVISIONAL name, Q-24: comma-separated canonical base64 keys of at least 32 bytes,
// all verify; readLinkKeys). Links of mails sent before T-270 keep working while the key that signed them is listed; they are
// found by the slug of the path.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isWeakKey } from '@dozor/crypto/keyring';

export const LINK_PURPOSES = { confirm: 1, unsubscribe: 2 } as const;
export type LinkPurpose = keyof typeof LINK_PURPOSES;

export interface LinkClaims {
  readonly purpose: LinkPurpose;
  readonly pageId: string;
  readonly subscriberId: string;
  /** Seconds since the epoch. */
  readonly issuedAt: number;
}

const DOMAIN = Buffer.from('dozor/status-link/v1\n');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN = /^v1\.([A-Za-z0-9_-]{55})\.([A-Za-z0-9_-]{43})$/;
const MIN_KEY_BYTES = 32;
const MAX_KEYS = 4;

export class LinkKeyError extends Error {
  override readonly name = 'LinkKeyError';
}

/**
 * The keys of STATUS_LINK_KEYS; null when the variable is not set. Each key is the canonical base64 of at least MIN_KEY_BYTES bytes
 * (padding included, as `openssl rand -base64 32` prints it): Buffer.from skips what it cannot decode, so `abc!def` or a key cut in
 * half would otherwise become a shorter key without a word. A key that is not random bytes (a placeholder, a padded or a typed
 * password: isWeakKey) is refused too: the rules of the keyring of @dozor/crypto. The worker's copy has the same rules
 * (apps/worker/src/notifier/status/links.ts). The message names the variable and the position of the key, never a value.
 */
export function readLinkKeys(value: string | undefined): Buffer[] | null {
  if (value === undefined || value.trim() === '') return null;
  const parts = value.split(',');
  if (parts.length > MAX_KEYS) throw new LinkKeyError(`STATUS_LINK_KEYS: at most ${String(MAX_KEYS)} keys`);
  return parts.map((part, index) => {
    const text = part.trim();
    const key = Buffer.from(text, 'base64');
    if (text === '' || key.toString('base64') !== text) throw new LinkKeyError(`STATUS_LINK_KEYS: key ${String(index + 1)} is not canonical base64`);
    if (key.length < MIN_KEY_BYTES) throw new LinkKeyError(`STATUS_LINK_KEYS: key ${String(index + 1)} is shorter than ${String(MIN_KEY_BYTES)} bytes`);
    if (isWeakKey(key)) throw new LinkKeyError(`STATUS_LINK_KEYS: key ${String(index + 1)} is not random (openssl rand -base64 32)`);
    return key;
  });
}

const uuidBytes = (id: string): Buffer | null => (UUID.test(id) ? Buffer.from(id.replaceAll('-', ''), 'hex') : null);
const uuidText = (bytes: Buffer): string => {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
const mac = (key: Buffer, payload: Buffer): Buffer => createHmac('sha256', key).update(DOMAIN).update(payload).digest();

export function signLink(keys: readonly Buffer[], claims: LinkClaims): string {
  const [key] = keys;
  const page = uuidBytes(claims.pageId);
  const subscriber = uuidBytes(claims.subscriberId);
  if (key === undefined || page === null || subscriber === null || !Number.isSafeInteger(claims.issuedAt) || claims.issuedAt < 0) {
    throw new TypeError('a link needs a key, two ids and a time');
  }
  const payload = Buffer.alloc(41);
  payload[0] = LINK_PURPOSES[claims.purpose];
  page.copy(payload, 1);
  subscriber.copy(payload, 17);
  payload.writeBigUInt64BE(BigInt(claims.issuedAt), 33);
  return `v1.${payload.toString('base64url')}.${mac(key, payload).toString('base64url')}`;
}

/** The claims of a genuine token of `purpose`, else null. Never throws on untrusted input; expiry is the caller's. */
export function readLink(keys: readonly Buffer[], token: unknown, purpose: LinkPurpose): LinkClaims | null {
  if (typeof token !== 'string') return null;
  const [, body, sig] = TOKEN.exec(token) ?? [];
  if (body === undefined || sig === undefined) return null;
  const payload = Buffer.from(body, 'base64url');
  const given = Buffer.from(sig, 'base64url');
  if (payload.length !== 41 || given.length !== 32) return null;
  const genuine = keys.some((key) => timingSafeEqual(mac(key, payload), given));
  if (!genuine || payload[0] !== LINK_PURPOSES[purpose]) return null;
  const issuedAt = Number(payload.readBigUInt64BE(33));
  if (!Number.isSafeInteger(issuedAt)) return null;
  return { purpose, pageId: uuidText(payload.subarray(1, 17)), subscriberId: uuidText(payload.subarray(17, 33)), issuedAt };
}

// ---- v2 (T-270) ----------------------------------------------------------------------------------------------------------------------

const DOMAIN_V2 = Buffer.from('dozor/status-link/v2\n');
const HASH_DOMAIN = Buffer.from('dozor/status-link/v2/hash\n');
const TOKEN_V2 = /^v2\.([A-Za-z0-9_-]{66})\.([A-Za-z0-9_-]{43})$/;
const PAYLOAD_V2_BYTES = 49;
const SECRET_BYTES = 32;
/** A stored hash: SHA-256. */
export const LINK_HASH_BYTES = 32;
/**
 * The most unsubscribe hashes one subscriber keeps in unsubscribe_links (the newest by created_at): one is added per first key of
 * STATUS_LINK_KEYS that makes a mail to the subscriber, so a ninth key pushes the oldest out and the links of that key stop working.
 */
export const UNSUBSCRIBE_HASHES = 8;

/**
 * The two statements that keep the hash of an unsubscribe link ($1 company, $2 subscriber, $3 hash, $4 UNSUBSCRIBE_HASHES), in the
 * transaction before the mail. The worker runs the same (apps/worker/src/notifier/status/links.ts; links.test.ts pins both).
 */
export const KEEP_UNSUBSCRIBE_HASH = [
  'INSERT INTO unsubscribe_links (org_id, subscriber_id, link_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
  // The newest UNSUBSCRIBE_HASHES stay, this one always among them: the link of the mail about to leave must work.
  `DELETE FROM unsubscribe_links WHERE org_id = $1 AND subscriber_id = $2 AND link_hash <> $3 AND link_hash NOT IN (
     SELECT link_hash FROM unsubscribe_links WHERE org_id = $1 AND subscriber_id = $2 AND link_hash <> $3 ORDER BY created_at DESC, link_hash LIMIT $4::int - 1)`,
] as const;

/** Whose link: the company, the page and the subscriber (never the slug, which can be renamed). */
export interface LinkRef {
  readonly orgId: string;
  readonly pageId: string;
  readonly subscriberId: string;
}

export interface IssuedLink {
  /** Goes into the mail only. */
  readonly token: string;
  /** The only thing stored. */
  readonly hash: Buffer;
}

export interface LinkV2 extends LinkRef {
  readonly purpose: LinkPurpose;
  /** The hash of the token, to compare with the stored one (hashListed). */
  readonly hash: Buffer;
}

function payloadV2(purpose: LinkPurpose, ref: LinkRef): Buffer {
  const org = uuidBytes(ref.orgId);
  const page = uuidBytes(ref.pageId);
  const subscriber = uuidBytes(ref.subscriberId);
  if (org === null || page === null || subscriber === null) throw new TypeError('a link needs three ids');
  const payload = Buffer.alloc(PAYLOAD_V2_BYTES);
  payload[0] = LINK_PURPOSES[purpose];
  org.copy(payload, 1);
  page.copy(payload, 17);
  subscriber.copy(payload, 33);
  return payload;
}

const linkHash = (token: string): Buffer => createHash('sha256').update(HASH_DOMAIN).update(token, 'latin1').digest();
const issued = (payload: Buffer, secret: Buffer): IssuedLink => {
  const token = `v2.${payload.toString('base64url')}.${secret.toString('base64url')}`;
  return { token, hash: linkHash(token) };
};

/** The unsubscribe link of a subscriber under the first key: the same token every time (the worker's copy makes the same). */
export function unsubscribeLink(keys: readonly Buffer[], ref: LinkRef): IssuedLink {
  const [key] = keys;
  if (key === undefined) throw new TypeError('an unsubscribe link needs a key');
  const payload = payloadV2('unsubscribe', ref);
  return issued(payload, createHmac('sha256', key).update(DOMAIN_V2).update(payload).digest());
}

/** A new confirmation link: a random secret, so every subscribe request gets another one. */
export function confirmLink(ref: LinkRef): IssuedLink {
  return issued(payloadV2('confirm', ref), randomBytes(SECRET_BYTES));
}

const WEBHOOK_CONFIRM_DOMAIN = Buffer.from('dozor/status-link/v2/webhook-confirm\n');

/**
 * The confirmation link of a webhook subscriber (T-381): a v2 confirm token whose secret is HMAC-SHA256 under the first key of
 * STATUS_LINK_KEYS of the domain, the payload and the issue time (ms, 8 bytes big endian), so the worker, which POSTs it to the URL,
 * makes the same token from the ids and `confirm_issued_at` without the token ever being stored or put into the outbox. The API stores
 * its hash like the hash of a mail's confirmation link and checks it the same way (confirmV2); a newer request (a new issue time) makes
 * another token, so only the newest one confirms. The worker's copy is apps/worker/src/notifier/status/links.ts (links.test.ts pins both).
 */
export function webhookConfirmLink(keys: readonly Buffer[], ref: LinkRef, issuedAtMs: number): IssuedLink {
  const [key] = keys;
  if (key === undefined) throw new TypeError('a webhook confirmation link needs a key');
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs <= 0) throw new TypeError('a webhook confirmation link needs its issue time');
  const payload = payloadV2('confirm', ref);
  const at = Buffer.alloc(8);
  at.writeBigUInt64BE(BigInt(issuedAtMs));
  return issued(payload, createHmac('sha256', key).update(WEBHOOK_CONFIRM_DOMAIN).update(payload).update(at).digest());
}

/** The ids and the hash of a well-formed v2 token of `purpose`, else null. NOT an authentication: compare the hash. Never throws. */
export function readLinkV2(token: unknown, purpose: LinkPurpose): LinkV2 | null {
  if (typeof token !== 'string') return null;
  const [, body, secret] = TOKEN_V2.exec(token) ?? [];
  if (body === undefined || secret === undefined) return null;
  const payload = Buffer.from(body, 'base64url');
  // One spelling per token: base64url has several for the same bytes in its last character.
  if (payload.length !== PAYLOAD_V2_BYTES || payload.toString('base64url') !== body) return null;
  if (Buffer.from(secret, 'base64url').toString('base64url') !== secret) return null;
  if (payload[0] !== LINK_PURPOSES[purpose]) return null;
  return {
    purpose,
    orgId: uuidText(payload.subarray(1, 17)),
    pageId: uuidText(payload.subarray(17, 33)),
    subscriberId: uuidText(payload.subarray(33, 49)),
    hash: linkHash(token),
  };
}

/**
 * True when `hash` is one of the `stored` hashes (the `link_hash` of the rows of unsubscribe_links, or the one `confirm_hash`). Every
 * stored hash is compared, in constant time each; an empty list, NULL or a value that is not a 32-byte hash matches nothing.
 */
export function hashListed(hash: Buffer, stored: readonly unknown[]): boolean {
  if (hash.length !== LINK_HASH_BYTES) return false;
  let found = false;
  for (const one of stored) {
    if (one instanceof Uint8Array && one.length === LINK_HASH_BYTES) found = timingSafeEqual(hash, one) || found;
  }
  return found;
}
