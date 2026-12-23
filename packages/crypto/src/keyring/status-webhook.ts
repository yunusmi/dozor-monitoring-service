// The signing secret of a webhook subscriber of a public status page (T-381). The subscriber is anonymous: there is no secret of a
// company it could share, and nothing is stored for it. The secret of subscriber S of page P of company C, confirmed by the request
// issued at T (ms, `subscribers.confirm_issued_at`), under keyring key K is
//   `dz_swsec_` + base64url(HMAC-SHA256(subkey dozor/v1/mac/status-webhook of K,
//                                       length-prefixed fields: domain, C, P, S (16 bytes each), T (8 bytes big endian))),
// 52 characters (signWebhook of @dozor/crypto/hmac takes it as it is). T makes it rotate (review I-2): a stop clears the issue time
// and a new subscribe request sets another one, so a URL subscribed again gets a new secret and the old one no longer verifies.
// It is sent to the subscribed URL in the body of the signed confirmation POST (and again in the answer to a repeated subscribe), and
// never stored, logged or put into the outbox: the worker derives it again for every POST. Updates are signed like the webhook
// channel (`X-Dozor-Signature: t=<s>,v1=<hex>[,v1=...]`) with one v1 per key of the keyring, the active key first
// (statusWebhookSecrets): a receiver keeps the secret it was sent and still verifies after a switch of the active key (keyring.ts
// step 2); once the key that made its secret is removed (step 4) it has to subscribe again.
import { encodeFields, uuidBytes } from '../internal/bytes.ts';
import { hmacSha256 } from '../internal/primitives.ts';
import { Secret } from '../redact/secret.ts';
import { activeSubkey, type Keyring, subkeyOf } from './keyring.ts';

const LABEL = 'dozor/v1/mac/status-webhook';
const DOMAIN = Buffer.from('dozor/status-webhook/v2');
export const STATUS_WEBHOOK_SECRET_PREFIX = 'dz_swsec_';
/** signWebhook signs with at most this many secrets (MAX_WEBHOOK_SECRETS of the hmac topic). */
export const MAX_STATUS_WEBHOOK_SECRETS = 4;

/** Whose secret: the company, the page, the subscriber, and the issue time (ms) of the request that confirms it. */
export interface StatusWebhookRef {
  readonly orgId: string;
  readonly pageId: string;
  readonly subscriberId: string;
  /** `subscribers.confirm_issued_at` in ms: a positive safe integer. */
  readonly confirmIssuedAtMs: number;
}

function input(ref: StatusWebhookRef): Buffer {
  const org = uuidBytes(ref.orgId);
  const page = uuidBytes(ref.pageId);
  const subscriber = uuidBytes(ref.subscriberId);
  if (org === null || page === null || subscriber === null) throw new TypeError('a status webhook secret needs three UUIDs');
  if (!Number.isSafeInteger(ref.confirmIssuedAtMs) || ref.confirmIssuedAtMs <= 0) throw new TypeError('a status webhook secret needs the issue time');
  const at = Buffer.alloc(8);
  at.writeBigUInt64BE(BigInt(ref.confirmIssuedAtMs));
  return encodeFields([DOMAIN, org, page, subscriber, at]);
}

const secretOf = (key: Parameters<typeof hmacSha256>[0], data: Buffer): Secret<string> =>
  new Secret(`${STATUS_WEBHOOK_SECRET_PREFIX}${hmacSha256(key, data).toString('base64url')}`);

/** The secret under the active key: the one a confirmation sends. Throws TypeError for an id that is not a UUID or a bad time. */
export function statusWebhookSecret(keyring: Keyring, ref: StatusWebhookRef): Secret<string> {
  return secretOf(activeSubkey(keyring, LABEL), input(ref));
}

/**
 * The secrets that sign one POST: the active key first, then the other keys in the order of ENCRYPTION_KEY, at most
 * MAX_STATUS_WEBHOOK_SECRETS. Throws TypeError for an id that is not a UUID or a bad time.
 */
export function statusWebhookSecrets(keyring: Keyring, ref: StatusWebhookRef): Secret<string>[] {
  const data = input(ref);
  const ids = [keyring.activeKeyId, ...keyring.keyIds.filter((id) => id !== keyring.activeKeyId)].slice(0, MAX_STATUS_WEBHOOK_SECRETS);
  const secrets: Secret<string>[] = [];
  for (const id of ids) {
    const key = subkeyOf(keyring, id, LABEL);
    if (key !== null) secrets.push(secretOf(key, data));
  }
  return secrets;
}
