// Signature of outgoing webhooks: HMAC-SHA256 over the canonical string of @dozor/core/notify
// (`dozor-webhook-v1` LF timestamp LF delivery id LF body). Header value: `t=<unix seconds>,v1=<hex>[,v1=<hex>...]`,
// one v1 per active secret, so that a receiver can change its secret without losing deliveries.
import { randomBytes } from 'node:crypto';
import { base62, equalBytes, utf8Bytes } from '../internal/bytes.ts';
import { hmacSha256 } from '../internal/primitives.ts';
import { exposeText, Secret } from '../redact/secret.ts';

export type WebhookSignErrorCode = 'bad_canonical' | 'no_secrets' | 'too_many_secrets' | 'bad_secret';

/** A wrong call of signWebhook. Carries no values. */
export class WebhookSignError extends Error {
  override readonly name = 'WebhookSignError';

  constructor(readonly code: WebhookSignErrorCode) {
    super(`webhook not signed: ${code}`);
  }
}

export const MAX_CANONICAL_BYTES = 1_048_576;
export const MAX_WEBHOOK_SECRETS = 4;
/** Bytes of UTF-8. RFC 2104 discourages keys shorter than the hash, but a secret may come from another system. */
export const MIN_WEBHOOK_SECRET_BYTES = 16;
export const MAX_WEBHOOK_SECRET_BYTES = 256;
const MAX_HEADER_LENGTH = 1024;
const MAX_HEADER_PARTS = 16;
const CANONICAL_HEAD = /^dozor-webhook-v1\n(0|[1-9][0-9]{0,15})\n[A-Za-z0-9_.:-]{1,128}\n/;
const TIMESTAMP = /^(?:0|[1-9][0-9]{0,15})$/;
const SIGNATURE = /^[0-9a-f]{64}$/;

interface Canonical {
  readonly timestampSec: number;
  readonly bytes: Buffer;
}

function parseCanonical(canonical: unknown): Canonical | null {
  if (typeof canonical !== 'string' || canonical.length > MAX_CANONICAL_BYTES) return null;
  const timestampSec = Number(CANONICAL_HEAD.exec(canonical)?.[1] ?? Number.NaN);
  const bytes = utf8Bytes(canonical);
  if (!Number.isSafeInteger(timestampSec) || bytes === null || bytes.length > MAX_CANONICAL_BYTES) return null;
  return { timestampSec, bytes };
}

export type WebhookSecretProblem = 'not_text' | 'too_short' | 'too_long';

function encodeSecret(text: unknown): Buffer | WebhookSecretProblem {
  if (typeof text !== 'string') return 'not_text';
  if (text.length > MAX_WEBHOOK_SECRET_BYTES) return 'too_long';
  const bytes = utf8Bytes(text);
  if (bytes === null) return 'not_text';
  if (bytes.length < MIN_WEBHOOK_SECRET_BYTES) return 'too_short';
  return bytes.length > MAX_WEBHOOK_SECRET_BYTES ? 'too_long' : bytes;
}

/**
 * Why a text cannot sign webhooks, or null. A channel refers to its secret by name, and a secret of `secrets` may be shorter or
 * longer than this: check it when the reference is saved and when the value is replaced, not at the first delivery. Never throws.
 */
export function webhookSecretProblem(text: unknown): WebhookSecretProblem | null {
  const encoded = encodeSecret(text);
  return typeof encoded === 'string' ? encoded : null;
}

/** Array.from also visits holes of a sparse array: they are unusable secrets, not secrets to skip. */
function secretKeys(secrets: unknown): (Buffer | null)[] {
  if (!Array.isArray(secrets) || secrets.length > MAX_WEBHOOK_SECRETS) return [];
  return Array.from(secrets, (secret: unknown) => {
    const encoded = encodeSecret(exposeText(secret));
    return typeof encoded === 'string' ? null : encoded;
  });
}

/** 256 random bits; the text itself (UTF-8, with the prefix) is the HMAC key. Store it in an envelope, not as a hash. */
export function generateWebhookSecret(): Secret<string> {
  return new Secret(`dz_whsec_${base62(randomBytes(32), 43)}`);
}

/** The header value. The timestamp is taken from the canonical string, so the two cannot differ. Throws WebhookSignError. */
export function signWebhook(canonical: string, secrets: readonly Secret<string>[]): string {
  const parsed = parseCanonical(canonical);
  if (parsed === null) throw new WebhookSignError('bad_canonical');
  if (Array.isArray(secrets) && secrets.length > MAX_WEBHOOK_SECRETS) throw new WebhookSignError('too_many_secrets');
  const keys = secretKeys(secrets);
  if (keys.length === 0) throw new WebhookSignError('no_secrets');
  const signatures = keys.map((key) => {
    if (key === null) throw new WebhookSignError('bad_secret');
    return `v1=${hmacSha256(key, parsed.bytes).toString('hex')}`;
  });
  return [`t=${parsed.timestampSec}`, ...signatures].join(',');
}

export interface WebhookSignatureHeader {
  readonly timestampSec: number;
  /** v1 signatures; other versions are skipped. */
  readonly signatures: readonly Buffer[];
}

/** Null for a malformed header: wrong type, several timestamps, no v1 signature, a v1 signature of a wrong form. */
export function parseWebhookSignature(header: unknown): WebhookSignatureHeader | null {
  if (typeof header !== 'string' || header.length > MAX_HEADER_LENGTH) return null;
  const parts = header.split(',');
  if (parts.length > MAX_HEADER_PARTS) return null;
  let timestampSec: number | null = null;
  const signatures: Buffer[] = [];
  for (const part of parts) {
    const separator = part.indexOf('=');
    if (separator < 1) return null;
    const name = part.slice(0, separator);
    const value = part.slice(separator + 1);
    if (name === 't') {
      if (timestampSec !== null || !TIMESTAMP.test(value) || !Number.isSafeInteger(Number(value))) return null;
      timestampSec = Number(value);
    } else if (name === 'v1') {
      if (!SIGNATURE.test(value)) return null;
      signatures.push(Buffer.from(value, 'hex'));
    }
  }
  return timestampSec === null || signatures.length === 0 ? null : { timestampSec, signatures };
}

export interface VerifyWebhookInput {
  readonly header: unknown;
  /** Built by the receiver from the timestamp of the header, the delivery id and the raw body. */
  readonly canonical: unknown;
  readonly secrets: readonly Secret<string>[];
  readonly nowSec: number;
  /** Replay window, positive, inclusive on both sides, as in checkReplayWindow of core. Required: without it a signature can be replayed for ever. */
  readonly toleranceSec: number;
}

function verify(input: VerifyWebhookInput): boolean {
  const header = parseWebhookSignature(input.header);
  const canonical = parseCanonical(input.canonical);
  if (header === null || canonical === null || header.timestampSec !== canonical.timestampSec) return false;
  if (!Number.isFinite(input.nowSec) || !Number.isFinite(input.toleranceSec) || input.toleranceSec <= 0) return false;
  if (Math.abs(input.nowSec - header.timestampSec) > input.toleranceSec) return false;
  const keys = secretKeys(input.secrets);
  let matched = false;
  for (const key of keys) {
    if (key === null) return false;
    const expected = hmacSha256(key, canonical.bytes);
    // No early exit: the time does not tell which secret or signature matched.
    for (const signature of header.signatures) matched = equalBytes(expected, signature) || matched;
  }
  return matched;
}

/** Constant time, false for anything malformed (also NaN, no secrets or an unusable secret), never throws. */
export function verifyWebhook(input: VerifyWebhookInput): boolean {
  try {
    return verify(input);
  } catch {
    // Only a broken input object (null, a throwing getter, a revoked proxy) gets here: it is not a valid signature.
    return false;
  }
}
