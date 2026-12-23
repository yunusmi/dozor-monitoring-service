// Step-up of the ownership transfer (T-420, owner answer Q-135): the owner proves the account once more with the strongest factor they
// have, through the functions of sign-in and /me/mfa (auth/mfa.ts, auth/passwords.ts) and their counters (auth/attempts.ts): 5 failed
// tries of a factor within 15 minutes lock that factor for 15 minutes, for sign-in as well (one counter per person and factor).
//
// The route runs in the tenant scope WITH app.user_id (`accountRows`), so the owner's own user_credentials and backup_codes rows are
// visible in the transaction of the transfer: the code is USED (compare-and-set) in that transaction, and a transfer that fails later
// rolls the use back with everything else. The try itself is counted by AttemptStore in a short transaction of its own (committed
// whatever the answer), BEFORE this transaction touches the credentials row (attempts.ts: it would wait for itself otherwise).
// Order for a code, as #proveSecondFactor of me.controller.ts: reserve, check without a lock, lock the row (NO KEY UPDATE), use it.
// Nothing here logs; no password or code reaches a log or an audit entry.
import type { Keyring } from '@dozor/crypto/keyring';
import type { PasswordHasher } from '@dozor/crypto/password';
import type { UserScope } from '@dozor/database/client';
import { ApiError, type ApiModels } from '../../app/index.ts';
import type { AttemptStore } from '../auth/attempts.ts';
import { checkTotpCode, lockCredentials, markBackupUsed, matchBackupRow, storeTotpStep } from '../auth/mfa.ts';
import { verifyPassword } from '../auth/passwords.ts';
import { invalidCode, lockedError } from '../auth/respond.ts';
import { AUTH_LIMITS } from '../auth/settings.ts';

/** The one factor of the request (the contract lets exactly one through). */
export type StepUpProof =
  | { readonly kind: 'password'; readonly value: string }
  | { readonly kind: 'code'; readonly value: string }
  | { readonly kind: 'backup_code'; readonly value: string };

/** Which factor the request carries; null when it carries none or more than one (the contract refuses both before; fail closed). */
export function proofOf(body: { readonly current_password?: string | undefined; readonly code?: string | undefined; readonly backup_code?: string | undefined }): StepUpProof | null {
  const given: StepUpProof[] = [];
  if (body.current_password !== undefined) given.push({ kind: 'password', value: body.current_password });
  if (body.code !== undefined) given.push({ kind: 'code', value: body.code });
  if (body.backup_code !== undefined) given.push({ kind: 'backup_code', value: body.backup_code });
  return given.length === 1 ? (given[0] ?? null) : null;
}

const FIELD: Readonly<Record<StepUpProof['kind'], string>> = { password: 'body.current_password', code: 'body.code', backup_code: 'body.backup_code' };

/**
 * Which factor this account must use: the second factor when it is on, else the password. A mismatch is refused before anything is
 * counted (409 invalid_state on the field of what to send): a password never stands in for a second factor that is on.
 */
export function factorMismatch(secondFactorOn: boolean, proof: StepUpProof): ApiError | null {
  if (secondFactorOn && proof.kind === 'password') {
    return new ApiError('invalid_state', 'the second factor is on: confirm with a code from the app or a backup code', { field: 'body.code' });
  }
  if (!secondFactorOn && proof.kind !== 'password') {
    return new ApiError('invalid_state', 'the second factor is off: confirm with the current password', { field: FIELD[proof.kind] });
  }
  return null;
}

/**
 * The wrong password. 403, not the 401 of /me/password: the session is valid, and a 401 reads as "signed out" to generic clients.
 * Same code and field as the password change.
 */
export const wrongPassword = (): ApiError => new ApiError('invalid_credentials', 'the current password is wrong', { field: FIELD.password, status: 403 });

/** A wrong second factor after its reservation: the last try leaves the lock its reservation set. */
function wrongCode(attemptsLeft: number, field: string): never {
  if (attemptsLeft === 0) throw lockedError(AUTH_LIMITS.lockMs);
  const error = invalidCode(attemptsLeft);
  throw new ApiError('invalid_code', error.message, { field, headers: error.headers });
}

export interface StepUpServices {
  readonly attempts: Pick<AttemptStore, 'reserve'>;
  readonly hasher: PasswordHasher;
  readonly keyring: Keyring;
}

/**
 * Proves the account of `scope.userId` with `proof`, or throws (403/400/409/423 as above). On success the counter of that factor
 * starts again and, for a code, the code is used, both in the transaction of `scope`.
 */
export async function proveOwner(services: StepUpServices, scope: UserScope<ApiModels>, proof: StepUpProof, now: Date): Promise<void> {
  const { models, transaction, userId } = scope;
  // Read without a lock (the reservation below updates this row in another transaction).
  const credentials = await models.UserCredential.findOne({ where: { userId }, attributes: ['passwordHash', 'totpSecretEnc', 'totpEnabledAt', 'totpLastStep'], transaction });
  const envelope = credentials?.totpEnabledAt != null ? credentials.totpSecretEnc : null;
  const mismatch = factorMismatch(envelope !== null, proof);
  if (mismatch !== null) throw mismatch;

  if (proof.kind === 'password') {
    const reserved = await services.attempts.reserve(userId, 'password', now);
    if (!reserved.ok) throw lockedError(reserved.lockedMs);
    // No password (an account of OAuth only): the same work is done and the answer is "wrong".
    const checked = await verifyPassword(services.hasher, credentials?.passwordHash ?? null, proof.value);
    if (!checked.ok) throw wrongPassword();
    await models.UserCredential.update({ failedPasswordAttempts: 0, passwordLockedUntil: null }, { where: { userId }, transaction });
    return;
  }

  if (envelope === null || credentials === null) throw new ApiError('invalid_state', 'the second factor is off', { field: FIELD[proof.kind] });
  const reserved = await services.attempts.reserve(userId, 'mfa', now);
  if (!reserved.ok) throw lockedError(reserved.lockedMs);
  const field = FIELD[proof.kind];
  const step = proof.kind === 'code' ? checkTotpCode(services.keyring, userId, envelope, credentials.totpLastStep, proof.value, now) : null;
  const backupRow = proof.kind === 'backup_code' ? await matchBackupRow(scope, services.keyring, proof.value) : null;
  if (step === null && backupRow === null) wrongCode(reserved.attemptsLeft, field);
  await lockCredentials(scope);
  const used = step !== null ? await storeTotpStep(scope, step) : backupRow !== null && (await markBackupUsed(scope, backupRow, now));
  // Lost a race (the code used, or the set replaced, meanwhile): refused like a wrong code; its try was counted.
  if (!used) throw new ApiError('invalid_code', 'the code is not valid', { field });
  await models.UserCredential.update({ failedMfaAttempts: 0, mfaLockedUntil: null }, { where: { userId }, transaction });
}
