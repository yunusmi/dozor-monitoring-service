// The pause of the cloud checks of a released domain (T-353, owner answers Q-06 (a) and Q-123), in the settle of the sweep that releases
// it: the checks of the company that now reach a host no confirmed domain covers and are over the limits of unconfirmed domains stop
// running from the cloud (`checks.cloud_paused_reason` = 'domain_revoked', audited `checks.cloud_paused` with actor `system`), as after a
// look of the API that revokes (apps/api domains/pause.ts). Agent locations keep running; an open incident is left as it is. The rules are
// core's (@dozor/core/checks: hostsOf, runEnvIdsOf, subjectToLimits, planRevokePauses), the numbers core's (UNCONFIRMED_DOMAIN_LIMITS) and
// the decision core's (config evaluateUnverifiedDomainLimits). A confirmation, which resumes them, is the API's: the sweep never confirms.
// The caller holds the company NO KEY UPDATE (taken after the pages, before the domain rows), so no save of a check of the company passes
// the count meanwhile; the check rows are locked here in id order. Every check of the company is read, a page at a time.
import { CLOUD_REGIONS } from '@dozor/contracts/common';
import {
  AGENT_CHECKS_EXEMPT,
  hostsOf,
  type PauseCandidate,
  planRevokePauses,
  runEnvIdsOf,
  runsFromCloud,
  type SubjectRules,
  subjectToLimits,
  UNCONFIRMED_DOMAIN_LIMITS,
} from '@dozor/core/checks';
import { evaluateUnverifiedDomainLimits } from '@dozor/core/config';
import type { TenantScope } from '@dozor/database/client';
import { z } from 'zod';
import { type ConfirmedDomain, covers } from './decide.ts';

type Query = TenantScope<unknown>['query'];

/** The audit action of a pause, the one the API writes (apps/api checks/pause.ts). */
export const CLOUD_PAUSED_ACTION = 'checks.cloud_paused';
export const PAUSE_REASON = 'domain_revoked';
/** Checks read at a time (COUNT_SCAN of the API's checks module). */
export const CHECKS_PAGE = 20_000;

const RULES: SubjectRules = Object.freeze({ cloudLocations: CLOUD_REGIONS, agentChecksExempt: AGENT_CHECKS_EXEMPT });

export const LIVE_ENVS_SQL = 'SELECT id FROM environments WHERE org_id = $1 AND archived_at IS NULL';
/** $1 company, $2/$3 the place after which the page starts (null: the first), $4 the page: every check, oldest first (as the API reads them). */
export const CHECKS_PAGE_SQL = `SELECT id, service_id, kind, config, interval_s, run_from, env_ids, created_at, cloud_paused_reason FROM checks
  WHERE org_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) > ($2::timestamptz, $3::uuid))
  ORDER BY created_at, id LIMIT $4`;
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
  cloud_paused_reason: z.string().nullable(),
});
type CheckRow = z.infer<typeof CheckRow>;
const EnvRow = z.object({ service_id: z.uuid(), env_id: z.uuid(), base_url: z.string().nullable(), enabled: z.boolean() });
const IdRow = z.object({ id: z.uuid() });

/** A stored host (lower case; a trailing dot as the API reads it) covered by one of `confirmed`. */
export function coveredBy(confirmed: readonly ConfirmedDomain[], host: string): boolean {
  const name = host.endsWith('.') ? host.slice(0, -1).toLowerCase() : host.toLowerCase();
  return confirmed.some((domain) => covers(domain, name));
}

/** The decision of the limits for one unconfirmed check beside `existing` others that run (core). */
export const allowedUnconfirmed = (intervalSeconds: number, existing: number): boolean =>
  evaluateUnverifiedDomainLimits(UNCONFIRMED_DOMAIN_LIMITS, { domainVerified: false, existingUnverifiedChecks: existing, intervalSeconds }).allowed;

export interface PauseInput {
  readonly orgId: string;
  /** The released row. */
  readonly ended: ConfirmedDomain & { readonly id: string };
  /** The confirmed domains of the company after the release (read under the locks of the domain rows). */
  readonly remaining: readonly ConfirmedDomain[];
  readonly at: Date;
  /** Checks read at a time; default CHECKS_PAGE. */
  readonly page?: number;
}

/** Every check of the company, a page at a time, with the environments of their services. */
async function candidates(query: Query, orgId: string, page: number): Promise<PauseCandidate[]> {
  const live = (await query(LIVE_ENVS_SQL, [orgId])).map((row) => IdRow.parse(row).id);
  const envs = new Map<string, { envId: string; baseUrl: string | null; enabled: boolean }[]>();
  const out: PauseCandidate[] = [];
  let after: CheckRow | null = null;
  let more = true;
  while (more) {
    const rows: CheckRow[] = (await query(CHECKS_PAGE_SQL, [orgId, after?.created_at ?? null, after?.id ?? null, page])).map((row) => CheckRow.parse(row));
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
        cloud: runsFromCloud(row.run_from, CLOUD_REGIONS),
        paused: row.cloud_paused_reason !== null,
        hosts: hostsOf(check, own, runEnvIdsOf(check, { envs: own }, live)),
      });
    }
    more = rows.length === page;
    after = rows.at(-1) ?? after;
  }
  return out;
}

/**
 * Pauses the cloud runs of the checks core's plan names after `ended` was released, audits each with `audit`; returns the ids paused.
 * A check deleted or paused meanwhile is not paused again.
 */
export async function pauseAfterRelease(
  query: Query,
  input: PauseInput,
  audit: (objectId: string, diff: Record<string, unknown>) => Promise<unknown>,
): Promise<string[]> {
  const page = input.page ?? CHECKS_PAGE;
  if (!Number.isSafeInteger(page) || page <= 0) throw new RangeError('domain reverify: the page of checks must be a positive integer');
  const before = [...input.remaining, { domain: input.ended.domain, method: input.ended.method }];
  const ids = planRevokePauses(
    await candidates(query, input.orgId, page),
    { before: (host) => coveredBy(before, host), after: (host) => coveredBy(input.remaining, host) },
    allowedUnconfirmed,
  );
  if (ids.length === 0) return [];
  const locked = (await query(LOCK_RUNNING_SQL, [input.orgId, [...ids].sort()])).map((row) => IdRow.parse(row).id);
  if (locked.length === 0) return [];
  const paused = (await query(PAUSE_SQL, [input.orgId, locked, PAUSE_REASON, input.at])).map((row) => IdRow.parse(row).id);
  if (paused.length !== locked.length) throw new Error('domain reverify: a locked running check was not paused');
  for (const id of paused) {
    await audit(id, {
      before: { cloud_paused_reason: null, cloud_paused_at: null },
      after: { cloud_paused_reason: PAUSE_REASON, cloud_paused_at: input.at.toISOString(), domain: input.ended.domain, domain_id: input.ended.id, cause: 'proof_gone' },
    });
  }
  return paused;
}
