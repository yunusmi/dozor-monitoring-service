import type { useApi } from '../../app/public';
import {
  assertAgentBody,
  assertCheckBody,
  assertProbeBody,
  assertOrgBody,
  assertServiceBody,
  orgIdOf,
  parseCreatedAgent,
  parseDiscoveries,
  parseOnlineAgentIds,
  parseProbe,
  serviceIdOf,
  type CreateAgentBody,
  type CreatedAgentInfo,
  type CreateCheckBody,
  type CreateOrgBody,
  type CreateServiceBody,
  type Discoveries,
  type ProbeAnswer,
  type ProbeBody,
} from './contract';

/**
 * Onboarding O2-O4 = `POST /orgs`, `POST /checks/test`, `POST /services`, `POST /services/{id}/checks`, `POST /agents`, `GET /agents`,
 * `GET /agents/{id}/discoveries` (packages/contracts). ASSUMED, not in the contract, one place to change:
 *
 *   1. (T-244) O3 probes twice. BEFORE the service exists: a TCP reachability probe of host and port from the cloud (`kind: "tcp"`), the
 *      gate of saving ("the address answers · N ms"). The server refuses an http test without `service_id` (T-201: an http check is
 *      the service's `base_url` + `path`, apps/api checks.controller runTestOf), so the http status cannot be known before the service
 *      exists. AFTER the service and its check are saved: an http probe with `service_id` (GET of the path, 2xx) shows the http status
 *      and time in the row ("200 · 92 ms"). Its result is shown, it never undoes a save.
 *   2. The probe needs the id of the production environment; it exists only after `POST /orgs` and the session reload.
 *   3. Saving the quick list is one service plus one http check per row (GET of the path of the address, 2xx, from two cloud locations: interim, see the T-037 review; min_locations 1, sent explicitly, see HttpCheckBody). The SSL
 *      check of an https host is the server's own (checks module: one SSL check per unique https host); the wizard sends none.
 *   4. "Agent connected" is `GET /agents` with the new agent `online`; there is no push to the screen. The screen polls while it waits.
 *   5. "Found in the agent network" (T-391) reads `GET /agents/{id}/discoveries` once the agent is online and again while the agent
 *      has reported nothing (`discovered_at` null), see DiscoveredCard. The mockup's «добавить» of a found item has no endpoint or
 *      rule of its own; it is the O3 create pair, planned in discovery.ts (DISCOVERY_QUICK_ADD): one service of the found type named
 *      `host:port` in ONE environment of the agent (production when the agent has it, else its first one), without an address (the
 *      API stores only cloud addresses, a found host is usually an internal IP), and one tcp check of host:port run by THIS agent
 *      only. A deeper check (credentials of a database or a broker) is set later in the services section. Open for the owner.
 *   6. The size of the company ("1-5, 6-30, 30+") has no field in `POST /orgs` (Q-102 open): it is shown and kept on the screen only.
 *   7. Step 4 (notifications) uses the channels API through the alerting feature's own source and dialog (`GET|POST /channels`,
 *      `POST /channels/{id}/test`); a channel added there gets critical incidents through `GET` + `PUT /routes` (routing.ts, T-368),
 *      every other route is set in the settings.
 *
 * Every create takes the Idempotency-Key of the user ACTION; the probe is a read-like POST with a fresh key per call.
 */
export interface OnboardingSource {
  createCompany(body: CreateOrgBody, idempotencyKey: string): Promise<{ readonly id: string }>;
  probe(body: ProbeBody, signal: AbortSignal): Promise<ProbeAnswer>;
  createService(body: CreateServiceBody, idempotencyKey: string): Promise<{ readonly id: string }>;
  createCheck(serviceId: string, body: CreateCheckBody, idempotencyKey: string): Promise<void>;
  createAgent(body: CreateAgentBody, idempotencyKey: string): Promise<CreatedAgentInfo>;
  /** Ids of the agents that are online now. */
  onlineAgents(signal: AbortSignal): Promise<ReadonlySet<string>>;
  /** What the agent found in its network, its last report. */
  discovered(agentId: string, signal: AbortSignal): Promise<Discoveries>;
}

const unreadable = (what: string): TypeError => new TypeError(`onboarding: the ${what} answer does not match the contract`);

function parseOrg(raw: unknown): { id: string } {
  const id = orgIdOf(raw);
  if (id === null) throw unreadable('company');
  return { id };
}

function parseService(raw: unknown): { id: string } {
  const id = serviceIdOf(raw);
  if (id === null) throw unreadable('service');
  return { id };
}

function parseOneProbe(raw: unknown): ProbeAnswer {
  const answer = parseProbe(raw);
  if (answer === null) throw unreadable('probe');
  return answer;
}

function parseAgent(raw: unknown): CreatedAgentInfo {
  const agent = parseCreatedAgent(raw);
  if (agent === null) throw unreadable('agent');
  return agent;
}

function parseOnline(raw: unknown): ReadonlySet<string> {
  const ids = parseOnlineAgentIds(raw);
  if (ids === null) throw unreadable('agent list');
  return ids;
}

export function createHttpOnboardingSource(api: ReturnType<typeof useApi>): OnboardingSource {
  return {
    createCompany(body, idempotencyKey) {
      assertOrgBody(body);
      return api.request({ method: 'POST', path: '/orgs', body, idempotencyKey, parse: parseOrg });
    },
    probe(body, signal) {
      assertProbeBody(body);
      return api.request({ method: 'POST', path: '/checks/test', body, idempotencyKey: api.newIdempotencyKey(), signal, parse: parseOneProbe });
    },
    createService(body, idempotencyKey) {
      assertServiceBody(body);
      return api.request({ method: 'POST', path: '/services', body, idempotencyKey, parse: parseService });
    },
    async createCheck(serviceId, body, idempotencyKey) {
      assertCheckBody(body);
      await api.request({ method: 'POST', path: `/services/${encodeURIComponent(serviceId)}/checks`, body, idempotencyKey, parse: (raw) => raw });
    },
    createAgent(body, idempotencyKey) {
      assertAgentBody(body);
      return api.request({ method: 'POST', path: '/agents', body, idempotencyKey, parse: parseAgent });
    },
    onlineAgents: (signal) => api.request({ path: '/agents', signal, parse: parseOnline }),
    discovered: (agentId, signal) =>
      api.request({
        path: `/agents/${encodeURIComponent(agentId)}/discoveries`,
        signal,
        parse: (raw) => {
          const found = parseDiscoveries(raw, agentId);
          if (found === null) throw unreadable('discoveries');
          return found;
        },
      }),
  };
}
