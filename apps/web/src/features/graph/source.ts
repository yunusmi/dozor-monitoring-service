import { toClient } from '@dozor/contracts/common';
import { ServiceDep, ServiceGraph } from '@dozor/contracts/services';
import type { DepEdge } from '@dozor/core/config';
import type { useApi } from '../../app/public';

/**
 * K2 (dependency graph of an environment) reads and changes data through this interface. The HTTP source is typed by the `services`
 * schemas of packages/contracts (read tolerantly: `toClient` turns a value a newer server added, such as a service state, into a plain
 * string; the screen treats it as "unknown", never a crash). The fake source of fake.ts serves tests and the demo mode.
 *
 * What the contract has:
 *   GET /services/graph?env={id}   -> {nodes: [{id, name, type, state?}], edges: [{from, to, source, confirmed}]}
 *        An edge `from -> to` reads "`from` depends on `to`"; `source` is manual or traffic (found by an agent); an unconfirmed traffic
 *        edge is shown dashed and takes no part in root cause, failure path and dependents until a person confirms it (Q-39).
 *   PATCH /services/{from}/deps/{to}  {confirmed: true}  -> ServiceDep   engineer; changes ONE edge, so a confirmation never
 *        overwrites a change of another edge made meanwhile (served by the API from its local descriptor `services.updateDep`,
 *        apps/api/src/modules/services/descriptors.ts, TODO-contracts there; T-167). An edge that is gone is 404 `not_found`; one
 *        whose confirmation would close a cycle of counted edges is `dependency_cycle`. Repeating it is harmless (idempotent).
 *
 * CONTRACT GAPS (ASSUMED, one place to change when the backend decides):
 *   1. The API serves no `state` on the nodes (it is optional in the contract): every node is "state unknown" and no failure path
 *      or root cause is drawn until the server sends one (T-167 finding).
 *   2. The graph has no list of status page components of a service: the mockup's "and 2 status page components" is not shown.
 *   3. "Find by traffic" of the mockup (a scan by agents) has no endpoint and needs the consent of the discovery: not offered here.
 *   Q-58: hidden_edges name only the visible side of links across the scope. A local placeholder per link keeps the other end anonymous.
 */
export interface GraphNode {
  readonly id: string;
  readonly name: string;
  readonly hidden?: boolean;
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
const DEP = toClient(ServiceDep);

export function parseGraph(raw: unknown): GraphData {
  const graph = GRAPH.parse(raw);
  const nodes: GraphNode[] = graph.nodes.map((n) => ({ id: n.id, name: n.name, type: n.type, state: n.state }));
  const edges: DepEdge[] = graph.edges.map((e) => ({ from: e.from, to: e.to, source: e.source === 'manual' ? 'manual' : 'traffic', confirmed: e.confirmed }));
  const visible = new Set(nodes.map((n) => n.id));
  for (const e of graph.hidden_edges ?? []) {
    if (!visible.has(e.service_id)) continue;
    const id = 'hidden-' + String(nodes.length);
    nodes.push({ id, name: '', type: '', state: undefined, hidden: true });
    edges.push({
      from: e.hidden_from ? id : e.service_id,
      to: e.hidden_from ? e.service_id : id,
      source: e.source === 'manual' ? 'manual' : 'traffic',
      confirmed: e.confirmed,
    });
  }
  return { nodes, edges };
}

export function createHttpGraphSource(api: ReturnType<typeof useApi>): GraphSource {
  const id = (value: string): string => encodeURIComponent(value);
  return {
    load: (envId, signal) => api.request({ path: '/services/graph', query: { env: envId }, signal, parse: parseGraph }),
    async confirmEdge(from, to) {
      // the answer is the edge as stored; one that is not this edge, confirmed, is an unreadable answer (the client then says the
      // change may have happened), never a success
      const parse = (raw: unknown): void => {
        const edge = DEP.parse(raw);
        if (edge.depends_on_id.toLowerCase() !== to.toLowerCase() || !edge.confirmed) throw new TypeError('graph: the answer is not the confirmed edge');
      };
      await api.request({ method: 'PATCH', path: `/services/${id(from)}/deps/${id(to)}`, body: { confirmed: true }, parse });
    },
  };
}
