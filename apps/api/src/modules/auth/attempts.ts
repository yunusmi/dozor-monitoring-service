// Counters of guesses that must outlive the request that makes them: a password, a second factor, an email code, and a reused refresh
// token. An error answer rolls its own scope back (pipeline), so these writes run in transactions of their own, committed at once.
//
// An attempt is RESERVED before it is checked (T-030 security review): one atomic UPDATE counts it and refuses it while the account is
// locked, so 20 parallel guesses get at most 5 evaluated, never 20 checks that all passed a "not locked yet" read. The fifth reserved
// attempt sets the lock itself; a success resets the counter (in the scope of the request, or `reset` when that answer is an error).
//
// This is the one place of the module that opens scopes itself (like the authenticators do): the foundation gives public routes no
// scope that commits while the answer is an error (docs/DECISIONS.md, follow-up: `ctx.scopes.userNow(userId, fn)`).
// Rule for callers: reserve BEFORE the scope of the request touches the credentials row (it would wait for itself until the scope
// timeout). Locks here are row locks FOR NO KEY UPDATE or the UPDATE itself (backend rules: never FOR UPDATE on a row others
// reference by key).
import { Inject, Injectable } from '@nestjs/common';
import type { UserScope } from '@dozor/database/client';
import { type ApiDatabase, type ApiModels, DATABASE } from '../../app/index.ts';
import { AUTH_LIMITS } from './settings.ts';

export type Reservation =
  /** Evaluate the attempt. `attemptsLeft` 0: this is the last one, a failure leaves the account locked (the lock is already set). */
  | { readonly ok: true; readonly attemptsLeft: number }
  | { readonly ok: false; readonly lockedMs: number };

export type Factor = 'password' | 'mfa';

const COLUMNS = {
  password: { count: 'failed_password_attempts', until: 'password_locked_until' },
  mfa: { count: 'failed_mfa_attempts', until: 'mfa_locked_until' },
} as const satisfies Record<Factor, { count: string; until: string }>;

const WINDOW_SECONDS = AUTH_LIMITS.failureWindowMs / 1000;
const LOCK_SECONDS = AUTH_LIMITS.lockMs / 1000;

function msUntil(value: unknown, now: Date): number {
  if (value === null || value === undefined) return 0;
  const at = value instanceof Date ? value.getTime() : typeof value === 'string' ? new Date(value).getTime() : Number.NaN;
  return Number.isFinite(at) ? Math.max(0, at - now.getTime()) : 0;
}

@Injectable()
export class AttemptStore {
  constructor(@Inject(DATABASE) private readonly database: ApiDatabase) {}

  /**
   * One attempt of `factor`, counted before it is checked. The count restarts after 15 minutes without a change of the row (updated_at,
   * the clock of the database) and after a lock ran out; the lock times use `now`, the clock of the API, like every other check.
   */
  reserve(userId: string, factor: Factor, now: Date): Promise<Reservation> {
    return this.#reserve(userId, factor, now, null) as Promise<Reservation>;
  }

  /**
   * The same, after `guard` (a read in the same short transaction) said the attempt may be made at all: null when it said no, and
   * nothing is counted. For /auth/mfa: without a live ticket nobody can use up the tries of a person. Called BEFORE the scope of the
   * request is opened: a request never holds two connections of the pool (20 parallel ones would wait for each other).
   */
  reserveIf(userId: string, factor: Factor, now: Date, guard: (scope: UserScope<ApiModels>) => Promise<boolean>): Promise<Reservation | null> {
    return this.#reserve(userId, factor, now, guard);
  }

  #reserve(userId: string, factor: Factor, now: Date, guard: ((scope: UserScope<ApiModels>) => Promise<boolean>) | null): Promise<Reservation | null> {
    const { count, until } = COLUMNS[factor];
    const next = `CASE WHEN ${until} IS NULL AND updated_at > now() - make_interval(secs => $3) THEN ${count} + 1 ELSE 1 END`;
    return this.database.user(userId, async (scope) => {
      const { query } = scope;
      if (guard !== null && !(await guard(scope))) return null;
      const [row] = await query(
        `UPDATE public.user_credentials SET ${count} = ${next}, ${until} = CASE WHEN ${next} >= $4 THEN CAST($2 AS timestamptz) + make_interval(secs => $5) ELSE NULL END ` +
          `WHERE user_id = $1 AND (${until} IS NULL OR ${until} <= CAST($2 AS timestamptz)) RETURNING ${count} AS attempts`,
        [userId, now.toISOString(), WINDOW_SECONDS, AUTH_LIMITS.maxFailures, LOCK_SECONDS],
      );
      if (row !== undefined) return { ok: true, attemptsLeft: Math.max(0, AUTH_LIMITS.maxFailures - Number(row['attempts'])) };
      const [locked] = await query(`SELECT ${until} AS until FROM public.user_credentials WHERE user_id = $1`, [userId]);
      const ms = msUntil(locked?.['until'], now);
      // No credentials row: nothing to count, and the check that follows fails anyway.
      return ms > 0 ? { ok: false, lockedMs: ms } : { ok: true, attemptsLeft: AUTH_LIMITS.maxFailures };
    });
  }

  /** A success whose answer is an error (a correct password of an unconfirmed address): the counter starts again. */
  reset(userId: string, factor: Factor): Promise<void> {
    return this.database.user(userId, async ({ models, transaction }) => {
      const values = factor === 'password' ? { failedPasswordAttempts: 0, passwordLockedUntil: null } : { failedMfaAttempts: 0, mfaLockedUntil: null };
      await models.UserCredential.update(values, { where: { userId }, transaction });
    });
  }

  /**
   * One try of an email code (verify-email), counted before it is checked: per person across codes, so a new code does not give new
   * tries. 5 tries within 15 minutes (by the creation of the codes tried) refuse further tries until those codes are 15 minutes old.
   * The credentials row of the person, FOR NO KEY UPDATE, serialises the count.
   */
  reserveEmailCode(userId: string): Promise<Reservation> {
    return this.database.user(userId, async ({ models, transaction, query }) => {
      await models.UserCredential.findOne({ where: { userId }, attributes: ['userId'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
      // created_at is written by the database: the window and the wait use its clock.
      const [tried] = await query(
        "SELECT coalesce(sum(attempts), 0) AS tries, extract(epoch FROM min(created_at) + make_interval(secs => $2) - now()) AS wait FROM public.email_codes " +
          "WHERE user_id = $1 AND purpose = 'verify-email' AND attempts > 0 AND created_at > now() - make_interval(secs => $2)",
        [userId, WINDOW_SECONDS],
      );
      const tries = Number(tried?.['tries'] ?? 0);
      if (tries >= AUTH_LIMITS.maxFailures) {
        const wait = Number(tried?.['wait'] ?? 0);
        return { ok: false, lockedMs: Math.max(1000, Number.isFinite(wait) ? Math.ceil(wait * 1000) : AUTH_LIMITS.lockMs) };
      }
      await query("UPDATE public.email_codes SET attempts = attempts + 1 WHERE user_id = $1 AND purpose = 'verify-email' AND consumed_at IS NULL", [userId]);
      return { ok: true, attemptsLeft: AUTH_LIMITS.maxFailures - tries - 1 };
    });
  }

  /** A wrong email code after its reservation: the code is used up after its last try. */
  emailCodeFailed(userId: string, codeId: string, now: Date): Promise<void> {
    return this.database.user(userId, async ({ models, transaction }) => {
      const row = await models.EmailCode.findOne({ where: { id: codeId, userId }, attributes: ['attempts', 'consumedAt'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
      if (row === null || row.consumedAt !== null || row.attempts < AUTH_LIMITS.emailCodeTries) return;
      await models.EmailCode.update({ consumedAt: now }, { where: { id: codeId, userId, consumedAt: null }, transaction });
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
