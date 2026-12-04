// How often a domain may be looked at, and what a look changes. Not in the spec: every value is a parameter here, reported in T-086.
import { FoundationError } from '../../app/index.ts';
import type { StoredDomain } from './store.ts';
import type { VerifyOutcome } from './verifier.ts';

export interface VerifyPolicy {
  /** Seconds between two looks at the same domain of a company: the API is not a tool to send requests to any name. */
  readonly cooldownSeconds: number;
  /**
   * A confirmed domain whose proof is definitely gone (`not_found`): `revoke` makes it unconfirmed, `keep` leaves it confirmed.
   * `unreachable` never changes the state: a DNS or network failure is not an answer of the owner.
   */
  readonly onProofGone: 'revoke' | 'keep';
  /** Look-ups running at once in one API process (each holds a database connection and a row lock while it runs, gate.ts). */
  readonly probesAtOnce: number;
  /** Look-ups of one company running at once in one process. */
  readonly probesAtOncePerCompany: number;
  /** Look-ups one company may start per minute in one process (deleting and creating a domain again does not reset it). */
  readonly probesPerMinutePerCompany: number;
}

/** PLACEHOLDER (open, not in the spec). The concurrency numbers come from the T-086 review (pool of 10 connections). */
export const VERIFY_POLICY: VerifyPolicy = Object.freeze({
  cooldownSeconds: 30,
  onProofGone: 'revoke',
  probesAtOnce: 2,
  probesAtOncePerCompany: 1,
  probesPerMinutePerCompany: 10,
});

/** The look-up itself (verifier.ts). PLACEHOLDER: `denyCidrs` are the public addresses of Dozor itself, an operator setting (Q-24). */
export const PROBE_SETTINGS = Object.freeze({ timeoutMs: 5_000, denyCidrs: Object.freeze<string[]>([]) });

function validTime(date: Date, what: string): number {
  const ms = date instanceof Date ? date.getTime() : Number.NaN;
  if (!Number.isFinite(ms)) throw new FoundationError(`${what} is not a valid time`);
  return ms;
}

function validPolicy(policy: VerifyPolicy): void {
  if (!Number.isSafeInteger(policy.cooldownSeconds) || policy.cooldownSeconds < 0) throw new FoundationError('cooldownSeconds must be a non-negative integer');
  if (policy.onProofGone !== 'revoke' && policy.onProofGone !== 'keep') throw new FoundationError('onProofGone must be revoke or keep');
}

/**
 * Whole seconds until the domain may be looked at again; 0 when it may now. Exactly `cooldownSeconds` after the last look it may.
 * A last look in the future (clocks of two servers) waits the whole cooldown, never longer.
 */
export function cooldownLeft(row: Pick<StoredDomain, 'lastCheckedAt'>, now: Date, policy: VerifyPolicy): number {
  validPolicy(policy);
  const nowMs = validTime(now, 'now');
  if (row.lastCheckedAt === null) return 0;
  const elapsed = nowMs - validTime(row.lastCheckedAt, 'lastCheckedAt');
  const waitMs = policy.cooldownSeconds * 1000 - Math.max(0, elapsed);
  return waitMs <= 0 ? 0 : Math.min(policy.cooldownSeconds, Math.ceil(waitMs / 1000));
}

/** The new state of the row after a look: `lastCheckedAt` is now; `verifiedAt` keeps the first confirmation. */
export function afterLook(
  row: Pick<StoredDomain, 'verifiedAt'>,
  outcome: VerifyOutcome,
  now: Date,
  policy: VerifyPolicy,
): { readonly verifiedAt: Date | null; readonly lastCheckedAt: Date } {
  validPolicy(policy);
  validTime(now, 'now');
  switch (outcome) {
    case 'verified':
      return { verifiedAt: row.verifiedAt ?? now, lastCheckedAt: now };
    case 'not_found':
      return { verifiedAt: policy.onProofGone === 'revoke' ? null : row.verifiedAt, lastCheckedAt: now };
    case 'unreachable':
      return { verifiedAt: row.verifiedAt, lastCheckedAt: now };
    default:
      throw new FoundationError('unknown outcome of a domain look-up');
  }
}
