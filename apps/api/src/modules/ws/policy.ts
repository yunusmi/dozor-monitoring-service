// Who receives which event. Pure functions: the gateway feeds them what it read from the database.
import type { WsServerEvent } from '@dozor/contracts/ws';

/** What a member may see in one company, read in a tenant scope of that company. */
export interface MemberAccess {
  readonly role: string;
  /** null: every environment of the company. */
  readonly envScope: readonly string[] | null;
}

/** One subscription of a connection: the company, the environments it receives, whether company-wide objects are visible. */
export interface Subscription {
  readonly orgId: string;
  readonly envIds: ReadonlySet<string>;
  /** Not limited to some environments: also sees objects that are in no environment (core objectView, Q-51). */
  readonly unlimited: boolean;
  /**
   * Live environments of the company outside the scope of a limited member (empty for an unlimited one): an incident event of one of them
   * reaches the member only when they were paged about that incident (T-478, the rule of T-471 incidents/access.ts sightOf; paged.ts).
   */
  readonly pagedEnvIds: ReadonlySet<string>;
}

/**
 * Events that carry `env_id: null` because their object belongs to the whole company and is shown to every member (on-call schedules).
 * Any other event with `env_id: null` is about an object in no environment, which a member limited to some environments does not see
 * (core/config objectView), so it reaches unlimited members only. Open question for the owner in README.md (schedules of limited members).
 */
export const COMPANY_WIDE_EVENTS: ReadonlySet<WsServerEvent['type']> = new Set(['schedule.changed']);

const lower = (id: string): string => id.toLowerCase();

/**
 * The subscription a member gets for the environments the client asked for: the asked ones that exist in the company and lie in the
 * member's scope. Environments outside are dropped without an error (a tab may hold an old list); they are never subscribed.
 * Null: no subscription at all (no member, a corrupt record such as a limited owner).
 */
export function resolveSubscription(
  orgId: string,
  member: MemberAccess | null,
  companyEnvIds: readonly string[],
  requested: readonly string[],
): Subscription | null {
  if (member === null) return null;
  const company = new Set(companyEnvIds.map(lower));
  let allowed: ReadonlySet<string>;
  let pagedEnvIds: ReadonlySet<string> = new Set();
  if (member.envScope === null) allowed = company;
  else {
    // A limited owner is a corrupt record: it gets nothing, as in core `can`/`objectView`.
    if (member.role === 'owner') return null;
    const scope = new Set(member.envScope.map(lower).filter((id) => company.has(id)));
    allowed = scope;
    pagedEnvIds = new Set([...company].filter((id) => !scope.has(id)));
  }
  const envIds = new Set(requested.map(lower).filter((id) => allowed.has(id)));
  return { orgId: lower(orgId), envIds, unlimited: member.envScope === null, pagedEnvIds };
}

/** Whether an event of the company of the subscription goes to it. Another company never does. */
export function mayReceive(subscription: Subscription, event: Pick<WsServerEvent, 'org_id' | 'env_id' | 'type'>): boolean {
  if (lower(event.org_id) !== subscription.orgId) return false;
  if (event.env_id === null) return subscription.unlimited || COMPANY_WIDE_EVENTS.has(event.type);
  return subscription.envIds.has(lower(event.env_id));
}

/** The incident an event is about (every `incident.*` event names it); null for any other event. */
export function incidentOf(event: WsServerEvent): string | null {
  return 'incident_id' in event.data ? lower(event.data.incident_id) : null;
}

/**
 * The incident whose page could still bring an event that mayReceive refused to a limited member (T-478): an incident event of a live
 * environment outside their scope. Whether they were paged is asked of the database (paged.ts); null: the event never reaches them.
 */
export function pagedCandidate(subscription: Subscription, event: WsServerEvent): string | null {
  if (subscription.unlimited || event.env_id === null || lower(event.org_id) !== subscription.orgId) return null;
  if (!subscription.pagedEnvIds.has(lower(event.env_id))) return null;
  return incidentOf(event);
}
