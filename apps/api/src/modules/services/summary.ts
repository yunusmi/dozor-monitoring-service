// The state of services in lists (T-413): `summary {state, checks}` of S2 (GET /services, GET /services/{id}) and the node state of K2
// (GET /services/graph). The rules and the reads are those of GET /overview, not a copy: serviceRecentHours (the part of serviceFigures
// the state needs) and stateOf (overview.ts), readOpenIncidents and readCheckSummaries (module overview). Three statements for any number
// of services, none per service. Members only: a token gets no summary (Q-58, writes do not imply reads; incidents need incidents:read).
import type { Subject } from '@dozor/core/config';
import type { RequestContext } from '../../app/index.ts';
import { readCheckSummaries, readOpenIncidents } from '../overview/read.ts';
import { serviceRecentHours, stateOf } from './overview.ts';
import type { StoredService, Tenant } from './store.ts';

export interface ServiceSummary {
  readonly state: 'ok' | 'warning' | 'critical' | 'no_data';
  readonly checks: number;
}

/**
 * Whose view of incidents the state takes: a member only. Anything else (an API token, whatever its scopes) gets null and the caller
 * leaves the list fields out: incident severity and check results are not for a token with a write scope (Q-58 open, T-413 review).
 */
export function subjectOf(ctx: RequestContext): Subject | null {
  return ctx.member === null ? null : { role: ctx.member.role, envScope: ctx.member.envScope };
}

/**
 * Per service: its state over the environments shown: its worst open incident the subject sees, else `ok` with a result with data in
 * the last 24 hours, else `no_data`. `shown`: the environments in view, already inside the caller's scope and live (an archived
 * environment is never in it); every figure comes from them only (Q-51). Two statements (none without an environment shown):
 * the last 24 hours and the open incidents; the 30 days of uptime are not read.
 * A service without any data still gets an answer (`no_data`): absent means "not asked", never "healthy".
 */
export async function serviceStates(
  tenant: Tenant,
  subject: Subject,
  services: readonly StoredService[],
  shown: readonly string[],
  companyEnvIds: readonly string[],
  now: Date,
): Promise<Map<string, ServiceSummary['state']>> {
  const out = new Map<string, ServiceSummary['state']>();
  if (services.length === 0) return out;
  const ids = services.map((s) => s.id);
  const envsOf = new Map(services.map((s) => [s.id, s.envs.map((e) => e.envId)] as const));
  const hours = await serviceRecentHours(tenant, ids, shown, now);
  // Only the incidents of these services decide their state: the environments of any other service an incident names are not read
  // (that incident is not theirs, whether the subject sees it or not).
  const incidents =
    shown.length === 0
      ? []
      : await readOpenIncidents(tenant, subject, shown, companyEnvIds, (named) =>
          Promise.resolve(new Map(named.flatMap((id) => { const envs = envsOf.get(id); return envs === undefined ? [] : [[id, envs] as const]; }))),
        );
  for (const id of ids) out.set(id, stateOf(id, incidents, { recent: hours.get(id)?.results ?? 0 }));
  return out;
}

/** `serviceStates` with the number of the checks of each service that run in the environments shown: four statements. */
export async function serviceSummaries(
  tenant: Tenant,
  subject: Subject,
  services: readonly StoredService[],
  shown: readonly string[],
  companyEnvIds: readonly string[],
  now: Date,
): Promise<Map<string, ServiceSummary>> {
  const out = new Map<string, ServiceSummary>();
  const states = await serviceStates(tenant, subject, services, shown, companyEnvIds, now);
  if (states.size === 0) return out;
  const checks = await readCheckSummaries(tenant, [...states.keys()], shown);
  for (const [id, state] of states) out.set(id, { state, checks: checks.get(id)?.checks ?? 0 });
  return out;
}
