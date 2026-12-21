// The pause of the cloud runs of checks whose domain confirmation ended (T-353, owner answers Q-06 (a) and Q-123):
//  1. only the checks over the limits of unconfirmed domains are paused (an interval under the minimum, or beyond the number a company
//     may have), the others keep running as unconfirmed checks within the limits;
//  2. only the cloud runs are paused: agent locations of the check keep running;
//  3. a confirmation that covers every host of a paused check again resumes it;
//  4. an open incident of a paused check is left as it is (nothing here).
// Pure: the caller reads the checks (oldest first), knows which hosts were covered before and after the change, and writes the decision.

/** Why the cloud runs of a check are paused (checks.cloud_paused_reason). */
export const CLOUD_PAUSE_REASONS = ['domain_revoked'] as const;
export type CloudPauseReason = (typeof CLOUD_PAUSE_REASONS)[number];

/** A check of the company as the plans read it. */
export interface PauseCandidate {
  readonly id: string;
  readonly intervalS: number;
  /** subjectToLimits (reach.ts): a heartbeat and (AGENT_CHECKS_EXEMPT) an agent-only check are not. */
  readonly subject: boolean;
  /** runsFromCloud (reach.ts): only cloud runs can be paused (Q-123 2). */
  readonly cloud: boolean;
  /** Its cloud runs are paused already (any reason). */
  readonly paused: boolean;
  /** The hosts it reaches now (hostsOf); null: it cannot be judged (its service is not there), counted as unconfirmed. */
  readonly hosts: readonly string[] | null;
}

/** Whether a confirmed domain of the company covers a host, before and after the confirmation ended. */
export interface RevokeCoverage {
  readonly before: (host: string) => boolean;
  readonly after: (host: string) => boolean;
}

/**
 * The decision of the limits for one unconfirmed check (core config evaluateUnverifiedDomainLimits with domainVerified false): may a
 * check of this interval run when the company has `existing` other unconfirmed checks that run. A malformed interval is never allowed.
 */
export type LimitJudge = (intervalSeconds: number, existing: number) => boolean;

const unconfirmed = (check: PauseCandidate, covered: (host: string) => boolean): boolean => check.hosts === null || check.hosts.some((host) => !covered(host));

/**
 * The checks whose cloud runs a confirmation that ended must pause. `checks` are every check of the company, oldest first: the checks
 * that ran unconfirmed already (subject, not paused) are counted first; then each check the change left unconfirmed, oldest first,
 * keeps running only when the limits allow it beside those counted so far (it is counted then), else it is paused. A check without a
 * cloud location (agent-only, when agent checks are not exempt) cannot be paused (Q-123 2) and is counted as running.
 */
export function planRevokePauses(checks: readonly PauseCandidate[], coverage: RevokeCoverage, allowed: LimitJudge): string[] {
  const live = checks.filter((check) => check.subject && !check.paused);
  let count = live.filter((check) => unconfirmed(check, coverage.before)).length;
  const pauses: string[] = [];
  for (const check of live) {
    if (unconfirmed(check, coverage.before) || !unconfirmed(check, coverage.after)) continue;
    if (!check.cloud || allowed(check.intervalS, count)) count += 1;
    else pauses.push(check.id);
  }
  return pauses;
}

/**
 * The paused checks a confirmation resumes (Q-123 3): every host they reach is covered now. A check that cannot be judged stays paused;
 * one that is no longer subject to the limits or has no cloud location any more has nothing to pause and is resumed.
 */
export function planResumes(paused: readonly PauseCandidate[], coveredNow: (host: string) => boolean): string[] {
  return paused
    .filter((check) => check.paused && check.hosts !== null && (!check.subject || !check.cloud || !unconfirmed(check, coveredNow)))
    .map((check) => check.id);
}
