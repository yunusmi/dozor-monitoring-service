// Records that must outlive the request that found them: a failed password, a failed second factor, a wrong email code, a reused
// refresh token. The request answers with an error, and an error rolls its own scope back (pipeline), so these writes run in a
// transaction of their own, committed before the error is thrown.
//
// This is the one place of the module that opens scopes itself (like the authenticators do): the foundation gives public routes no
// scope that commits while the answer is an error. Request for the foundation: `ctx.scopes.userNow(userId, fn)` that commits at once.
// Rule for callers: the scope of the request must not hold a row lock on a row written here (it would wait for itself until the
// scope timeout); the flows read without a row lock until the failure is recorded. Locks here are FOR NO KEY UPDATE (backend rules: never FOR UPDATE on a row others reference by key).
import { Inject, Injectable } from '@nestjs/common';
import { type ApiDatabase, DATABASE } from '../../app/index.ts';
import { AUTH_LIMITS } from './settings.ts';

export interface FailureOutcome {
  /** Tries left before the lock; 0 when this failure started it. */
  readonly attemptsLeft: number;
  readonly locked: boolean;
}

@Injectable()
export class AttemptStore {
  constructor(@Inject(DATABASE) private readonly database: ApiDatabase) {}

  /** A wrong password of an existing account. 5 within 15 minutes: password_locked_until = now + 15 min. */
  passwordFailed(userId: string, now: Date): Promise<FailureOutcome> {
    return this.database.user(userId, async ({ models, transaction }) => {
      const row = await models.UserCredential.findOne({ where: { userId }, attributes: ['failedPasswordAttempts', 'updatedAt'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
      if (row === null) return { attemptsLeft: AUTH_LIMITS.maxFailures, locked: false };
      // updated_at is the time of the last change of the row: an old count does not add up over days.
      const fresh = now.getTime() - row.updatedAt.getTime() < AUTH_LIMITS.failureWindowMs;
      const count = (fresh ? row.failedPasswordAttempts : 0) + 1;
      const locked = count >= AUTH_LIMITS.maxFailures;
      await models.UserCredential.update(
        locked ? { failedPasswordAttempts: 0, passwordLockedUntil: new Date(now.getTime() + AUTH_LIMITS.lockMs) } : { failedPasswordAttempts: count },
        { where: { userId }, transaction },
      );
      return { attemptsLeft: locked ? 0 : AUTH_LIMITS.maxFailures - count, locked };
    });
  }

  /** A wrong TOTP or backup code. 5 within 15 minutes: mfa_locked_until = now + 15 min. */
  mfaFailed(userId: string, now: Date): Promise<FailureOutcome> {
    return this.database.user(userId, async ({ models, transaction }) => {
      const row = await models.UserCredential.findOne({ where: { userId }, attributes: ['failedMfaAttempts', 'updatedAt'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
      if (row === null) return { attemptsLeft: AUTH_LIMITS.maxFailures, locked: false };
      const fresh = now.getTime() - row.updatedAt.getTime() < AUTH_LIMITS.failureWindowMs;
      const count = (fresh ? row.failedMfaAttempts : 0) + 1;
      const locked = count >= AUTH_LIMITS.maxFailures;
      await models.UserCredential.update(
        locked ? { failedMfaAttempts: 0, mfaLockedUntil: new Date(now.getTime() + AUTH_LIMITS.lockMs) } : { failedMfaAttempts: count },
        { where: { userId }, transaction },
      );
      return { attemptsLeft: locked ? 0 : AUTH_LIMITS.maxFailures - count, locked };
    });
  }

  /** A wrong email code: one try used; the last one uses the code up. */
  emailCodeFailed(userId: string, codeId: string, now: Date): Promise<void> {
    return this.database.user(userId, async ({ models, transaction }) => {
      const row = await models.EmailCode.findOne({ where: { id: codeId, userId }, attributes: ['attempts', 'consumedAt'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
      if (row === null || row.consumedAt !== null) return;
      const attempts = row.attempts + 1;
      await models.EmailCode.update(
        attempts >= AUTH_LIMITS.emailCodeTries ? { attempts, consumedAt: now } : { attempts },
        { where: { id: codeId, userId }, transaction },
      );
    });
  }

  /** A refresh token used a second time (stolen and raced): the whole session and all of its refresh tokens end. */
  endSession(userId: string, sessionId: string, now: Date): Promise<void> {
    return this.database.user(userId, async ({ models, transaction }) => {
      await models.Session.update({ revokedAt: now }, { where: { id: sessionId, userId, revokedAt: null }, transaction });
      await models.RefreshToken.update({ revokedAt: now }, { where: { sessionId, userId, revokedAt: null }, transaction });
    });
  }
}
