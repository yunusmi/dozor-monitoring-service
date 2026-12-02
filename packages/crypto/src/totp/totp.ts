// TOTP (RFC 6238) for the second factor: HMAC-SHA1, a secret of 160 random bits (RFC 4226 R6), stored only as the envelope of the
// purpose totp-secret (user_credentials.totp_secret_enc), bound to the user: a value copied to another row does not decrypt.
//
// No clock inside: the caller passes `nowMs`. Replay protection: verifyTotp returns the time step it accepted; the caller stores it
// with a compare-and-set and passes it back as `lastStep` next time:
//   UPDATE user_credentials SET totp_last_step = $step WHERE user_id = $user AND (totp_last_step IS NULL OR totp_last_step < $step)
// and accepts the sign-in only when one row was updated; zero rows means a concurrent request used this or a later code.
// pg returns bigint as a string: pass Number(totp_last_step).
//
// SHA1 stays: authenticator apps ignore or mishandle other algorithms. digits and period are parameters without defaults (no answer
// in the handoff); the same values must be used for enrolment and verification, apps read them from the URI.
import { randomBytes } from 'node:crypto';
import { HOTP, Secret as OtpSecret, TOTP } from 'otpauth';
import { equalBytes } from '../internal/bytes.ts';
import { decrypt, encrypt } from '../envelope/envelope.ts';
import { type Keyring } from '../keyring/keyring.ts';
import { exposeText, Secret } from '../redact/secret.ts';

export const TOTP_SECRET_BYTES = 20;
export const TOTP_DIGITS = [6, 7, 8] as const;
export type TotpDigits = (typeof TOTP_DIGITS)[number];
export const MIN_TOTP_PERIOD_SECONDS = 15;
export const MAX_TOTP_PERIOD_SECONDS = 120;
/** Steps on each side of the current one. 10 steps of 120 s are 20 minutes: anything wider is a wrong configuration. */
export const MAX_TOTP_WINDOW = 10;
export const MAX_TOTP_ISSUER_LENGTH = 64;
export const MAX_TOTP_ACCOUNT_LENGTH = 320;
/** Of the untrusted code, checked before the normalisation and the removal of white space. */
export const MAX_TOTP_INPUT_LENGTH = 32;

const ALGORITHM = 'SHA1';
const BASE32_SECRET = /^[A-Z2-7]{32}$/;
/** Latest time of a JavaScript Date. */
const MAX_TIME_MS = 8.64e15;
/** No colon (it separates issuer and account in the label), no control, format (U+202E, zero-width) characters or lone surrogates. */
const LABEL = /^[^:\p{Cc}\p{Cf}\p{Cs}]+$/u;

export type TotpErrorCode = 'invalid_params' | 'invalid_issuer' | 'invalid_account' | 'invalid_time' | 'invalid_last_step' | 'invalid_secret';

/** Carries a code only: never the secret, the code or the account. Untrusted codes never cause it. */
export class TotpError extends Error {
  override readonly name = 'TotpError';

  constructor(readonly code: TotpErrorCode) {
    super(`totp refused: ${code}`);
  }
}

export interface TotpParams {
  readonly digits: TotpDigits;
  readonly periodSeconds: number;
}

export interface TotpEnrolmentInput extends TotpParams {
  readonly userId: string;
  /** Shown in the app above the code, for example the product name. */
  readonly issuer: string;
  /** Shown under the issuer, usually the email address of the user. */
  readonly accountName: string;
}

export interface TotpEnrolment {
  /** Base32 for typing by hand. Shown once during setup, never stored or logged. */
  readonly secret: Secret<string>;
  /** otpauth://totp/... for the QR code; contains the secret. */
  readonly uri: Secret<string>;
  /** The only stored form: user_credentials.totp_secret_enc. */
  readonly envelope: Buffer;
}

export interface TotpCheck extends TotpParams {
  readonly userId: string;
  /** Accepted steps on each side of the current one: 1 tolerates 30 s of clock drift with a period of 30 s. */
  readonly window: number;
  /** Unix time in milliseconds. */
  readonly nowMs: number;
  /** The step stored after the last accepted code, null before the first one. */
  readonly lastStep: number | null;
}

/**
 * `replayed`: the code is right for a step that is not after lastStep. Answer both failures the same way to the client and count
 * both as failed attempts; the reason is for logs and metrics.
 */
export type TotpVerification =
  | { readonly ok: true; readonly step: number }
  | { readonly ok: false; readonly reason: 'invalid' | 'replayed' };

function checkParams(params: TotpParams): void {
  if (typeof params !== 'object' || params === null) throw new TotpError('invalid_params');
  const { digits, periodSeconds } = params;
  if (!TOTP_DIGITS.includes(digits)) throw new TotpError('invalid_params');
  if (!Number.isInteger(periodSeconds) || periodSeconds < MIN_TOTP_PERIOD_SECONDS || periodSeconds > MAX_TOTP_PERIOD_SECONDS) {
    throw new TotpError('invalid_params');
  }
}

function validLabel(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && value.trim() === value && LABEL.test(value);
}

/**
 * A new secret from the CSPRNG, its envelope and the enrolment URI. Store the envelope with totp_enabled_at null and enable the
 * factor only after verifyTotp accepted a first code (and store its step). Throws TotpError or EncryptError, without values.
 */
export function enrolTotp(keyring: Keyring, input: TotpEnrolmentInput): TotpEnrolment {
  checkParams(input);
  if (!validLabel(input.issuer, MAX_TOTP_ISSUER_LENGTH)) throw new TotpError('invalid_issuer');
  if (!validLabel(input.accountName, MAX_TOTP_ACCOUNT_LENGTH)) throw new TotpError('invalid_account');
  const bytes = randomBytes(TOTP_SECRET_BYTES);
  const secret = new OtpSecret({ buffer: Uint8Array.from(bytes).buffer });
  bytes.fill(0);
  const base32 = secret.base32;
  const envelope = encrypt(keyring, { purpose: 'totp-secret', userId: input.userId }, new Secret(base32));
  const totp = new TOTP({
    issuer: input.issuer,
    label: input.accountName,
    issuerInLabel: true,
    secret,
    algorithm: ALGORITHM,
    digits: input.digits,
    period: input.periodSeconds,
  });
  return { secret: new Secret(base32), uri: new Secret(totp.toString()), envelope };
}

/** Digits only: NFKC (full-width digits), every white space (NBSP too) removed, as for backup codes. Null for anything else. */
function readCode(code: unknown, digits: TotpDigits): string | null {
  if (typeof code !== 'string' || code.length > MAX_TOTP_INPUT_LENGTH) return null;
  const compact = code.normalize('NFKC').replace(/\s/gu, '');
  return compact.length === digits && /^[0-9]+$/.test(compact) ? compact : null;
}

function openSecret(keyring: Keyring, userId: string, envelope: Uint8Array): OtpSecret {
  // DecryptError (no reason, no bytes) for a wrong key, user or a damaged value.
  const base32 = exposeText(decrypt(keyring, { purpose: 'totp-secret', userId }, envelope));
  if (base32 === null || !BASE32_SECRET.test(base32)) throw new TotpError('invalid_secret');
  return OtpSecret.fromBase32(base32);
}

/**
 * Checks an untrusted code against every step of the window, all of them in constant time and without an early exit, and accepts
 * the latest matching step after lastStep: the same code is never accepted twice. Throws TotpError for wrong parameters and
 * DecryptError for an envelope that does not open; never for the code.
 */
export function verifyTotp(keyring: Keyring, check: TotpCheck, envelope: Uint8Array, code: unknown): TotpVerification {
  checkParams(check);
  const { digits, periodSeconds, window, nowMs, lastStep } = check;
  if (!Number.isInteger(window) || window < 0 || window > MAX_TOTP_WINDOW) throw new TotpError('invalid_params');
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs < 0 || nowMs > MAX_TIME_MS) throw new TotpError('invalid_time');
  if (lastStep !== null && (!Number.isSafeInteger(lastStep) || lastStep < 0)) throw new TotpError('invalid_last_step');
  const secret = openSecret(keyring, check.userId, envelope);
  const given = readCode(code, digits);
  const current = Math.floor(nowMs / 1000 / periodSeconds);
  // Bytes of the same length for every step: a malformed code is compared with zeros, so its time is the same too.
  const candidate = Buffer.from(given ?? '0'.repeat(digits), 'latin1');
  let accepted: number | null = null;
  let replayed = false;
  for (let step = current - window; step <= current + window; step += 1) {
    if (step < 0) continue;
    const expected = Buffer.from(HOTP.generate({ secret, algorithm: ALGORITHM, digits, counter: step }), 'latin1');
    const matches = equalBytes(candidate, expected) && given !== null;
    const fresh = lastStep === null || step > lastStep;
    if (matches && fresh) accepted = step;
    if (matches && !fresh) replayed = true;
  }
  if (accepted !== null) return { ok: true, step: accepted };
  return { ok: false, reason: replayed ? 'replayed' : 'invalid' };
}
