// The pause of the cloud checks of a revoked domain (T-353, owner answers Q-06 (a) and Q-123): the checks of the company that now reach a
// host no confirmed domain covers and are over the limits of unconfirmed domains stop running from the cloud
// (`checks.cloud_paused_reason` = 'domain_revoked', audited `checks.cloud_paused` with actor `system`). Agent locations keep running; an
// open incident is left as it is. The rules are core's (@dozor/core/checks: hostsOf, runEnvIdsOf, subjectToLimits, planRevokePauses), the
// numbers core's (UNCONFIRMED_DOMAIN_LIMITS), the decision core's (config evaluateUnverifiedDomainLimits). A confirmation, which resumes
// them, is the API's: the sweep never confirms.
//
// The pause never holds up a revoke (review of T-353, B2): the revoke commits first, marked pending in its own audit entry
// (`after.checks_pause = 'pending'`: the sweep's `domains.reverify.released`, the API looks' `domains.verify.outcome` /
// `statusPages.verifyDomain.outcome`), and the pause runs in a transaction of its own that writes `domains.checks_paused` on the domain row
// when it is done. A pause that failed (a crash between the two, a time-out, more checks than MAX_PAUSE_CHECKS) stays pending, and the
// sweep takes it again in the pass of the company on every tick (PENDING_SQL, pausePending) until it is done. The pending read is driven
// by the audit entries alone (they carry the name and the method of the revoked domain, `pause_domain` / `pause_method`), so a revoked
// row deleted before its pause still has it done; a domain confirmed again meanwhile makes nothing unconfirmed and the pause is marked done
// with nothing paused. Entries older than PENDING_HORIZON_MS (database time) are not read any more. The API pauses in the transaction of its look when it can (apps/api domains/pause.ts),
// writing `domains.checks_paused` there; a look whose company has too many checks leaves it pending for the sweep.
//
// Locks: the company NO KEY UPDATE first (the lock of every save of a check: no save passes the count meanwhile), then every domain row of
// the company (id order), then the check rows (id order): the order of T-277. Only the checks that can be subject to the limits are read
// (a cloud location, not a heartbeat, running), at most MAX_PAUSE_CHECKS of them, a page at a time.
import { CLOUD_REGIONS } from '@dozor/contracts/common';
import {
  AGENT_CHECKS_EXEMPT,
  hostsOf,
  type PauseCandidate,
  planRevokePauses,
  runEnvIdsOf,
  type SubjectRules,
  subjectToLimits,
  UNCONFIRMED_DOMAIN_LIMITS,
} from '@dozor/core/checks';
import { evaluateUnverifiedDomainLimits } from '@dozor/core/config';
import type { TenantScope } from '@dozor/database/client';
import { z } from 'zod';
import { API_OUTCOME_ACTIONS, type ConfirmedDomain, covers, REVERIFY_ACTIONS } from './decide.ts';

type Query = TenantScope<unknown>['query'];

/** The audit action of a pause, the one the API writes (apps/api checks/pause.ts). */
export const CLOUD_PAUSED_ACTION = 'checks.cloud_paused';
/** The audit action on a domain row whose pause is done (here or by the API look that revoked it). */
export const PAUSE_DONE_ACTION = 'domains.checks_paused';
/** The value of `after.checks_pause` in the entry of a revoke: the pause of its checks is still to be done. */
export const PAUSE_PENDING = 'pending';
/**
 * How far back the pending revokes are read: a pause is retried on every pass of its company until it is done, so one still pending after
 * a day failed a whole day (logged on every pass). It bounds the read of the audit log of a company on each pass.
 */
export const PENDING_HORIZON_MS = 86_400_000;
/** The entries of a revoke that may carry PAUSE_PENDING. */
export const REVOKE_ACTIONS: readonly string[] = Object.freeze([REVERIFY_ACTIONS.released, ...API_OUTCOME_ACTIONS]);
export const PAUSE_REASON = 'domain_revoked';
/** Checks read at a time. */
export const CHECKS_PAGE = 5_000;
/** The most checks that can be subject to the limits a pause reads (COUNT_SCAN of the API's checks module); more: not paused, logged. */
export const MAX_PAUSE_CHECKS = 20_000;

const RULES: SubjectRules = Object.freeze({ cloudLocations: CLOUD_REGIONS, agentChecksExempt: AGENT_CHECKS_EXEMPT });

export const PAUSE_COMPANY_SQL = 'SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE';
export const PAUSE_ROWS_SQL = 'SELECT id, domain, method, verified_at FROM domain_verifications WHERE org_id = $1 ORDER BY id FOR NO KEY UPDATE';
/**
 * $1 company, $2 REVOKE_ACTIONS, $3 PAUSE_DONE_ACTION, $4 PENDING_HORIZON_MS: the revoke entries of the last $4 ms marked pending that
 * have no done entry on their row at or after them, oldest first, with the name and the method they carry (the row may be gone). The
 * audit time is the database's (one transaction: the same instant).
 */
export const PENDING_SQL = `SELECT id, domain, method, revoked_at FROM (
    SELECT r.object_id AS id, r.diff -> 'after' ->> 'pause_domain' AS domain, r.diff -> 'after' ->> 'pause_method' AS method, r.at AS revoked_at,
      (SELECT max(c.at) FROM audit_log c WHERE c.org_id = $1 AND c.object_type = 'domain' AND c.object_id = r.object_id AND c.action = $3) AS done_at
    FROM audit_log r
    WHERE r.org_id = $1 AND r.at >= now() - $4::int * interval '1 millisecond' AND r.object_type = 'domain' AND r.action = ANY ($2::text[])
      AND r.diff -> 'after' ->> 'checks_pause' = 'pending' AND r.diff -> 'after' ->> 'pause_domain' IS NOT NULL
      AND r.diff -> 'after' ->> 'pause_method' IN ('dns', 'file')) AS revokes
  WHERE done_at IS NULL OR done_at < revoked_at
  ORDER BY revoked_at, id`;
/** The keys of the after-part of a revoke entry marked pending: the domain the pause is about. */
export const pendingMark = (domain: string, method: 'dns' | 'file'): Record<string, string> => ({ checks_pause: PAUSE_PENDING, pause_domain: domain, pause_method: method });
const SUBJECT = `org_id = $1 AND kind <> 'heartbeat' AND run_from && $2::text[] AND cloud_paused_reason IS NULL`;
/** $1 company, $2 the cloud locations, $3 the bound + 1. */
export const SUBJECT_COUNT_SQL = `SELECT count(*)::int AS n FROM (SELECT 1 FROM checks WHERE ${SUBJECT} LIMIT $3) AS subject`;
export const LIVE_ENVS_SQL = 'SELECT id FROM environments WHERE org_id = $1 AND archived_at IS NULL';
/** $1 company, $2 the cloud locations, $3/$4 the place after which the page starts (null: the first), $5 the page; oldest first. */
export const CHECKS_PAGE_SQL = `SELECT id, service_id, kind, config, interval_s, run_from, env_ids, created_at FROM checks
  WHERE ${SUBJECT} AND ($3::timestamptz IS NULL OR (created_at, id) > ($3::timestamptz, $4::uuid))
  ORDER BY created_at, id LIMIT $5`;
export const SERVICE_ENVS_SQL = 'SELECT service_id, env_id, base_url, enabled FROM service_envs WHERE org_id = $1 AND service_id = ANY ($2::uuid[])';
export const LOCK_RUNNING_SQL = 'SELECT id FROM checks WHERE org_id = $1 AND id = ANY ($2::uuid[]) AND cloud_paused_reason IS NULL ORDER BY id FOR NO KEY UPDATE';
export const PAUSE_SQL = 'UPDATE checks SET cloud_paused_reason = $3, cloud_paused_at = $4 WHERE org_id = $1 AND id = ANY ($2::uuid[]) AND cloud_paused_reason IS NULL RETURNING id';

const CheckRow = z.object({
  id: z.uuid(),
  service_id: z.uuid(),
  kind: z.string(),
  config: z.record(z.string(), z.unknown()),
  interval_s: z.number(),
  run_from: z.array(z.string()),
  env_ids: z.array(z.string()).nullable(),
  created_at: z.date(),
});
type CheckRow = z.infer<typeof CheckRow>;
const EnvRow = z.object({ service_id: z.uuid(), env_id: z.uuid(), base_url: z.string().nullable(), enabled: z.boolean() });
const IdRow = z.object({ id: z.uuid() });
const CountRow = z.object({ n: z.number().int() });
const DomainRow = z.object({ id: z.uuid(), domain: z.string().min(1), method: z.enum(['dns', 'file']), verified_at: z.date().nullable() });
const PendingRow = z.object({ id: z.uuid(), domain: z.string().min(1), method: z.enum(['dns', 'file']), revoked_at: z.date() });

/** More checks that can be subject to the limits than a pause reads: nothing is paused, the revoke stays pending (logged by the caller). */
export class TooManyChecksError extends Error {
  constructor(readonly limit: number) {
    super(`domain pause: more than ${String(limit)} checks may be subject to the limits of unconfirmed domains`);
    this.name = 'TooManyChecksError';
  }
}

/** A stored host (lower case; a trailing dot as the API reads it) covered by one of `confirmed`. */
export function coveredBy(confirmed: readonly ConfirmedDomain[], host: string): boolean {
  const name = host.endsWith('.') ? host.slice(0, -1).toLowerCase() : host.toLowerCase();
  return confirmed.some((domain) => covers(domain, name));
}

/** The decision of the limits for one unconfirmed check beside `existing` others that run (core). */
export const allowedUnconfirmed = (intervalSeconds: number, existing: number): boolean =>
  evaluateUnverifiedDomainLimits(UNCONFIRMED_DOMAIN_LIMITS, { domainVerified: false, existingUnverifiedChecks: existing, intervalSeconds }).allowed;

export interface PauseOptions {
  /** cloud_paused_at of the checks paused. */
  readonly at: Date;
  /** Checks read at a time; default CHECKS_PAGE. */
  readonly page?: number;
  /** The most checks read; default MAX_PAUSE_CHECKS. */
  readonly max?: number;
}

export interface PauseReport {
  /** The revokes whose pause this call did (each got PAUSE_DONE_ACTION). */
  readonly domains: number;
  readonly paused: readonly string[];
}

type Audit = (action: string, objectType: 'check' | 'domain', objectId: string, diff: Record<string, unknown>) => Promise<unknown>;

/** The running checks of the company that can be subject to the limits, a page at a time, with the environments of their services. */
async function candidates(query: Query, orgId: string, page: number, max: number): Promise<PauseCandidate[]> {
  const clouds = [...CLOUD_REGIONS];
  const [counted] = (await query(SUBJECT_COUNT_SQL, [orgId, clouds, max + 1])).map((row) => CountRow.parse(row));
  if ((counted?.n ?? 0) > max) throw new TooManyChecksError(max);
  const live = (await query(LIVE_ENVS_SQL, [orgId])).map((row) => IdRow.parse(row).id);
  const envs = new Map<string, { envId: string; baseUrl: string | null; enabled: boolean }[]>();
  const out: PauseCandidate[] = [];
  let after: CheckRow | null = null;
  let more = true;
  while (more) {
    const rows: CheckRow[] = (await query(CHECKS_PAGE_SQL, [orgId, clouds, after?.created_at ?? null, after?.id ?? null, page])).map((row) => CheckRow.parse(row));
    const missing = [...new Set(rows.map((row) => row.service_id))].filter((id) => !envs.has(id));
    for (const id of missing) envs.set(id, []);
    if (missing.length > 0) {
      for (const raw of await query(SERVICE_ENVS_SQL, [orgId, missing])) {
        const row = EnvRow.parse(raw);
        envs.get(row.service_id)?.push({ envId: row.env_id, baseUrl: row.base_url, enabled: row.enabled });
      }
    }
    for (const row of rows) {
      const own = envs.get(row.service_id) ?? [];
      const check = { kind: row.kind, config: row.config, runFrom: row.run_from, envIds: row.env_ids };
      out.push({
        id: row.id,
        intervalS: row.interval_s,
        subject: subjectToLimits(check, RULES),
        cloud: true,
        paused: false,
        hosts: hostsOf(check, own, runEnvIdsOf(check, { envs: own }, live)),
      });
    }
    // Rows added meanwhile cannot pass the bound: the company row is held, so no check is created or changed.
    if (out.length > max) throw new TooManyChecksError(max);
    more = rows.length === page;
    after = rows.at(-1) ?? after;
  }
  return out;
}

/**
 * Does the pending pauses of a company in the caller's transaction (see the top of the file) and audits them with `audit`. The revokes are
 * replayed in their order: for each, the domains revoked after it still count as confirmed, so every check is paused for the revoke
 * that made it unconfirmed and counted as the API would have counted it then. Nothing pending: only the locks and one read.
 */
export async function pausePending(query: Query, orgId: string, options: PauseOptions, audit: Audit): Promise<PauseReport> {
  const page = options.page ?? CHECKS_PAGE;
  const max = options.max ?? MAX_PAUSE_CHECKS;
  if (!Number.isSafeInteger(page) || page <= 0) throw new RangeError('domain pause: the page of checks must be a positive integer');
  if (!Number.isSafeInteger(max) || max <= 0) throw new RangeError('domain pause: the most checks must be a positive integer');
  await query(PAUSE_COMPANY_SQL, [orgId]);
  const rows = (await query(PAUSE_ROWS_SQL, [orgId])).map((row) => DomainRow.parse(row));
  const pending = (await query(PENDING_SQL, [orgId, REVOKE_ACTIONS, PAUSE_DONE_ACTION, PENDING_HORIZON_MS])).map((row) => PendingRow.parse(row));
  if (pending.length === 0) return { domains: 0, paused: [] };
  const confirmed: ConfirmedDomain[] = rows.filter((row) => row.verified_at !== null).map((row) => ({ domain: row.domain, method: row.method }));
  const all = await candidates(query, orgId, page, max);
  const pausedBy = new Map<string, (typeof pending)[number]>();
  pending.forEach((ended, i) => {
    const after = [...confirmed, ...pending.slice(i + 1)];
    const before = [...after, ended];
    const ids = planRevokePauses(
      all.map((check) => (pausedBy.has(check.id) ? { ...check, paused: true } : check)),
      { before: (host) => coveredBy(before, host), after: (host) => coveredBy(after, host) },
      allowedUnconfirmed,
    );
    for (const id of ids) pausedBy.set(id, ended);
  });
  const paused: string[] = [];
  if (pausedBy.size > 0) {
    const locked = (await query(LOCK_RUNNING_SQL, [orgId, [...pausedBy.keys()].sort()])).map((row) => IdRow.parse(row).id);
    for (const ended of pending) {
      const ids = locked.filter((id) => pausedBy.get(id) === ended);
      if (ids.length === 0) continue;
      const done = (await query(PAUSE_SQL, [orgId, ids, PAUSE_REASON, options.at])).map((row) => IdRow.parse(row).id);
      if (done.length !== ids.length) throw new Error('domain pause: a locked running check was not paused');
      for (const id of done) {
        await audit(CLOUD_PAUSED_ACTION, 'check', id, {
          before: { cloud_paused_reason: null, cloud_paused_at: null },
          after: { cloud_paused_reason: PAUSE_REASON, cloud_paused_at: options.at.toISOString(), domain: ended.domain, domain_id: ended.id, cause: 'proof_gone' },
        });
        paused.push(id);
      }
    }
  }
  for (const ended of pending) {
    const count = paused.filter((id) => pausedBy.get(id) === ended).length;
    await audit(PAUSE_DONE_ACTION, 'domain', ended.id, { after: { domain: ended.domain, revoked_at: ended.revoked_at.toISOString(), checks_paused: count } });
  }
  return { domains: pending.length, paused };
}
