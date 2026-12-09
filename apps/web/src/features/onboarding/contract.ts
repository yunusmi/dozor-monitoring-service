// The only file of this feature that imports @dozor/contracts. Everything else imports from here.
import { EnvKey, IanaTimeZone, LIMITS, Name, REGIONS, toClient } from '@dozor/contracts/common';
import { Agent, CreateAgentRequest, CreatedAgent } from '@dozor/contracts/agents';
import { DiscoveredItem } from '@dozor/contracts/agent-protocol';
import { CreateCheckRequest, TestCheckRequest, TestCheckResponse } from '@dozor/contracts/checks';
import { CreateOrgRequest, MAX_ENVIRONMENTS_AT_CREATE, Org, PRODUCTION_KEY } from '@dozor/contracts/orgs';
import { CreateServiceRequest, Service } from '@dozor/contracts/services';

export { PRODUCTION_KEY, MAX_ENVIRONMENTS_AT_CREATE };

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

/** Body of `POST /services` of the quick list: an http service with one address in one environment. */
export interface CreateServiceBody {
  readonly name: string;
  readonly type: 'http';
  readonly envs: readonly { readonly env_id: string; readonly base_url: string; readonly enabled: true }[];
}

/** Body of `POST /services/{id}/checks`: a GET of the path, answer 2xx, from two cloud locations (interim; min_locations is the contract default, 2). */
export interface CreateCheckBody {
  readonly kind: 'http';
  readonly config: { readonly method: 'GET'; readonly path: string; readonly expect: { readonly status: '2xx' } };
  readonly run_from: readonly ['fra', 'hel'];
}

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

/** One host:port the agent found in its network (the agent protocol's `discover.result` item). */
export interface DiscoveredEntry {
  readonly kind: string;
  readonly host: string;
  readonly port: number;
}

const CLIENT_DISCOVERED = toClient(DiscoveredItem);
/** At most this many found items are shown (the agent protocol caps one report at 1000). */
export const MAX_DISCOVERED = 1000;
const MAX_HOST = 253;

/** A list of found items; one row that does not match the contract makes the whole answer unreadable. */
export function parseDiscovered(raw: unknown): readonly DiscoveredEntry[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_DISCOVERED) return null;
  const out: DiscoveredEntry[] = [];
  for (const row of raw as unknown[]) {
    const parsed = CLIENT_DISCOVERED.safeParse(row);
    if (!parsed.success) return null;
    const { kind, host, port } = parsed.data;
    if (host === '' || host.length > MAX_HOST || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
    out.push({ kind, host, port });
  }
  return out;
}

/** A registered agent as the wizard needs it. The token and the commands are shown once and kept only in the memory of the screen. */
export interface CreatedAgentInfo {
  readonly id: string;
  readonly name: string;
  readonly token: string;
  readonly install: { readonly docker: string; readonly helm: string; readonly binary: string };
}

export function parseCreatedAgent(raw: unknown): CreatedAgentInfo | null {
  const parsed = CLIENT_CREATED_AGENT.safeParse(raw);
  if (!parsed.success) return null;
  const { agent, token, install } = parsed.data;
  return { id: agent.id, name: agent.name, token, install: { docker: install.docker, helm: install.helm, binary: install.binary } };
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
