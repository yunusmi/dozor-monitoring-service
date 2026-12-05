// The two JSON Web Tokens of the push providers, signed with node:crypto (no dependency):
//   APNs  ES256 (P-256, signature r||s as JOSE wants it, RFC 7518 3.4), header {alg, kid}, claims {iss: team id, iat}
//   FCM   RS256 (RSA PKCS#1 v1.5 SHA-256), the service-account assertion of the OAuth 2.0 JWT bearer grant (RFC 7523)
// Keys are KeyObjects made once at start from the PEM of the configuration; neither a key nor a token is ever logged.
import { createPrivateKey, type KeyObject, sign } from 'node:crypto';

export function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function signingInput(header: Readonly<Record<string, unknown>>, claims: Readonly<Record<string, unknown>>): string {
  return `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
}

/** A JWT signed with ES256: the key must be an EC key on P-256 (prime256v1). */
export function signEs256(header: Readonly<Record<string, unknown>>, claims: Readonly<Record<string, unknown>>, key: KeyObject): string {
  const input = signingInput({ ...header, alg: 'ES256' }, claims);
  const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${base64url(signature)}`;
}

/** A JWT signed with RS256: the key must be an RSA key. */
export function signRs256(header: Readonly<Record<string, unknown>>, claims: Readonly<Record<string, unknown>>, key: KeyObject): string {
  const input = signingInput({ ...header, alg: 'RS256', typ: 'JWT' }, claims);
  const signature = sign('sha256', Buffer.from(input), key);
  return `${input}.${base64url(signature)}`;
}

export class PushKeyError extends Error {
  override readonly name = 'PushKeyError';
}

/**
 * A private key from PEM text (a .p8 file of Apple is PKCS#8 PEM; the private_key of a Google service account too). Literal `\n`
 * sequences are accepted, since an env var often carries the PEM on one line. The message never contains the key.
 */
export function privateKeyOf(pem: string, expected: 'ec-p256' | 'rsa'): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem.includes('\\n') ? pem.replaceAll('\\n', '\n') : pem, format: 'pem' });
  } catch {
    throw new PushKeyError('not a PEM private key');
  }
  if (expected === 'rsa' && key.asymmetricKeyType !== 'rsa') throw new PushKeyError('not an RSA key');
  if (expected === 'ec-p256' && (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')) {
    throw new PushKeyError('not an EC P-256 key');
  }
  return key;
}

/**
 * The provider token of APNs, made again before Apple calls it stale: Apple refuses a token older than 60 min and one refreshed more
 * often than every 20 min (TooManyProviderTokenUpdates), so it is kept for REFRESH_MS. `invalidate` drops it after ExpiredProviderToken.
 */
export class ApnsProviderToken {
  static readonly REFRESH_MS = 50 * 60_000;
  /** After a refusal the token is made again, but not sooner than this after the last one (Apple's lower bound is 20 min). */
  static readonly MIN_AGE_MS = 20 * 60_000;
  readonly #key: KeyObject;
  readonly #keyId: string;
  readonly #teamId: string;
  #token: { readonly value: string; readonly issuedAtMs: number } | null = null;
  #stale = false;

  constructor(options: { readonly key: KeyObject; readonly keyId: string; readonly teamId: string }) {
    this.#key = options.key;
    this.#keyId = options.keyId;
    this.#teamId = options.teamId;
  }

  get(nowMs: number): string {
    const held = this.#token;
    const age = held === null ? Number.POSITIVE_INFINITY : nowMs - held.issuedAtMs;
    if (held !== null && age >= 0 && age < ApnsProviderToken.REFRESH_MS && !(this.#stale && age >= ApnsProviderToken.MIN_AGE_MS)) return held.value;
    const value = signEs256({ kid: this.#keyId }, { iss: this.#teamId, iat: Math.floor(nowMs / 1000) }, this.#key);
    this.#token = { value, issuedAtMs: nowMs };
    this.#stale = false;
    return value;
  }

  /** Apple said the token expired: the next `get` makes a new one (within Apple's bound on refreshes). */
  invalidate(): void {
    this.#stale = true;
  }
}
