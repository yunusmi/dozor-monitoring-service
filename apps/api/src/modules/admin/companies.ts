// Q5: the companies as aggregates and the platform totals, read through the functions of dozor_stats (T-197) in the transaction of the
// operator. Only what those functions return reaches the answer: counts, times, and the id, name, slug and region of a company, plus the
// open abuse flags an operator set. The state of the status column is judged here with the thresholds of the admin policy.
import type { CompaniesResponse, CompanyState, SignupFlag } from '@dozor/contracts/admin';
import {
  type CompanyAggregate,
  statsCheckLoad,
  statsCompanies,
  statsDeliveries,
  statsTotals,
  type StatsRegion,
} from '@dozor/database/models/operator';
import { type Region, REGIONS } from '@dozor/contracts/common';
import type { z } from 'zod';
import { FoundationError, type OperatorApiScope } from '../../app/index.ts';
import { openFlagsOf } from './flags.ts';
import { type CompanyPolicy, daysAgo } from './policy.ts';

type CompaniesAnswer = z.input<typeof CompaniesResponse>;

/**
 * The Q5 status of a company: `inactive` when neither a session of a member nor a change was seen within `inactiveDays` (or never);
 * else `noisy_alerts` from `noisyAlerts` alerts within the window; else `active`. Exactly at a boundary counts as inside it.
 */
export function companyState(row: Pick<CompanyAggregate, 'lastSeenAt' | 'lastAuditAt' | 'alerts'>, now: Date, policy: CompanyPolicy): CompanyState {
  const since = daysAgo(now, policy.inactiveDays).getTime();
  const seen = [row.lastSeenAt, row.lastAuditAt].some((at) => at !== null && at.getTime() >= since);
  if (!seen) return 'inactive';
  return row.alerts >= policy.noisyAlerts ? 'noisy_alerts' : 'active';
}

/** A region of the contract; anything else in the database is a fault of the server (500), never shown as another region. */
export function regionOf(value: string): Region {
  const region = REGIONS.find((known) => known === value);
  if (region === undefined) throw new FoundationError('a company of an unknown region');
  return region;
}

export interface CompaniesInput {
  readonly region: StatsRegion;
  readonly cursor: string | null;
  readonly limit: number;
}

// stats_totals has no regional filter. Count all pages in the operator transaction, independently of the visible cursor.
async function regionTotals(scope: OperatorApiScope, region: StatsRegion, now: Date, policy: CompanyPolicy) {
  const totals = { companies: 0, companiesNew: 0, companiesDeleting: 0, companiesActiveMembers: 0, companiesActiveAudit: 0 };
  const newSince = daysAgo(now, policy.newDays);
  const activeSince = daysAgo(now, policy.activeDays);
  let after: string | null = null;
  for (;;) {
    const rows: readonly CompanyAggregate[] = await statsCompanies(scope, { region, since: now, after, limit: 500 });
    for (const row of rows) {
      totals.companies++;
      if (row.createdAt >= newSince) totals.companiesNew++;
      if (row.deleting) totals.companiesDeleting++;
      if (row.lastSeenAt && row.lastSeenAt >= activeSince) totals.companiesActiveMembers++;
      if (row.lastAuditAt && row.lastAuditAt >= activeSince) totals.companiesActiveAudit++;
    }
    const last = rows.at(-1);
    if (!last || rows.length < 500) return totals;
    after = last.orgId;
  }
}

function inactiveDays(row: CompanyAggregate, now: Date) {
  const last = Math.max(row.lastSeenAt?.getTime() ?? -Infinity, row.lastAuditAt?.getTime() ?? -Infinity);
  return Number.isFinite(last) ? Math.max(0, Math.floor((now.getTime() - last) / 86_400_000)) : null;
}

export async function readCompanies(scope: OperatorApiScope, input: CompaniesInput, now: Date, policy: CompanyPolicy): Promise<CompaniesAnswer> {
  const rows = await statsCompanies(scope, { region: input.region, since: daysAgo(now, policy.windowDays), after: input.cursor, limit: input.limit });
  const totals = input.region === 'all' ? await statsTotals(scope, { newSince: daysAgo(now, policy.newDays), activeSince: daysAgo(now, policy.activeDays) }) : await regionTotals(scope, input.region, now, policy);
  const deliveries = input.region === 'all' ? await statsDeliveries(scope, { since: new Date(now.getTime() - policy.deliveriesHours * 3_600_000) }) : null;
  const load = await statsCheckLoad(scope);
  const flags = await openFlagsOf(scope, rows.map((row) => row.orgId));
  const last = rows.at(-1);
  return {
    totals: {
      companies: totals.companies,
      companies_new: totals.companiesNew,
      new_days: policy.newDays,
      companies_deleting: totals.companiesDeleting,
      active_by_sessions: totals.companiesActiveMembers,
      active_by_changes: totals.companiesActiveAudit,
      active_days: policy.activeDays,
      deliveries: deliveries?.map((d) => ({ channel: d.channel, status: d.status, deliveries: d.deliveries })) ?? null,
      deliveries_hours: policy.deliveriesHours,
      load: load.filter((l) => input.region === 'all' || l.region === input.region).map((l) => ({ region: l.region, checks: l.checks, runs_per_minute: l.runsPerMinute })),
    },
    companies: rows.map((row) => ({
      id: row.orgId,
      name: row.name,
      slug: row.slug,
      region: regionOf(row.region),
      created_at: row.createdAt.toISOString(),
      deleting: row.deleting,
      members: row.members,
      checks: row.checks,
      incidents: row.incidents,
      alerts: row.alerts,
      last_seen_at: row.lastSeenAt?.toISOString() ?? null,
      last_audit_at: row.lastAuditAt?.toISOString() ?? null,
      inactive_days: inactiveDays(row, now),
      state: companyState(row, now, policy),
      flags: flags.get(row.orgId) ?? ([] as SignupFlag[]),
    })),
    // A full page may have more behind it; a short one is the last.
    next_cursor: rows.length === input.limit && last !== undefined ? last.orgId : null,
    window_days: policy.windowDays,
  };
}
