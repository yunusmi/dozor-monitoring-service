// How many invite letters may leave (T-158 review, T-258): every create and resend sends a mail to an address the sender chose, so both
// are limited, as the mail of sign-in is (auth/throttle.ts MailCooldown):
//   - one letter per address per minute PER COMPANY, keyed by a hash of company id and normalised address (never the address itself):
//     company A's letter neither delays company B's nor shows that A invited the address. In the memory of ONE process, like the other
//     limits of the API: with N processes an address gets up to N letters a minute;
//   - a looser cap per address: `dailyPerAddress` distinct companies within `windowMs`, same memory, so one address cannot be
//     flooded by many companies. Each company counts once per window, so filling it takes that many distinct companies; its 429 says only that the address got many
//     letters, with the whole window as Retry-After (coarse: no timing of anyone's letter);
//   - at most `dailyPerCompany` letters per company within any 24 hours, counted from the audit log of the company (create and
//     resend entries), so it holds across processes and restarts. Invites are serialised on the company row, so the count is exact.
// A refused letter is 429 `rate_limited` with Retry-After. The address limits are reserved at the check (one synchronous step, so two
// parallel creates for one address are limited) and given back (`release`) when the request fails and rolls back.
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
  /** Letters to one address from all companies together within `windowMs`. */
  readonly dailyPerAddress: number;
  readonly windowMs: number;
}

/** INTERIM (Q-104, the owner confirms the numbers): the cooldown of sign-in mail, 100 letters a day per company, 10 per address. */
export const DEFAULT_INVITE_MAIL_LIMITS: InviteMailLimits = Object.freeze({
  cooldownMs: AUTH_LIMITS.mailCooldownMs,
  dailyPerCompany: 100,
  dailyPerAddress: 10,
  windowMs: 24 * 60 * 60 * 1000,
});

/** The audit actions that each sent one letter. */
export const LETTER_ACTIONS: readonly string[] = ['orgs.invites.create', 'orgs.invites.resend'];

const MAX_KEYS = 100_000;

/** A hash of the normalised address (and the company for the cooldown); never the address itself. */
export function inviteAddressKey(email: string, orgId?: string): string {
  const scope = orgId === undefined ? '' : `${orgId}\n`;
  return createHash('sha256').update(`dozor/orgs/invite\n${scope}${email.trim().toLowerCase()}`).digest('base64url');
}

export function rateLimited(ms: number, message: string): ApiError {
  return new ApiError('rate_limited', message, { headers: { 'retry-after': String(Math.max(1, Math.ceil(ms / 1000))) } });
}

/** The answer of `InviteCooldown.take`: `wait` > 0 is a refusal (`why` names the limit), else the letter is reserved until `release`. */
export type LetterReservation =
  | { readonly ok: true; readonly wait: 0; readonly release: () => void }
  | { readonly ok: false; readonly wait: number; readonly why: 'cooldown' | 'address_cap' };

/** One letter per address and company per `cooldownMs`, `dailyPerAddress` distinct companies per address; bounded, oldest go first. */
export class InviteCooldown {
  readonly #last = new Map<string, number>();
  /** Per address: the companies (by hashed key) that sent to it within the window, with the time of their first letter. */
  readonly #sent = new Map<string, Map<string, number>>();

  constructor(
    private readonly cooldownMs: number,
    private readonly perAddress: number,
    private readonly windowMs: number,
  ) {}

  /**
   * Reserves a letter of `orgId` to `email` at `now`, or says how many ms to wait. Synchronous: parallel callers cannot both pass.
   * The cap counts each COMPANY once per window (a company's own repeats are limited by its cooldown and daily budget), so filling it
   * takes `perAddress` distinct companies and one company cannot block the others. Its wait is coarse: always the whole window.
   */
  take(orgId: string, email: string, now: number): LetterReservation {
    const key = inviteAddressKey(email, orgId);
    const capKey = inviteAddressKey(email);
    const last = this.#last.get(key);
    if (last !== undefined && now - last < this.cooldownMs) return { ok: false, wait: last + this.cooldownMs - now, why: 'cooldown' };
    const live = new Map([...(this.#sent.get(capKey) ?? [])].filter(([, at]) => now - at < this.windowMs));
    const counted = live.has(key);
    if (!counted && live.size >= this.perAddress) return { ok: false, wait: this.windowMs, why: 'address_cap' };

    this.#last.delete(key);
    this.#sent.delete(capKey);
    for (const map of [this.#last, this.#sent]) {
      if (map.size >= MAX_KEYS) {
        const first = map.keys().next();
        if (first.done !== true) map.delete(first.value);
      }
    }
    this.#last.set(key, now);
    if (!counted) live.set(key, now);
    this.#sent.set(capKey, live);
    let released = false;
    return {
      ok: true,
      wait: 0,
      release: () => {
        if (released) return;
        released = true;
        if (this.#last.get(key) === now) {
          if (last === undefined) this.#last.delete(key);
          else this.#last.set(key, last);
        }
        const mine = this.#sent.get(capKey);
        if (!counted && mine?.get(key) === now) {
          mine.delete(key);
          if (mine.size === 0) this.#sent.delete(capKey);
        }
      },
    };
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
