// SSL check per unique https host of base_url (BUSINESS_LOGIC 2, DATA_MODEL `ssl`): when an HTTP check is saved, every https host it
// reaches (the base URLs of the environments it runs in) gets an SSL check of the service, unless the service already has one for the
// same host and port (a different port is a different certificate). Hosts come from `sslCheckHosts` of core.
//
// Choices of T-166 (no product rule says otherwise, listed in the report):
//  - the SSL check runs in the environments where its host appears among those of the HTTP check (its own list), so a limited member
//    who saves an HTTP check never creates a check outside what that change already covers;
//  - it is made from the HTTP check that brought the host: the same locations, interval, timeout, flapping window and confirmation;
//    the thresholds are the defaults of DATA_MODEL (14 and 3 days); severity critical (DATA_MODEL default);
//  - an existing SSL check is never changed or widened: one per host is enough, the certificate is the same in every environment;
//  - addresses changed later in the services module do not create SSL checks until an HTTP check of the service is saved again
//    (services/ is not owned by T-166: REQUEST in the report).
import { sslCheckHosts } from '@dozor/core/config';
import type { StoredService } from '../services/store.ts';
import type { StoredCheck } from './store.ts';

export const SSL_DEFAULTS = { warn_days: 14, crit_days: 3 } as const;

export interface SslPlan {
  readonly host: string;
  readonly port: number;
  /** The environments of the HTTP check where this host is the address, sorted. */
  readonly envIds: readonly string[];
}

/** The SSL checks an HTTP check running in `runEnvIds` needs and the service does not have yet. */
export function plannedSslChecks(service: StoredService, runEnvIds: readonly string[], via: 'cloud' | 'agent', existing: readonly StoredCheck[]): SslPlan[] {
  const have = new Set(
    existing
      .filter((check) => check.kind === 'ssl')
      .flatMap((check) => {
        const host = check.config['host'];
        const port = check.config['port'];
        return typeof host === 'string' && typeof port === 'number' ? [`${host.toLowerCase()}:${String(port)}`] : [];
      }),
  );
  const plans = new Map<string, { host: string; port: number; envIds: string[] }>();
  for (const env of service.envs) {
    if (!env.enabled || env.baseUrl === null || !runEnvIds.includes(env.envId)) continue;
    const { hosts } = sslCheckHosts([env.baseUrl], { via: env.addressVia === 'agent' ? 'agent' : via });
    for (const { host, port } of hosts) {
      // An IPv6 literal keeps its brackets in core; the SSL config names the address without them.
      const bare = host.replace(/^\[(.*)\]$/, '$1');
      const key = `${bare}:${String(port)}`;
      if (have.has(key)) continue;
      const plan = plans.get(key) ?? { host: bare, port, envIds: [] };
      if (!plan.envIds.includes(env.envId)) plan.envIds.push(env.envId);
      plans.set(key, plan);
    }
  }
  return [...plans.values()].map((plan) => ({ ...plan, envIds: [...plan.envIds].sort() }));
}
