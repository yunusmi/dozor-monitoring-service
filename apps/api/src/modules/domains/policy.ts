// How often a domain may be looked at, and what a look changes. Not in the spec: every value is a parameter here, reported in T-086.
import { FoundationError, type ProbeCaps } from '../../app/index.ts';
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
  /** Look-ups running at once in one API process (the caps of the probe, VERIFY_CAPS; since T-202 no connection is held meanwhile). */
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

/** What the caps add to the time-out of the verifier before they abort a look-up that did not end by itself. */
const CAPS_GRACE_MS = 1_000;

/**
 * The caps of a look-up outside the transaction of its request (app/probe-steps.ts, T-202). The numbers are those of VERIFY_POLICY
 * (T-086, PLACEHOLDER); one look-up per caller at once is INTERIM like the per-company cap of test runs (Q-87, open).
 */
/** Injection token of the caps of the look-ups (module.ts: VERIFY_CAPS in the running API; tests pass their own time-out). */
export const VERIFY_CAPS_OF = Symbol('dozor.domains.verify-caps');

export const VERIFY_CAPS: ProbeCaps = Object.freeze({
  name: 'domains.verify',
  perProcess: VERIFY_POLICY.probesAtOnce,
  perCompany: VERIFY_POLICY.probesAtOncePerCompany,
  perCaller: 1,
  timeoutMs: PROBE_SETTINGS.timeoutMs + CAPS_GRACE_MS,
});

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
