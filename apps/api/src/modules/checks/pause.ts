// The pause of the cloud runs of checks (T-353, Q-06 (a), Q-123): written in the transaction of the change that decided it (a look that
// revokes a domain, a look that confirms one, a save of a paused check the limits allow) and audited per check. The decision is core's
// (@dozor/core/checks pause.ts); the domains module calls these writers (domains/pause.ts). The worker's sweep writes the same columns
// and the same audit entries with its own statements (apps/worker/src/domains/sweep.ts).
// Locks: the check rows FOR NO KEY UPDATE in id order, after everything the caller holds (the company NO KEY UPDATE first, see
// domains/pause.ts); a check deleted meanwhile is simply not there. A check save locks its service and then the check; this writer locks no
// service, so the two never wait on each other in a cycle.
import type { CloudPauseReason } from '@dozor/core/checks';
import { type AuditRecorder, FoundationError } from '../../app/index.ts';
import { dateOrNull, str } from '../public/rows.ts';
import type { Tenant } from './store.ts';

/** The audit actions of a pause and a resume, the ones the worker's sweep writes. */
export const CLOUD_PAUSED_ACTION = 'checks.cloud_paused';
export const CLOUD_RESUMED_ACTION = 'checks.cloud_resumed';

/** What paused the checks: the confirmation of this domain ended (`proof_gone`: a look found the proof gone). */
export interface PauseCause {
  readonly reason: CloudPauseReason;
  readonly domainId: string;
  readonly domain: string;
  readonly cause: 'proof_gone';
}

/** What resumed them: a confirmation of this domain, or a save of the check that the limits allowed. */
export type ResumeCause = { readonly cause: 'domain_confirmed'; readonly domainId: string; readonly domain: string } | { readonly cause: 'check_saved' };

/** $1 company, $2 ids: the running ones locked in id order (the latest committed version after a wait). */
export const LOCK_RUNNING_SQL = 'SELECT id FROM checks WHERE org_id = $1 AND id = ANY ($2::uuid[]) AND cloud_paused_reason IS NULL ORDER BY id FOR NO KEY UPDATE';
/** $1 company, $2 ids: the paused ones locked in id order, with their pause. */
export const LOCK_PAUSED_SQL = `SELECT id, cloud_paused_reason, cloud_paused_at FROM checks
  WHERE org_id = $1 AND id = ANY ($2::uuid[]) AND cloud_paused_reason IS NOT NULL ORDER BY id FOR NO KEY UPDATE`;
export const PAUSE_SQL = 'UPDATE checks SET cloud_paused_reason = $3, cloud_paused_at = $4 WHERE org_id = $1 AND id = ANY ($2::uuid[]) AND cloud_paused_reason IS NULL RETURNING id';
export const RESUME_SQL = 'UPDATE checks SET cloud_paused_reason = NULL, cloud_paused_at = NULL WHERE org_id = $1 AND id = ANY ($2::uuid[]) AND cloud_paused_reason IS NOT NULL RETURNING id';

const unique = (ids: readonly string[]): string[] => [...new Set(ids)].sort();

/** Pauses the cloud runs of the running checks among `ids` at `at`, audits each; returns the ids paused (a paused or gone one is not). */
export async function pauseCloudRuns(tenant: Tenant, audit: AuditRecorder, ids: readonly string[], at: Date, cause: PauseCause): Promise<string[]> {
  if (ids.length === 0) return [];
  const locked = (await tenant.query(LOCK_RUNNING_SQL, [tenant.orgId, unique(ids)])).map((row) => str(row, 'id'));
  if (locked.length === 0) return [];
  const paused = (await tenant.query(PAUSE_SQL, [tenant.orgId, locked, cause.reason, at])).map((row) => str(row, 'id'));
  if (paused.length !== locked.length) throw new FoundationError('a locked running check was not paused');
  for (const id of paused) {
    await audit.record({
      action: CLOUD_PAUSED_ACTION,
      objectType: 'check',
      objectId: id,
      before: { cloud_paused_reason: null, cloud_paused_at: null },
      after: { cloud_paused_reason: cause.reason, cloud_paused_at: at.toISOString(), domain: cause.domain, domain_id: cause.domainId, cause: cause.cause },
    });
  }
  return paused;
}

/** Resumes the paused checks among `ids`, audits each; returns the ids resumed (a running or gone one is not). */
export async function resumeCloudRuns(tenant: Tenant, audit: AuditRecorder, ids: readonly string[], cause: ResumeCause): Promise<string[]> {
  if (ids.length === 0) return [];
  const locked = (await tenant.query(LOCK_PAUSED_SQL, [tenant.orgId, unique(ids)])).map((row) => ({
    id: str(row, 'id'),
    reason: str(row, 'cloud_paused_reason'),
    since: dateOrNull(row, 'cloud_paused_at'),
  }));
  if (locked.length === 0) return [];
  const resumed = (await tenant.query(RESUME_SQL, [tenant.orgId, locked.map((row) => row.id)])).map((row) => str(row, 'id'));
  if (resumed.length !== locked.length) throw new FoundationError('a locked paused check was not resumed');
  for (const row of locked) {
    await audit.record({
      action: CLOUD_RESUMED_ACTION,
      objectType: 'check',
      objectId: row.id,
      before: { cloud_paused_reason: row.reason, cloud_paused_at: row.since?.toISOString() ?? null },
      after: { cloud_paused_reason: null, cloud_paused_at: null, ...(cause.cause === 'domain_confirmed' ? { domain: cause.domain, domain_id: cause.domainId } : {}), cause: cause.cause },
    });
  }
  return resumed;
}
