import type { DepEdge } from '@dozor/core/config';
import { describe, expect, it } from 'vitest';
import { graphLinks } from './dependents.ts';

const link = (from: string, to: string): DepEdge => ({ from, to, source: 'manual', confirmed: true });
const company = [link('a', 'b'), link('c', 'a'), link('a', 'x'), link('y', 'b'), link('x', 'y')];
const nodes = new Set(['a', 'b']);
const scope = new Set(['a', 'b', 'c']);

describe('dependency visibility, T-470', () => {
  it('only exposes the visible endpoint of each crossing, not unrelated links or services filtered out by env', () => {
    expect(graphLinks(company, nodes, scope, 5)).toEqual({
      edges: [link('a', 'b')],
      hidden_edges: [
        { service_id: 'a', hidden_from: false, source: 'manual', confirmed: true },
        { service_id: 'b', hidden_from: true, source: 'manual', confirmed: true },
      ],
    });
  });
  it('keeps the previous shape for full members and prioritises visible edges within the cap', () => {
    expect(graphLinks(company, nodes, null, 5)).toEqual({ edges: [link('a', 'b')] });
    expect(graphLinks(company, nodes, scope, 1)).toEqual({ edges: [link('a', 'b')] });
    expect(graphLinks(company, nodes, scope, 2).hidden_edges).toHaveLength(1);
    expect(graphLinks(company, new Set(), scope, 5)).toEqual({ edges: [] });
  });
});
