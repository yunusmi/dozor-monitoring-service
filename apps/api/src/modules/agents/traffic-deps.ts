// Dependencies found by the agent (BL 2, K2 "найдена по трафику агента"; owner answer Q-125, T-401). The agent sees no traffic: its
// discovery only knows that something accepts connections on host:port (apps/agent/src/discovery.ts, no packet capture). An edge is
// derived when such a host:port is an address of a service of the company (base_url of any of its environments):
//   from = each service with a check that runs through this agent (checks.run_from has `agent:<id>`): the services the agent is placed
//          for. The data model has no other link between an agent and a service (agents name environments only; the hostname of `hello`
//          is not stored), so this is the "service the discovery belongs to" (decision of T-401).
//   to   = each service whose address is a discovered host:port; never the service itself.
// The edge is source `traffic`, unconfirmed (it does not count for root cause or cycles until a person confirms it, Q-39). It is
// suggested ONCE per pair: an existing edge of any source or state is never touched, and a pair suggested before (its audit entry) is
// not suggested again, so an edge a person removed (rejected) does not come back. Pure: no I/O, the store reads and writes.
import type { SERVICE_TYPES } from '@dozor/contracts/common';

type ServiceType = (typeof SERVICE_TYPES)[number];

/** At most this many edges are written for one discover.result; the rest follow with later lists (ordered, so the same ones first). */
export const MAX_TRAFFIC_EDGES_PER_DISCOVERY = 100;

/** The audit entry of a suggested edge, also the memory of "suggested once" (object_id is `<from>/<to>`). */
export const TRAFFIC_DEP_ACTION = 'agents.trafficDep';
export const TRAFFIC_DEP_OBJECT = 'service_dep';

export interface Endpoint {
  readonly host: string;
  readonly port: number;
}

export interface ServiceAddress {
  readonly serviceId: string;
  readonly type: string;
  readonly baseUrl: string;
}

export interface TrafficEdge {
  readonly from: string;
  readonly to: string;
}

/** The key of an edge: the audit object_id of its suggestion. Ids are lower-case uuids (36 characters each). */
export const edgeKey = (from: string, to: string): string => `${from}/${to}`;

/**
 * The standard port of the protocol, for an address written without one: `https://x` is 443, `db.internal` of a postgres service is
 * 5432. A host list of a service of another type (http, server, cron, k8s) names no protocol, so a host without a port matches nothing.
 */
const SCHEME_PORTS: ReadonlyMap<string, number> = new Map([
  ['http', 80],
  ['https', 443],
]);
const TYPE_PORTS: ReadonlyMap<string, number> = new Map<ServiceType, number>([
  ['postgres', 5432],
  ['redis', 6379],
  ['rabbitmq', 5672],
  ['kafka', 9092],
]);

// The forms the table admits (migration 0001-03 service_envs_address_check), lower case: a URL with a host or a bracketed IPv6 address
// and an optional port, or a comma list of `host[:port]`, `[ipv6][:port]` and plain IPv6 addresses (no port).
const URL_FORM = /^(https?):\/\/(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::([0-9]{1,5}))?(?:[/?#][\s\S]*)?$/;
const HOST_ITEM = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::([0-9]{1,5}))?$/;
const PLAIN_IP6 = /^[0-9a-f]*:[0-9a-f]*:[0-9a-f:.]*$/;
const MAX_ADDRESS = 2048;

const unbracket = (host: string): string => (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host);

function endpoint(host: string, port: number | undefined): Endpoint | null {
  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const bare = unbracket(host);
  return bare === '' ? null : { host: bare, port };
}

/** The host:port pairs of one base_url; an address the table would refuse, or one without a known port, gives none. */
export function addressesOf(baseUrl: string, type: string): Endpoint[] {
  if (baseUrl.length === 0 || baseUrl.length > MAX_ADDRESS) return [];
  const text = baseUrl.toLowerCase();
  const url = URL_FORM.exec(text);
  if (url !== null) {
    const [, scheme = '', host = '', port] = url;
    const found = endpoint(host, port === undefined ? SCHEME_PORTS.get(scheme) : Number(port));
    return found === null ? [] : [found];
  }
  if (/^https?:/.test(text)) return [];
  const out: Endpoint[] = [];
  for (const item of text.split(',')) {
    const hosted = HOST_ITEM.exec(item);
    let found: Endpoint | null = null;
    if (hosted !== null) {
      const [, host = '', port] = hosted;
      found = endpoint(host, port === undefined ? TYPE_PORTS.get(type) : Number(port));
    } else if (PLAIN_IP6.test(item)) {
      found = endpoint(item, TYPE_PORTS.get(type));
    }
    if (found !== null) out.push(found);
  }
  return out;
}

const endpointKey = (host: string, port: number): string => `${host}\u0000${String(port)}`;

/** Ids of the services (sorted, once each) with an address equal to a discovered host:port. Hosts compare as lower-case text. */
export function matchedServices(discovered: readonly Endpoint[], addresses: readonly ServiceAddress[]): string[] {
  const seen = new Set(discovered.map((d) => endpointKey(d.host.toLowerCase(), d.port)));
  if (seen.size === 0) return [];
  const matched = new Set<string>();
  for (const address of addresses) {
    if (matched.has(address.serviceId)) continue;
    if (addressesOf(address.baseUrl, address.type).some((e) => seen.has(endpointKey(e.host, e.port)))) matched.add(address.serviceId);
  }
  return [...matched].sort();
}

/**
 * The edges to write: every pair from × matched (ordered by from, then to), without the service itself and without a pair in `known`
 * (an edge that exists, whatever its source or state, or one suggested before); at most `max`. `more`: pairs were left for later.
 * Walks the pairs without building them all, so a large company costs time in proportion, not memory.
 */
export function newTrafficEdges(input: {
  readonly from: readonly string[];
  readonly matched: readonly string[];
  readonly known: ReadonlySet<string>;
  readonly max: number;
}): { readonly edges: TrafficEdge[]; readonly more: boolean } {
  const { known, max } = input;
  if (!Number.isInteger(max) || max < 0) throw new RangeError('max is not a count');
  const from = [...new Set(input.from)].sort();
  const matched = [...new Set(input.matched)].sort();
  const edges: TrafficEdge[] = [];
  for (const source of from) {
    for (const target of matched) {
      if (source === target || known.has(edgeKey(source, target))) continue;
      if (edges.length >= max) return { edges, more: true };
      edges.push({ from: source, to: target });
    }
  }
  return { edges, more: false };
}
