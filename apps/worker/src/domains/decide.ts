// What one look of the re-verification (T-277) does to a confirmed domain. Pure: no I/O, the time is given.
//
// The wait for a proof that is gone (a "streak") is kept in the audit log of the company, not in a column: the first look that finds the
// proof definitely gone writes `domains.reverify.missing` with the time (`proof_missing_since`); a later look that finds it again writes
// `domains.reverify.restored`; the release writes `domains.reverify.released`. The latest of these three entries of the domain row, or
// of an API look that found the proof (API_OUTCOME_ACTIONS with outcome `verified`), says whether a streak is open and since when. So the state survives restarts and is the same for every worker, and every change of it is
// audited anyway.
//
// Fail closed toward keeping the confirmation:
// - `unreachable` (no usable answer) changes nothing: it neither starts, nor continues, nor ends a streak;
// - a streak whose time is missing or malformed is treated as no streak: the look starts a new one, so the wait starts again;
// - a streak older than the current confirmation (`verified_at`: the API revoked and confirmed the domain again since) is no streak;
// - a streak time in the future (clocks) waits until it is reached, plus the whole grace;
// - a release needs a look that finds the proof gone at least `graceMs` after the first one (inclusive), so never fewer than two looks.

export const REVERIFY_ACTIONS = Object.freeze({
  missing: 'domains.reverify.missing',
  restored: 'domains.reverify.restored',
  released: 'domains.reverify.released',
});

export const STREAK_ACTIONS: readonly string[] = Object.freeze([REVERIFY_ACTIONS.missing, REVERIFY_ACTIONS.restored, REVERIFY_ACTIONS.released]);

/**
 * The outcome entries of a look of the API (apps/api domains.controller.ts and status.controller.ts OUTCOME_ACTION, object `domain`,
 * `after.outcome`). One with outcome `verified` ends a streak like `restored`: the proof was there after the streak began.
 */
export const API_OUTCOME_ACTIONS: readonly string[] = Object.freeze(['domains.verify.outcome', 'statusPages.verifyDomain.outcome']);

export type Look = 'verified' | 'not_found' | 'unreachable';

export type Streak = { readonly kind: 'none' } | { readonly kind: 'open'; readonly since: number };

export type Decision =
  | { readonly kind: 'keep' }
  | { readonly kind: 'missing'; readonly since: number }
  | { readonly kind: 'restored'; readonly since: number }
  | { readonly kind: 'release'; readonly since: number };

const NO_STREAK: Streak = Object.freeze({ kind: 'none' });

/** The streak of a domain row from the latest of its STREAK_ACTIONS entries (undefined: none) and its current confirmation. */
export function streakOf(latest: { readonly action: unknown; readonly since: unknown } | undefined, verifiedAt: Date): Streak {
  const confirmed = verifiedAt instanceof Date ? verifiedAt.getTime() : Number.NaN;
  if (!Number.isFinite(confirmed)) throw new RangeError('domain reverify: verifiedAt is not a valid time');
  if (latest === undefined || latest.action !== REVERIFY_ACTIONS.missing) return NO_STREAK;
  if (typeof latest.since !== 'string') return NO_STREAK;
  const since = Date.parse(latest.since);
  if (!Number.isFinite(since) || since < confirmed) return NO_STREAK;
  return { kind: 'open', since };
}

export function decide(look: Look, streak: Streak, now: number, graceMs: number): Decision {
  if (!Number.isFinite(now)) throw new RangeError('domain reverify: now is not a valid time');
  if (!Number.isSafeInteger(graceMs) || graceMs < 0) throw new RangeError('domain reverify: graceMs must be a non-negative integer');
  switch (look) {
    case 'verified':
      return streak.kind === 'open' ? { kind: 'restored', since: streak.since } : { kind: 'keep' };
    case 'not_found':
      if (streak.kind !== 'open') return { kind: 'missing', since: now };
      return now - streak.since >= graceMs ? { kind: 'release', since: streak.since } : { kind: 'keep' };
    case 'unreachable':
      return { kind: 'keep' };
    default:
      // A look this module does not know is no answer.
      return { kind: 'keep' };
  }
}

/** Coverage of a confirmed domain, the PLACEHOLDER of the API (domains/name.ts DOMAIN_RULES, open): DNS covers its subdomains, a file only its host. */
export const COVERAGE = Object.freeze({ dns: 'subdomains', file: 'exact' } as const);

export interface ConfirmedDomain {
  readonly domain: string;
  readonly method: 'dns' | 'file';
}

/** True when `confirmed` covers `host` (a stored, lower-case name): itself or, by the rules of its method, a name below it. */
export function covers(confirmed: ConfirmedDomain, host: string): boolean {
  if (typeof host !== 'string' || host.length === 0) return false;
  if (host === confirmed.domain) return true;
  return COVERAGE[confirmed.method] === 'subdomains' && host.endsWith(`.${confirmed.domain}`);
}
