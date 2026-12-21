import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findDeployLink, INTERIM_DEPLOY_LINK_WINDOW_MS, meanMs, timeToAck, timeToResolve } from './metrics.ts';
import { DAY_MS, MINUTE_MS } from './types.ts';

test('MTTA and MTTR', () => {
  assert.equal(timeToAck({ startedAt: 100, ackedAt: 400 }), 300);
  assert.equal(timeToAck({ startedAt: 100, ackedAt: null }), null);
  assert.equal(timeToResolve({ startedAt: 100, resolvedAt: 1100 }), 1000);
  assert.equal(timeToResolve({ startedAt: 100, resolvedAt: null }), null);
  assert.equal(meanMs([100, null, 300]), 200);
  assert.equal(meanMs([null]), null);
  assert.equal(meanMs([]), null);
});

test('durations are never negative and a broken number is no duration', () => {
  assert.equal(timeToAck({ startedAt: 100, ackedAt: 40 }), 0);
  assert.equal(timeToResolve({ startedAt: 100, resolvedAt: 40 }), 0);
  const none: unknown = undefined;
  for (const bad of [NaN, Infinity, none as number]) {
    assert.equal(timeToAck({ startedAt: 100, ackedAt: bad }), null);
    assert.equal(timeToAck({ startedAt: bad, ackedAt: 100 }), null);
    assert.equal(timeToResolve({ startedAt: 100, resolvedAt: bad }), null);
    assert.equal(meanMs([100, bad, 300]), 200);
  }
});

test('deploy link: a deploy with a broken time is ignored, a broken start is a typed result', () => {
  assert.deepEqual(link([deploy('a', NaN)], 30 * MINUTE_MS), { status: 'none' });
  const bad = { incident: { envId: 'prod', startedAt: NaN }, relatedServiceIds: new Set(['svc-1']), deploys: [], windowMs: 1 };
  assert.deepEqual(findDeployLink(bad), { status: 'invalid_params' });
});

const S = 10 * DAY_MS;
const deploy = (id: string, at: number, over: Partial<{ envId: string; serviceId: string }> = {}) => ({
  id,
  envId: 'prod',
  serviceId: 'svc-1',
  version: `v-${id}`,
  at,
  ...over,
});
const link = (deploys: ReturnType<typeof deploy>[], windowMs: number) =>
  findDeployLink({ incident: { envId: 'prod', startedAt: S }, relatedServiceIds: new Set(['svc-1']), deploys, windowMs });

test('deploy link: the whole link, with the note event', () => {
  assert.deepEqual(link([deploy('a', S - 20 * MINUTE_MS)], 30 * MINUTE_MS), {
    status: 'linked',
    link: {
      deployId: 'a',
      version: 'v-a',
      minutesBefore: 20,
      event: { type: 'note', at: S, actorId: null, data: { kind: 'possible_deploy', deployId: 'a', version: 'v-a' } },
    },
  });
});

test('deploy link: the latest wins, whatever the input order, ties by plain id order', () => {
  const old = deploy('a', S - 25 * MINUTE_MS);
  const recent = deploy('b', S - 5 * MINUTE_MS);
  for (const list of [
    [old, recent],
    [recent, old],
  ]) {
    const r = link(list, 30 * MINUTE_MS);
    assert.equal(r.status === 'linked' && r.link.deployId, 'b');
  }
  const t1 = deploy('a', S - MINUTE_MS);
  const t2 = deploy('Z', S - MINUTE_MS);
  const t3 = deploy('b', S - MINUTE_MS);
  const r = link([t1, t3, t2], 30 * MINUTE_MS);
  assert.equal(r.status === 'linked' && r.link.deployId, 'b');
});

test('deploy link: the window boundary is inclusive and is a parameter (Q-23)', () => {
  assert.equal(link([deploy('a', S - 30 * MINUTE_MS)], 30 * MINUTE_MS).status, 'linked');
  assert.deepEqual(link([deploy('a', S - 30 * MINUTE_MS - 1)], 30 * MINUTE_MS), { status: 'none' });
  assert.equal(link([deploy('a', S - 90 * MINUTE_MS)], 120 * MINUTE_MS).status, 'linked');
  assert.deepEqual(link([deploy('a', S - 90 * MINUTE_MS)], 30 * MINUTE_MS), { status: 'none' });
});

test('deploy link: not after the start, not another environment or an unrelated service', () => {
  assert.deepEqual(link([deploy('a', S + 1)], 30 * MINUTE_MS), { status: 'none' });
  assert.equal(link([deploy('a', S)], 30 * MINUTE_MS).status, 'linked');
  assert.deepEqual(link([deploy('a', S - 1, { envId: 'stage' })], 30 * MINUTE_MS), { status: 'none' });
  assert.deepEqual(link([deploy('a', S - 1, { serviceId: 'svc-9' })], 30 * MINUTE_MS), { status: 'none' });
});

test('deploy link: the interim window is the 30 minutes of BUSINESS_LOGIC 10, inclusive at exactly 30 min', () => {
  assert.equal(INTERIM_DEPLOY_LINK_WINDOW_MS, 30 * MINUTE_MS);
  assert.equal(link([deploy('a', S - INTERIM_DEPLOY_LINK_WINDOW_MS)], INTERIM_DEPLOY_LINK_WINDOW_MS).status, 'linked');
  assert.deepEqual(link([deploy('a', S - INTERIM_DEPLOY_LINK_WINDOW_MS - 1)], INTERIM_DEPLOY_LINK_WINDOW_MS), { status: 'none' });
});

test('deploy link: invalid window fails closed with a typed result', () => {
  for (const w of [0, -1, NaN, undefined as unknown as number]) {
    assert.deepEqual(link([deploy('a', S - 1)], w), { status: 'invalid_params' });
  }
});

test('deploy link: an older deploy never wins by its id', () => {
  const r = link([deploy('a', S - MINUTE_MS), deploy('z', S - 2 * MINUTE_MS)], 30 * MINUTE_MS);
  assert.equal(r.status === 'linked' && r.link.deployId, 'a');
  assert.deepEqual([MINUTE_MS, DAY_MS], [60_000, 86_400_000]);
});
