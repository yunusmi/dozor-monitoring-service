import { describe, expect, it } from 'vitest';
import { buildChain, groupedServiceIds, lastFailure, MAX_GROUPED, stateTone, type Chain } from './chain';
import type { IncidentEventRecord, ResultPoint, ServiceGraphData } from './contract';
import { SERVICE, sampleGraph, uuid } from './fake';

const T = Date.parse('2026-12-03T03:15:00.000Z');
let seq = 0;
const ev = (type: string, data: IncidentEventRecord['data']): IncidentEventRecord => ({ id: uuid(5000 + seq++), at: new Date(T).toISOString(), type, actor_id: null, data });
const grouped = (serviceId: string): IncidentEventRecord => ev('grouped', { checkId: uuid(800), serviceId });

/** Ids with letters, lower case: only these can tell a case-sensitive comparison from a lower-cased one. */
const HEX = { root: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', mid: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', leaf: 'cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa' } as const;

/** The chain as ids, farthest first, the root last. */
const ids = (chain: Chain): string[][] => chain.levels.map((level) => level.map((n) => n.id));

describe('groupedServiceIds', () => {
  it('keeps the order of the events, drops repeats, the root and other event types', () => {
    const events = [
      ev('opened', { serviceId: SERVICE.auth }),
      grouped(SERVICE.push),
      grouped(SERVICE.web),
      grouped(SERVICE.push),
      grouped(SERVICE.gateway),
      ev('note', { serviceId: SERVICE.db }),
    ];
    expect(groupedServiceIds(events, SERVICE.gateway)).toEqual([SERVICE.push, SERVICE.web]);
  });
  it('reads snake_case too and compares ids lower-cased', () => {
    const hex = `${SERVICE.push.slice(0, 24)}ABCDEF000000`;
    const events = [ev('grouped', { service_id: SERVICE.web }), ev('grouped', { serviceId: hex }), ev('grouped', { serviceId: hex.toLowerCase() })];
    expect(groupedServiceIds(events, SERVICE.gateway.toUpperCase())).toEqual([SERVICE.web, hex.toLowerCase()]);
    // the root in another case is still the root (ids with letters: the sample uuid() has digits only, where case changes nothing)
    expect(groupedServiceIds([grouped(HEX.root.toUpperCase()), grouped(HEX.leaf)], HEX.root)).toEqual([HEX.leaf]);
    expect(groupedServiceIds([grouped(HEX.root), grouped(HEX.leaf.toUpperCase())], HEX.root.toUpperCase())).toEqual([HEX.leaf]);
  });
  it('skips data that is not an id: missing, a name, a number, blank, a list', () => {
    const events = [ev('grouped', {}), ev('grouped', { serviceId: 'gateway' }), ev('grouped', { serviceId: 42 }), ev('grouped', { serviceId: '  ' }), ev('grouped', { serviceId: [SERVICE.push] })];
    expect(groupedServiceIds(events, SERVICE.gateway)).toEqual([]);
  });
});

describe('buildChain', () => {
  it('draws the levels from the farthest dependent to the root, marked as the root cause', () => {
    const chain = buildChain(SERVICE.gateway, sampleGraph(), [SERVICE.push, SERVICE.web]);
    expect(ids(chain)).toEqual([[SERVICE.web], [SERVICE.push], [SERVICE.gateway]]);
    expect(chain.levels.map((l) => l.map((n) => n.depth))).toEqual([[2], [1], [0]]);
    expect(chain.levels[0]?.[0]?.node?.name).toBe('checkout-web');
    expect(chain.apart).toEqual([]);
    expect(chain.hidden).toBe(0);
    expect(chain.rootCause).toBe(true);
  });
  it('draws a service on the way that was not grouped itself, so no arrow skips a step', () => {
    expect(ids(buildChain(SERVICE.gateway, sampleGraph(), [SERVICE.web]))).toEqual([[SERVICE.web], [SERVICE.push], [SERVICE.gateway]]);
  });
  it('without grouped services the root is alone and NOT called the root cause', () => {
    const chain = buildChain(SERVICE.gateway, sampleGraph(), []);
    expect(ids(chain)).toEqual([[SERVICE.gateway]]);
    expect(chain.rootCause).toBe(false);
  });
  it('a grouped service with no counting path to the root is listed apart: a dependency of the root, a deleted service', () => {
    const gone = uuid(7999);
    const chain = buildChain(SERVICE.gateway, sampleGraph(), [SERVICE.db, gone, SERVICE.push]);
    expect(ids(chain)).toEqual([[SERVICE.push], [SERVICE.gateway]]);
    expect(chain.apart.map((n) => n.id)).toEqual([gone, SERVICE.db]);
    expect(chain.apart[0]?.node).toBeNull();
    expect(chain.rootCause).toBe(true);
  });
  it('ignores an unconfirmed traffic edge (Q-39) and uses it once confirmed', () => {
    const graph = sampleGraph();
    const unconfirmed = buildChain(SERVICE.gateway, graph, [SERVICE.mailer]);
    expect(ids(unconfirmed)).toEqual([[SERVICE.gateway]]);
    expect(unconfirmed.apart.map((n) => n.id)).toEqual([SERVICE.mailer]);
    const confirmed: ServiceGraphData = { ...graph, edges: graph.edges.map((e) => (e.from === SERVICE.mailer ? { ...e, confirmed: true } : e)) };
    const chain = buildChain(SERVICE.gateway, confirmed, [SERVICE.mailer]);
    expect(ids(chain)).toEqual([[SERVICE.mailer], [SERVICE.gateway]]);
    expect(chain.apart).toEqual([]);
  });
  it('sorts a level by name, then by id', () => {
    const a = uuid(7101);
    const b = uuid(7102);
    const c = uuid(7103);
    const graph: ServiceGraphData = {
      nodes: [{ id: SERVICE.gateway, name: 'gateway', type: 'http', state: 'critical' }, { id: a, name: 'zeta', type: 'http', state: 'ok' }, { id: b, name: 'alpha', type: 'http', state: 'ok' }, { id: c, name: 'alpha', type: 'http', state: 'ok' }],
      edges: [a, b, c].map((id) => ({ from: id, to: SERVICE.gateway, source: 'manual' as const, confirmed: true })),
    };
    expect(ids(buildChain(SERVICE.gateway, graph, [a, c, b]))).toEqual([[b, c, a], [SERVICE.gateway]]);
  });
  it(`draws at most ${String(MAX_GROUPED)} grouped services and counts the rest`, () => {
    const many = Array.from({ length: MAX_GROUPED + 5 }, (_, i) => uuid(7200 + i));
    const graph: ServiceGraphData = {
      nodes: [{ id: SERVICE.gateway, name: 'gateway', type: 'http', state: 'critical' }, ...many.map((id, i) => ({ id, name: `svc-${String(i).padStart(2, '0')}`, type: 'http', state: 'warning' }))],
      edges: many.map((id) => ({ from: id, to: SERVICE.gateway, source: 'manual' as const, confirmed: true })),
    };
    const chain = buildChain(SERVICE.gateway, graph, many);
    expect(chain.levels[0]).toHaveLength(MAX_GROUPED);
    expect(chain.levels[0]?.map((n) => n.id)).toEqual(many.slice(0, MAX_GROUPED));
    expect(chain.hidden).toBe(5);
    // exactly at the limit: nothing hidden
    const exact = buildChain(SERVICE.gateway, graph, many.slice(0, MAX_GROUPED));
    expect(exact.levels[0]).toHaveLength(MAX_GROUPED);
    expect(exact.hidden).toBe(0);
    // one over: one hidden
    expect(buildChain(SERVICE.gateway, graph, many.slice(0, MAX_GROUPED + 1)).hidden).toBe(1);
  });
  it('compares ids of the incident, the events and the graph lower-cased; repeats and the root among the grouped count once', () => {
    const up = (id: string): string => id.toUpperCase();
    // the graph in upper case (one edge mixed), the incident in upper case, the grouped ids mixed
    const graph: ServiceGraphData = {
      nodes: [
        { id: up(HEX.root), name: 'gateway', type: 'http', state: 'critical' },
        { id: up(HEX.mid), name: 'push-worker', type: 'k8s', state: 'critical' },
        { id: up(HEX.leaf), name: 'checkout-web', type: 'http', state: 'warning' },
      ],
      edges: [
        { from: up(HEX.leaf), to: HEX.mid, source: 'manual', confirmed: true },
        { from: up(HEX.mid), to: up(HEX.root), source: 'manual', confirmed: true },
      ],
    };
    const chain = buildChain(up(HEX.root), graph, [up(HEX.leaf), HEX.leaf, HEX.root]);
    expect(ids(chain)).toEqual([[HEX.leaf], [HEX.mid], [HEX.root]]);
    expect(chain.levels.map((l) => l[0]?.node?.name)).toEqual(['checkout-web', 'push-worker', 'gateway']);
    expect(chain.apart).toEqual([]);
    expect(chain.hidden).toBe(0);
  });
  it('a root the graph does not hold is drawn with no node', () => {
    const root = uuid(7998);
    const chain = buildChain(root, sampleGraph(), []);
    expect(chain.levels).toEqual([[{ id: root, node: null, depth: 0 }]]);
  });
  it('survives a cycle in the graph', () => {
    const graph: ServiceGraphData = {
      nodes: sampleGraph().nodes,
      edges: [
        { from: SERVICE.push, to: SERVICE.gateway, source: 'manual', confirmed: true },
        { from: SERVICE.gateway, to: SERVICE.push, source: 'manual', confirmed: true },
      ],
    };
    expect(ids(buildChain(SERVICE.gateway, graph, [SERVICE.push]))).toEqual([[SERVICE.push], [SERVICE.gateway]]);
  });
});

describe('stateTone', () => {
  it('accents only a failure; healthy, no data, maintenance and unknown are quiet', () => {
    expect(stateTone('critical')).toBe('problem');
    expect(stateTone('warning')).toBe('problem');
    for (const s of ['ok', 'no_data', 'maintenance', 'whatever', undefined]) expect(stateTone(s)).toBe('quiet');
  });
});

describe('lastFailure', () => {
  const at = (msAgo: number): string => new Date(T - msAgo).toISOString();
  const point = (time: string, outcome: 'ok' | 'fail' | 'no_data', error: string | null = null): ResultPoint =>
    ({ time, env_id: uuid(900), location: 'fra', ok: outcome === 'ok', outcome, status: outcome === 'fail' ? 503 : 200, latency_ms: 10, error });

  it('takes the newest failure even when the points come out of order', () => {
    const points = [point(at(50_000), 'fail', 'old'), point(at(10_000), 'ok'), point(at(20_000), 'fail', 'new'), point(at(30_000), 'fail', 'middle')];
    expect(lastFailure(points)?.error).toBe('new');
    expect(lastFailure([...points].reverse())?.error).toBe('new');
  });
  it('no_data is not a failure, an ok is not either', () => {
    expect(lastFailure([point(at(1000), 'no_data', 'agent offline'), point(at(2000), 'ok')])).toBeNull();
    expect(lastFailure([point(at(1000), 'no_data', 'agent offline'), point(at(5000), 'fail', 'real')])?.error).toBe('real');
  });
  it('a failure with a time that does not parse is never "the last"', () => {
    const points = [point('not a time', 'fail', 'broken'), point('', 'fail', 'empty'), point(at(40_000), 'fail', 'valid')];
    expect(lastFailure(points)?.error).toBe('valid');
    expect(lastFailure([point('NaN', 'fail', 'broken')])).toBeNull();
  });
  it('nothing: null', () => {
    expect(lastFailure([])).toBeNull();
  });
  it('the same time: the first in the list stays', () => {
    expect(lastFailure([point(at(1000), 'fail', 'a'), point(at(1000), 'fail', 'b')])?.error).toBe('a');
  });
});
