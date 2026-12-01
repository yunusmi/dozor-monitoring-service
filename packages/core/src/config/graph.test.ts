import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dependentPath, failurePath, findCycle, layers, rootCauses, transitiveDependents, wouldCreateCycle } from './index.ts';
import type { DepEdge } from './index.ts';

const e = (from: string, to: string, source: 'manual' | 'traffic' = 'manual'): DepEdge => ({ from, to, source });
const ALL = { countTrafficEdges: true };
const MANUAL_ONLY = { countTrafficEdges: false };

// web -> api -> db, web -> cache, worker -> api (traffic)
const EDGES = [e('web', 'api'), e('api', 'db'), e('web', 'cache'), e('worker', 'api', 'traffic')];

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
  const r = rootCauses(EDGES, new Set(['web', 'api', 'db']), ALL);
  assert.deepEqual(r.roots, ['db']);
  assert.deepEqual(r.rootsOf.get('web'), ['db']);
  assert.deepEqual(r.rootsOf.get('db'), ['db']);
});

test('independent failures are separate roots; diamond lists both', () => {
  const r = rootCauses(EDGES, new Set(['web', 'db', 'cache']), ALL);
  // api is healthy, so web is explained only by cache; db is a root of its own.
  assert.deepEqual(r.roots, ['cache', 'db']);
  assert.deepEqual(r.rootsOf.get('web'), ['cache']);
  const diamond = rootCauses([e('top', 'l'), e('top', 'r'), e('l', 'x'), e('r', 'y')], new Set(['top', 'l', 'r', 'x', 'y']), ALL);
  assert.deepEqual(diamond.rootsOf.get('top'), ['x', 'y']);
  assert.deepEqual(rootCauses(EDGES, new Set(), ALL).roots, []);
});

test('I8: a failed cycle with an exit still finds the root behind it', () => {
  // a <-> b, b -> r. Whatever the order of the edges, r is the only root and both a and b lead to it.
  const edges = [e('a', 'b'), e('b', 'a'), e('b', 'r')];
  const failed = new Set(['a', 'b', 'r']);
  for (const order of [edges, [...edges].reverse(), [edges[1] as DepEdge, edges[2] as DepEdge, edges[0] as DepEdge]]) {
    const r = rootCauses(order, failed, ALL);
    assert.deepEqual(r.roots, ['r']);
    assert.deepEqual(r.rootsOf.get('a'), ['r']);
    assert.deepEqual(r.rootsOf.get('b'), ['r']);
    assert.deepEqual(failurePath(order, failed, 'a', ALL), ['a', 'b', 'r']);
  }
});

test('I8: a failed cycle without an exit is one root group', () => {
  const edges = [e('a', 'b'), e('b', 'a'), e('c', 'a')];
  const failed = new Set(['a', 'b', 'c']);
  for (const order of [edges, [...edges].reverse()]) {
    const r = rootCauses(order, failed, ALL);
    assert.deepEqual(r.roots, ['a', 'b']);
    assert.deepEqual(r.rootGroups, [['a', 'b']]);
    assert.deepEqual(r.rootsOf.get('c'), ['a', 'b']);
    assert.deepEqual(r.rootsOf.get('a'), ['a', 'b']);
    // The path ends in a root and is consistent with rootCauses.
    const path = failurePath(order, failed, 'c', ALL);
    assert.deepEqual(path, ['c', 'a']);
    assert.ok(r.roots.includes(path?.at(-1) ?? ''));
  }
  assert.deepEqual(failurePath(edges, failed, 'b', ALL), ['b']);
  assert.deepEqual(rootCauses([e('a', 'a')], new Set(['a']), ALL).roots, ['a']);
});

test('Q-39: unconfirmed traffic edges count only when asked', () => {
  const edges = [e('api', 'db', 'traffic'), e('web', 'api')];
  const failed = new Set(['web', 'api', 'db']);
  assert.deepEqual(rootCauses(edges, failed, ALL).roots, ['db']);
  const manual = rootCauses(edges, failed, MANUAL_ONLY);
  assert.deepEqual(manual.roots, ['db', 'api'].sort());
  assert.deepEqual(manual.rootsOf.get('web'), ['api']);
  assert.deepEqual(failurePath(edges, failed, 'web', MANUAL_ONLY), ['web', 'api']);
  assert.deepEqual(failurePath(edges, failed, 'web', ALL), ['web', 'api', 'db']);
});

test('failure path for K2', () => {
  const failed = new Set(['web', 'api', 'db']);
  assert.deepEqual(failurePath(EDGES, failed, 'web', ALL), ['web', 'api', 'db']);
  assert.deepEqual(failurePath(EDGES, failed, 'db', ALL), ['db']);
  assert.equal(failurePath(EDGES, failed, 'cache', ALL), null);
  assert.equal(failurePath(EDGES, failed, 'nope', ALL), null);
  // The path goes through failed services only; web is its own root when api is healthy.
  assert.deepEqual(failurePath(EDGES, new Set(['web', 'db']), 'web', ALL), ['web']);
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

test('large graphs: a 100000 chain is linear and does not overflow the stack', () => {
  const n = 100_000;
  const chain: DepEdge[] = [];
  for (let i = 0; i < n; i++) chain.push(e(`s${i}`, `s${i + 1}`));
  const started = performance.now();
  assert.equal(findCycle(chain), null);
  assert.equal(transitiveDependents(chain, `s${n}`).length, n);
  assert.equal(layers([], chain).layers.length, n + 1);
  const cyc = wouldCreateCycle(chain, { from: `s${n}`, to: 's0' });
  assert.equal(cyc?.length, n + 2);
  assert.deepEqual(findCycle([...chain, e(`s${n}`, 's0')])?.length, n + 2);
  const failed = new Set(chain.map((x) => x.from));
  assert.equal(failurePath(chain, failed, 's0', ALL)?.length, n);
  assert.deepEqual(rootCauses(chain, failed, ALL).roots, [`s${n - 1}`]);
  // A cycle of 100000 failed services condenses into one group without recursion.
  const ring = [...chain.slice(0, n - 1), e(`s${n - 1}`, 's0')];
  const ringFailed = new Set(ring.map((x) => x.from));
  assert.equal(rootCauses(ring, ringFailed, ALL).rootGroups[0]?.length, n);
  assert.ok(performance.now() - started < 10_000);
});

test('duplicate edges are harmless', () => {
  assert.equal(transitiveDependents([e('a', 'b'), e('a', 'b', 'traffic')], 'b').length, 1);
});
