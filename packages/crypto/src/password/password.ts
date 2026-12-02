// Passwords: argon2id (@node-rs/argon2), the parameters are a part of the stored PHC string `$argon2id$v=19$m=..,t=..,p=..$salt$hash`.
//
// Parameters (RFC 9106 section 4, second recommended option, with one lane): m = 64 MiB, t = 3, p = 1, 16 bytes of salt, 32 bytes of
// output. Measured on a Ryzen 5 5625U (T-009, 2026-12-02, Node 22, release build of the binding): hash 92 ms median (84-113),
// verify 114 ms; four hashes at once 172 ms. One lane: an attacker pays m * t per guess whatever p is, and p > 1 would take
// p threads of the libuv pool per sign-in. The RAM of one call is m, so the memory of a process is at most maxConcurrent * 64 MiB.
//
// Text of a password (decided in T-009, see the report for Q-48):
//  - Unicode NFKC (NIST SP 800-63B 5.1.1.2): the same password typed on another keyboard (full-width digits, composed or decomposed
//    letters) gives the same bytes. Nothing is trimmed, the letter case stays.
//  - At most 256 bytes of UTF-8 after normalisation (at least 64 characters of any script, 128 of Cyrillic); at most 1024 UTF-16 units
//    before, so that the normalisation itself has bounded work. A lone surrogate is refused: two passwords would share the bytes.
//  - Wiping the Buffer handed to argon2 is best-effort hygiene, not a security control: the password stays in immutable JS strings
//    (the Secret, the normalised text) and the native binding may copy it. Do not rely on it.
//  - The minimum length (12 characters, BUSINESS_LOGIC 1), "not the email" and the breach check belong to the validation of the
//    request; this file only refuses the empty password, so that an old or imported hash keeps working.
import { type Algorithm, hash as argonHash, parseOptions, verify as argonVerify, type Version } from '@node-rs/argon2';
import { utf8Bytes } from '../internal/bytes.ts';
import { exposeText, type Secret } from '../redact/secret.ts';

export const PASSWORD_HASH_PARAMS = Object.freeze({
  /** KiB: 64 MiB. */
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
  outputLen: 32,
});

export const MAX_PASSWORD_BYTES = 256;
/** Before normalisation: NFKC may join (e + U+0301) or split (U+FDFA, 18 characters) code points. */
export const MAX_PASSWORD_INPUT_LENGTH = 1024;
/** The CHECK of user_credentials.password_hash allows 512 characters. */
export const MAX_PASSWORD_HASH_LENGTH = 512;

/** Hashes of a corrupted or hostile row are refused before the work: m = 4 GiB would stop the process. */
const STORED_LIMITS = Object.freeze({ maxMemoryCost: 262_144, maxTimeCost: 16, maxParallelism: 8, minOutputLen: 16, maxOutputLen: 64 });
const MIN_SALT_BYTES = 16;
const MAX_CONCURRENT = 64;
const MAX_QUEUED = 10_000;
const ARGON2ID: Algorithm = 2;
const VERSION_13: Version = 1;
const STORED = /^\$argon2id\$v=19\$m=[0-9]{1,10},t=[0-9]{1,10},p=[0-9]{1,3}\$[A-Za-z0-9+/]{11,64}\$[A-Za-z0-9+/]{22,86}$/;

/**
 * Compared with when there is no user or no password, so that "no such account" costs one verification as well.
 * The password of this hash is unknown (random bytes, thrown away); a match is ignored anyway. Same parameters as new hashes.
 */
const DUMMY_HASH = '$argon2id$v=19$m=65536,t=3,p=1$4eFihPKcZEX+QLRjRcPIew$Tj5V+pSME0BF+u0dMNFxE1/Zo9uJxUfLmy9T0IEYb8w';

export type PasswordProblem = 'invalid_password' | 'empty_password' | 'password_too_long';
export type PasswordErrorCode = PasswordProblem | 'busy' | 'invalid_hash' | 'invalid_options' | 'hash_failed';

/** Carries a code only: never the password, the stored hash or the error of the library. */
export class PasswordError extends Error {
  override readonly name = 'PasswordError';

  constructor(readonly code: PasswordErrorCode) {
    super(`password operation refused: ${code}`);
  }
}

export interface PasswordHasherOptions {
  /**
   * argon2 calls running at once in this process; each holds 64 MiB. Keep it below UV_THREADPOOL_SIZE (4 by default): the pool
   * also serves fs, dns and zlib. No default: it depends on the memory and the cores of the container.
   */
  readonly maxConcurrent: number;
  /** Calls waiting for a slot; one more is refused with PasswordError('busy') at once, for a 503 or 429. */
  readonly maxQueued: number;
}

export type PasswordVerification = { readonly ok: false } | { readonly ok: true; readonly rehash: boolean };

export interface PasswordHasher {
  /** The PHC string to store. Throws PasswordError only. */
  hash(password: Secret<string>): Promise<string>;
  /**
   * `stored` null: the account does not exist or has no password; the same work is done and the result is false.
   * A password that cannot be valid is false without the work (its length is no secret). `rehash`: store hash(password) now.
   * Throws PasswordError ('invalid_hash', 'busy', 'hash_failed'), never for the password.
   */
  verify(stored: string | null, password: Secret<string>): Promise<PasswordVerification>;
}

function encode(password: unknown): Buffer | PasswordProblem {
  const text = exposeText(password);
  if (text === null) return 'invalid_password';
  if (text.length > MAX_PASSWORD_INPUT_LENGTH) return 'password_too_long';
  // NFKC keeps a lone surrogate, utf8Bytes refuses it.
  const normalised = utf8Bytes(text.normalize('NFKC'));
  if (normalised === null) return 'invalid_password';
  if (normalised.length === 0) return 'empty_password';
  if (normalised.length > MAX_PASSWORD_BYTES) {
    normalised.fill(0);
    return 'password_too_long';
  }
  return normalised;
}

/** Why hash would refuse this password, or null. For the validation of a request. Never throws. */
export function passwordProblem(password: unknown): PasswordProblem | null {
  const encoded = encode(password);
  if (typeof encoded === 'string') return encoded;
  encoded.fill(0);
  return null;
}

interface StoredParams {
  readonly memoryCost: number;
  readonly timeCost: number;
  readonly parallelism: number;
  readonly outputLen: number;
  readonly saltLen: number;
}

/** Null for anything that is not an argon2id v19 hash inside the limits. Never throws. */
function storedParams(stored: unknown): StoredParams | null {
  if (typeof stored !== 'string' || stored.length > MAX_PASSWORD_HASH_LENGTH || !STORED.test(stored)) return null;
  try {
    const parsed = parseOptions(stored);
    const inside =
      parsed.algorithm === ARGON2ID &&
      parsed.version === VERSION_13 &&
      parsed.memoryCost <= STORED_LIMITS.maxMemoryCost &&
      parsed.timeCost >= 1 &&
      parsed.timeCost <= STORED_LIMITS.maxTimeCost &&
      parsed.parallelism >= 1 &&
      parsed.parallelism <= STORED_LIMITS.maxParallelism &&
      parsed.memoryCost >= 8 * parsed.parallelism &&
      parsed.outputLen >= STORED_LIMITS.minOutputLen &&
      parsed.outputLen <= STORED_LIMITS.maxOutputLen &&
      parsed.saltLen >= 8;
    return inside ? parsed : null;
  } catch {
    // The parser of the library could quote the input: only "not a hash" goes out.
    return null;
  }
}

/** Weaker in any dimension than new hashes. Stronger or equal hashes are kept: lowering the costs later needs no rehash. */
function weaker(params: StoredParams): boolean {
  return (
    params.memoryCost < PASSWORD_HASH_PARAMS.memoryCost ||
    params.timeCost < PASSWORD_HASH_PARAMS.timeCost ||
    params.outputLen < PASSWORD_HASH_PARAMS.outputLen ||
    params.saltLen < MIN_SALT_BYTES
  );
}

/** Whether a stored hash should be replaced at the next successful sign-in. Throws PasswordError('invalid_hash'). */
export function needsRehash(stored: string): boolean {
  const params = storedParams(stored);
  if (params === null) throw new PasswordError('invalid_hash');
  return weaker(params);
}

/** A counting semaphore with a bounded queue, first come first served. */
class Gate {
  readonly #maxConcurrent: number;
  readonly #maxQueued: number;
  readonly #queue: (() => void)[] = [];
  #running = 0;

  constructor(maxConcurrent: number, maxQueued: number) {
    this.#maxConcurrent = maxConcurrent;
    this.#maxQueued = maxQueued;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#running < this.#maxConcurrent) {
      this.#running += 1;
    } else {
      if (this.#queue.length >= this.#maxQueued) throw new PasswordError('busy');
      // The slot is handed over by the finishing call, #running does not change.
      await new Promise<void>((resolve) => this.#queue.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = this.#queue.shift();
      if (next === undefined) this.#running -= 1;
      else next();
    }
  }
}

function boundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** One hasher per process: the limits hold only for the calls of the same instance. Throws PasswordError('invalid_options'). */
export function createPasswordHasher(options: PasswordHasherOptions): PasswordHasher {
  const { maxConcurrent, maxQueued }: Partial<PasswordHasherOptions> =
    typeof options === 'object' && options !== null ? options : {};
  if (!boundedInteger(maxConcurrent, 1, MAX_CONCURRENT) || !boundedInteger(maxQueued, 0, MAX_QUEUED)) {
    throw new PasswordError('invalid_options');
  }
  const gate = new Gate(maxConcurrent, maxQueued);

  return Object.freeze({
    async hash(password: Secret<string>): Promise<string> {
      const bytes = encode(password);
      if (typeof bytes === 'string') throw new PasswordError(bytes);
      try {
        const stored = await gate.run(() =>
          argonHash(bytes, { ...PASSWORD_HASH_PARAMS, algorithm: ARGON2ID, version: VERSION_13 }),
        );
        // Our own output is checked like a stored one: a changed default of the library must not reach the database.
        if (storedParams(stored) === null) throw new PasswordError('hash_failed');
        return stored;
      } catch (error) {
        if (error instanceof PasswordError) throw error;
        throw new PasswordError('hash_failed');
      } finally {
        // Best-effort only, not a security control (the password also lives in JS strings; the binding may copy it).
        bytes.fill(0);
      }
    },

    async verify(stored: string | null, password: Secret<string>): Promise<PasswordVerification> {
      const params = stored === null ? null : storedParams(stored);
      if (stored !== null && params === null) throw new PasswordError('invalid_hash');
      const bytes = encode(password);
      if (typeof bytes === 'string') return { ok: false };
      try {
        // The comparison inside the library is constant time (argon2 crate, subtle::ConstantTimeEq).
        const matched = await gate.run(() => argonVerify(stored ?? DUMMY_HASH, bytes));
        if (params === null || matched !== true) return { ok: false };
        return { ok: true, rehash: weaker(params) };
      } catch (error) {
        if (error instanceof PasswordError) throw error;
        throw new PasswordError('hash_failed');
      } finally {
        // Best-effort only, not a security control (the password also lives in JS strings; the binding may copy it).
        bytes.fill(0);
      }
    },
  });
}

/** For the tests of this topic only (index.ts does not export it). */
export const internals = Object.freeze({ DUMMY_HASH });
