// AES-256-GCM envelope of a stored secret.
//
// Format v1:  version (1) = 1 | key id length (1) | key id | nonce (12) | ciphertext | tag (16)
// The data key is HKDF(master key, label of the purpose). The header and the place of the value (purpose, org, secret,
// environment) are authenticated: a value moved to another row, org, environment or column does not decrypt.
import { randomBytes } from 'node:crypto';
import { types } from 'node:util';
import { encodeFields, utf8Bytes, uuidBytes } from '../internal/bytes.ts';
import { aesGcmOpen, aesGcmSeal, NONCE_BYTES, TAG_BYTES } from '../internal/primitives.ts';
import { activeSubkey, Keyring, type KeyLabel, MAX_KEY_ID_LENGTH, subkeyOf } from '../keyring/keyring.ts';
import { exposeText, Secret } from '../redact/secret.ts';

/** The place of the value. All ids are UUIDs; environmentId is null for the value common to all environments. */
export type EnvelopeContext =
  | {
      readonly purpose: 'secret-value';
      readonly orgId: string;
      readonly secretId: string;
      readonly environmentId: string | null;
    }
  | { readonly purpose: 'totp-secret'; readonly userId: string }
  | { readonly purpose: 'heartbeat-token'; readonly orgId: string; readonly checkId: string }
  /** T-251: the token of an invite, carried by its outbox row (kind invite_email) to the mail of the worker. */
  | { readonly purpose: 'invite-token'; readonly orgId: string; readonly inviteId: string };

export type PlaintextProblem = 'invalid_plaintext' | 'plaintext_too_large';
export type EncryptErrorCode = PlaintextProblem | 'invalid_context' | 'invalid_keyring' | 'encryption_failed';

/** The only error of encryption. Carries no values and no cause. */
export class EncryptError extends Error {
  override readonly name = 'EncryptError';

  constructor(readonly code: EncryptErrorCode) {
    super(`encryption refused: ${code}`);
  }
}

/** The only error of decryption. Deliberately without a reason, a cause or any bytes. */
export class DecryptError extends Error {
  override readonly name = 'DecryptError';

  constructor() {
    super('decryption failed');
  }
}

/** Bytes of UTF-8, not characters: 65,536 characters may take up to 196,608 bytes. */
export const MAX_PLAINTEXT_BYTES = 65_536;

const VERSION = 1;
const AAD_LABEL = Buffer.from('dozor/envelope');
const MAX_ENVELOPE_BYTES = 2 + MAX_KEY_ID_LENGTH + NONCE_BYTES + MAX_PLAINTEXT_BYTES + TAG_BYTES;

interface Scope {
  readonly label: KeyLabel;
  readonly fields: readonly Uint8Array[];
}

/** A tag byte keeps "no value" apart from every value. */
function optional(bytes: Buffer | null): Buffer {
  return bytes === null ? Buffer.of(0) : Buffer.concat([Buffer.of(1), bytes]);
}

/** Null for a context that is not complete and valid: an undefined id must never become "no binding". */
function scopeOf(context: EnvelopeContext): Scope | null {
  switch (context.purpose) {
    case 'secret-value': {
      const org = uuidBytes(context.orgId);
      const secret = uuidBytes(context.secretId);
      const environment = context.environmentId === null ? null : uuidBytes(context.environmentId);
      if (org === null || secret === null || (environment === null && context.environmentId !== null)) return null;
      return { label: 'dozor/v1/envelope/secret-value', fields: [org, secret, optional(environment)] };
    }
    case 'totp-secret': {
      const user = uuidBytes(context.userId);
      return user === null ? null : { label: 'dozor/v1/envelope/totp-secret', fields: [user] };
    }
    case 'heartbeat-token': {
      const org = uuidBytes(context.orgId);
      const check = uuidBytes(context.checkId);
      return org === null || check === null ? null : { label: 'dozor/v1/envelope/heartbeat-token', fields: [org, check] };
    }
    case 'invite-token': {
      const org = uuidBytes(context.orgId);
      const invite = uuidBytes(context.inviteId);
      return org === null || invite === null ? null : { label: 'dozor/v1/envelope/invite-token', fields: [org, invite] };
    }
    default:
      return null;
  }
}

/** The label names the purpose, and every purpose has a fixed list of fields. */
function aadOf(header: Uint8Array, scope: Scope): Buffer {
  return encodeFields([AAD_LABEL, header, Buffer.from(scope.label), ...scope.fields]);
}

interface Parts {
  readonly keyId: string;
  readonly header: Buffer;
  readonly nonce: Buffer;
  readonly sealed: Buffer;
}

function parseEnvelope(value: unknown): Parts | null {
  if (!types.isUint8Array(value) || value.length > MAX_ENVELOPE_BYTES) return null;
  const bytes = Buffer.from(value);
  const idLength = bytes[1] ?? 0;
  if (bytes[0] !== VERSION || idLength < 1 || idLength > MAX_KEY_ID_LENGTH) return null;
  const nonceStart = 2 + idLength;
  const sealedStart = nonceStart + NONCE_BYTES;
  if (bytes.length < sealedStart + TAG_BYTES) return null;
  const header = bytes.subarray(0, nonceStart);
  return {
    keyId: header.subarray(2).toString('latin1'),
    header,
    nonce: bytes.subarray(nonceStart, sealedStart),
    sealed: bytes.subarray(sealedStart),
  };
}

function encodePlaintext(text: unknown): Buffer | PlaintextProblem {
  if (typeof text !== 'string') return 'invalid_plaintext';
  // A UTF-16 unit takes at least one byte of UTF-8: too long a text is refused before it is encoded.
  if (text.length > MAX_PLAINTEXT_BYTES) return 'plaintext_too_large';
  const bytes = utf8Bytes(text);
  if (bytes === null) return 'invalid_plaintext';
  return bytes.length > MAX_PLAINTEXT_BYTES ? 'plaintext_too_large' : bytes;
}

/** Why encrypt would refuse this text, or null. For the validation of requests, before anything is written. Never throws. */
export function plaintextProblem(text: unknown): PlaintextProblem | null {
  const encoded = encodePlaintext(text);
  if (typeof encoded === 'string') return encoded;
  encoded.fill(0);
  return null;
}

function seal(keyring: Keyring, context: EnvelopeContext, plaintext: Secret<string>): Buffer {
  if (!Keyring.is(keyring)) throw new EncryptError('invalid_keyring');
  const scope = typeof context === 'object' && context !== null ? scopeOf(context) : null;
  if (scope === null) throw new EncryptError('invalid_context');
  const bytes = encodePlaintext(exposeText(plaintext));
  if (typeof bytes === 'string') throw new EncryptError(bytes);
  const key = activeSubkey(keyring, scope.label);
  const keyId = Buffer.from(keyring.activeKeyId, 'latin1');
  const header = Buffer.concat([Buffer.of(VERSION, keyId.length), keyId]);
  const nonce = randomBytes(NONCE_BYTES);
  const sealed = aesGcmSeal(key, nonce, aadOf(header, scope), bytes);
  bytes.fill(0);
  return Buffer.concat([header, nonce, sealed]);
}

/** Encrypts under the active key with a fresh random nonce. Throws EncryptError and nothing else. */
export function encrypt(keyring: Keyring, context: EnvelopeContext, plaintext: Secret<string>): Buffer {
  try {
    return seal(keyring, context, plaintext);
  } catch (error) {
    if (error instanceof EncryptError) throw error;
    // Another error (a getter of the context, the crypto library) could quote values or ids: only the code goes out.
    throw new EncryptError('encryption_failed');
  }
}

function open(keyring: Keyring, context: EnvelopeContext, envelope: unknown): { keyId: string; text: string } | null {
  const parts = parseEnvelope(envelope);
  const scope = scopeOf(context);
  if (parts === null || scope === null) return null;
  const key = subkeyOf(keyring, parts.keyId, scope.label);
  if (key === null) return null;
  const plaintext = aesGcmOpen(key, parts.nonce, aadOf(parts.header, scope), parts.sealed);
  // ignoreBOM keeps a leading U+FEFF: it is a part of the value.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext);
  plaintext.fill(0);
  return { keyId: parts.keyId, text };
}

/** Every failure, also a wrong call, becomes the same error: the original one could tell the reason. */
function openOrThrow(keyring: Keyring, context: EnvelopeContext, envelope: unknown): { keyId: string; text: string } {
  let opened: { keyId: string; text: string } | null = null;
  try {
    opened = open(keyring, context, envelope);
  } catch {
    throw new DecryptError();
  }
  if (opened === null) throw new DecryptError();
  return opened;
}

/** Throws DecryptError when the value, its place or its key is not exactly the one of encrypt. */
export function decrypt(keyring: Keyring, context: EnvelopeContext, envelope: Uint8Array): Secret<string> {
  return new Secret(openOrThrow(keyring, context, envelope).text);
}

/** The key id of the header, NOT authenticated: for rotation queries and metrics only. Null: not an envelope. */
export function envelopeKeyId(envelope: Uint8Array): string | null {
  return parseEnvelope(envelope)?.keyId ?? null;
}

export type ReencryptResult =
  | { readonly status: 'unchanged' }
  | { readonly status: 'reencrypted'; readonly envelope: Buffer };

/**
 * One step of a key rotation. The value is always decrypted first, so a damaged row is found here (DecryptError).
 * Throws nothing but DecryptError and EncryptError. The steps of a whole rotation are described in keyring/keyring.ts.
 * The caller stores the result with `where value_enc = <old bytes>`: a value changed meanwhile must win.
 */
export function reencrypt(keyring: Keyring, context: EnvelopeContext, envelope: Uint8Array): ReencryptResult {
  const { keyId, text } = openOrThrow(keyring, context, envelope);
  if (keyId === keyring.activeKeyId) return { status: 'unchanged' };
  return { status: 'reencrypted', envelope: encrypt(keyring, context, new Secret(text)) };
}
