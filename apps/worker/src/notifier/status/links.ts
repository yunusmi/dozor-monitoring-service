// The unsubscribe link of a status page mail (T-271, lasting since T-270). The token is the one of the API, format v2
// (apps/api/src/modules/public/links.ts), byte for byte: `v2.<payload>.<secret>`, payload = purpose (2 = unsubscribe), company id, page
// id, subscriber id (16 bytes each), secret = HMAC-SHA256 under the first key of STATUS_LINK_KEYS over the domain
// `dozor/status-link/v2\n` and the payload; both base64url. The API never checks it with a key: it compares the hash of the token
// (SHA-256 over `dozor/status-link/v2/hash\n` and the token) with the hashes stored for the subscriber (`unsubscribe_links`,
// migration 0004-12), which the sender adds before the mail leaves (mail.ts). So a link outlives the key that made it, and the slug.
// A test of the API module pins both copies (public/links.test.ts). The worker makes only unsubscribe links (they never expire);
// confirmation links stay the API's. A token never reaches a log.
import { createHash, createHmac } from 'node:crypto';
import { isWeakKey } from '@dozor/crypto/keyring';

const DOMAIN = Buffer.from('dozor/status-link/v2\n');
const HASH_DOMAIN = Buffer.from('dozor/status-link/v2/hash\n');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNSUBSCRIBE = 2;
const MIN_KEY_BYTES = 32;
const MAX_KEYS = 4;
/** The most unsubscribe hashes one subscriber keeps in unsubscribe_links (the API's UNSUBSCRIBE_HASHES, pinned by its links.test.ts). */
export const UNSUBSCRIBE_HASHES = 8;

/** The statements of the API that keep the hash of an unsubscribe link ($1 company, $2 subscriber, $3 hash, $4 UNSUBSCRIBE_HASHES). */
export const KEEP_UNSUBSCRIBE_HASH = [
  'INSERT INTO unsubscribe_links (org_id, subscriber_id, link_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
  // The newest UNSUBSCRIBE_HASHES stay, this one always among them: the link of the mail about to leave must work.
  `DELETE FROM unsubscribe_links WHERE org_id = $1 AND subscriber_id = $2 AND link_hash <> $3 AND link_hash NOT IN (
     SELECT link_hash FROM unsubscribe_links WHERE org_id = $1 AND subscriber_id = $2 AND link_hash <> $3 ORDER BY created_at DESC, link_hash LIMIT $4::int - 1)`,
] as const;

export class LinkKeyError extends Error {
  override readonly name = 'LinkKeyError';
}

/** The links of the mails: STATUS_LINK_KEYS and STATUS_PUBLIC_URL, the settings of the API (PROVISIONAL names, Q-24). */
export interface StatusLinks {
  /** The first key makes the unsubscribe links (the API checks their stored hashes, with no key: T-270). */
  readonly keys: readonly Buffer[];
  /** Origin of apps/status, without a trailing slash. */
  readonly publicUrl: string;
}

/** The origin of STATUS_PUBLIC_URL (the rule of the API): https, plain http only on a loopback host. Null when it is not one. */
export function publicOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
  return url.origin;
}

/**
 * The keys of STATUS_LINK_KEYS, by the rules of the API (apps/api/src/modules/public/links.ts, T-435): at most MAX_KEYS, each the
 * canonical base64 of at least MIN_KEY_BYTES random bytes (not isWeakKey). Null when the variable is not set. The message names the
 * position of a key, never a value.
 */
export function readLinkKeys(value: string | undefined): Buffer[] | null {
  if (value === undefined || value.trim() === '') return null;
  const parts = value.split(',');
  if (parts.length > MAX_KEYS) throw new LinkKeyError(`STATUS_LINK_KEYS: at most ${String(MAX_KEYS)} keys`);
  return parts.map((part, index) => {
    const text = part.trim();
    const key = Buffer.from(text, 'base64');
    // Buffer.from skips what it cannot decode: only the canonical encoding is a key
    if (text === '' || key.toString('base64') !== text) throw new LinkKeyError(`STATUS_LINK_KEYS: key ${String(index + 1)} is not canonical base64`);
    if (key.length < MIN_KEY_BYTES) throw new LinkKeyError(`STATUS_LINK_KEYS: key ${String(index + 1)} is shorter than ${String(MIN_KEY_BYTES)} bytes`);
    if (isWeakKey(key)) throw new LinkKeyError(`STATUS_LINK_KEYS: key ${String(index + 1)} is not random (openssl rand -base64 32)`);
    return key;
  });
}

/** The lasting unsubscribe link of a subscriber under the first key: the same token for every mail, and the hash the API checks. */
export function unsubscribeLink(keys: readonly Buffer[], orgId: string, pageId: string, subscriberId: string): { readonly token: string; readonly hash: Buffer } {
  const [key] = keys;
  if (key === undefined || !UUID.test(orgId) || !UUID.test(pageId) || !UUID.test(subscriberId)) throw new TypeError('a link needs a key and three ids');
  const payload = Buffer.alloc(49);
  payload[0] = UNSUBSCRIBE;
  Buffer.from(orgId.replaceAll('-', ''), 'hex').copy(payload, 1);
  Buffer.from(pageId.replaceAll('-', ''), 'hex').copy(payload, 17);
  Buffer.from(subscriberId.replaceAll('-', ''), 'hex').copy(payload, 33);
  const secret = createHmac('sha256', key).update(DOMAIN).update(payload).digest();
  const token = `v2.${payload.toString('base64url')}.${secret.toString('base64url')}`;
  return { token, hash: createHash('sha256').update(HASH_DOMAIN).update(token, 'latin1').digest() };
}

const WEBHOOK_CONFIRM_DOMAIN = Buffer.from('dozor/status-link/v2/webhook-confirm\n');
const CONFIRM = 1;

/**
 * T-381: the confirmation token of a webhook subscriber, the API's `webhookConfirmLink` byte for byte (public/links.test.ts pins both):
 * a v2 confirm token whose secret is HMAC-SHA256 under the first key of the domain, the payload and the issue time (ms, 8 bytes big
 * endian). The API stored its hash in `subscribers.confirm_hash` with the issue time; the sender makes it again from the ids and the
 * time of the outbox row and sends it only while that hash is still the stored one (a newer request or a stop replaced it).
 */
export function webhookConfirmLink(keys: readonly Buffer[], orgId: string, pageId: string, subscriberId: string, issuedAtMs: number): { readonly token: string; readonly hash: Buffer } {
  const [key] = keys;
  if (key === undefined || !UUID.test(orgId) || !UUID.test(pageId) || !UUID.test(subscriberId)) throw new TypeError('a link needs a key and three ids');
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs <= 0) throw new TypeError('a confirmation link needs its issue time');
  const payload = Buffer.alloc(49);
  payload[0] = CONFIRM;
  Buffer.from(orgId.replaceAll('-', ''), 'hex').copy(payload, 1);
  Buffer.from(pageId.replaceAll('-', ''), 'hex').copy(payload, 17);
  Buffer.from(subscriberId.replaceAll('-', ''), 'hex').copy(payload, 33);
  const at = Buffer.alloc(8);
  at.writeBigUInt64BE(BigInt(issuedAtMs));
  const secret = createHmac('sha256', key).update(WEBHOOK_CONFIRM_DOMAIN).update(payload).update(at).digest();
  const token = `v2.${payload.toString('base64url')}.${secret.toString('base64url')}`;
  return { token, hash: createHash('sha256').update(HASH_DOMAIN).update(token, 'latin1').digest() };
}

export function confirmUrl(publicUrl: string, slug: string, token: string): string {
  return `${pageUrl(publicUrl, slug)}/subscription?confirm=${token}`;
}

/** `<origin>/<slug>` and `<origin>/<slug>/subscription?unsubscribe=<token>`, the addresses of apps/status (T-091). */
export function pageUrl(publicUrl: string, slug: string): string {
  return `${publicUrl}/${encodeURIComponent(slug)}`;
}

export function unsubscribeUrl(publicUrl: string, slug: string, token: string): string {
  return `${pageUrl(publicUrl, slug)}/subscription?unsubscribe=${token}`;
}
