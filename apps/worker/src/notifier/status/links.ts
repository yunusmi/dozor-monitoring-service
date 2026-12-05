// The unsubscribe link of a status page mail (T-271). The token is the one of the API (apps/api/src/modules/public/links.ts): the API
// verifies what the worker signs, so the format is the same byte for byte: `v1.<payload>.<mac>`, payload = purpose (2 = unsubscribe),
// page id, subscriber id, issue time (seconds, big-endian u64), MAC = HMAC-SHA256 under the first key of STATUS_LINK_KEYS over the
// domain `dozor/status-link/v1\n` and the payload. A test of the API module verifies tokens of this signer (public/links.test.ts).
// The worker signs only unsubscribe links (they never expire); confirmation links stay the API's. A token never reaches a log.
import { createHmac } from 'node:crypto';

const DOMAIN = Buffer.from('dozor/status-link/v1\n');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNSUBSCRIBE = 2;
const MIN_KEY_BYTES = 32;
const MAX_KEYS = 4;

export class LinkKeyError extends Error {
  override readonly name = 'LinkKeyError';
}

/** The links of the mails: STATUS_LINK_KEYS and STATUS_PUBLIC_URL, the settings of the API (PROVISIONAL names, Q-24). */
export interface StatusLinks {
  /** The first key signs (the API verifies with all of them). */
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

/** The keys of STATUS_LINK_KEYS (the rules of the API); null when the variable is not set. The message never holds a value. */
export function readLinkKeys(value: string | undefined): Buffer[] | null {
  if (value === undefined || value.trim() === '') return null;
  const keys = value.split(',').map((part) => Buffer.from(part.trim(), 'base64'));
  if (keys.length > MAX_KEYS || keys.some((key) => key.length < MIN_KEY_BYTES)) {
    throw new LinkKeyError(`STATUS_LINK_KEYS: at most ${String(MAX_KEYS)} base64 keys of at least ${String(MIN_KEY_BYTES)} bytes`);
  }
  return keys;
}

/** The unsubscribe token of a subscriber of a page, signed with the first key. */
export function unsubscribeToken(keys: readonly Buffer[], pageId: string, subscriberId: string, issuedAtS: number): string {
  const [key] = keys;
  if (key === undefined || !UUID.test(pageId) || !UUID.test(subscriberId) || !Number.isSafeInteger(issuedAtS) || issuedAtS < 0) {
    throw new TypeError('a link needs a key, two ids and a time');
  }
  const payload = Buffer.alloc(41);
  payload[0] = UNSUBSCRIBE;
  Buffer.from(pageId.replaceAll('-', ''), 'hex').copy(payload, 1);
  Buffer.from(subscriberId.replaceAll('-', ''), 'hex').copy(payload, 17);
  payload.writeBigUInt64BE(BigInt(issuedAtS), 33);
  const mac = createHmac('sha256', key).update(DOMAIN).update(payload).digest();
  return `v1.${payload.toString('base64url')}.${mac.toString('base64url')}`;
}

/** `<origin>/<slug>` and `<origin>/<slug>/subscription?unsubscribe=<token>`, the addresses of apps/status (T-091). */
export function pageUrl(publicUrl: string, slug: string): string {
  return `${publicUrl}/${encodeURIComponent(slug)}`;
}

export function unsubscribeUrl(publicUrl: string, slug: string, token: string): string {
  return `${pageUrl(publicUrl, slug)}/subscription?unsubscribe=${token}`;
}
