/** Roles ascending by power. Same four roles as the server (BUSINESS_LOGIC 1); api/contracts.test.ts keeps the two lists equal. */
export const ROLES = ['viewer', 'engineer', 'admin', 'owner'] as const;
export type Role = (typeof ROLES)[number];

/** Does `actual` (a string from the server, maybe unknown to this client) have at least the power of `min`? Unknown or missing: NO. */
export function hasRole(actual: string | null | undefined, min: Role): boolean {
  const have = ROLES.findIndex((r) => r === actual);
  return have >= 0 && have >= ROLES.indexOf(min);
}

export interface SessionUser {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly locale: string;
  readonly timezone: string;
}

export interface SessionEnvironment {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

export interface SessionCompany {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly timezone: string;
  /** As sent by the server; compare with hasRole(), never with `===`. */
  readonly role: string;
  /**
   * true only when the server said `env_scope: null` (every environment). A list, a missing or an unparsable value is LIMITED:
   * a limited member must not edit environments, SLO, policies, schedules or status pages (Q-39, Q-51). Fails closed.
   */
  readonly unrestrictedScope: boolean;
  /** Only the environments this member may see (env_scope is applied by the server). */
  readonly environments: readonly SessionEnvironment[];
}

export interface SessionSnapshot {
  readonly user: SessionUser;
  readonly companies: readonly SessionCompany[];
}

export interface OnCallNow {
  readonly name: string;
  /** ISO time the shift ends, when known. */
  readonly until: string | null;
}

/**
 * What the shell needs from the server at start. The API for it does not exist yet, so this is an interface:
 * the fake implementation serves tests and previews, the HTTP one (http-bootstrap.ts) is written against the documented calls.
 */
export interface SessionBootstrap {
  /** Resolves with the snapshot, rejects with ApiError(unauthenticated) when there is no session. */
  load(signal: AbortSignal): Promise<SessionSnapshot>;
  /** Who is on call now in this environment; null when nobody (or the information is not available). */
  loadOnCall(companyId: string, envId: string, signal: AbortSignal): Promise<OnCallNow | null>;
}
