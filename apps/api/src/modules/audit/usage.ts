// GET /orgs/{org}/usage: the usage cards of the company page (X2). The descriptor and the answer live in @dozor/contracts/orgs
// (`orgsUsage`, `UsageResponse`, moved there in T-152, so OpenAPI lists them); here are the counts, in the tenant scope of the request.
import type { TenantScope } from '@dozor/database/client';
import type { ApiModels, WherePart } from '../../app/index.ts';

const OP_GT = Symbol.for('gt');

/** Invites that can still be accepted: not accepted, not expired. */
function pendingWhere(now: Date): WherePart {
  return { acceptedAt: null, expiresAt: { [OP_GT]: now } };
}

export interface Usage {
  readonly members: number;
  readonly pending_invites: number;
  readonly services: number;
  readonly checks: number;
  readonly environments: number;
  readonly status_pages: number;
}

/** What the company has (RLS: this company only). `now` decides which invites are still pending. */
export async function usageOf({ models, transaction }: TenantScope<ApiModels>, now: Date): Promise<Usage> {
  // One after another: the statements share the one transaction of the request.
  const members = await models.Membership.count({ transaction });
  const pendingInvites = await models.Invite.count({ where: pendingWhere(now), transaction });
  const services = await models.Service.count({ transaction });
  const checks = await models.Check.count({ transaction });
  const environments = await models.Environment.count({ transaction });
  return {
    members,
    pending_invites: pendingInvites,
    services,
    checks,
    environments,
    // FOLLOW-UP (T-152): count StatusPage once ApiModels types the ops area (app/tokens.ts); until then a company shows none.
    status_pages: 0,
  };
}
