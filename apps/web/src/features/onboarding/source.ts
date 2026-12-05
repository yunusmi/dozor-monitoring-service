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
  type ProbeAnswer,
  type ProbeBody,
} from './contract';

/**
 * Onboarding O2-O4 = `POST /orgs`, `POST /checks/test`, `POST /services`, `POST /services/{id}/checks`, `POST /agents`, `GET /agents`
 * (packages/contracts). ASSUMED, not in the contract, one place to change:
 *
 *   1. The address check of O3 is a TCP reachability probe of host and port from the cloud (`kind: "tcp"`): `POST /checks/test` for an http
 *      check needs a saved service (the contract has no `service_id` on the test, the server README lists it as TODO). So the screen can say
 *      "the address answers", not "answers 200". The live check of the saved http check is the next step of the product.
 *   2. The probe needs the id of the production environment; it exists only after `POST /orgs` and the session reload.
 *   3. Saving the quick list is one service plus one http check per row (GET of the path of the address, 2xx, from two cloud locations: interim, see the T-037 review; min_locations stays the contract default). The SSL
 *      check of an https host is the server's own (checks module: one SSL check per unique https host); the wizard sends none.
 *   4. "Agent connected" is `GET /agents` with the new agent `online`; there is no push to the screen. The screen polls while it waits.
 *   5. Discovery of the network of the agent has no REST endpoint (the agent reports it over its own protocol, `discover.result`), so O4
 *      shows no discovered list yet and says so.
 *   6. The size of the company ("1-5, 6-30, 30+") has no field in `POST /orgs`: it is shown and kept on the screen only.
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
