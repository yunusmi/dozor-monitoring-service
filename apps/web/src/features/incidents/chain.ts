import { dependentPath, transitiveDependents } from '@dozor/core/config';
import type { IncidentEventRecord, ResultPoint, ServiceGraphData, ServiceNode } from './contract';
import { looksLikeId, str } from './present';

// The dependency chain and the last error of A2 (source.ts, items 13 and 14). Pure: the cards render what these return.

/** At most this many grouped services are drawn; the rest is a count ("and N more"). */
export const MAX_GROUPED = 20;

/**
 * The services whose alerts were grouped into this incident, in the order of the events, without repeats and without the root itself.
 * core writes `{checkId, serviceId}`; snake_case is read too. A value that is not an id is skipped (never drawn as a service).
 */
export function groupedServiceIds(events: readonly IncidentEventRecord[], rootId: string): string[] {
  const seen = new Set<string>([rootId.toLowerCase()]);
  const out: string[] = [];
  for (const e of events) {
    if (e.type !== 'grouped') continue;
    const id = str(e.data, 'serviceId', 'service_id');
    if (id === null || !looksLikeId(id)) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export interface ChainNode {
  readonly id: string;
  /** null: the graph has no such service (deleted, or not visible to this member). */
  readonly node: ServiceNode | null;
  /** Steps to the root through the edges that count (manual, or confirmed traffic: Q-39); 0: the root. */
  readonly depth: number;
}

export interface Chain {
  /** Farthest dependents first, the root last; each level is one step closer to the root. */
  readonly levels: readonly (readonly ChainNode[])[];
  /** Grouped services that no counting path leads from to the root any more: listed apart, never joined by an invented arrow. */
  readonly apart: readonly ChainNode[];
  /** Grouped services beyond MAX_GROUPED, not drawn. */
  readonly hidden: number;
  /** The incident took in alerts of other services, so its service IS the root cause (BUSINESS_LOGIC 4.3). */
  readonly rootCause: boolean;
}

const byName = (a: ChainNode, b: ChainNode): number => {
  const an = a.node?.name ?? '';
  const bn = b.node?.name ?? '';
  return an === bn ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : an < bn ? -1 : 1;
};

export function buildChain(rootId: string, graph: ServiceGraphData, grouped: readonly string[]): Chain {
  const root = rootId.toLowerCase();
  const nodes = new Map(graph.nodes.map((n) => [n.id.toLowerCase(), n] as const));
  // ids of the graph are compared lower-cased, like the ids of the events
  const edges = graph.edges.map((e) => ({ ...e, from: e.from.toLowerCase(), to: e.to.toLowerCase() }));
  const dependents = transitiveDependents(edges, root);
  const depthOf = new Map(dependents.map((d) => [d.id, d.depth] as const));
  // the grouped ids are compared lower-cased too, once each, without the root
  const others = [...new Set(grouped.map((id) => id.toLowerCase()))].filter((id) => id !== root);
  const drawn = others.slice(0, MAX_GROUPED);
  const inChain = new Map<string, number>();
  const apart: ChainNode[] = [];
  for (const id of drawn) {
    const path = depthOf.has(id) ? dependentPath(dependents, root, id) : null;
    if (path === null) {
      apart.push({ id, node: nodes.get(id) ?? null, depth: 0 });
      continue;
    }
    for (const step of path) {
      const depth = depthOf.get(step);
      if (step !== root && depth !== undefined) inChain.set(step, depth);
    }
  }
  // Layering: a service sits at its SHORTEST distance to the root over the counting edges (core's breadth-first depth), and the path
  // through it is the one core keeps (`through`), so each step of a drawn path goes exactly one level down. An arrow between two levels
  // reads "a service above depends on a service below", not "on every one below"; a service that also reaches the root by a longer way
  // is drawn once, at its shortest depth. Siblings at one level are sorted by name, then id, so the picture is stable.
  const byDepth = new Map<number, ChainNode[]>();
  for (const [id, depth] of inChain) {
    const level = byDepth.get(depth) ?? [];
    level.push({ id, node: nodes.get(id) ?? null, depth });
    byDepth.set(depth, level);
  }
  const levels = [...byDepth.entries()].sort((a, b) => b[0] - a[0]).map(([, level]) => level.sort(byName));
  return {
    levels: [...levels, [{ id: root, node: nodes.get(root) ?? null, depth: 0 }]],
    apart: apart.sort(byName),
    hidden: Math.max(0, others.length - MAX_GROUPED),
    rootCause: drawn.length > 0,
  };
}

export type StateTone = 'problem' | 'quiet';

/** The tone of a graph state: only a failure is accented; healthy, no data, maintenance and unknown stay grey. */
export const stateTone = (state: string | undefined): StateTone => (state === 'critical' || state === 'warning' ? 'problem' : 'quiet');

const time = (p: ResultPoint): number => {
  const at = Date.parse(p.time);
  return Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
};

/**
 * The newest failed point (`outcome: fail`). The server sends newest first; the order is checked here anyway, so points out of
 * order never make an older failure "the last". `no_data` is not a failure. null: no failure among the points.
 */
export function lastFailure(points: readonly ResultPoint[]): ResultPoint | null {
  let best: ResultPoint | null = null;
  for (const p of points) {
    if (p.outcome !== 'fail' || Number.isNaN(Date.parse(p.time))) continue;
    if (best === null || time(p) > time(best)) best = p;
  }
  return best;
}
