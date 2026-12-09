import { describe, expect, it } from 'vitest';
import { lastFailure } from './chain';
import { parseMembers, parseResultPoints, parseServiceGraph } from './contract';
import { uuid } from './fake';

const raw = (outcome: string, extra: Record<string, unknown> = {}) => ({
  time: '2026-12-03T03:00:00.000Z', env_id: uuid(900), location: 'fra', ok: outcome === 'ok', outcome, latency_ms: 12, status: 503, error: 'boom', ...extra,
});

describe('parseResultPoints', () => {
  it('reads the raw points and skips an aggregated one', () => {
    const points = parseResultPoints({ points: [raw('fail'), { time: '2026-12-03T03:00:00.000Z', total: 3, failed: 1, avg_latency_ms: 5, p95_latency_ms: 9 }, raw('no_data')] });
    expect(points.map((p) => p.outcome)).toEqual(['fail', 'no_data']);
  });
  it('a broken raw point throws instead of being skipped (it could be the newest failure)', () => {
    expect(() => parseResultPoints({ points: [raw('fail', { time: 42 })] })).toThrow();
    expect(() => parseResultPoints({ points: [raw('fail', { latency_ms: '12' })] })).toThrow();
  });
  it('the client schema is open: a time that does not parse gets through, and lastFailure never picks it', () => {
    const points = parseResultPoints({ points: [raw('fail', { time: 'yesterday' })] });
    expect(points).toHaveLength(1);
    expect(lastFailure(points)).toBeNull();
  });
  it('an answer without a points list throws', () => {
    expect(() => parseResultPoints(null)).toThrow(TypeError);
    expect(() => parseResultPoints({ points: 'x' })).toThrow(TypeError);
    expect(() => parseResultPoints([])).toThrow(TypeError);
  });
});

describe('parseServiceGraph', () => {
  const node = { id: uuid(701), name: 'gateway', type: 'http', state: 'critical' };
  it('keeps the edges; an unknown edge source counts only once confirmed', () => {
    const graph = parseServiceGraph({
      nodes: [node, { id: uuid(702), name: 'push', type: 'k8s' }],
      edges: [
        { from: uuid(702), to: uuid(701), source: 'manual', confirmed: false },
        { from: uuid(703), to: uuid(701), source: 'telepathy', confirmed: false },
      ],
    });
    expect(graph.nodes[1]?.state).toBeUndefined();
    expect(graph.edges.map((e) => e.source)).toEqual(['manual', 'traffic']);
  });
  it('a broken answer throws, never half read', () => {
    expect(() => parseServiceGraph({ nodes: [{ ...node, id: 701 }], edges: [] })).toThrow();
    expect(() => parseServiceGraph({ nodes: [node] })).toThrow();
  });
});

describe('parseMembers', () => {
  const m = { user_id: uuid(77), email: 'igor@acme.test', name: 'Игорь', role: 'engineer', env_scope: null, teams: [] };
  it('reads a list and a page-shaped answer', () => {
    expect(parseMembers([m]).map((x) => x.name)).toEqual(['Игорь']);
    expect(parseMembers({ items: [m], next_cursor: null }).map((x) => x.user_id)).toEqual([uuid(77)]);
  });
  it('a broken member throws', () => {
    expect(() => parseMembers([{ ...m, user_id: 77 }])).toThrow();
    expect(() => parseMembers({ items: 'x' })).toThrow();
  });
});
