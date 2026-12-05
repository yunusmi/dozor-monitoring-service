// Tokens of the links in subscription mails. The subscribers table has no token column (adding one is a migration, see README), so a
// link is signed, not stored: `v1.<payload>.<mac>`, payload = purpose, page id, subscriber id, issue time (seconds), MAC = HMAC-SHA256
// under a key of STATUS_LINK_KEYS (PROVISIONAL name, Q-24: comma-separated base64 keys of at least 32 bytes, the first one signs, all
// verify, so a key can be rotated). A confirm link expires (LINK_LIMITS); an unsubscribe link does not. A token never reaches a log.
import { createHmac, timingSafeEqual } from 'node:crypto';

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

/** The keys of STATUS_LINK_KEYS; null when the variable is not set. The message names the variable, never a value. */
export function readLinkKeys(value: string | undefined): Buffer[] | null {
  if (value === undefined || value.trim() === '') return null;
  const keys = value.split(',').map((part) => Buffer.from(part.trim(), 'base64'));
  if (keys.length > MAX_KEYS || keys.some((key) => key.length < MIN_KEY_BYTES)) {
    throw new LinkKeyError(`STATUS_LINK_KEYS: at most ${String(MAX_KEYS)} base64 keys of at least ${String(MIN_KEY_BYTES)} bytes`);
  }
  return keys;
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
