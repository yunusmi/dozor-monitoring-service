// What a check reaches and whether the limits of unconfirmed domains (BUSINESS_LOGIC 12, Q-06) apply to it, for the API (the checks
// module and the domains screen) and the worker (the re-verification sweep of T-277). Moved here from apps/api checks/unverified.ts and
// checks/not-running.ts (T-353), so that both sides judge a check by the same rules; the coverage of a host by a confirmed domain stays
// with each caller (a predicate here).

/** Q-06: the numbers of BUSINESS_LOGIC 12 (one run per 5 minutes, 20 checks per company). PLACEHOLDER; the one place to change them. */
export const UNCONFIRMED_DOMAIN_LIMITS: Readonly<{ minIntervalSeconds: number; maxChecksPerCompany: number }> = Object.freeze({
  minIntervalSeconds: 300,
  maxChecksPerCompany: 20,
});

/**
 * Q-06 (open): a check that runs only through agents sits inside the customer network and reaches nothing of the public internet
 * from Dozor, so it is exempt from the limits of unconfirmed domains. A PLACEHOLDER decision: false makes agent checks subject to the
 * same limits (their hosts judged as they are written). The one place to change it.
 * The pause of a revoke (T-353) relies on it being true: the API and the worker read only checks with a cloud location as candidates
 * (`run_from && <cloud locations>`, apps/api checks/store.ts pauseCandidates, apps/worker domains/pause.ts SUBJECT), so with false
 * agent-only checks would be left out of the count and never paused. Change those filters with it.
 */
export const AGENT_CHECKS_EXEMPT = true;

/** What subjectToLimits reads of the caller: the cloud locations (contracts CLOUD_REGIONS) and AGENT_CHECKS_EXEMPT. */
export interface SubjectRules {
  readonly cloudLocations: readonly string[];
  readonly agentChecksExempt: boolean;
}

/** Does the check run from a cloud location (the runs Dozor makes itself, the ones a pause stops). */
export function runsFromCloud(runFrom: readonly string[], cloudLocations: readonly string[]): boolean {
  return runFrom.some((location) => cloudLocations.includes(location));
}

/** Is the check subject to the limits at all: a heartbeat reaches nothing; an agent-only check is exempt (AGENT_CHECKS_EXEMPT). */
export function subjectToLimits(check: { readonly kind: string; readonly runFrom: readonly string[] }, rules: SubjectRules): boolean {
  if (check.kind === 'heartbeat') return false;
  return runsFromCloud(check.runFrom, rules.cloudLocations) || !rules.agentChecksExempt;
}

/** An environment of a service as hostsOf and runEnvIdsOf read it. */
export interface ReachEnv {
  readonly envId: string;
  readonly baseUrl: string | null;
  readonly enabled: boolean;
}

/** The environments a check runs in now: its own list (or the service's), enabled rows of its service, live environments. */
export function runEnvIdsOf(
  check: { readonly envIds: readonly string[] | null },
  service: { readonly envs: readonly Pick<ReachEnv, 'envId' | 'enabled'>[] },
  companyEnvIds: readonly string[],
): string[] {
  const live = new Set(companyEnvIds);
  const enabled = service.envs.filter((env) => env.enabled && live.has(env.envId)).map((env) => env.envId);
  return check.envIds === null ? enabled : enabled.filter((id) => check.envIds?.includes(id) === true);
}

const lowerHost = (host: string): string => host.toLowerCase();

/** The host of a URL; an address that does not parse is the empty host, which no domain covers (fail closed). */
function urlHost(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    return lowerHost(new URL(value).hostname);
  } catch {
    return '';
  }
}

/** The host of `host:port` or `[v6]:port` (a broker). */
function brokerHost(value: unknown): string {
  if (typeof value !== 'string') return '';
  const at = value.lastIndexOf(':');
  return lowerHost((at <= 0 ? value : value.slice(0, at)).replace(/^\[(.*)\]$/u, '$1'));
}

const stringHost = (value: unknown): string => (typeof value === 'string' ? lowerHost(value) : '');

/** The part of a check hostsOf reads. */
export interface ReachTarget {
  readonly kind: string;
  readonly config: Readonly<Record<string, unknown>>;
}

/**
 * Every host a check reaches: one per environment it runs in for an HTTP check (the base URL of the service there), the address in
 * the config for the others. Empty for a check that reaches nothing (a heartbeat, an HTTP check without an address).
 */
export function hostsOf(check: ReachTarget, envs: readonly Pick<ReachEnv, 'envId' | 'baseUrl'>[], runEnvIds: readonly string[]): string[] {
  const out = new Set<string>();
  const { config } = check;
  switch (check.kind) {
    case 'http':
      for (const env of envs) if (runEnvIds.includes(env.envId) && env.baseUrl !== null) out.add(urlHost(env.baseUrl));
      break;
    case 'ssl':
    case 'tcp':
    case 'postgres':
    case 'redis':
      out.add(stringHost(config['host']));
      break;
    case 'dns':
      out.add(stringHost(config['name']));
      break;
    case 'kafka': {
      const brokers = config['brokers'];
      if (Array.isArray(brokers)) for (const broker of brokers) out.add(brokerHost(broker));
      else out.add('');
      break;
    }
    case 'rabbitmq':
      out.add(urlHost(config['mgmt_url']));
      break;
    case 'k8s':
      out.add(urlHost(config['api_url']));
      break;
    case 'node':
      out.add(urlHost(config['url']));
      break;
    default:
      break;
  }
  return [...out];
}
