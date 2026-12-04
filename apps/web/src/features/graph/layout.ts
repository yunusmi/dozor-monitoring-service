import { layers, type DepEdge } from '@dozor/core/config';

// A simple layered layout of the dependency graph with plain numbers (the SVG is drawn from them; no library).
// Rows: services nothing depends on at the top, what they depend on below (the mockup K2 reads top-down: web -> gateway -> ... -> postgresql).
// A service in or above a cycle has no layer (core `layers`): those go to a row of their own at the very top, so they are still drawn.
// Inside a row the order is by name, then a few sweeps put a service near the middle of its neighbours to shorten the lines.

export const NODE_W = 168;
export const NODE_H = 36;
export const GAP_X = 24;
export const GAP_Y = 72;
export const PAD = 24;
/** The drawing is bounded: a larger graph gets the list only (its table is complete). */
export const MAX_DRAWN_NODES = 150;
export const MAX_DRAWN_ROW = 24;

export interface LayoutNode {
  readonly id: string;
  readonly name: string;
}
export interface Placed {
  readonly id: string;
  readonly row: number;
  readonly col: number;
  /** Centre of the box. */
  readonly x: number;
  readonly y: number;
}
export interface Layout {
  readonly placed: ReadonlyMap<string, Placed>;
  /** Ids of every row, top to bottom, left to right: the keyboard moves along it. */
  readonly rows: readonly (readonly string[])[];
  readonly width: number;
  readonly height: number;
  /** Services in a cycle (no layer): drawn in the top row. */
  readonly cyclic: readonly string[];
  /** false: too big to draw (see MAX_DRAWN_NODES and MAX_DRAWN_ROW). */
  readonly drawable: boolean;
}

const byName = (names: ReadonlyMap<string, string>) => (a: string, b: string): number => {
  const x = names.get(a) ?? a;
  const y = names.get(b) ?? b;
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

export function layoutGraph(nodes: readonly LayoutNode[], edges: readonly DepEdge[]): Layout {
  // too many to draw: no work is done for a picture that will not be shown
  if (nodes.length > MAX_DRAWN_NODES) return { placed: new Map(), rows: [], width: 0, height: 0, cyclic: [], drawable: false };
  const names = new Map(nodes.map((n) => [n.id, n.name] as const));
  // an edge to a service that is not in the list (another environment) is not drawn
  const known = edges.filter((e) => names.has(e.from) && names.has(e.to));
  const { layers: tiers, unlayered } = layers(nodes.map((n) => n.id), known);
  const sort = byName(names);
  // bottom tier is layer 0 (no dependencies); the top row is the highest layer
  const rows: string[][] = [...tiers].reverse().map((r) => [...r].sort(sort));
  if (unlayered.length > 0) rows.unshift([...unlayered].sort(sort));

  // neighbours over every drawn edge, whatever its source
  const near = new Map<string, string[]>();
  const link = (a: string, b: string): void => {
    const list = near.get(a);
    if (list === undefined) near.set(a, [b]);
    else list.push(b);
  };
  for (const e of known) {
    link(e.from, e.to);
    link(e.to, e.from);
  }
  const index = new Map<string, number>();
  const reindex = (): void => { for (const r of rows) r.forEach((id, i) => index.set(id, i)); };
  reindex();
  const rowIndex = new Map<string, number>();
  rows.forEach((r, ri) => r.forEach((id) => rowIndex.set(id, ri)));
  const sweep = (ri: number, against: number): void => {
    const row = rows[ri];
    if (row === undefined) return;
    const key = (id: string): number => {
      const ns = (near.get(id) ?? []).filter((n) => rowIndex.get(n) === against);
      return ns.length === 0 ? (index.get(id) ?? 0) : ns.reduce((sum, n) => sum + (index.get(n) ?? 0), 0) / ns.length;
    };
    row.sort((a, b) => key(a) - key(b) || sort(a, b));
    reindex();
  };
  for (let pass = 0; pass < 3; pass++) {
    for (let ri = 1; ri < rows.length; ri++) sweep(ri, ri - 1);
    for (let ri = rows.length - 2; ri >= 0; ri--) sweep(ri, ri + 1);
  }

  const widest = Math.max(1, ...rows.map((r) => r.length));
  const width = PAD * 2 + widest * NODE_W + (widest - 1) * GAP_X;
  const height = PAD * 2 + rows.length * NODE_H + Math.max(0, rows.length - 1) * GAP_Y;
  const placed = new Map<string, Placed>();
  rows.forEach((row, ri) => {
    const rowWidth = row.length * NODE_W + (row.length - 1) * GAP_X;
    const left = (width - rowWidth) / 2;
    row.forEach((id, col) => {
      placed.set(id, { id, row: ri, col, x: left + col * (NODE_W + GAP_X) + NODE_W / 2, y: PAD + ri * (NODE_H + GAP_Y) + NODE_H / 2 });
    });
  });
  return { placed, rows, width, height, cyclic: [...unlayered].sort(sort), drawable: nodes.length <= MAX_DRAWN_NODES && widest <= MAX_DRAWN_ROW };
}

/** The line of an edge: from the bottom of the dependent to the top of its dependency (a curve, so lines of one row do not overlap). */
export function edgePath(from: Placed, to: Placed): string {
  const down = to.row >= from.row;
  const x1 = from.x;
  const y1 = from.y + (down ? NODE_H / 2 : -NODE_H / 2);
  const x2 = to.x;
  const y2 = to.y + (down ? -NODE_H / 2 : NODE_H / 2);
  const mid = (y1 + y2) / 2;
  return `M${x1},${y1} C${x1},${mid} ${x2},${mid} ${x2},${y2}`;
}

/** Where the arrow keys go from `id`: along the row, or to the nearest box (by distance) in the row above or below. */
export function neighbour(layout: Layout, id: string, key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End'): string | null {
  const here = layout.placed.get(id);
  if (here === undefined) return null;
  const row = layout.rows[here.row] ?? [];
  if (key === 'ArrowLeft') return row[here.col - 1] ?? null;
  if (key === 'ArrowRight') return row[here.col + 1] ?? null;
  if (key === 'Home') return row[0] ?? null;
  if (key === 'End') return row[row.length - 1] ?? null;
  const target = layout.rows[here.row + (key === 'ArrowUp' ? -1 : 1)];
  if (target === undefined || target.length === 0) return null;
  let best = target[0] as string;
  let bestDistance = Infinity;
  for (const other of target) {
    const d = Math.abs((layout.placed.get(other)?.x ?? 0) - here.x);
    if (d < bestDistance) { best = other; bestDistance = d; }
  }
  return best;
}
