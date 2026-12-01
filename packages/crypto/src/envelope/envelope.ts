// AES-256-GCM envelope of a stored secret.
//
// Format v1:  version (1) = 1 | key id length (1) | key id | nonce (12) | ciphertext | tag (16)
// The data key is HKDF(master key, label of the purpose). The header and the place of the value (purpose, org, secret,
// environment) are authenticated: a value moved to another row, org, environment or column does not decrypt.
import { randomBytes } from 'node:crypto';
import { encodeFields, utf8Bytes, uuidBytes } from '../internal/bytes.ts';
import { aesGcmOpen, aesGcmSeal, NONCE_BYTES, TAG_BYTES } from '../internal/primitives.ts';
import { activeSubkey, type Keyring, type KeyLabel, MAX_KEY_ID_LENGTH, subkeyOf } from '../keyring/keyring.ts';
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
  | {
      readonly purpose: 'channel-config';
      readonly orgId: string;
      readonly channelId: string;
      /** Which secret of the config, for example `hmac_secret`. */
      readonly field: string;
    }
  | { readonly purpose: 'heartbeat-token'; readonly orgId: string; readonly checkId: string };

export type EncryptErrorCode = 'invalid_context' | 'invalid_plaintext' | 'plaintext_too_large';

/** A wrong call of encrypt. Carries no values. */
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

export const MAX_PLAINTEXT_BYTES = 65_536;

const VERSION = 1;
const AAD_LABEL = Buffer.from('dozor/envelope');
const MAX_ENVELOPE_BYTES = 2 + MAX_KEY_ID_LENGTH + NONCE_BYTES + MAX_PLAINTEXT_BYTES + TAG_BYTES;
const FIELD_NAME = /^[a-z][a-z0-9_]{0,63}$/;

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
    case 'channel-config': {
      const org = uuidBytes(context.orgId);
      const channel = uuidBytes(context.channelId);
      if (org === null || channel === null || typeof context.field !== 'string' || !FIELD_NAME.test(context.field)) return null;
      return { label: 'dozor/v1/envelope/channel-config', fields: [org, channel, Buffer.from(context.field)] };
    }
    case 'heartbeat-token': {
      const org = uuidBytes(context.orgId);
      const check = uuidBytes(context.checkId);
      return org === null || check === null ? null : { label: 'dozor/v1/envelope/heartbeat-token', fields: [org, check] };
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
  if (!(value instanceof Uint8Array) || value.length > MAX_ENVELOPE_BYTES) return null;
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

function plaintextBytes(plaintext: unknown): Buffer {
  const text = exposeText(plaintext);
  if (text === null) throw new EncryptError('invalid_plaintext');
  // A UTF-16 unit takes at least one byte of UTF-8: too long a text is refused before it is encoded.
  if (text.length > MAX_PLAINTEXT_BYTES) throw new EncryptError('plaintext_too_large');
  const bytes = utf8Bytes(text);
  if (bytes === null) throw new EncryptError('invalid_plaintext');
  if (bytes.length > MAX_PLAINTEXT_BYTES) throw new EncryptError('plaintext_too_large');
  return bytes;
}

/** Encrypts under the active key with a fresh random nonce. Throws EncryptError. */
export function encrypt(keyring: Keyring, context: EnvelopeContext, plaintext: Secret<string>): Buffer {
  const scope = scopeOf(context);
  if (scope === null) throw new EncryptError('invalid_context');
  const bytes = plaintextBytes(plaintext);
  const key = activeSubkey(keyring, scope.label);
  const keyId = Buffer.from(keyring.activeKeyId, 'latin1');
  const header = Buffer.concat([Buffer.of(VERSION, keyId.length), keyId]);
  const nonce = randomBytes(NONCE_BYTES);
  const sealed = aesGcmSeal(key, nonce, aadOf(header, scope), bytes);
  bytes.fill(0);
  return Buffer.concat([header, nonce, sealed]);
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
 * The caller stores the result with `where value_enc = <old bytes>`: a value changed meanwhile must win.
 */
export function reencrypt(keyring: Keyring, context: EnvelopeContext, envelope: Uint8Array): ReencryptResult {
  const { keyId, text } = openOrThrow(keyring, context, envelope);
  if (keyId === keyring.activeKeyId) return { status: 'unchanged' };
  return { status: 'reencrypted', envelope: encrypt(keyring, context, new Secret(text)) };
}
