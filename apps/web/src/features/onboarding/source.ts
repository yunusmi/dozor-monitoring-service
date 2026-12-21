import type { useApi } from '../../app/public';
import {
  assertAgentBody,
  assertCheckBody,
  assertProbeBody,
  assertOrgBody,
  assertServiceBody,
  orgIdOf,
  parseCreatedAgent,
  parseOnlineAgentIds,
  parseProbe,
  serviceIdOf,
  type CreateAgentBody,
  type CreatedAgentInfo,
  type CreateCheckBody,
  type CreateOrgBody,
  type CreateServiceBody,
  type DiscoveredEntry,
  type ProbeAnswer,
  type ProbeBody,
} from './contract';

/**
 * Onboarding O2-O4 = `POST /orgs`, `POST /checks/test`, `POST /services`, `POST /services/{id}/checks`, `POST /agents`, `GET /agents`
 * (packages/contracts). ASSUMED, not in the contract, one place to change:
 *
 *   1. (T-244) O3 probes twice. BEFORE the service exists: a TCP reachability probe of host and port from the cloud (`kind: "tcp"`), the
 *      gate of saving ("the address answers · N ms"). The server refuses an http test without `service_id` (T-201: an http check is
 *      the service's `base_url` + `path`, apps/api checks.controller runTestOf), so the http status cannot be known before the service
 *      exists. AFTER the service and its check are saved: an http probe with `service_id` (GET of the path, 2xx) shows the http status
 *      and time in the row ("200 · 92 ms"). Its result is shown, it never undoes a save.
 *   2. The probe needs the id of the production environment; it exists only after `POST /orgs` and the session reload.
 *   3. Saving the quick list is one service plus one http check per row (GET of the path of the address, 2xx, from two cloud locations: interim, see the T-037 review; min_locations stays the contract default). The SSL
 *      check of an https host is the server's own (checks module: one SSL check per unique https host); the wizard sends none.
 *   4. "Agent connected" is `GET /agents` with the new agent `online`; there is no push to the screen. The screen polls while it waits.
 *   5. Discovery of the network of the agent has no REST endpoint yet (the agent reports it over its own protocol, `discover.result`;
 *      the REST endpoint is T-252). The seam is the OPTIONAL `discovered` below: the HTTP source does not have it, so the card says
 *      discovery is not available; a source that has it feeds the card once the agent is online. When T-252 lands, add it here.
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
  /** What the agent found in its network. ABSENT until the API has an endpoint for it (T-252): the card then says it is not available. */
  discovered?: (agentId: string, signal: AbortSignal) => Promise<readonly DiscoveredEntry[]>;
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
  };
}
