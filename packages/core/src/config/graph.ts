// Service dependency graph (BUSINESS_LOGIC 2 and 4). An edge `from -> to` reads "`from` depends on `to`"
// (service_deps: service_id -> depends_on_id). Everything is iterative, so deep chains do not overflow the stack.

export type DepSource = 'manual' | 'traffic';

export interface DepEdge {
  readonly from: string;
  readonly to: string;
  readonly source: DepSource;
  /**
   * Whether a person confirmed the edge. Matters for `traffic` (found by the agent): until confirmed it is shown
   * (dashed) but takes no part in root cause, failure path, dependents, layers and cycle checks (Q-39). A manual edge always counts.
   */
  readonly confirmed: boolean;
}

// Anything but a real `true` is unconfirmed; only `traffic` edges need a confirmation.
function counts(e: DepEdge): boolean {
  return e.source !== 'traffic' || e.confirmed === true;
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

/** A cycle of counting edges as a closed path `[a, b, c, a]`, or null when there is none. */
export function findCycle(edges: readonly DepEdge[]): readonly string[] | null {
  const { deps } = adjacency(edges.filter(counts));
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
 * A service depending on itself is a cycle `[x, x]`. Ask before adding a manual edge and before confirming a traffic one.
 */
export function wouldCreateCycle(edges: readonly DepEdge[], candidate: { readonly from: string; readonly to: string }): readonly string[] | null {
  const { deps } = adjacency(edges.filter(counts));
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
  /** The next service on the way to the target (a direct dependency of this one); null for a direct dependent. */
  readonly through: string | null;
}

/**
 * Everything that depends on `serviceId` directly or through other services, nearest first. Unconfirmed traffic edges do
 * not count: what is known only through them is `unconfirmedDependents`. Linear in the graph.
 */
export function transitiveDependents(edges: readonly DepEdge[], serviceId: string): readonly Dependent[] {
  return reachDependents(edges.filter(counts), serviceId);
}

/**
 * What would depend on `serviceId` if the unconfirmed traffic edges were true: services that are NOT in
 * `transitiveDependents`, for a separate, clearly marked list on K2. A chain that reaches a known service goes on the way
 * that service is known, so `dependentPath` over both lists joined has exactly `depth + 1` services. Linear in the graph.
 * Q-58 is open: names of services outside the scope of a limited member are not filtered here.
 */
export function unconfirmedDependents(edges: readonly DepEdge[], serviceId: string): readonly Dependent[] {
  const known = new Map(transitiveDependents(edges, serviceId).map((d) => [d.id, d.depth] as const));
  const { dependents } = adjacency(edges);
  const levels: string[][] = [[serviceId]];
  for (const [id, depth] of known) (levels[depth] ??= []).push(id);
  const found = new Map<string, Dependent>();
  for (let depth = 0; depth < levels.length; depth++) {
    for (const node of levels[depth] ?? []) {
      for (const e of dependents.get(node) ?? []) {
        if (e.from === serviceId || known.has(e.from) || found.has(e.from)) continue;
        found.set(e.from, { id: e.from, depth: depth + 1, how: depth === 0 ? e.source : 'transitive', through: depth === 0 ? null : node });
        (levels[depth + 1] ??= []).push(e.from);
      }
    }
  }
  return [...found.values()].sort((a, b) => a.depth - b.depth || cmp(a.id, b.id));
}

function reachDependents(edges: readonly DepEdge[], serviceId: string): readonly Dependent[] {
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
    const edge = next.get(id) as DepEdge;
    result.push({ id, depth: d, how: d === 1 ? edge.source : 'transitive', through: d === 1 ? null : edge.to });
  }
  return result.sort((a, b) => a.depth - b.depth || cmp(a.id, b.id));
}

/** The chain `[id, ..., serviceId]` of one dependent from the result of `transitiveDependents`, built on demand. */
export function dependentPath(dependents: readonly Dependent[], serviceId: string, id: string): readonly string[] | null {
  const byId = new Map(dependents.map((d) => [d.id, d] as const));
  const path = [id];
  let cur = byId.get(id);
  while (cur !== undefined) {
    const nextId: string = cur.through ?? serviceId;
    path.push(nextId);
    if (nextId === serviceId) return path;
    if (path.length > byId.size + 1) return null;
    cur = byId.get(nextId);
  }
  return null;
}

export interface RootCauses {
  /**
   * Failed services that no other failed service explains: members of a strongly connected group
   * of failed services without a failed dependency outside the group (a lone service is a group of one).
   */
  readonly roots: readonly string[];
  /** The same roots grouped (a cycle with no exit is one group); each group is sorted. */
  readonly rootGroups: readonly (readonly string[])[];
  /** Failed service -> the roots its failure leads back to (a root maps to its whole group). */
  readonly rootsOf: ReadonlyMap<string, readonly string[]>;
}

interface Analysis {
  readonly failedDeps: ReadonlyMap<string, readonly string[]>;
  readonly components: readonly (readonly string[])[];
  readonly componentOf: ReadonlyMap<string, number>;
  readonly sink: readonly boolean[];
}

// Strongly connected components of the failed subgraph (Tarjan, iterative). Components come out dependencies first.
function analyze(edges: readonly DepEdge[], failed: ReadonlySet<string>): Analysis {
  const { deps } = adjacency(edges.filter(counts));
  const nodes = [...failed].sort(cmp);
  const failedDeps = new Map<string, string[]>();
  for (const id of nodes) {
    failedDeps.set(id, (deps.get(id) ?? []).map((e) => e.to).filter((t) => failed.has(t)).sort(cmp));
  }
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let counter = 0;
  const open = (id: string): void => {
    index.set(id, counter);
    low.set(id, counter);
    counter++;
    stack.push(id);
    onStack.add(id);
  };
  for (const start of nodes) {
    if (index.has(start)) continue;
    const work: { id: string; i: number }[] = [{ id: start, i: 0 }];
    open(start);
    while (work.length > 0) {
      const top = work[work.length - 1] as { id: string; i: number };
      const succ = failedDeps.get(top.id) ?? [];
      if (top.i < succ.length) {
        const w = succ[top.i++] as string;
        if (!index.has(w)) {
          open(w);
          work.push({ id: w, i: 0 });
        } else if (onStack.has(w)) {
          low.set(top.id, Math.min(low.get(top.id) as number, index.get(w) as number));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent !== undefined) low.set(parent.id, Math.min(low.get(parent.id) as number, low.get(top.id) as number));
      if (low.get(top.id) === index.get(top.id)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop() as string;
          onStack.delete(w);
          comp.push(w);
        } while (w !== top.id);
        components.push(comp.sort(cmp));
      }
    }
  }
  const componentOf = new Map<string, number>();
  components.forEach((c, i) => c.forEach((id) => componentOf.set(id, i)));
  const sink = components.map((c, i) => c.every((id) => (failedDeps.get(id) ?? []).every((t) => componentOf.get(t) === i)));
  return { failedDeps, components, componentOf, sink };
}

/**
 * Root cause among failed services: a failure explained by a failed dependency is not a root. Cycles are condensed
 * into one group, so the answer does not depend on the order of the input and always exists for a failed service.
 */
export function rootCauses(edges: readonly DepEdge[], failed: ReadonlySet<string>): RootCauses {
  const a = analyze(edges, failed);
  const rootsOfComponent: (readonly string[])[] = [];
  // Components are listed dependencies first, so every successor is ready when it is needed.
  a.components.forEach((members, i) => {
    if (a.sink[i] === true) {
      rootsOfComponent[i] = members;
      return;
    }
    const found = new Set<string>();
    for (const id of members) {
      for (const t of a.failedDeps.get(id) ?? []) {
        const c = a.componentOf.get(t) as number;
        if (c !== i) for (const r of rootsOfComponent[c] ?? []) found.add(r);
      }
    }
    rootsOfComponent[i] = [...found].sort(cmp);
  });
  const rootGroups = a.components.filter((_, i) => a.sink[i] === true).sort((x, y) => cmp(x[0] as string, y[0] as string));
  const rootsOf = new Map<string, readonly string[]>();
  for (const id of [...failed].sort(cmp)) rootsOf.set(id, rootsOfComponent[a.componentOf.get(id) as number] ?? []);
  return { roots: rootGroups.flat().sort(cmp), rootGroups, rootsOf };
}

/**
 * The failure path for the dependency map (K2): `[service, dependency, ..., root]` through failed services only,
 * the shortest one, ending in a root of `rootCauses` (same edges, same answer). Null when the service did not fail.
 */
export function failurePath(
  edges: readonly DepEdge[],
  failed: ReadonlySet<string>,
  serviceId: string,
): readonly string[] | null {
  if (!failed.has(serviceId)) return null;
  const a = analyze(edges, failed);
  const isRoot = (id: string): boolean => a.sink[a.componentOf.get(id) as number] === true;
  const parent = new Map<string, string>([[serviceId, serviceId]]);
  const queue = [serviceId];
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head] as string;
    if (isRoot(node)) {
      const path = [node];
      let cur = node;
      while (cur !== serviceId) {
        cur = parent.get(cur) as string;
        path.push(cur);
      }
      return path.reverse();
    }
    for (const t of a.failedDeps.get(node) ?? []) {
      if (!parent.has(t)) {
        parent.set(t, node);
        queue.push(t);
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

/**
 * Layers from the graph alone (not from stored coordinates); ids inside a layer are sorted for a stable result.
 * Unconfirmed traffic edges move nothing and form no cycle here, their services are still placed.
 */
export function layers(nodes: readonly string[], edges: readonly DepEdge[]): Layers {
  const { deps, dependents } = adjacency(edges.filter(counts));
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
