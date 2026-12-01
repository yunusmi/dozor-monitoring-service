import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failurePath, findCycle, layers, rootCauses, transitiveDependents, wouldCreateCycle } from './index.ts';
import type { DepEdge } from './index.ts';

const e = (from: string, to: string, source: 'manual' | 'traffic' = 'manual'): DepEdge => ({ from, to, source });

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

test('transitive dependents with how', () => {
  const r = transitiveDependents(EDGES, 'db');
  assert.deepEqual(r.map((d) => [d.id, d.depth, d.how, d.through]), [
    ['api', 1, 'manual', null],
    ['web', 2, 'transitive', 'api'],
    ['worker', 2, 'transitive', 'api'],
  ]);
  assert.deepEqual(r.find((d) => d.id === 'web')?.path, ['web', 'api', 'db']);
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
  assert.deepEqual(r.unattributed, []);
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

test('a failed cycle has no root and is reported', () => {
  const r = rootCauses([e('a', 'b'), e('b', 'a'), e('c', 'a')], new Set(['a', 'b', 'c']));
  assert.deepEqual(r.roots, []);
  assert.deepEqual(r.unattributed, ['a', 'b', 'c']);
});

test('failure path for K2', () => {
  const failed = new Set(['web', 'api', 'db']);
  assert.deepEqual(failurePath(EDGES, failed, 'web'), ['web', 'api', 'db']);
  assert.deepEqual(failurePath(EDGES, failed, 'db'), ['db']);
  assert.equal(failurePath(EDGES, failed, 'cache'), null);
  assert.equal(failurePath(EDGES, failed, 'nope'), null);
  // The path goes through failed services only.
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

test('large graphs: a 100000 chain does not overflow the stack', () => {
  const n = 100_000;
  const chain: DepEdge[] = [];
  for (let i = 0; i < n; i++) chain.push(e(`s${i}`, `s${i + 1}`));
  assert.equal(findCycle(chain), null);
  // Each dependent carries its own path, so this one is quadratic by design: check a shorter chain.
  assert.equal(transitiveDependents(chain.slice(-2000), `s${n}`).length, 2000);
  assert.equal(layers([], chain).layers.length, n + 1);
  const cyc = wouldCreateCycle(chain, { from: `s${n}`, to: 's0' });
  assert.equal(cyc?.length, n + 2);
  assert.deepEqual(findCycle([...chain, e(`s${n}`, 's0')])?.length, n + 2);
  const failed = new Set(chain.map((x) => x.from));
  assert.equal(failurePath(chain, failed, 's0')?.length, n);
  assert.deepEqual(rootCauses(chain, failed).roots, [`s${n - 1}`]);
});

test('duplicate edges are harmless', () => {
  assert.equal(transitiveDependents([e('a', 'b'), e('a', 'b', 'traffic')], 'b').length, 1);
});
