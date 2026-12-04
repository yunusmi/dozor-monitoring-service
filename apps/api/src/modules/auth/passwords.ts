// Passwords: argon2id through the hasher of @dozor/crypto (T-009), one per process with a small queue, and the rules of a NEW password
// beyond the contract's length (BUSINESS_LOGIC 1): not the email address, and not a well-known password.
//
// Not done here (no data and no approved dependency): the check against a breach corpus (HIBP-style). The short list below catches
// the most common long passwords only; the `password_leaked` code is reserved for the real check.
import { createPasswordHasher, type PasswordHasher, PasswordError } from '@dozor/crypto/password';
import { Secret } from '@dozor/crypto/redact';
import { ApiError } from '../../app/index.ts';
import type { AuthSettings } from './settings.ts';

const COMMON = new Set([
  '123456789012',
  '1234567890123',
  '12345678901234',
  '123456789123',
  '111111111111',
  '000000000000',
  'qwertyuiopas',
  'qwertyuiop12',
  'qwerty123456',
  '1q2w3e4r5t6y',
  'password1234',
  'password12345',
  'passwordpassword',
  'iloveyou1234',
  'administrator',
  'abcdefghijkl',
  'abc123456789',
  'йцукенгшщзхъ',
  'qwertyqwerty',
  'aaaaaaaaaaaa',
]);

/** Why a new password is refused, or null. Length and characters are the contract's. */
export function newPasswordProblem(password: string, email: string): 'password_weak' | null {
  const plain = password.normalize('NFKC').toLowerCase();
  if (plain === email.trim().toLowerCase() || plain === email.trim().toLowerCase().split('@')[0]) return 'password_weak';
  if (COMMON.has(plain)) return 'password_weak';
  if (new Set(plain).size <= 2) return 'password_weak';
  return null;
}

export function assertNewPassword(password: string, email: string): void {
  if (newPasswordProblem(password, email) !== null) {
    throw new ApiError('password_weak', 'the password is too easy to guess', { field: 'body.password' });
  }
}

export function createHasher(settings: AuthSettings): PasswordHasher {
  return createPasswordHasher(settings.hasher);
}

/** A busy hasher is a temporary refusal (503 with Retry-After), never a wrong password. */
function hasherFailure(error: unknown): never {
  if (error instanceof PasswordError && error.code === 'busy') {
    throw new ApiError('unavailable', 'too many sign-ins at once, try again', { headers: { 'retry-after': '1' } });
  }
  throw error;
}

export async function hashPassword(hasher: PasswordHasher, password: string): Promise<string> {
  try {
    return await hasher.hash(new Secret(password));
  } catch (error) {
    return hasherFailure(error);
  }
}

/** `stored` null: no account or no password; the same work is done and the answer is false. */
export async function verifyPassword(hasher: PasswordHasher, stored: string | null, password: string): Promise<{ ok: boolean; rehash: boolean }> {
  try {
    const result = await hasher.verify(stored, new Secret(password));
    return result.ok ? { ok: true, rehash: result.rehash } : { ok: false, rehash: false };
  } catch (error) {
    // A stored hash the hasher refuses (corrupt row) is a wrong password for the caller; the work was not done, but the row is broken.
    if (error instanceof PasswordError && error.code === 'invalid_hash') return { ok: false, rehash: false };
    return hasherFailure(error);
  }
}
