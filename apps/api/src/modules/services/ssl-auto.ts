// SSL checks that follow an address change of a service (found during T-166): the rules, the plan and the check rows are those of the
// checks module (`plannedSslChecks`, `SSL_DEFAULTS`, the audit of `checks.sslAuto`); only the trigger is here. Called in the transaction
// of the change, after the service row was locked (the lock order of this module) and the environments were KEY SHARE locked.
//
// Choices (no product rule says otherwise; see README, reported):
//  - the template of an SSL check is an HTTP check of the service that runs in the environment of the new address (the oldest one first,
//    as the checks module takes the HTTP check that brought the host). A service with no such HTTP check gets nothing: there is nothing to
//    copy locations, interval, timeout and flapping from, and no default is invented here;
//  - a caller who may change services but not checks (a token with only `services:write`, a role without `checks.manage`) changes the
//    address as before and gets no SSL check; the address change is never refused for that;
//  - removing or switching off an address does not delete an SSL check (the certificate may still be wanted; the checks module never
//    changes or widens an existing one either).
import { ApiError, FoundationError, type RequestContext } from '../../app/index.ts';
import { assertMayChangeCheck, checkObject, serviceEnvIdsOf } from '../checks/access.ts';
import { MAX_CHECKS_PER_SERVICE } from '../checks/checks.controller.ts';
import { runEnvIdsOf } from '../checks/not-running.ts';
import { plannedSslChecks, SSL_DEFAULTS } from '../checks/ssl.ts';
import { loadAgents, loadCheck, loadChecksOf, type StoredCheck } from '../checks/store.ts';
import { agentIdsOf, viaOf } from '../checks/validate.ts';
import { enforceLimits } from '../checks/unverified.ts';
import { checkAudit } from '../checks/view.ts';
import type { StoredEnv, StoredService, Tenant } from './store.ts';

/**
 * Codes with which a caller is told it may not manage checks: the SSL checks are then left out, the address change stays.
 * 'validation_failed' is here on purpose: for a token without checks:write assertMayChangeCheck ends with it (core refused, the
 * caller is no member and not limited); the planned environments are always environments of the service, so it has no other cause here.
 */
const NOT_ALLOWED: ReadonlySet<string> = new Set(['env_scope_denied', 'validation_failed']);

/** Creates the SSL checks the https addresses of `service` need (as stored now) and returns how many. */
export async function addSslChecksFor(ctx: RequestContext, tenant: Tenant, service: StoredService, companyEnvIds: readonly string[], scan: number): Promise<number> {
  const { models, transaction, orgId } = tenant;
  const existing: StoredCheck[] = await loadChecksOf(tenant, [service.id]);
  let created = 0;
  const templates = existing.filter((check) => check.kind === 'http');
  // An HTTP check may still name an agent that was deleted (Q-62); the row of an SSL check must not (checks_refs), so such locations
  // are left out of the copy, and a template with no location left is skipped.
  const agents = await loadAgents(tenant, [...new Set(templates.flatMap((check) => agentIdsOf(check.runFrom)))]);
  for (const http of templates) {
    const runFrom = http.runFrom.filter((location) => !location.startsWith('agent:') || agents.has(location.slice('agent:'.length).toLowerCase()));
    if (runFrom.length === 0) continue;
    const plans = plannedSslChecks(service, runEnvIdsOf(http, service, companyEnvIds), viaOf(runFrom), existing);
    for (const plan of plans) {
      try {
        await assertMayChangeCheck(ctx, tenant, 'checks.manage', { before: 'new', after: checkObject(plan.envIds, serviceEnvIdsOf(service), companyEnvIds) }, companyEnvIds);
      } catch (error) {
        if (error instanceof ApiError && NOT_ALLOWED.has(error.code)) return created;
        throw error;
      }
      // After the authorisation: a caller who may not manage checks never learns of the limit.
      if (existing.length >= MAX_CHECKS_PER_SERVICE) throw new ApiError('limit_reached', `a service has at most ${String(MAX_CHECKS_PER_SERVICE)} checks`);
      // The SSL check of an https host is a check of that host too: it counts and is judged as any other (Q-06), as in the checks module.
      await enforceLimits(tenant, { kind: 'ssl', config: { host: plan.host }, runFrom, envIds: plan.envIds, intervalS: http.intervalS }, service, companyEnvIds, null, scan);
      const row = await models.Check.create(
        {
          orgId,
          serviceId: service.id,
          kind: 'ssl',
          config: { host: plan.host, port: plan.port, ...SSL_DEFAULTS },
          intervalS: http.intervalS,
          timeoutMs: http.timeoutMs,
          severity: 'critical',
          runFrom,
          envIds: [...plan.envIds],
          flapN: http.flapN,
          flapM: http.flapM,
          minLocations: Math.min(http.minLocations, runFrom.length),
        },
        { transaction },
      );
      const stored = await loadCheck(tenant, row.id);
      if (stored === null) throw new FoundationError('a check written in this transaction is missing');
      existing.push(stored);
      created += 1;
      await ctx.audit.record({ action: 'checks.sslAuto', objectType: 'check', objectId: stored.id, after: checkAudit(stored) });
    }
  }
  return created;
}

/**
 * The address of an environment is the host every HTTP check running there reaches (core hostsOf reads it from the service), so a new
 * or changed address moves those checks to a new host: each is judged by the limits of unconfirmed domains as the checks module judges
 * a saved check (Q-06). 'previous' is the stored row before the change (undefined: a new row). A refusal fails the whole change.
 */
export async function enforceReachLimits(tenant: Tenant, service: StoredService, envId: string, previous: StoredEnv | undefined, companyEnvIds: readonly string[], scan: number): Promise<void> {
  const row = service.envs.find((env) => env.envId === envId);
  if (row === undefined || row.baseUrl === null || !row.enabled) return;
  if (previous !== undefined && previous.baseUrl === row.baseUrl && previous.enabled) return;
  for (const check of await loadChecksOf(tenant, [service.id])) {
    if (check.kind !== 'http' || !runEnvIdsOf(check, service, companyEnvIds).includes(envId)) continue;
    await enforceLimits(tenant, check, service, companyEnvIds, check.id, scan);
  }
}
