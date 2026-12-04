import { toClient } from '@dozor/contracts/common';
import { ServiceGraph, Service } from '@dozor/contracts/services';
import type { DepEdge } from '@dozor/core/config';
import { ApiError, type useApi } from '../../app/public';

/**
 * K2 (dependency graph of an environment) reads and changes data through this interface. The HTTP source is typed by the `services`
 * schemas of packages/contracts (read tolerantly: `toClient` turns a value a newer server added, such as a service state, into a plain
 * string; the screen treats it as "unknown", never a crash). The fake source of fake.ts serves tests and the demo mode.
 *
 * What the contract has:
 *   GET /services/graph?env={id}   -> {nodes: [{id, name, type, state?}], edges: [{from, to, source, confirmed}]}
 *        An edge `from -> to` reads "`from` depends on `to`"; `source` is manual or traffic (found by an agent); an unconfirmed traffic
 *        edge is shown dashed and takes no part in root cause, failure path and dependents until a person confirms it (Q-39).
 *   GET /services/{id}             -> Service {deps: [{depends_on_id, source, confirmed}]}
 *   PUT /services/{id}/deps  [{depends_on_id, confirmed?}]   engineer; the array REPLACES the dependencies; a cycle is refused with
 *        `dependency_cycle`.
 *
 * CONTRACT GAPS (ASSUMED, one place to change when the backend decides):
 *   1. Confirming one edge has no call of its own. It is done as the contract allows: read the dependencies of `from`, send them all
 *      back with `confirmed: true` on the one edge. Two people doing this at once can overwrite each other's change; a dedicated
 *      `PATCH /services/{id}/deps/{to}` would remove the race (to ask of the backend).
 *   2. The graph has no list of status page components of a service: the mockup's "and 2 status page components" is not shown.
 *   3. "Find by traffic" of the mockup (a scan by agents) has no endpoint and needs the consent of the discovery: not offered here.
 *   4. Q-58 is open: names of services outside the scope of a limited member are not filtered by the web; the server decides what it sends.
 */
export interface GraphNode {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  /** As the server sent it; undefined or an unknown value is "state unknown". */
  readonly state: string | undefined;
}
export interface GraphData {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly DepEdge[];
}

export interface GraphSource {
  load(envId: string, signal: AbortSignal): Promise<GraphData>;
  /** Marks the traffic edge `from -> to` as confirmed. Safe to repeat. */
  confirmEdge(from: string, to: string): Promise<void>;
}

const GRAPH = toClient(ServiceGraph);
const SERVICE = toClient(Service);

export function parseGraph(raw: unknown): GraphData {
  const graph = GRAPH.parse(raw);
  return {
    nodes: graph.nodes.map((n) => ({ id: n.id, name: n.name, type: n.type, state: n.state })),
    // an unknown `source` (a newer server) is read as `traffic`: shown dashed, never counted until confirmed
    edges: graph.edges.map((e) => ({ from: e.from, to: e.to, source: e.source === 'manual' ? 'manual' : 'traffic', confirmed: e.confirmed })),
  };
}

export function createHttpGraphSource(api: ReturnType<typeof useApi>): GraphSource {
  const id = (value: string): string => encodeURIComponent(value);
  return {
    load: (envId, signal) => api.request({ path: '/services/graph', query: { env: envId }, signal, parse: parseGraph }),
    async confirmEdge(from, to) {
      const service = await api.request({ path: `/services/${id(from)}`, parse: (raw) => SERVICE.parse(raw) });
      // a dependency that was removed meanwhile is NOT confirmed: say so instead of sending a list without it
      if (!service.deps.some((d) => d.depends_on_id === to)) throw new ApiError({ code: 'not_found', status: 404, message: 'the dependency is gone' });
      const body = service.deps.map((d) => ({ depends_on_id: d.depends_on_id, confirmed: d.depends_on_id === to ? true : d.confirmed }));
      await api.request({ method: 'PUT', path: `/services/${id(from)}/deps`, body, parse: () => undefined });
    },
  };
}
