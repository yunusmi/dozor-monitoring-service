// Dependencies found by the agent (BL 2, K2 "найдена по трафику агента"; owner answer Q-125, T-401). The agent sees no traffic: its
// discovery only knows that something accepts connections on host:port (apps/agent/src/discovery.ts, no packet capture). An edge is
// derived when such a host:port is an address of a service of the company (base_url of any of its environments):
//   from = each service with a check that runs through this agent (checks.run_from has `agent:<id>`): the services the agent is placed
//          for. The data model has no other link between an agent and a service (agents name environments only; the hostname of `hello`
//          is not stored), so this is the "service the discovery belongs to" (decision of T-401).
//   to   = each service whose address is a discovered host:port; never the service itself.
// The edge is source `traffic`, unconfirmed (it does not count for root cause or cycles until a person confirms it, Q-39). It is
// suggested ONCE per pair: an existing edge of any source or state is never touched, a pair whose reverse edge counts is skipped, and
// every pair the agent matched gets one audit entry (written edge, or an edge that existed then) that is its memory, so an edge a
// person removed (rejected, a manual one too) does not come back. The memory lives in audit_log; the pruning of T-329 (Q-62) keeps
// the newest entry of TRAFFIC_DEP_OBJECT / TRAFFIC_DEP_ACTION per object_id. Pure: no I/O, the store reads and writes.
import type { SERVICE_TYPES } from '@dozor/contracts/common';

type ServiceType = (typeof SERVICE_TYPES)[number];

/** At most this many edges are written for one discover.result; the rest follow with later lists (ordered, so the same ones first). */
export const MAX_TRAFFIC_EDGES_PER_DISCOVERY = 100;

/**
 * The audit entry of a pair the agent matched, also the memory of "suggested once" (object_id is `<from>/<to>`). T-329 must keep the
 * newest entry of this object type and action per object_id when it prunes audit_log (its acceptance); otherwise a removed edge could
 * be suggested again after the pruning.
 */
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

/** What is known of the pairs, as edgeKey sets. */
export interface PairsKnown {
  /** Pairs with a memory entry (an audit entry of TRAFFIC_DEP_ACTION): done for good, whatever happened to the edge since. */
  readonly remembered: ReadonlySet<string>;
  /** Edges that exist now, any source or state. */
  readonly existing: ReadonlySet<string>;
  /** Edges that count (manual, or traffic confirmed by a person). */
  readonly confirmed: ReadonlySet<string>;
}

/**
 * What to do with every pair from × matched (ordered by from, then to; never a service to itself), at most `max` pairs in all:
 *  - remembered: nothing (suggested, or seen as an edge, before; a person may have removed it since);
 *  - existing (no memory yet): `noted`, only the memory entry is written, so that a person who removes that edge later (a manual one
 *    too) never gets it back as a suggestion;
 *  - its reverse edge counts (B->A confirmed or manual): nothing, the person already said which way the dependency goes;
 *  - otherwise `edges`: written as an unconfirmed traffic edge, with its memory entry.
 * `more`: pairs were left for a later list. Walks the pairs without building them all.
 */
export function newTrafficEdges(input: {
  readonly from: readonly string[];
  readonly matched: readonly string[];
  readonly known: PairsKnown;
  readonly max: number;
}): { readonly edges: TrafficEdge[]; readonly noted: TrafficEdge[]; readonly more: boolean } {
  const { known, max } = input;
  if (!Number.isInteger(max) || max < 0) throw new RangeError('max is not a count');
  const from = [...new Set(input.from)].sort();
  const matched = [...new Set(input.matched)].sort();
  const edges: TrafficEdge[] = [];
  const noted: TrafficEdge[] = [];
  for (const source of from) {
    for (const target of matched) {
      const key = edgeKey(source, target);
      if (source === target || known.remembered.has(key)) continue;
      const exists = known.existing.has(key);
      if (!exists && known.confirmed.has(edgeKey(target, source))) continue;
      if (edges.length + noted.length >= max) return { edges, noted, more: true };
      (exists ? noted : edges).push({ from: source, to: target });
    }
  }
  return { edges, noted, more: false };
}
