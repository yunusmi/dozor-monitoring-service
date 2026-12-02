// One-time backup codes of the second factor. 10 characters of Crockford base32 (50 random bits), shown as `XXXXX-XXXXX`.
// Stored like email codes: `v1.<key id>.<base64url of HMAC-SHA256>` under the subkey dozor/v1/mac/backup-code, bound to the user
// (backup_codes.code_hash). The MAC needs the server key, so 50 bits are far beyond online guessing with the attempt limit.
//
// The count is a parameter without a default: 10 (BUSINESS_LOGIC) or 8 (mockup A4) is open, Q-08.
//
// One-time use is the job of the caller, atomically in the database:
//   1. select id, code_hash from backup_codes where user_id = $user and used_at is null (RLS: self);
//   2. matchBackupCode(..., rows.map((row) => row.code_hash)) gives the index of the row or null;
//   3. UPDATE backup_codes SET used_at = now() WHERE id = $id AND user_id = $user AND used_at IS NULL, and accept only when one row
//      was updated: zero rows means a concurrent request used the same code first;
//   4. a new set replaces the old one in one transaction (delete the old rows, insert the new ones).
// The CHECK of code_hash also allows an argon2id string; this file neither writes nor matches that form.
// A rotation of ENCRYPTION_KEY cannot re-key a MAC: codes under an old key verify while that key is kept (decrypt), until the
// user makes a new set. Find them with code_hash LIKE 'v1.<old id>.%'.
import { randomBytes } from 'node:crypto';
import { encodeFields, equalBytes, uuidBytes } from '../internal/bytes.ts';
import { hmacSha256 } from '../internal/primitives.ts';
import { activeSubkey, type Keyring, subkeyOf } from '../keyring/keyring.ts';
import { Secret } from '../redact/secret.ts';

/** Bounds of the count parameter and of the rows passed to matchBackupCode. */
export const MIN_BACKUP_CODES = 1;
export const MAX_BACKUP_CODES = 20;
export const BACKUP_CODE_LENGTH = 10;
/** Of the untrusted input, before spaces and dashes are removed. */
export const MAX_BACKUP_CODE_INPUT_LENGTH = 64;

/** Crockford base32: no I, L, O, U. 32 symbols, so a random byte modulo 32 has no bias. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const NORMALISED = /^[0-9A-HJKMNP-TV-Z]{10}$/;
const STORED = /^v1\.([a-z0-9][a-z0-9_-]{0,31})\.([A-Za-z0-9_-]{43})$/;
const MAX_STORED_LENGTH = 128;
/** White space and every dash a keyboard or a copy may produce. */
const SEPARATORS = /[\s\-‐-―−]/gu;
const LABEL = 'dozor/v1/mac/backup-code';
/** Draws before giving up on distinct codes; two equal codes in a set of 20 have a probability of about 2^-42. */
const MAX_DRAWS_PER_CODE = 4;

export type BackupCodeErrorCode = 'invalid_count' | 'invalid_user' | 'invalid_stored' | 'too_many_codes' | 'generation_failed';

/** Carries a code only, never a backup code or a MAC. Untrusted input never causes it. */
export class BackupCodeError extends Error {
  override readonly name = 'BackupCodeError';

  constructor(readonly code: BackupCodeErrorCode) {
    super(`backup codes refused: ${code}`);
  }
}

export interface BackupCodesInput {
  readonly userId: string;
  /** How many codes; no default (Q-08). */
  readonly count: number;
}

export interface IssuedBackupCodes {
  /** `XXXXX-XXXXX`, shown once, never stored or logged. */
  readonly codes: readonly Secret<string>[];
  /** One value per code, in the same order: backup_codes.code_hash. */
  readonly stored: readonly string[];
}

function macInput(user: Buffer, normalised: string): Buffer {
  return encodeFields([Buffer.from('dozor/backup-code/v1'), user, Buffer.from(normalised, 'latin1')]);
}

/** The fields of an object from a caller that may break the types; none for anything else. */
function fieldsOf<T>(value: T): Partial<T> {
  return typeof value === 'object' && value !== null ? value : {};
}

function draw(): string {
  const bytes = randomBytes(BACKUP_CODE_LENGTH);
  const code = Array.from(bytes, (byte) => ALPHABET.charAt(byte % ALPHABET.length)).join('');
  bytes.fill(0);
  return code;
}

/** `count` distinct codes from the CSPRNG and their MACs under the active key. Throws BackupCodeError, without values. */
export function issueBackupCodes(keyring: Keyring, input: BackupCodesInput): IssuedBackupCodes {
  const { userId, count } = fieldsOf(input);
  if (typeof count !== 'number' || !Number.isInteger(count) || count < MIN_BACKUP_CODES || count > MAX_BACKUP_CODES) {
    throw new BackupCodeError('invalid_count');
  }
  const user = uuidBytes(userId);
  if (user === null) throw new BackupCodeError('invalid_user');
  const key = activeSubkey(keyring, LABEL);
  const codes = new Set<string>();
  for (let draws = 0; codes.size < count; draws += 1) {
    if (draws >= count * MAX_DRAWS_PER_CODE) throw new BackupCodeError('generation_failed');
    codes.add(draw());
  }
  const list = [...codes];
  return {
    codes: list.map((code) => new Secret(`${code.slice(0, 5)}-${code.slice(5)}`)),
    stored: list.map((code) => `v1.${keyring.activeKeyId}.${hmacSha256(key, macInput(user, code)).toString('base64url')}`),
  };
}

/**
 * The code as it was issued, from what a person typed: NFKC (full-width forms), white space and dashes removed, upper case,
 * O read as 0 and I, L as 1 (Crockford). Null for anything else. Never throws.
 */
export function normaliseBackupCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > MAX_BACKUP_CODE_INPUT_LENGTH) return null;
  const compact = input.normalize('NFKC').replace(SEPARATORS, '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1');
  return NORMALISED.test(compact) ? compact : null;
}

/**
 * Index of the stored MAC that the untrusted code matches, or null. Every stored value is compared, in constant time and without
 * an early exit. Malformed or unknown-key values never match. Pass only the unused codes of this user, then mark the row used as
 * described at the top of this file. Throws BackupCodeError for an invalid user or more than MAX_BACKUP_CODES values; never for
 * the code.
 */
export function matchBackupCode(keyring: Keyring, userId: string, input: unknown, stored: readonly string[]): number | null {
  const user = uuidBytes(userId);
  if (user === null) throw new BackupCodeError('invalid_user');
  if (!Array.isArray(stored)) throw new BackupCodeError('invalid_stored');
  if (stored.length > MAX_BACKUP_CODES) throw new BackupCodeError('too_many_codes');
  const code = normaliseBackupCode(input);
  // A malformed input still costs one MAC per key and one comparison per value.
  const data = macInput(user, code ?? '0'.repeat(BACKUP_CODE_LENGTH));
  const macs = new Map<string, Buffer | null>();
  let found: number | null = null;
  for (const [index, value] of stored.entries()) {
    const [, keyId, mac] = (typeof value === 'string' && value.length <= MAX_STORED_LENGTH ? STORED.exec(value) : null) ?? [];
    if (keyId === undefined || mac === undefined) continue;
    if (!macs.has(keyId)) {
      const key = subkeyOf(keyring, keyId, LABEL);
      macs.set(keyId, key === null ? null : hmacSha256(key, data));
    }
    const expected = macs.get(keyId) ?? null;
    if (expected === null) continue;
    if (equalBytes(expected, Buffer.from(mac, 'base64url')) && code !== null && found === null) found = index;
  }
  return found;
}
