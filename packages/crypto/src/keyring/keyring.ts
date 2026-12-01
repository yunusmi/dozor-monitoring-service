// Master keys from ENCRYPTION_KEY. Key bytes live only in KeyObjects inside private fields.
import { createSecretKey, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';
import { AES_KEY_BYTES, hkdfSha256 } from '../internal/primitives.ts';
import { exposeText, type Secret } from '../redact/secret.ts';

export type KeyringErrorCode =
  | 'missing'
  | 'too_long'
  | 'too_many_keys'
  | 'bad_entry'
  | 'bad_key_id'
  | 'duplicate_key_id'
  | 'bad_key_encoding'
  | 'bad_key_length'
  | 'weak_key'
  | 'duplicate_key'
  | 'no_active_key'
  | 'several_active_keys';

const FORMAT = 'ENCRYPTION_KEY is "<id>:active:<base64 of 32 bytes>", further keys as ",<id>:decrypt:<base64 of 32 bytes>"';

/** Carries a code and the position of the entry, never a part of the input. */
export class KeyringError extends Error {
  override readonly name = 'KeyringError';

  constructor(
    readonly code: KeyringErrorCode,
    /** 1-based position of the wrong entry. */
    readonly entry: number | null = null,
  ) {
    super(`${code}${entry === null ? '' : ` in entry ${entry}`}. ${FORMAT}`);
  }
}

/** One label per use. A label is part of the derived key: changing one makes the stored data unreadable. */
export const KEY_LABELS = [
  'dozor/v1/envelope/secret-value',
  'dozor/v1/envelope/totp-secret',
  'dozor/v1/envelope/channel-config',
  'dozor/v1/envelope/heartbeat-token',
  'dozor/v1/mac/email-code',
] as const;
export type KeyLabel = (typeof KEY_LABELS)[number];

export const MAX_KEY_ID_LENGTH = 32;
const KEY_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_KEYS = 16;
const MAX_INPUT_LENGTH = 4096;
const HKDF_SALT = Buffer.from('dozor/crypto/v1');

let deriveSubkey: (keyring: Keyring, keyId: string, label: KeyLabel) => KeyObject | null;

/** Created only by parseKeyring (the package exports the type, not the class). */
export class Keyring {
  readonly #masters: ReadonlyMap<string, KeyObject>;
  readonly #subkeys = new Map<string, KeyObject>();
  readonly #activeKeyId: string;

  constructor(masters: ReadonlyMap<string, KeyObject>, activeKeyId: string) {
    this.#masters = masters;
    this.#activeKeyId = activeKeyId;
    Object.freeze(this);
  }

  /** New data is written under this key. */
  get activeKeyId(): string {
    return this.#activeKeyId;
  }

  /** Ids are not secret: they are stored in every envelope. */
  get keyIds(): readonly string[] {
    return [...this.#masters.keys()];
  }

  has(keyId: string): boolean {
    return this.#masters.has(keyId);
  }

  toJSON(): string {
    return this.toString();
  }

  toString(): string {
    return `Keyring(${this.#masters.size} keys, active ${this.#activeKeyId})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }

  static {
    deriveSubkey = (keyring, keyId, label) => {
      const cacheKey = `${keyId}/${label}`;
      const cached = keyring.#subkeys.get(cacheKey);
      if (cached !== undefined) return cached;
      const master = keyring.#masters.get(keyId);
      if (master === undefined) return null;
      const bytes = hkdfSha256(master, HKDF_SALT, Buffer.from(label), AES_KEY_BYTES);
      const subkey = createSecretKey(bytes);
      bytes.fill(0);
      keyring.#subkeys.set(cacheKey, subkey);
      return subkey;
    };
  }
}

/** For the other topics of this package; not exported from it. Null: there is no such key. */
export function subkeyOf(keyring: Keyring, keyId: string, label: KeyLabel): KeyObject | null {
  return deriveSubkey(keyring, keyId, label);
}

/** The subkey of the active key, which always exists. */
export function activeSubkey(keyring: Keyring, label: KeyLabel): KeyObject {
  const subkey = deriveSubkey(keyring, keyring.activeKeyId, label);
  if (subkey === null) throw new KeyringError('no_active_key');
  return subkey;
}

/** Patterns a random key has with a probability below 2^-40: they mean a placeholder or a typed password. */
function isWeak(key: Uint8Array): boolean {
  const distinct = new Set(key).size;
  if (distinct < 16) return true;
  const step = ((key[1] ?? 0) - (key[0] ?? 0)) & 0xff;
  if (key.every((byte, i) => i === 0 || ((byte - (key[i - 1] ?? 0)) & 0xff) === step)) return true;
  if (key.subarray(0, 16).every((byte, i) => byte === key[i + 16])) return true;
  return key.every((byte) => byte >= 0x20 && byte <= 0x7e);
}

function decodeKey(text: string, entry: number): Buffer {
  const bytes = Buffer.from(text, 'base64');
  // Buffer.from ignores what it cannot decode: only the canonical encoding is accepted.
  if (text === '' || bytes.toString('base64') !== text) throw new KeyringError('bad_key_encoding', entry);
  if (bytes.length !== AES_KEY_BYTES) throw new KeyringError('bad_key_length', entry);
  if (isWeak(bytes)) throw new KeyringError('weak_key', entry);
  return bytes;
}

/**
 * Parses ENCRYPTION_KEY: entries `<id>:<active|decrypt>:<base64 of 32 bytes>` separated by commas, exactly one is active.
 * Key material: `openssl rand -base64 32`. Throws KeyringError.
 */
export function parseKeyring(value: string | Secret<string> | undefined): Keyring {
  const text = (typeof value === 'string' ? value : exposeText(value))?.trim();
  if (text === undefined || text === '') throw new KeyringError('missing');
  if (text.length > MAX_INPUT_LENGTH) throw new KeyringError('too_long');
  const entries = text.split(',');
  if (entries.length > MAX_KEYS) throw new KeyringError('too_many_keys');

  const masters = new Map<string, KeyObject>();
  let activeKeyId: string | null = null;
  for (const [index, raw] of entries.entries()) {
    const position = index + 1;
    const [id, state, material, ...rest] = raw.trim().split(':');
    if (id === undefined || material === undefined || rest.length > 0) throw new KeyringError('bad_entry', position);
    if (state !== 'active' && state !== 'decrypt') throw new KeyringError('bad_entry', position);
    if (!KEY_ID.test(id)) throw new KeyringError('bad_key_id', position);
    if (masters.has(id)) throw new KeyringError('duplicate_key_id', position);
    const bytes = decodeKey(material, position);
    const master = createSecretKey(bytes);
    bytes.fill(0);
    for (const known of masters.values()) {
      if (known.equals(master)) throw new KeyringError('duplicate_key', position);
    }
    masters.set(id, master);
    if (state === 'active') {
      if (activeKeyId !== null) throw new KeyringError('several_active_keys', position);
      activeKeyId = id;
    }
  }
  if (activeKeyId === null) throw new KeyringError('no_active_key');
  return new Keyring(masters, activeKeyId);
}
