import { describe, expect, it } from 'vitest';
import type { Pod } from './objects.ts';
import { MAX_CONTAINERS, WINDOW_MS, readState, trackRestarts } from './restarts.ts';
import type { K8sState, Range } from './restarts.ts';

const T0 = 1_000_000_000;
const MIN = 60_000;
const OLD = 24 * 60 * MIN;

interface Options {
  readonly createdMs?: number | null;
  readonly runningSinceMs?: number | null;
  readonly uid?: string;
}
const pod = (restarts: readonly number[], o: Options = {}): Pod => ({
  uid: o.uid ?? 'p',
  name: 'p',
  phase: 'Running',
  ready: true,
  terminating: false,
  createdMs: o.createdMs === undefined ? T0 - OLD : o.createdMs,
  containers: restarts.map((n, i) => ({ name: `c${i}`, restarts: n, crashLoop: false, oomKilled: false, runningSinceMs: o.runningSinceMs ?? null })),
});

/** Runs at the given minutes; the last range is the result. */
function observe(runs: readonly (readonly [minute: number, pod: Pod])[], serverNow: boolean = true): Range | undefined {
  let state: K8sState | null = null;
  let last: Range | undefined;
  for (const [minute, p] of runs) {
    const now = T0 + minute * MIN;
    const result = trackRestarts(readState(JSON.parse(JSON.stringify(state)), 's', now), [p], 's', now, serverNow ? now : null);
    state = result.state;
    last = result.pods.get('p');
  }
  return last;
}

describe('the first run', () => {
  it('an old pod: anything up to its counter is possible', () => expect(observe([[0, pod([7])]])).toEqual({ lower: 0, upper: 7 }));
  it('an old pod that never restarted: nothing is possible', () => expect(observe([[0, pod([0])]])).toEqual({ lower: 0, upper: 0 }));
  it('a container that runs longer than the window did not restart in it', () => {
    expect(observe([[0, pod([7], { runningSinceMs: T0 - WINDOW_MS - MIN - 1 })]])).toEqual({ lower: 0, upper: 0 });
    expect(observe([[0, pod([7], { runningSinceMs: T0 - WINDOW_MS - MIN })]])).toEqual({ lower: 0, upper: 7 });
  });
  it('a pod created inside the window: exactly its counter', () => {
    expect(observe([[0, pod([4, 1], { createdMs: T0 - WINDOW_MS + 1 })]])).toEqual({ lower: 5, upper: 5 });
    expect(observe([[0, pod([4], { createdMs: T0 - WINDOW_MS })]])).toEqual({ lower: 0, upper: 4 });
  });
  it('a creation time in the future or an unknown one says nothing', () => {
    expect(observe([[0, pod([4], { createdMs: T0 + 1 })]])).toEqual({ lower: 0, upper: 4 });
    expect(observe([[0, pod([4], { createdMs: null })]])).toEqual({ lower: 0, upper: 4 });
  });
  it('without the time of the server its timestamps are not used', () => {
    expect(observe([[0, pod([4], { createdMs: T0 - MIN, runningSinceMs: T0 - OLD })]], false)).toEqual({ lower: 0, upper: 4 });
  });
});

describe('between runs', () => {
  it('counts the difference, for all containers of the pod', () => {
    expect(observe([[0, pod([5, 1])], [1, pod([7, 2])]])).toEqual({ lower: 3, upper: 9 });
  });
  it('is exact after the whole window was observed', () => {
    const runs = Array.from({ length: 11 }, (_v, i) => [i, pod([5 + (i >= 5 ? 2 : 0)])] as const);
    expect(observe(runs)).toEqual({ lower: 2, upper: 2 });
  });
  it('an old restart leaves the window: certain until its earliest, possible until its latest moment', () => {
    const runs = (last: number) => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].filter((m) => m <= last).map((m) => [m, pod([m >= 2 ? 3 : 0])] as const);
    expect(observe(runs(11))).toEqual({ lower: 3, upper: 3 });
    expect(observe(runs(12))).toEqual({ lower: 0, upper: 0 });
    // The restarts happened between minute 0 and minute 2; at minute 11 they may be older than the window.
    expect(observe([[0, pod([0])], [2, pod([3])], [5, pod([3])], [11, pod([3])]])).toEqual({ lower: 0, upper: 3 });
    expect(observe([[0, pod([0])], [2, pod([3])], [5, pod([3])], [12, pod([3])]])).toEqual({ lower: 0, upper: 0 });
  });
  it('a counter that went back has started from zero', () => expect(observe([[0, pod([9])], [1, pod([2])]])).toEqual({ lower: 2, upper: 2 }));
  it('a gap of exactly the window is used, a longer one is not', () => {
    expect(observe([[0, pod([5])], [10, pod([8])]])).toEqual({ lower: 3, upper: 3 });
    expect(observe([[0, pod([5])], [10.001, pod([8])]])).toEqual({ lower: 0, upper: 8 });
  });
  it('a new pod of the same name is another pod', () => {
    const first = trackRestarts(null, [pod([5])], 's', T0, T0);
    const second = trackRestarts(first.state, [pod([1], { uid: 'q' })], 's', T0 + MIN, T0 + MIN);
    expect(second.pods.get('q')).toEqual({ lower: 0, upper: 1 });
    expect(second.state.containers).toHaveLength(1);
    expect(second.state.containers[0]?.id).not.toBe(first.state.containers[0]?.id);
  });
  it('a pod without statuses is not known', () => {
    expect(trackRestarts(null, [{ ...pod([]), containers: null }], 's', T0, T0).pods.size).toBe(0);
    expect(trackRestarts(null, [pod([])], 's', T0, T0).pods.get('p')).toEqual({ lower: 0, upper: 0 });
  });
  it('the state stays bounded when a container restarts all the time', () => {
    let state: K8sState | null = null;
    for (let i = 0; i < 400; i += 1) state = trackRestarts(state, [pod([i])], 's', T0 + i * 1000, T0).state;
    const [tracked] = state?.containers ?? [];
    expect(tracked?.events.length).toBe(64);
    // The merged records cover all restarts, from the first run on, and none of them much more than its share.
    expect(tracked?.events.map((e) => e[0])).toEqual([T0, ...(tracked?.events.slice(0, -1) ?? []).map((e) => e[1])]);
    expect(Math.max(...(tracked?.events ?? []).map((e) => e[1] - e[0]))).toBeLessThanOrEqual(8000);
    // Merging loses the moments, not the restarts.
    expect(tracked?.events.reduce((sum, e) => sum + e[2], 0)).toBe(399);
    expect(readState(state, 's', T0 + 1e9)).not.toBeNull();
  });
  /** `restarting` of `total` containers restart once in every run, one container in each pod. */
  const cluster = (total: number, restarting: number, runs: number, stepMs: number): { last: Range; records: number } => {
    let state: K8sState | null = null;
    let last: Range = { lower: 0, upper: 0 };
    for (let i = 0; i < runs; i += 1) {
      const pods = Array.from({ length: total }, (_v, k) => pod([k < restarting ? i : 0], { uid: `pod-${k}` }));
      const now = T0 + i * stepMs;
      const result = trackRestarts(readState(state, 's', now), pods, 's', now, null);
      state = result.state;
      last = result.pods.get('pod-0') ?? last;
    }
    return { last, records: state?.containers.reduce((sum, c) => sum + c.events.length, 0) ?? 0 };
  };
  it.each([100, 2000, 3000, 4000, MAX_CONTAINERS])('one container that restarts every minute is seen exactly among %i', (total) => {
    const { last } = cluster(total, 1, 15, MIN);
    expect(last).toEqual({ lower: 10, upper: 10 });
  });
  it('more than all records are needed: every container keeps the same share, and enough to see four restarts in the window', () => {
    const { last, records } = cluster(3000, 3000, 25, MIN);
    expect(records).toBeLessThanOrEqual(10_000);
    expect(last.lower).toBeGreaterThan(3);
    // The old records leave the window.
    expect(last.upper).toBeLessThanOrEqual(16);
  });
  it('what is merged are the two neighbours that span the shortest time, the older ones of several', () => {
    const merged = (times: readonly number[]): readonly (readonly number[])[] => {
      const state = times.reduce<K8sState | null>((before, time, i) => trackRestarts(before, [pod([i])], 's', T0 + time, null).state, null);
      return (state?.containers[0]?.events ?? []).filter((e) => e[2] > 1).map((e) => [e[0] - T0, e[1] - T0, e[2]]);
    };
    const even = Array.from({ length: 66 }, (_v, i) => i * 1000);
    expect(merged(even)).toEqual([[0, 2000, 2]]);
    expect(merged([...even.slice(0, 64), 63_010, 63_020])).toEqual([[63_000, 63_020, 2]]);
  });
  it('exactly all records are kept, one more is merged', () => {
    // 156 containers with 64 records are 9984, 157 are 10,048.
    expect(cluster(156, 156, 66, 1000).records).toBe(9984);
    expect(cluster(157, 157, 66, 1000).records).toBe(157 * 63);
  });
  it('the state of the largest cluster that restarts all the time is below 1 MB, and no restart is lost', () => {
    let state: K8sState | null = null;
    const base = 1_700_000_000_000;
    for (let run = 0; run < 20; run += 1) {
      const pods = Array.from({ length: MAX_CONTAINERS / 100 }, (_v, i) => pod(Array.from({ length: 100 }, () => 1_000_000 + run), { uid: `pod-${i}` }));
      const result = trackRestarts(readState(state, 's', base + run * 30_000), pods, 's', base + run * 30_000, null);
      state = result.state;
      // 19 restarts of each of 100 containers: the records are merged, the sum stays.
      if (run === 19) expect(result.pods.get('pod-0')).toMatchObject({ lower: 1900 });
    }
    expect(state?.containers).toHaveLength(MAX_CONTAINERS);
    expect(JSON.stringify(state).length).toBeLessThan(1_000_000);
    expect(readState(JSON.parse(JSON.stringify(state)), 's', base + 1e9)).toEqual(state);
  });
});

describe('a state of the caller', () => {
  const state = trackRestarts(trackRestarts(null, [pod([1])], 's', T0, T0).state, [pod([3])], 's', T0 + MIN, T0).state;
  const now = T0 + 2 * MIN;
  const [container] = state.containers;
  it('survives JSON', () => expect(readState(JSON.parse(JSON.stringify(state)), 's', now)).toEqual(state));
  it('of another scope, of the same moment or from the future is not used', () => {
    expect(readState(state, 'other', now)).toBeNull();
    expect(readState(state, 's', T0 + MIN)).toBeNull();
    expect(readState(state, 's', T0)).toBeNull();
  });
  const broken: readonly unknown[] = [
    null, 1, 'x', [], {}, { ...state, version: 2 }, { ...state, at_ms: NaN }, { ...state, at_ms: -1 }, { ...state, containers: null },
    { ...state, containers: [null] }, { ...state, containers: [{ ...container, count: -1 }] }, { ...state, containers: [{ ...container, count: 1.5 }] },
    { ...state, containers: [{ ...container, since_ms: -8e15 }] }, { ...state, containers: [{ ...container, since_ms: T0 + MIN + 1 }] },
    { ...state, containers: [{ ...container, id: 1 }] }, { ...state, containers: [{ ...container, id: '123' }] }, { ...state, containers: [{ ...container, id: 'x'.repeat(23) }] }, { ...state, containers: [{ ...container, events: {} }] },
    { ...state, containers: [{ ...container, events: [[1, 2]] }] }, { ...state, containers: [{ ...container, events: [[2, 1, 1]] }] },
    { ...state, containers: [{ ...container, events: [[1, now, 1]] }] }, { ...state, containers: [{ ...container, events: [[1, 2, -1]] }] },
    { ...state, containers: [{ ...container, events: Array.from({ length: 65 }, () => [1, 2, 1]) }] },
    { ...state, containers: Array.from({ length: MAX_CONTAINERS + 1 }, () => container) },
  ];
  it.each(broken.map((v, i) => [i, v] as const))('broken %i is refused', (_i, value) => expect(readState(value, 's', now)).toBeNull());
});
