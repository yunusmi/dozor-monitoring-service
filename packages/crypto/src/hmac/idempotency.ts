// The request hash of an Idempotency-Key row (T-173): HMAC-SHA256 under the subkey dozor/v1/mac/idempotency of the keyring. A body
// may carry a secret value, and a row is kept for a day: a bare hash of a body whose only unknown is that value could be searched
// with a list of candidates, a keyed one cannot without the key.
// The stored form is the 32 bytes alone (the column checks octet_length = 32), so it names no key. A row written under the key that
// was active then must still match after a rotation: a check tries every key of the keyring, the active one first. A key removed from
// ENCRYPTION_KEY (step 4 of the rotation in keyring.ts) makes its rows mismatch; they expire within a day anyway.
import { encodeFields, equalBytes, utf8Bytes } from '../internal/bytes.ts';
import { hmacSha256 } from '../internal/primitives.ts';
import { activeSubkey, type Keyring, subkeyOf } from '../keyring/keyring.ts';

const LABEL = 'dozor/v1/mac/idempotency';
/** Bound to this use: the same bytes under the same subkey for another purpose give another MAC. */
const DOMAIN = Buffer.from('dozor/idempotency/v1');

/** Length of the stored MAC. */
export const IDEMPOTENCY_MAC_BYTES = 32;

/** Null for a string with lone surrogates (two different strings would give the same bytes). */
function macInput(canonical: unknown): Buffer | null {
  if (typeof canonical !== 'string') return null;
  const bytes = utf8Bytes(canonical);
  return bytes === null ? null : encodeFields([DOMAIN, bytes]);
}

/**
 * The MAC to store for a request, under the active key. `canonical`: the request as one canonical string (the API's canonical JSON of
 * endpoint, params, query and body). Throws TypeError for a string that is not well-formed UTF-16.
 */
export function idempotencyMac(keyring: Keyring, canonical: string): Buffer {
  const input = macInput(canonical);
  if (input === null) throw new TypeError('the canonical request is not well-formed text');
  return hmacSha256(activeSubkey(keyring, LABEL), input);
}

/**
 * Whether `stored` is the MAC of the request under any key of the keyring (the active one first), in constant time per key. False for
 * anything malformed (not bytes, another length, a string with lone surrogates); never throws on stored or untrusted input.
 */
export function matchesIdempotencyMac(keyring: Keyring, canonical: unknown, stored: unknown): boolean {
  if (!(stored instanceof Uint8Array) || stored.length !== IDEMPOTENCY_MAC_BYTES) return false;
  const input = macInput(canonical);
  if (input === null) return false;
  if (equalBytes(hmacSha256(activeSubkey(keyring, LABEL), input), stored)) return true;
  for (const keyId of keyring.keyIds) {
    if (keyId === keyring.activeKeyId) continue;
    const key = subkeyOf(keyring, keyId, LABEL);
    if (key !== null && equalBytes(hmacSha256(key, input), stored)) return true;
  }
  return false;
}
