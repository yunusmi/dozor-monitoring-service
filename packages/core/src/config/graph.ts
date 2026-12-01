// Service dependency graph (BUSINESS_LOGIC 2 and 4). An edge `from -> to` reads "`from` depends on `to`"
// (service_deps: service_id -> depends_on_id). Everything is iterative, so deep chains do not overflow the stack.

export type DepSource = 'manual' | 'traffic';

export interface DepEdge {
  readonly from: string;
  readonly to: string;
  readonly source: DepSource;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Adjacency {
  /** id -> services it depends on. */
  readonly deps: ReadonlyMap<string, readonly DepEdge[]>;
  /** id -> services that depend on it. */
  readonly dependents: ReadonlyMap<string, readonly DepEdge[]>;
}

function push(map: Map<string, DepEdge[]>, key: string, edge: DepEdge): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [edge]);
  else list.push(edge);
}

function adjacency(edges: readonly DepEdge[]): Adjacency {
  const deps = new Map<string, DepEdge[]>();
  const dependents = new Map<string, DepEdge[]>();
  const seen = new Set<string>();
  for (const e of edges) {
    const key = `${e.from}\u0000${e.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    push(deps, e.from, e);
    push(dependents, e.to, e);
  }
  return { deps, dependents };
}

/** A cycle as a closed path `[a, b, c, a]`, or null when the graph is acyclic. */
export function findCycle(edges: readonly DepEdge[]): readonly string[] | null {
  const { deps } = adjacency(edges);
  const state = new Map<string, 1 | 2>(); // 1 = on the current path, 2 = finished
  const starts = [...deps.keys()];
  for (const start of starts) {
    if (state.has(start)) continue;
    const path: string[] = [start];
    const next: number[] = [0];
    state.set(start, 1);
    while (path.length > 0) {
      const node = path[path.length - 1] as string;
      const i = next[next.length - 1] as number;
      const out = deps.get(node) ?? [];
      if (i >= out.length) {
        state.set(node, 2);
        path.pop();
        next.pop();
        continue;
      }
      next[next.length - 1] = i + 1;
      const to = (out[i] as DepEdge).to;
      const s = state.get(to);
      if (s === 1) return [...path.slice(path.indexOf(to)), to];
      if (s === undefined) {
        state.set(to, 1);
        path.push(to);
        next.push(0);
      }
    }
  }
  return null;
}

/**
 * Whether adding `from -> to` closes a cycle. Returns the cycle path `[from, to, ..., from]` or null.
 * A service depending on itself is a cycle `[x, x]`.
 */
export function wouldCreateCycle(edges: readonly DepEdge[], candidate: { readonly from: string; readonly to: string }): readonly string[] | null {
  if (candidate.from === candidate.to) return [candidate.from, candidate.from];
  const { deps } = adjacency(edges);
  const parent = new Map<string, string>();
  const queue: string[] = [candidate.to];
  parent.set(candidate.to, candidate.to);
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head] as string;
    if (node === candidate.from) {
      const back: string[] = [];
      let cur = node;
      while (cur !== candidate.to) {
        back.push(cur);
        cur = parent.get(cur) as string;
      }
      back.push(candidate.to);
      return [candidate.from, ...back.reverse()];
    }
    for (const e of deps.get(node) ?? []) {
      if (!parent.has(e.to)) {
        parent.set(e.to, node);
        queue.push(e.to);
      }
    }
  }
  return null;
}

export interface Dependent {
  readonly id: string;
  /** 1 = depends directly. */
  readonly depth: number;
  /** How: the source of the direct edge, or `transitive`. */
  readonly how: DepSource | 'transitive';
  /** For a transitive dependent: its own direct dependency the chain goes through; null for a direct one. */
  readonly through: string | null;
  /** The chain from the dependent down to the service: `[dependent, ..., service]`. */
  readonly path: readonly string[];
}

/** Everything that depends on `serviceId` directly or through other services, nearest first. */
export function transitiveDependents(edges: readonly DepEdge[], serviceId: string): readonly Dependent[] {
  const { dependents } = adjacency(edges);
  const next = new Map<string, DepEdge>(); // node -> the edge toward the service
  const queue: string[] = [serviceId];
  const depth = new Map<string, number>([[serviceId, 0]]);
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head] as string;
    for (const e of dependents.get(node) ?? []) {
      if (depth.has(e.from)) continue;
      depth.set(e.from, (depth.get(node) as number) + 1);
      next.set(e.from, e);
      queue.push(e.from);
    }
  }
  const result: Dependent[] = [];
  for (const [id, d] of depth) {
    if (id === serviceId) continue;
    const path = [id];
    let cur = id;
    while (cur !== serviceId) {
      cur = (next.get(cur) as DepEdge).to;
      path.push(cur);
    }
    result.push({
      id,
      depth: d,
      how: d === 1 ? (next.get(id) as DepEdge).source : 'transitive',
      through: d === 1 ? null : (path[1] as string),
      path,
    });
  }
  return result.sort((a, b) => a.depth - b.depth || cmp(a.id, b.id));
}

export interface RootCauses {
  /** Failed services none of whose direct dependencies failed. */
  readonly roots: readonly string[];
  /** Failed service -> the roots its failure leads back to (a root maps to itself). */
  readonly rootsOf: ReadonlyMap<string, readonly string[]>;
  /** Failed services that reach no root (only possible with a cycle in bad data). */
  readonly unattributed: readonly string[];
}

/** Root cause among failed services: a failure explained by a failed dependency is not a root. */
export function rootCauses(edges: readonly DepEdge[], failed: ReadonlySet<string>): RootCauses {
  const { deps } = adjacency(edges);
  const failedDeps = (id: string): string[] => (deps.get(id) ?? []).map((e) => e.to).filter((t) => failed.has(t));
  const roots = [...failed].filter((id) => failedDeps(id).length === 0).sort(cmp);
  const rootSet = new Set(roots);
  // Post-order walk of the failed subgraph with memoised results: linear on chains. A back edge (a cycle, bad data) is skipped.
  const memo = new Map<string, readonly string[]>();
  const visiting = new Set<string>();
  for (const start of [...failed].sort(cmp)) {
    if (memo.has(start)) continue;
    const stack: { id: string; deps: string[]; i: number }[] = [{ id: start, deps: failedDeps(start), i: 0 }];
    visiting.add(start);
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as { id: string; deps: string[]; i: number };
      if (top.i < top.deps.length) {
        const t = top.deps[top.i++] as string;
        if (!memo.has(t) && !visiting.has(t)) {
          visiting.add(t);
          stack.push({ id: t, deps: failedDeps(t), i: 0 });
        }
        continue;
      }
      const found = new Set<string>();
      if (rootSet.has(top.id)) found.add(top.id);
      for (const t of top.deps) for (const r of memo.get(t) ?? []) found.add(r);
      memo.set(top.id, [...found].sort(cmp));
      visiting.delete(top.id);
      stack.pop();
    }
  }
  const rootsOf = new Map<string, readonly string[]>();
  const unattributed: string[] = [];
  for (const id of [...failed].sort(cmp)) {
    const r = memo.get(id) ?? [];
    if (r.length === 0) unattributed.push(id);
    else rootsOf.set(id, r);
  }
  return { roots, rootsOf, unattributed };
}

/**
 * The failure path for the dependency map (K2): `[service, dependency, ..., root]` through failed services only,
 * the shortest one. Null when the service did not fail or reaches no root.
 */
export function failurePath(edges: readonly DepEdge[], failed: ReadonlySet<string>, serviceId: string): readonly string[] | null {
  if (!failed.has(serviceId)) return null;
  const { deps } = adjacency(edges);
  const parent = new Map<string, string>([[serviceId, serviceId]]);
  const queue = [serviceId];
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head] as string;
    const failedNext = (deps.get(node) ?? []).filter((e) => failed.has(e.to));
    if (failedNext.length === 0) {
      const path = [node];
      let cur = node;
      while (cur !== serviceId) {
        cur = parent.get(cur) as string;
        path.push(cur);
      }
      return path.reverse();
    }
    for (const e of failedNext) {
      if (!parent.has(e.to)) {
        parent.set(e.to, node);
        queue.push(e.to);
      }
    }
  }
  return null;
}

export interface Layers {
  /** `layers[0]` holds services without dependencies; a service sits one layer above its highest dependency. */
  readonly layers: readonly (readonly string[])[];
  readonly layerOf: ReadonlyMap<string, number>;
  /** Services in or above a cycle: they have no well-defined layer. */
  readonly unlayered: readonly string[];
}

/** Layers from the graph alone (not from stored coordinates); ids inside a layer are sorted for a stable result. */
export function layers(nodes: readonly string[], edges: readonly DepEdge[]): Layers {
  const { deps, dependents } = adjacency(edges);
  const all = new Set<string>(nodes);
  for (const e of edges) {
    all.add(e.from);
    all.add(e.to);
  }
  const remaining = new Map<string, number>();
  for (const id of all) remaining.set(id, (deps.get(id) ?? []).length);
  const layerOf = new Map<string, number>();
  let queue = [...all].filter((id) => remaining.get(id) === 0);
  const rows: string[][] = [];
  while (queue.length > 0) {
    const row = queue.sort(cmp);
    rows.push(row);
    const nextRow: string[] = [];
    for (const id of row) layerOf.set(id, rows.length - 1);
    for (const id of row) {
      for (const e of dependents.get(id) ?? []) {
        const left = (remaining.get(e.from) as number) - 1;
        remaining.set(e.from, left);
        if (left === 0) nextRow.push(e.from);
      }
    }
    queue = nextRow;
  }
  const unlayered = [...all].filter((id) => !layerOf.has(id)).sort(cmp);
  return { layers: rows, layerOf, unlayered };
}
