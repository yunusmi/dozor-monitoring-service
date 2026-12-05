// How many invite letters may leave (T-158 review): every create and resend sends a mail to an address the sender chose, so both
// are limited, as the mail of sign-in is (auth/throttle.ts MailCooldown):
//   - one letter per address per minute, keyed by a hash of the normalised address (never the address itself). In the memory of
//     ONE process, like the other limits of the API: with N processes an address gets up to N letters a minute;
//   - at most `dailyPerCompany` letters per company within any 24 hours, counted from the audit log of the company (create and
//     resend entries), so it holds across processes and restarts. Invites are serialised on the company row, so the count is exact.
// A refused letter is 429 `rate_limited` with Retry-After; nothing is kept.
import { createHash } from 'node:crypto';
import type { TenantScope } from '@dozor/database/client';
import { ApiError, type ApiModels } from '../../app/index.ts';
import { AUTH_LIMITS } from '../auth/settings.ts';

export const INVITE_LIMITS = Symbol('dozor.orgs.invite-limits');
export const INVITE_COOLDOWN = Symbol('dozor.orgs.invite-cooldown');

export interface InviteMailLimits {
  /** Milliseconds between two letters to one address. */
  readonly cooldownMs: number;
  /** Letters (create and resend) of one company within `windowMs`. */
  readonly dailyPerCompany: number;
  readonly windowMs: number;
}

/** INTERIM (Q-104, the owner confirms the numbers): the cooldown of sign-in mail, 100 letters a day per company. */
export const DEFAULT_INVITE_MAIL_LIMITS: InviteMailLimits = Object.freeze({
  cooldownMs: AUTH_LIMITS.mailCooldownMs,
  dailyPerCompany: 100,
  windowMs: 24 * 60 * 60 * 1000,
});

/** The audit actions that each sent one letter. */
export const LETTER_ACTIONS: readonly string[] = ['orgs.invites.create', 'orgs.invites.resend'];

const MAX_KEYS = 100_000;

export function addressKey(email: string): string {
  return createHash('sha256').update(`dozor/orgs/invite\n${email.trim().toLowerCase()}`).digest('base64url');
}

export function rateLimited(ms: number, message: string): ApiError {
  return new ApiError('rate_limited', message, { headers: { 'retry-after': String(Math.max(1, Math.ceil(ms / 1000))) } });
}

/** One letter per address per `cooldownMs`; bounded, the oldest entries go first. */
export class InviteCooldown {
  readonly #last = new Map<string, number>();

  constructor(private readonly cooldownMs: number) {}

  /** Milliseconds until the next letter may go to this address, or 0 (and this letter is counted now). */
  take(email: string, now: number): number {
    const key = addressKey(email);
    const last = this.#last.get(key);
    if (last !== undefined && now - last < this.cooldownMs) return last + this.cooldownMs - now;
    this.#last.delete(key);
    if (this.#last.size >= MAX_KEYS) {
      const oldest = this.#last.keys().next();
      if (oldest.done !== true) this.#last.delete(oldest.value);
    }
    this.#last.set(key, now);
    return 0;
  }
}

// Sequelize 6 operators are registered symbols (lib/operators.js); the API has no dependency on sequelize (see app/pagination.ts).
const GTE = Symbol.for('gte');

/** Throws 429 when the company sent `dailyPerCompany` letters within the window; Retry-After when the oldest of them ages out. */
export async function assertCompanyLetterBudget(scope: TenantScope<ApiModels>, limits: InviteMailLimits, now: Date): Promise<void> {
  const since = new Date(now.getTime() - limits.windowMs);
  const rows = await scope.models.AuditLog.findAll({
    where: { action: [...LETTER_ACTIONS], at: { [GTE]: since } } as never,
    attributes: ['at'],
    order: [['at', 'ASC']],
    limit: limits.dailyPerCompany,
    transaction: scope.transaction,
  });
  if (rows.length < limits.dailyPerCompany) return;
  const oldest = rows[0]?.at ?? now;
  throw rateLimited(oldest.getTime() + limits.windowMs - now.getTime(), 'the company sent too many invites today, try again later');
}
