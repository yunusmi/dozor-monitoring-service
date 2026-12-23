// The only file of this feature that imports @dozor/contracts. Everything else imports from here.
import { EnvKey, IanaTimeZone, LIMITS, Name, REGIONS, SERVICE_TYPES, toClient } from '@dozor/contracts/common';
import {
  Agent,
  AgentDiscoveries,
  CreateAgentRequest,
  CreatedAgent,
  DEFAULT_ALLOW_CIDRS,
  DISCOVERY_PRIVATE_RANGES,
  MAX_AGENT_DISCOVERIES,
  MAX_DISCOVERY_ADDRESSES,
  MAX_DISCOVERY_NETWORKS,
  discoveryNetworksProblem,
  type DiscoveryNetworksProblem,
} from '@dozor/contracts/agents';
import { CreateCheckRequest, TestCheckRequest, TestCheckResponse } from '@dozor/contracts/checks';
import { CreateOrgRequest, MAX_ENVIRONMENTS_AT_CREATE, Org, PRODUCTION_KEY } from '@dozor/contracts/orgs';
import { CreateServiceRequest, Service } from '@dozor/contracts/services';
import { MAX_ROUTES } from '@dozor/contracts/routes';

export { PRODUCTION_KEY, MAX_ENVIRONMENTS_AT_CREATE, MAX_ROUTES };

export type Region = (typeof REGIONS)[number];
export const KNOWN_REGIONS: readonly Region[] = REGIONS;

/** One environment of the company at creation. */
export interface EnvInput {
  readonly name: string;
  readonly key: string;
}

/** Body of `POST /orgs`. */
export interface CreateOrgBody {
  readonly name: string;
  readonly region: Region;
  readonly timezone: string;
  readonly environments: readonly EnvInput[];
}

/** A type of service (the contract's list). */
export type ServiceKind = (typeof SERVICE_TYPES)[number];
const SERVICE_KINDS: ReadonlySet<string> = new Set(SERVICE_TYPES);
export const isServiceKind = (v: string): v is ServiceKind => SERVICE_KINDS.has(v);

/**
 * Body of `POST /services` in one environment: the quick list of O3 (an http service with its address) or a service found by the agent
 * in O4 (its type, no address: the address of a service is a cloud one, and a found host is usually an internal IP).
 */
export interface CreateServiceBody {
  readonly name: string;
  readonly type: ServiceKind;
  readonly envs: readonly { readonly env_id: string; readonly base_url: string | null; readonly enabled: true }[];
}

/**
 * `POST /services/{id}/checks` of O3: a GET of the path, answer 2xx, from two cloud locations (interim, see the T-037 review), confirmed
 * by one: min_locations 1, the contract default since T-423 (owner answer Q-20: v1 has one probe location, and a check needing 2
 * failing cloud locations would never confirm a failure). Sent explicitly (T-428), as the check form does, so the wizard does not
 * depend on the default.
 */
export interface HttpCheckBody {
  readonly kind: 'http';
  readonly config: { readonly method: 'GET'; readonly path: string; readonly expect: { readonly status: '2xx' } };
  readonly run_from: readonly ['fra', 'hel'];
  readonly min_locations: 1;
}

/** `POST /services/{id}/checks` of O4: is the found host:port reachable from the agent that found it (one location, so one confirms). */
export interface AgentTcpCheckBody {
  readonly kind: 'tcp';
  readonly config: { readonly host: string; readonly port: number };
  readonly run_from: readonly [`agent:${string}`];
  readonly min_locations: 1;
}

export type CreateCheckBody = HttpCheckBody | AgentTcpCheckBody;

/** Body of `POST /checks/test` for a reachability probe of host and port: the only probe the API runs before the service exists. */
export interface TcpProbeBody {
  readonly kind: 'tcp';
  readonly config: { readonly host: string; readonly port: number };
  readonly env_id: string;
  readonly run_from: 'fra';
}

/** Body of `POST /checks/test` for the http check of a SAVED service: the server joins `path` to the service's address in `env_id`. */
export interface HttpProbeBody {
  readonly kind: 'http';
  readonly config: { readonly method: 'GET'; readonly path: string; readonly expect: { readonly status: '2xx' } };
  readonly env_id: string;
  readonly run_from: 'fra';
  readonly service_id: string;
}

export type ProbeBody = TcpProbeBody | HttpProbeBody;

export interface CreateAgentBody {
  readonly name: string;
  readonly env_ids: readonly string[];
  /** The consent to discovery for these networks only (T-412); absent: discovery stays off in the commands of the answer. */
  readonly discovery?: { readonly cidrs: readonly string[] };
}

// ---- the networks discovery may scan: the contract's own rule (packages/contracts agents/discovery-networks.ts) ----

export { DEFAULT_ALLOW_CIDRS, DISCOVERY_PRIVATE_RANGES, MAX_DISCOVERY_ADDRESSES, MAX_DISCOVERY_NETWORKS, type DiscoveryNetworksProblem };

/** The networks typed in the field: split on commas, spaces and new lines; a repeat is dropped, the order kept; then the contract's rule. */
export interface TypedNetworks {
  readonly cidrs: readonly string[];
  /** null: the list may be sent. */
  readonly problem: DiscoveryNetworksProblem | null;
}

export function parseNetworks(raw: string): TypedNetworks {
  const cidrs = [...new Set(raw.split(/[\s,]+/).filter((s) => s !== ''))];
  return { cidrs, problem: discoveryNetworksProblem(cidrs) };
}

const CLIENT_ORG = toClient(Org);
const CLIENT_SERVICE = toClient(Service);
const CLIENT_PROBE = toClient(TestCheckResponse);
const CLIENT_CREATED_AGENT = toClient(CreatedAgent);
const CLIENT_AGENT = toClient(Agent);

export const orgIdOf = (raw: unknown): string | null => {
  const parsed = CLIENT_ORG.safeParse(raw);
  return parsed.success ? parsed.data.id : null;
};

export const serviceIdOf = (raw: unknown): string | null => {
  const parsed = CLIENT_SERVICE.safeParse(raw);
  return parsed.success ? parsed.data.id : null;
};

export interface ProbeAnswer {
  readonly ok: boolean;
  /** The http status of an http probe; null for a tcp probe or when no answer came (timeout, refused connection). */
  readonly status: number | null;
  readonly latencyMs: number | null;
}

// The client schemas keep no bounds (a newer server may widen them), so what the screen prints is checked here: never NaN, a fraction
// or a negative number shown as a status or a time.
const isHttpStatus = (v: number | null): boolean => v === null || (Number.isInteger(v) && v >= 100 && v <= 599);
const isTime = (v: number | null): boolean => v === null || (Number.isFinite(v) && v >= 0);

export function parseProbe(raw: unknown): ProbeAnswer | null {
  const parsed = CLIENT_PROBE.safeParse(raw);
  if (!parsed.success) return null;
  const { ok, status, latency_ms: latencyMs } = parsed.data;
  return isHttpStatus(status) && isTime(latencyMs) ? { ok, status, latencyMs } : null;
}

/**
 * One service the agent found in its network (`GET /agents/{id}/discoveries` item). `kind` is kept as the server sent it: a kind this
 * client does not know (a newer server) is shown, never offered as a check.
 */
export interface DiscoveredEntry {
  readonly kind: string;
  readonly host: string;
  readonly port: number;
}

/** What the agent found last. `reportedAt` null: the agent has reported nothing yet (discovery off, still scanning, an older agent). */
export interface Discoveries {
  readonly reportedAt: string | null;
  readonly items: readonly DiscoveredEntry[];
}

const CLIENT_DISCOVERIES = toClient(AgentDiscoveries);
const MAX_HOST = 253;
const MAX_KIND = 64;
const isPort = (v: number): boolean => Number.isInteger(v) && v >= 1 && v <= 65535;

/**
 * The answer of `GET /agents/{agentId}/discoveries`, or null when it does not match the contract. The client schema keeps no bounds, so
 * they are checked here: an answer for another agent, more items than the contract allows, an empty or too long host or kind, a port
 * that is not 1-65535 make the whole answer unreadable (never a NaN port or a list of a million rows on the screen).
 */
export function parseDiscoveries(raw: unknown, agentId: string): Discoveries | null {
  const parsed = CLIENT_DISCOVERIES.safeParse(raw);
  if (!parsed.success) return null;
  const { agent_id: id, discovered_at: at, items } = parsed.data;
  if (id.toLowerCase() !== agentId.toLowerCase() || items.length > MAX_AGENT_DISCOVERIES) return null;
  const out: DiscoveredEntry[] = [];
  for (const { kind, host, port } of items) {
    if (kind === '' || kind.length > MAX_KIND || host === '' || host.length > MAX_HOST || !isPort(port)) return null;
    out.push({ kind, host, port });
  }
  return { reportedAt: at, items: out };
}

/** A registered agent as the wizard needs it. The token and the commands are shown once and kept only in the memory of the screen. */
export interface CreatedAgentInfo {
  readonly id: string;
  readonly name: string;
  /** The environments the agent was registered for. */
  readonly envIds: readonly string[];
  readonly token: string;
  readonly install: { readonly docker: string; readonly helm: string; readonly binary: string };
}

export function parseCreatedAgent(raw: unknown): CreatedAgentInfo | null {
  const parsed = CLIENT_CREATED_AGENT.safeParse(raw);
  if (!parsed.success) return null;
  const { agent, token, install } = parsed.data;
  return { id: agent.id, name: agent.name, envIds: [...agent.env_ids], token, install: { docker: install.docker, helm: install.helm, binary: install.binary } };
}

/** The agent list answer, reduced to "which agents are online". Rows that do not match the contract make the answer unreadable. */
export function parseOnlineAgentIds(raw: unknown): ReadonlySet<string> | null {
  if (!Array.isArray(raw)) return null;
  const online = new Set<string>();
  for (const row of raw as unknown[]) {
    const parsed = CLIENT_AGENT.safeParse(row);
    if (!parsed.success) return null;
    if (parsed.data.status === 'online') online.add(parsed.data.id);
  }
  return online;
}

// ---- the contract's own rules, for the forms ----

export const MAX_SERVICES_AT_ONCE = 50;
export const MAX_ENVS = Math.min(MAX_ENVIRONMENTS_AT_CREATE, LIMITS.environments);
export const nameIsValid = (v: string): boolean => Name.safeParse(v).success;
export const envKeyIsValid = (v: string): boolean => EnvKey.safeParse(v).success;
export const timeZoneIsValid = (v: string): boolean => IanaTimeZone.safeParse(v).success;
export const serviceNameIsValid = (v: string): boolean => CreateServiceRequest.shape.name.safeParse(v).success;

/** The last word before sending: the contract's own schemas. A failure is a client error and nothing is sent. */
export function assertOrgBody(body: CreateOrgBody): void {
  CreateOrgRequest.parse(body);
}
export function assertServiceBody(body: CreateServiceBody): void {
  CreateServiceRequest.parse(body);
}
export function assertAgentBody(body: CreateAgentBody): void {
  CreateAgentRequest.parse(body);
}
export function assertProbeBody(body: ProbeBody): void {
  TestCheckRequest.parse(body);
}
export function assertCheckBody(body: CreateCheckBody): void {
  CreateCheckRequest.parse(body);
}
/** The same schemas as a question: may this body be sent at all (a found item the contract refuses is not offered). */
export const serviceBodyIsValid = (body: CreateServiceBody): boolean => CreateServiceRequest.safeParse(body).success;
export const checkBodyIsValid = (body: CreateCheckBody): boolean => CreateCheckRequest.safeParse(body).success;
