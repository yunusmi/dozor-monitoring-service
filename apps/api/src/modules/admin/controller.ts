// The routes of the operator API (T-198; Q4, Q5, BUSINESS_LOGIC 12). The foundation runs each one in the transaction of the operator
// (operator database, role dozor_operator) after the operator credential was checked and read again; every handler writes one entry of
// operator_audit_log (reads too) in that transaction, so an answer never leaves without its entry. Reads of companies go through the
// aggregate functions of dozor_stats only.
import { Controller, Inject } from '@nestjs/common';
import {
  adminCompanies,
  adminCompanyLimits,
  adminFlagClear,
  adminFlagSet,
  adminFlagsList,
  adminFlagsOfCompany,
  adminHealth,
  adminRegions,
  type RegionsResponse,
  adminSignups,
  adminAudit,
  type CompaniesResponse,
  type HealthSnapshot,
} from '@dozor/contracts/admin';
import { UNCONFIRMED_DOMAIN_LIMITS } from '@dozor/core/checks';
import { statsCompanies, statsCheckLoad, statsHealth, statsOutbox } from '@dozor/database/models/operator';
import type { z } from 'zod';
import { ApiError, type OperatorContext, OperatorCtx, Route } from '../../app/index.ts';
import { readCompanies } from './companies.ts';
import { clearFlag, flagRow, flagsOfCompany, flagSnapshot, listOpenFlags, setFlag } from './flags.ts';
import { databaseHealth, UNMONITORED_PARTS, worstState } from './health.ts';
import type { AdminPolicy } from './policy.ts';
import { companyLabels, predecessor, readAudit } from './activity.ts';
import { readSignups } from './signups.ts';

/** `AdminPolicy` (policy.ts), checked: the one place of the windows and thresholds. */
export const ADMIN_POLICY = Symbol('dozor.admin-policy');

@Controller()
export class AdminController {
  constructor(@Inject(ADMIN_POLICY) private readonly policy: AdminPolicy) {}

  @Route(adminHealth)
  async health(@OperatorCtx() ctx: OperatorContext<typeof adminHealth>): Promise<z.input<typeof HealthSnapshot>> {
    const { operator: scope, now } = ctx;
    const { health } = this.policy;
    const counts = await statsHealth(scope, { lateBefore: new Date(now.getTime() - health.checksLateMs) });
    const outbox = await statsOutbox(scope, { lateBefore: new Date(now.getTime() - health.outboxLateMs) });
    const components = databaseHealth({ ...counts, outbox });
    await ctx.audit.record({ objectType: 'health' });
    return { state: worstState(components.map((c) => c.state)), components, unmonitored: [...UNMONITORED_PARTS], checked_at: now.toISOString() };
  }

  @Route(adminRegions)
  async regions(@OperatorCtx() ctx: OperatorContext<typeof adminRegions>): Promise<z.input<typeof RegionsResponse>> {
    // The operator role can read company-region load, but no probe heartbeat source exists on this installation.
    const load = await statsCheckLoad(ctx.operator);
    const items = load.map((row) => ({ region: row.region, checks: row.checks, runs_per_minute: row.runsPerMinute, probes: null }));
    await ctx.audit.record({ objectType: 'regions', after: { rows: items.length } });
    return { items, checked_at: ctx.now.toISOString() };
  }

  @Route(adminCompanies)
  async companies(@OperatorCtx() ctx: OperatorContext<typeof adminCompanies>): Promise<z.input<typeof CompaniesResponse>> {
    const { region, cursor, limit } = ctx.query;
    const answer = await readCompanies(ctx.operator, { region, cursor: cursor ?? null, limit }, ctx.now, this.policy.companies);
    await ctx.audit.record({ objectType: 'companies', after: { region, cursor: cursor ?? null, limit, rows: answer.companies.length } });
    return answer;
  }

  @Route(adminCompanyLimits)
  async limits(@OperatorCtx() ctx: OperatorContext<typeof adminCompanyLimits>) {
    const orgId = ctx.params.org.toLowerCase();
    const after = predecessor(orgId);
    const [company] = await statsCompanies(ctx.operator, { region: 'all', since: ctx.now, after, limit: 1 });
    if (company?.orgId !== orgId) throw new ApiError('not_found', 'no such company');
    await ctx.audit.record({ objectType: 'company_limits', orgId });
    return {
      org_id: orgId,
      checks_total: company.checks,
      // Operator aggregates do not reveal check targets or their proof of ownership.
      unverified_checks: company.checks === 0 ? 0 : null,
      max_unverified_checks: UNCONFIRMED_DOMAIN_LIMITS.maxChecksPerCompany,
      min_interval_seconds: UNCONFIRMED_DOMAIN_LIMITS.minIntervalSeconds,
    };
  }

  @Route(adminAudit)
  async audit(@OperatorCtx() ctx: OperatorContext<typeof adminAudit>) {
    const { cursor, limit } = ctx.query;
    const answer = await readAudit(ctx.operator, cursor ?? null, limit);
    await ctx.audit.record({ objectType: 'operator_audit_log', after: { rows: answer.items.length } });
    return { ...answer, items: await companyLabels(ctx.operator, answer.items, ctx.now) };
  }

  @Route(adminSignups)
  async signups(@OperatorCtx() ctx: OperatorContext<typeof adminSignups>) {
    const { cursor, limit } = ctx.query;
    const answer = await readSignups(ctx.operator, { cursor: cursor ?? null, limit }, ctx.now, this.policy.signup);
    await ctx.audit.record({ objectType: 'signups', after: { cursor: cursor ?? null, limit, rows: answer.items.length } });
    return { ...answer, items: await companyLabels(ctx.operator, answer.items, ctx.now) };
  }

  @Route(adminFlagsList)
  async flags(@OperatorCtx() ctx: OperatorContext<typeof adminFlagsList>) {
    const answer = await listOpenFlags(ctx.operator);
    await ctx.audit.record({ objectType: 'abuse_flags', after: { rows: answer.items.length, truncated: answer.truncated } });
    return { ...answer, items: await companyLabels(ctx.operator, answer.items, ctx.now) };
  }

  @Route(adminFlagsOfCompany)
  async companyFlags(@OperatorCtx() ctx: OperatorContext<typeof adminFlagsOfCompany>) {
    const orgId = ctx.params.org.toLowerCase();
    const items = await flagsOfCompany(ctx.operator, orgId);
    await ctx.audit.record({ objectType: 'abuse_flags', orgId, after: { rows: items.length } });
    return { items: await companyLabels(ctx.operator, items, ctx.now) };
  }

  @Route(adminFlagSet)
  async setFlag(@OperatorCtx() ctx: OperatorContext<typeof adminFlagSet>) {
    const orgId = ctx.params.org.toLowerCase();
    const { flag } = ctx.params;
    const change = await setFlag(ctx.operator, orgId, flag);
    await ctx.audit.record({
      objectType: 'abuse_flag',
      objectId: flag,
      orgId,
      before: change.before === null ? null : flagSnapshot(change.before),
      after: flagSnapshot(change.after),
    });
    return flagRow(change.after);
  }

  @Route(adminFlagClear)
  async clearFlag(@OperatorCtx() ctx: OperatorContext<typeof adminFlagClear>): Promise<undefined> {
    const orgId = ctx.params.org.toLowerCase();
    const { flag } = ctx.params;
    const change = await clearFlag(ctx.operator, orgId, flag, ctx.now);
    await ctx.audit.record({
      objectType: 'abuse_flag',
      objectId: flag,
      orgId,
      before: change.before === null ? null : flagSnapshot(change.before),
      after: flagSnapshot(change.after),
    });
    return undefined;
  }
}
