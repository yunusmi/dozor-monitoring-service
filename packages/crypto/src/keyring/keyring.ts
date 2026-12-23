// Master keys from ENCRYPTION_KEY. Key bytes live only in KeyObjects inside private fields.
//
// Rotation with a rolling deploy. Instances of two releases run side by side, so a key must be READABLE everywhere before
// anything is WRITTEN under it. Each step is a finished deploy of every process that has the keyring (api, worker):
//   1. add the new key:   "k1:active:...,k2:decrypt:..."   nothing is written under k2 yet, every instance can read it;
//   2. switch:            "k1:decrypt:...,k2:active:..."   old instances still write k1, all of them read both;
//   3. when no instance of step 1 is left, run reencrypt over all rows (compare-and-set on the old bytes), until no row and no
//      email or backup code still names k1; repeat the query after the run, a late writer may have added a row;
//   4. remove k1 only when no backup that may be restored needs it.
// Switching in one step ("k1" to "k1,k2 active") makes old instances fail with DecryptError on every new row. A rollback goes
// the same way back; after step 4 there is no way back.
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
  'dozor/v1/envelope/heartbeat-token',
  // T-251: the token of an invite in its outbox row, from the API to the mail of the worker.
  'dozor/v1/envelope/invite-token',
  'dozor/v1/mac/email-code',
  // T-009: backup codes are low-entropy, like email codes, and are stored as an HMAC.
  'dozor/v1/mac/backup-code',
  // T-173: the request hash of an Idempotency-Key row; a body may carry a secret value, a bare hash could be searched with a list.
  'dozor/v1/mac/idempotency',
  // T-301: the MAC of the «Беру» callback data of a Telegram message (signed by the worker, checked by the API).
  'dozor/v1/mac/telegram-callback',
  // T-301: the webhook secret_token of a company Telegram bot, derived per channel (not from TELEGRAM_WEBHOOK_SECRET).
  'dozor/v1/mac/telegram-webhook',
  // T-302: the code of a «Подключить Telegram» link (t.me/<bot>?start=<code>), issued by the API and checked by its webhook.
  'dozor/v1/mac/telegram-link',
  // T-381: the signing secret of a webhook subscriber of a status page, derived per subscriber (status-webhook.ts), never stored.
  'dozor/v1/mac/status-webhook',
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

  /** Brand check that a look-alike object cannot pass. */
  static is(value: unknown): value is Keyring {
    return typeof value === 'object' && value !== null && #masters in value;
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

/** `a, a+s, a+2s, ...` modulo 256 (also `s` = 0) in every `lag`-th byte: counters, also several interleaved ones. */
function isArithmetic(key: Uint8Array, lag: number): boolean {
  return key.every((byte, i) => {
    const first = key[i - lag];
    const second = key[i - 2 * lag];
    return first === undefined || second === undefined || ((byte - first) & 0xff) === ((first - second) & 0xff);
  });
}

/** Typed text in UTF-8, line ends included. Random bytes look like this with a probability of about 2^-35. */
function isText(key: Uint8Array): boolean {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(key);
    return !/[^\P{Cc}\t\r\n]/u.test(text);
  } catch {
    // Not UTF-8, so not typed text: the normal case of a random key.
    return false;
  }
}

/**
 * Patterns a random key has with a probability of at most about 2^-35: a placeholder, a padded or a typed password. Exported as
 * isWeakKey for other keys of random bytes read from the environment (STATUS_LINK_KEYS of the API and the worker, T-435).
 */
export function isWeakKey(key: Uint8Array): boolean {
  if (new Set(key).size < 16) return true;
  // Counters of bytes, of 16, 32 and 64-bit words: every one of them is arithmetic in every eighth byte.
  if (isArithmetic(key, 8)) return true;
  // Quadratic: the differences are a counter.
  const differences = key.map((byte, i) => byte - (key[i - 1] ?? 0)).subarray(1);
  if (isArithmetic(differences, 1)) return true;
  for (let period = 1; period <= 26; period += 1) if (key.every((byte, i) => byte === key[i % period])) return true;
  const reversed = Uint8Array.from(key).reverse();
  if (key.every((byte, i) => byte === reversed[i])) return true;
  const ascending = key.every((byte, i) => byte >= (key[i - 1] ?? 0));
  if (ascending || reversed.every((byte, i) => byte >= (reversed[i - 1] ?? 0))) return true;
  // A short key filled up with one byte.
  let run = 1;
  for (let i = 1; i < key.length; i += 1) {
    run = key[i] === key[i - 1] ? run + 1 : 1;
    if (run >= 6) return true;
  }
  return isText(key);
}

function decodeKey(text: string, entry: number): Buffer {
  const bytes = Buffer.from(text, 'base64');
  // Buffer.from ignores what it cannot decode: only the canonical encoding is accepted.
  if (text === '' || bytes.toString('base64') !== text) throw new KeyringError('bad_key_encoding', entry);
  if (bytes.length !== AES_KEY_BYTES) throw new KeyringError('bad_key_length', entry);
  if (isWeakKey(bytes)) throw new KeyringError('weak_key', entry);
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
