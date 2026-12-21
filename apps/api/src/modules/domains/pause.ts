// Checks of a domain whose confirmation ended (T-353, owner answers Q-06 (a) and Q-123). When a look of the domains screen or of a
// status page revokes a confirmed row, the cloud checks of the company that now reach a host no confirmed domain covers, and that are over
// the limits of unconfirmed domains (an interval under the minimum, or beyond the number of unconfirmed checks a company may have, counted
// with the checks that ran unconfirmed already, oldest first), stop running from the cloud: `checks.cloud_paused_reason` =
// 'domain_revoked', audited `checks.cloud_paused` per check. Agent locations keep running; an open incident is left as it is. When a look
// confirms a row, every paused check whose hosts are all covered again resumes (`checks.cloud_resumed`, cause domain_confirmed). The rules
// are core's (@dozor/core/checks pause.ts), the same as the worker's sweep (apps/worker/src/domains/sweep.ts), which revokes too.
// A DELETE of a row the look revoked judges nothing: its checks were paused when it was revoked, and a confirmation of any domain that
// covers them resumes them. A DELETE of a confirmed row is still judged and refused over the limits (T-213, services/reach.ts).
// Bounded (review of T-353, B2): only the checks a revoke may pause are read (a cloud location, not a heartbeat, running), and only when
// there are at most `page` (COUNT_SCAN_LIMIT) of them. More: the look revokes without pausing and marks its audit entry
// `checks_pause: 'pending'`; the worker's sweep does the pause in a transaction of its own (apps/worker domains/pause.ts), so a revoke never
// waits for, or fails with, the pause of a very large company.
// Locks: the caller holds the company NO KEY UPDATE (serialiseCompany, the lock of every save of a check and of every change that moves
// checks, services/reach.ts), taken after the pages and before the domain rows (the order of T-277, claims.ts), so no save of a check
// passes the count meanwhile and none is judged against a coverage this change is ending. The check rows are locked by the writers
// (checks/pause.ts).
import { type PauseCandidate, planResumes, planRevokePauses, runsFromCloud } from '@dozor/core/checks';
import { CLOUD_REGIONS } from '@dozor/contracts/common';
import type { AuditRecorder } from '../../app/index.ts';
import { pauseCloudRuns, resumeCloudRuns } from '../checks/pause.ts';
import { type CheckCursor, countPauseCandidates, loadChecksByIds, loadCloudPaused, loadPauseCandidatesPage, type StoredCheck } from '../checks/store.ts';
import { hostsOf, subjectToLimits } from '../checks/unverified.ts';
import { runEnvIdsOf } from '../checks/not-running.ts';
import { companyEnvIds, loadServices, type StoredService } from '../services/store.ts';
import { allowedUnconfirmed } from './limits.ts';
import { DOMAIN_RULES, isHostVerified, type VerifiedDomain } from './name.ts';
import type { StoredDomain, Tenant } from './store.ts';

/** The candidate of core's plans for a stored check, with the services and the live environments of the company. */
function candidateOf(check: StoredCheck, services: ReadonlyMap<string, StoredService>, envIds: readonly string[], paused: ReadonlySet<string>): PauseCandidate {
  const service = services.get(check.serviceId);
  return {
    id: check.id,
    intervalS: check.intervalS,
    subject: subjectToLimits(check),
    cloud: runsFromCloud(check.runFrom, CLOUD_REGIONS),
    paused: paused.has(check.id),
    // A check whose service is not there cannot be judged (core counts it as unconfirmed, never pauses or resumes it).
    hosts: service === undefined ? null : hostsOf(check, service.envs, runEnvIdsOf(check, service, envIds)),
  };
}

/** The services of these checks not yet in `services`, read in one statement. */
async function addServices(tenant: Tenant, services: Map<string, StoredService>, checks: readonly StoredCheck[]): Promise<void> {
  const missing = [...new Set(checks.map((check) => check.serviceId))].filter((id) => !services.has(id));
  for (const service of await loadServices(tenant, missing)) services.set(service.id, service);
}

/** The value of `after.checks_pause` in the audit entry of a look whose revoke left the pause to the worker's sweep. */
export const PAUSE_PENDING = 'pending';

/**
 * The keys added to the after-part of the outcome entry of such a look: the mark and the domain it is about. The name and the method are
 * repeated under keys of their own (the entry keeps only the keys that changed), so the sweep finds the pause even when the row is
 * deleted before it (apps/worker domains/pause.ts PENDING_SQL reads the entries alone).
 */
export const pendingMark = (domain: StoredDomain): Record<string, string> => ({ checks_pause: PAUSE_PENDING, pause_domain: domain.domain, pause_method: domain.method });

/**
 * After `ended` lost its confirmation in this transaction (the caller wrote `verified_at = NULL`): pauses the cloud runs of the checks
 * the plan names and returns their ids. `remaining` are the confirmed domains of the company after the change (read under the locks of
 * the domain rows). The checks a revoke may pause are read in one page of at most `page` (COUNT_SCAN_LIMIT); a company with more of them
 * is not judged on a part: `deferred`, nothing is read or paused, and the caller marks its audit entry PAUSE_PENDING for the sweep.
 */
export async function pauseOnRevoke(
  tenant: Tenant,
  audit: AuditRecorder,
  ended: StoredDomain,
  remaining: readonly VerifiedDomain[],
  at: Date,
  page: number,
): Promise<string[] | 'deferred'> {
  if (!Number.isSafeInteger(page) || page <= 0) throw new RangeError('pauseOnRevoke: page must be a positive integer');
  if ((await countPauseCandidates(tenant, page)) > page) return 'deferred';
  const envIds = await companyEnvIds(tenant);
  const paused = new Set<string>();
  const services = new Map<string, StoredService>();
  const candidates: PauseCandidate[] = [];
  let cursor: CheckCursor | null = null;
  let more = true;
  while (more) {
    const checks = await loadPauseCandidatesPage(tenant, cursor, page);
    await addServices(tenant, services, checks);
    for (const check of checks) candidates.push(candidateOf(check, services, envIds, paused));
    const last = checks.at(-1);
    more = checks.length === page && last !== undefined;
    if (last !== undefined) cursor = { createdAt: last.createdAt, id: last.id };
  }
  const before = [...remaining, { domain: ended.domain, method: ended.method }];
  const ids = planRevokePauses(
    candidates,
    { before: (host) => isHostVerified(before, host, DOMAIN_RULES), after: (host) => isHostVerified(remaining, host, DOMAIN_RULES) },
    allowedUnconfirmed,
  );
  return pauseCloudRuns(tenant, audit, ids, at, { reason: 'domain_revoked', domainId: ended.id, domain: ended.domain, cause: 'proof_gone' });
}

/**
 * After `confirmed` was confirmed in this transaction: resumes every paused check whose hosts the confirmed domains of the company
 * (`confirmedNow`, `confirmed` among them) all cover, and returns their ids. Only the paused checks are read.
 */
export async function resumeOnConfirm(tenant: Tenant, audit: AuditRecorder, confirmed: StoredDomain, confirmedNow: readonly VerifiedDomain[]): Promise<string[]> {
  const paused = new Set((await loadCloudPaused(tenant)).keys());
  if (paused.size === 0) return [];
  const checks = await loadChecksByIds(tenant, [...paused]);
  const services = new Map<string, StoredService>();
  await addServices(tenant, services, checks);
  const envIds = await companyEnvIds(tenant);
  const ids = planResumes(
    checks.map((check) => candidateOf(check, services, envIds, paused)),
    (host) => isHostVerified(confirmedNow, host, DOMAIN_RULES),
  );
  return resumeCloudRuns(tenant, audit, ids, { cause: 'domain_confirmed', domainId: confirmed.id, domain: confirmed.domain });
}
