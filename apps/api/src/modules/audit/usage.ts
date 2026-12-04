// GET /orgs/{org}/usage: the usage cards of the company page (X2). The descriptor lives here because packages/contracts has none yet
// and is not in the owns of T-150; it has exactly the shape the web assumes (apps/web/src/features/company/source.ts, ASSUMED 1).
// FOLLOW-UP: move `UsageResponse` and `orgsUsage` to packages/contracts/src/orgs (and the endpoint list / OpenAPI), then import it here.
import { defineEndpoint, NONE, OrgRef, USER } from '@dozor/contracts/common';
import { z } from 'zod';

const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const UsageResponse = z.object({
  members: Count,
  /** Invites not accepted and not expired. */
  pending_invites: Count,
  services: Count,
  checks: Count,
  environments: Count,
  status_pages: Count,
});

/** Usage of the company; any member without a limited scope (`view`). */
export const orgsUsage = defineEndpoint({
  ...NONE,
  id: 'orgs.usage',
  action: 'view',
  method: 'GET',
  path: '/api/v1/orgs/{org}/usage',
  auth: USER,
  params: z.strictObject({ org: OrgRef }),
  response: UsageResponse,
  summary: 'Usage of the company: members, pending invites, services, checks, environments, status pages',
});
