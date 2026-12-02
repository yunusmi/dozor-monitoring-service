import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dependentPath, failurePath, findCycle, layers, rootCauses, transitiveDependents, unconfirmedDependents, wouldCreateCycle } from './index.ts';
import type { DepEdge } from './index.ts';

const e = (from: string, to: string, source: 'manual' | 'traffic' = 'manual'): DepEdge => ({ from, to, source, confirmed: source === 'manual' });
const found = (from: string, to: string): DepEdge => ({ from, to, source: 'traffic', confirmed: false });
const accepted = (from: string, to: string): DepEdge => ({ from, to, source: 'traffic', confirmed: true });

// web -> api -> db, web -> cache, worker -> api (traffic, confirmed)
const EDGES = [e('web', 'api'), e('api', 'db'), e('web', 'cache'), accepted('worker', 'api')];

test('findCycle returns the closed path', () => {
  assert.equal(findCycle(EDGES), null);
  assert.equal(findCycle([]), null);
  assert.deepEqual(findCycle([e('a', 'b'), e('b', 'c'), e('c', 'a')]), ['a', 'b', 'c', 'a']);
  assert.deepEqual(findCycle([e('x', 'a'), e('a', 'b'), e('b', 'a')]), ['a', 'b', 'a']);
  assert.deepEqual(findCycle([e('a', 'a')]), ['a', 'a']);
});

test('wouldCreateCycle gives the path or null', () => {
  assert.equal(wouldCreateCycle(EDGES, { from: 'db', to: 'cache' }), null);
  assert.deepEqual(wouldCreateCycle(EDGES, { from: 'db', to: 'web' }), ['db', 'web', 'api', 'db']);
  assert.deepEqual(wouldCreateCycle(EDGES, { from: 'db', to: 'api' }), ['db', 'api', 'db']);
  assert.deepEqual(wouldCreateCycle([e('a', 'b'), e('b', 'c')], { from: 'c', to: 'a' }), ['c', 'a', 'b', 'c']);
  assert.deepEqual(wouldCreateCycle([], { from: 'a', to: 'a' }), ['a', 'a']);
});

test('transitive dependents with how and through', () => {
  const r = transitiveDependents(EDGES, 'db');
  assert.deepEqual(r.map((d) => [d.id, d.depth, d.how, d.through]), [
    ['api', 1, 'manual', null],
    ['web', 2, 'transitive', 'api'],
    ['worker', 2, 'transitive', 'api'],
  ]);
  assert.deepEqual(dependentPath(r, 'db', 'web'), ['web', 'api', 'db']);
  assert.deepEqual(dependentPath(r, 'db', 'api'), ['api', 'db']);
  assert.equal(dependentPath(r, 'db', 'nobody'), null);
  assert.deepEqual(transitiveDependents(EDGES, 'api').find((d) => d.id === 'worker')?.how, 'traffic');
  assert.deepEqual(transitiveDependents(EDGES, 'web'), []);
  assert.deepEqual(transitiveDependents(EDGES, 'unknown'), []);
});

test('transitive dependents survive a cycle in bad data', () => {
  const r = transitiveDependents([e('a', 'b'), e('b', 'a')], 'a');
  assert.deepEqual(r.map((d) => d.id), ['b']);
});

test('root cause among failed services', () => {
  const r = rootCauses(EDGES, new Set(['web', 'api', 'db']));
  assert.deepEqual(r.roots, ['db']);
  assert.deepEqual(r.rootsOf.get('web'), ['db']);
  assert.deepEqual(r.rootsOf.get('db'), ['db']);
});

test('independent failures are separate roots; diamond lists both', () => {
  const r = rootCauses(EDGES, new Set(['web', 'db', 'cache']));
  // api is healthy, so web is explained only by cache; db is a root of its own.
  assert.deepEqual(r.roots, ['cache', 'db']);
  assert.deepEqual(r.rootsOf.get('web'), ['cache']);
  const diamond = rootCauses([e('top', 'l'), e('top', 'r'), e('l', 'x'), e('r', 'y')], new Set(['top', 'l', 'r', 'x', 'y']));
  assert.deepEqual(diamond.rootsOf.get('top'), ['x', 'y']);
  assert.deepEqual(rootCauses(EDGES, new Set()).roots, []);
});

test('I8: a failed cycle with an exit still finds the root behind it', () => {
  // a <-> b, b -> r. Whatever the order of the edges, r is the only root and both a and b lead to it.
  const edges = [e('a', 'b'), e('b', 'a'), e('b', 'r')];
  const failed = new Set(['a', 'b', 'r']);
  for (const order of [edges, [...edges].reverse(), [edges[1] as DepEdge, edges[2] as DepEdge, edges[0] as DepEdge]]) {
    const r = rootCauses(order, failed);
    assert.deepEqual(r.roots, ['r']);
    assert.deepEqual(r.rootsOf.get('a'), ['r']);
    assert.deepEqual(r.rootsOf.get('b'), ['r']);
    assert.deepEqual(failurePath(order, failed, 'a'), ['a', 'b', 'r']);
  }
});

test('I8: a failed cycle without an exit is one root group', () => {
  const edges = [e('a', 'b'), e('b', 'a'), e('c', 'a')];
  const failed = new Set(['a', 'b', 'c']);
  for (const order of [edges, [...edges].reverse()]) {
    const r = rootCauses(order, failed);
    assert.deepEqual(r.roots, ['a', 'b']);
    assert.deepEqual(r.rootGroups, [['a', 'b']]);
    assert.deepEqual(r.rootsOf.get('c'), ['a', 'b']);
    assert.deepEqual(r.rootsOf.get('a'), ['a', 'b']);
    // The path ends in a root and is consistent with rootCauses.
    const path = failurePath(order, failed, 'c');
    assert.deepEqual(path, ['c', 'a']);
    assert.ok(r.roots.includes(path?.at(-1) ?? ''));
  }
  assert.deepEqual(failurePath(edges, failed, 'b'), ['b']);
  assert.deepEqual(rootCauses([e('a', 'a')], new Set(['a'])).roots, ['a']);
});

test('Q-39: unconfirmed traffic edges take no part in root cause and failure path, confirmed ones do', () => {
  const failed = new Set(['web', 'api', 'db']);
  const unconfirmed = [found('api', 'db'), e('web', 'api')];
  const r = rootCauses(unconfirmed, failed);
  assert.deepEqual(r.roots, ['api', 'db']);
  assert.deepEqual(r.rootsOf.get('web'), ['api']);
  assert.deepEqual(failurePath(unconfirmed, failed, 'web'), ['web', 'api']);
  const confirmed = [accepted('api', 'db'), e('web', 'api')];
  assert.deepEqual(rootCauses(confirmed, failed).roots, ['db']);
  assert.deepEqual(failurePath(confirmed, failed, 'web'), ['web', 'api', 'db']);
  // A manual edge needs no confirmation; a missing or odd flag is not one.
  assert.deepEqual(rootCauses([{ ...e('api', 'db'), confirmed: false }, e('web', 'api')], failed).roots, ['db']);
  for (const flag of [undefined, null, 1, 'true'] as unknown as boolean[]) {
    const edges = [{ ...found('api', 'db'), confirmed: flag }, e('web', 'api')];
    assert.deepEqual(rootCauses(edges, failed).roots, ['api', 'db'], String(flag));
    assert.equal(wouldCreateCycle(edges, { from: 'db', to: 'api' }), null, String(flag));
  }
});

test('failure path for K2', () => {
  const failed = new Set(['web', 'api', 'db']);
  assert.deepEqual(failurePath(EDGES, failed, 'web'), ['web', 'api', 'db']);
  assert.deepEqual(failurePath(EDGES, failed, 'db'), ['db']);
  assert.equal(failurePath(EDGES, failed, 'cache'), null);
  assert.equal(failurePath(EDGES, failed, 'nope'), null);
  // The path goes through failed services only; web is its own root when api is healthy.
  assert.deepEqual(failurePath(EDGES, new Set(['web', 'db']), 'web'), ['web']);
});

test('layers do not depend on input order', () => {
  const a = layers(['web', 'api', 'db', 'cache', 'worker', 'lonely'], EDGES);
  const b = layers(['lonely', 'worker', 'cache', 'db', 'api', 'web'], [...EDGES].reverse());
  assert.deepEqual(a.layers, [['cache', 'db', 'lonely'], ['api'], ['web', 'worker']]);
  assert.deepEqual(a.layers, b.layers);
  assert.equal(a.layerOf.get('web'), 2);
  assert.deepEqual(a.unlayered, []);
});

test('layer is one above the highest dependency', () => {
  const l = layers([], [e('a', 'b'), e('b', 'c'), e('a', 'c')]);
  assert.equal(l.layerOf.get('a'), 2);
});

test('cyclic services are left without a layer', () => {
  const l = layers(['ok'], [e('a', 'b'), e('b', 'a'), e('c', 'a')]);
  assert.deepEqual(l.layers, [['ok']]);
  assert.deepEqual(l.unlayered, ['a', 'b', 'c']);
});

test('large graphs: a long chain does not overflow the stack', () => {
  // Deeper than the default call stack (about 11000 small frames): a recursive walk fails here.
  const n = 12_000;
  const chain: DepEdge[] = [];
  for (let i = 0; i < n; i++) chain.push(e(`s${i}`, `s${i + 1}`));
  assert.equal(transitiveDependents(chain, `s${n}`).length, n);
  assert.equal(layers([], chain).layers.length, n + 1);
  assert.equal(wouldCreateCycle(chain, { from: `s${n}`, to: 's0' })?.length, n + 2);
  assert.equal(findCycle([...chain, e(`s${n}`, 's0')])?.length, n + 2);
  const failed = new Set(chain.map((x) => x.from));
  assert.equal(failurePath(chain, failed, 's0')?.length, n);
  // A cycle of failed services condenses into one group without recursion.
  const ring = [...chain.slice(0, n - 1), e(`s${n - 1}`, 's0')];
  assert.equal(rootCauses(ring, new Set(ring.map((x) => x.from))).rootGroups[0]?.length, n);
});

test('the work is linear: every edge is read a bounded number of times', () => {
  const n = 300;
  let reads = 0;
  const counted: DepEdge[] = [];
  for (let i = 0; i < n; i++) {
    counted.push({
      get from() { reads++; return `s${i}`; },
      get to() { reads++; return `s${i + 1}`; },
      get source() { reads++; return 'traffic' as const; },
      get confirmed() { reads++; return true; },
    });
  }
  const failed = new Set(Array.from({ length: n }, (_, i) => `s${i}`));
  const cost = (run: () => unknown): number => {
    reads = 0;
    run();
    return reads;
  };
  const runs: Record<string, () => unknown> = {
    findCycle: () => findCycle(counted),
    wouldCreateCycle: () => wouldCreateCycle(counted, { from: `s${n}`, to: 's0' }),
    transitiveDependents: () => transitiveDependents(counted, `s${n}`),
    rootCauses: () => rootCauses(counted, failed),
    failurePath: () => failurePath(counted, failed, 's0'),
    layers: () => layers([], counted),
    unconfirmedDependents: () => unconfirmedDependents(counted, `s${n}`),
  };
  for (const [name, run] of Object.entries(runs)) assert.ok(cost(run) <= 20 * n, `${name}: ${cost(run)} reads of ${n} edges`);
});

test('duplicate edges are harmless', () => {
  assert.equal(transitiveDependents([e('a', 'b'), e('a', 'b', 'traffic')], 'b').length, 1);
});

test('Q-39: an unconfirmed traffic edge does not forbid a manual one, a confirmed one does', () => {
  // The agent found db -> web.
  const before = [e('web', 'api'), found('db', 'web')];
  assert.equal(wouldCreateCycle(before, { from: 'api', to: 'db' }), null);
  assert.deepEqual(wouldCreateCycle([e('web', 'api'), accepted('db', 'web')], { from: 'api', to: 'db' }), ['api', 'db', 'web', 'api']);
  assert.deepEqual(wouldCreateCycle(before, { from: 'api', to: 'web' }), ['api', 'web', 'api']);
  // Asked before confirming: the edge itself is in the list and does not count yet.
  assert.deepEqual(wouldCreateCycle([...before, e('api', 'db')], { from: 'db', to: 'web' }), ['db', 'web', 'api', 'db']);
  assert.equal(findCycle([e('a', 'b'), found('b', 'a')]), null);
  assert.deepEqual(findCycle([e('a', 'b'), accepted('b', 'a')]), ['a', 'b', 'a']);
  // The same pair found by traffic and entered by hand counts, in either order.
  for (const both of [[found('b', 'a'), e('b', 'a')], [e('b', 'a'), found('b', 'a')]]) {
    assert.deepEqual(wouldCreateCycle(both, { from: 'a', to: 'b' }), ['a', 'b', 'a']);
    assert.deepEqual(rootCauses(both, new Set(['a', 'b'])).roots, ['a']);
  }
  // Cycles are forbidden: an edge of unknown origin, or a manual one without the flag, is never ignored.
  const odd = { ...found('b', 'a'), source: 'imported' as 'manual' };
  assert.deepEqual(findCycle([e('a', 'b'), odd]), ['a', 'b', 'a']);
  assert.deepEqual(findCycle([e('a', 'b'), { ...e('b', 'a'), confirmed: undefined as unknown as boolean }]), ['a', 'b', 'a']);
});

test('K2: unconfirmed edges do not count in the dependents, what hangs on them is a separate list', () => {
  // web -> api -> db by hand; the agent found report -> db and web -> cache, admin depends on report by hand.
  const edges = [e('web', 'api'), e('api', 'db'), found('report', 'db'), e('admin', 'report'), found('web', 'cache')];
  const ids = (list: readonly { id: string }[]) => list.map((d) => d.id);
  const sure = transitiveDependents(edges, 'db');
  const maybe = unconfirmedDependents(edges, 'db');
  assert.deepEqual(ids(sure), ['api', 'web']);
  assert.deepEqual(maybe.map((d) => [d.id, d.depth, d.how, d.through]), [['report', 1, 'traffic', null], ['admin', 2, 'transitive', 'report']]);
  assert.deepEqual(dependentPath([...sure, ...maybe], 'db', 'admin'), ['admin', 'report', 'db']);
  assert.deepEqual(dependentPath([...sure, ...maybe], 'db', 'web'), ['web', 'api', 'db']);
  assert.deepEqual(ids(transitiveDependents(edges, 'cache')), []);
  assert.deepEqual(ids(unconfirmedDependents(edges, 'cache')), ['web']);
  // Confirmed: it moves from one list to the other.
  const confirmed = edges.map((x) => ({ ...x, confirmed: true }));
  assert.deepEqual(ids(transitiveDependents(confirmed, 'db')), ['api', 'report', 'admin', 'web']);
  assert.deepEqual(unconfirmedDependents(confirmed, 'db'), []);
  // A shortcut that is not confirmed changes neither the depth nor the reason of what is known.
  const shortcut = [...edges, found('web', 'db')];
  assert.deepEqual(transitiveDependents(shortcut, 'db'), sure);
  assert.deepEqual(ids(unconfirmedDependents(shortcut, 'db')), ['report', 'admin']);
  // A chain that goes on by hand behind an unconfirmed edge, and through a known service.
  const behind = [e('b', 'a'), found('c', 'b'), e('d', 'c')];
  assert.deepEqual(ids(transitiveDependents(behind, 'a')), ['b']);
  assert.deepEqual(ids(unconfirmedDependents(behind, 'a')), ['c', 'd']);
  assert.deepEqual(dependentPath([...transitiveDependents(behind, 'a'), ...unconfirmedDependents(behind, 'a')], 'a', 'd'), ['d', 'c', 'b', 'a']);
  assert.deepEqual(unconfirmedDependents([found('a', 'b'), found('b', 'a')], 'a').map((d) => d.id), ['b']);
  for (const flag of [undefined, null, 1, 'true'] as unknown as boolean[]) {
    assert.deepEqual(transitiveDependents([{ ...found('b', 'a'), confirmed: flag }], 'a'), [], String(flag));
  }
});

test('K2: unconfirmed edges move no layer and form no cycle in it, their services are still placed', () => {
  const edges = [e('web', 'api'), found('api', 'db'), found('api', 'web'), found('lonely', 'other')];
  const l = layers([], edges);
  assert.deepEqual(l.layers, [['api', 'db', 'lonely', 'other'], ['web']]);
  assert.deepEqual(l.unlayered, []);
  assert.deepEqual(layers([], edges.map((x) => ({ ...x, confirmed: true }))).unlayered, ['api', 'web']);
});

test('T8: the path of a dependent has one service more than its depth, also through an unconfirmed shortcut', () => {
  // c is known at depth 2 (c -> b -> a); the shortcut c -> a is not confirmed and does not shorten the way of d.
  const edges = [e('b', 'a'), e('c', 'b'), found('c', 'a'), found('d', 'c'), e('f', 'd'), found('f', 'b')];
  const sure = transitiveDependents(edges, 'a');
  const maybe = unconfirmedDependents(edges, 'a');
  assert.deepEqual(maybe.map((d) => [d.id, d.depth, d.how, d.through]), [['f', 2, 'transitive', 'b'], ['d', 3, 'transitive', 'c']]);
  for (const list of [edges, [...edges].reverse()]) {
    const both = [...transitiveDependents(list, 'a'), ...unconfirmedDependents(list, 'a')];
    assert.equal(both.length, sure.length + maybe.length);
    for (const d of both) assert.equal(dependentPath(both, 'a', d.id)?.length, d.depth + 1, d.id);
  }
  // Back into the service itself, and a cycle of unconfirmed edges.
  const loop = [found('a', 'b'), found('b', 'a'), found('c', 'b'), found('b', 'c')];
  assert.deepEqual(unconfirmedDependents(loop, 'a').map((d) => [d.id, d.depth, d.through]), [['b', 1, null], ['c', 2, 'b']]);
  assert.deepEqual(unconfirmedDependents([], 'a'), []);
});

test('T8: by brute force on small graphs, the depth is the shortest way that uses the known part as it is known', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const pairs = ids.flatMap((x) => ids.filter((y) => y !== x).map((y) => [x, y] as const));
  // Every third assignment of {no edge, manual, found} to the 12 pairs would be 531441 graphs: a fixed step samples them.
  for (let n = 0; n < 3 ** pairs.length; n += 997) {
    let rest = n;
    const edges: DepEdge[] = [];
    for (const [x, y] of pairs) {
      if (rest % 3 === 1) edges.push(e(x, y));
      if (rest % 3 === 2) edges.push(found(x, y));
      rest = Math.floor(rest / 3);
    }
    const sure = transitiveDependents(edges, 'a');
    const maybe = unconfirmedDependents(edges, 'a');
    const depth = new Map([['a', 0], ...sure.map((d) => [d.id, d.depth] as const)]);
    const fixed = new Set(depth.keys());
    for (let round = 0; round < ids.length; round++) {
      for (const x of edges) {
        const via = depth.get(x.to);
        if (via !== undefined && !fixed.has(x.from)) depth.set(x.from, Math.min(depth.get(x.from) ?? Infinity, via + 1));
      }
    }
    assert.deepEqual(new Map([['a', 0], ...sure.map((d) => [d.id, d.depth] as const), ...maybe.map((d) => [d.id, d.depth] as const)]), depth, String(n));
    for (const d of [...sure, ...maybe]) assert.equal(dependentPath([...sure, ...maybe], 'a', d.id)?.length, d.depth + 1, String(n));
  }
});
