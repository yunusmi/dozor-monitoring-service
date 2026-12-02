// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Sparkline } from './index';

afterEach(cleanup);

/** The points of every path run: "M x,y L x,y M x,y ..." -> [[x,y],...] per run. */
function runs(container: HTMLElement): Array<Array<[number, number]>> {
  const d = container.querySelector('path')?.getAttribute('d') ?? '';
  return d.split('M').filter(Boolean).map((run) =>
    run.split('L').map((p) => {
      const [x, y] = p.trim().split(',').map(Number);
      return [x ?? Number.NaN, y ?? Number.NaN] as [number, number];
    }),
  );
}

function rects(container: HTMLElement): SVGRectElement[] {
  return Array.from(container.querySelectorAll('rect'));
}

describe('Sparkline line', () => {
  it('is an image with a label', () => {
    render(<Sparkline values={[1, 2]} label="p95" />);
    expect(screen.getByRole('img', { name: 'p95' })).not.toBeNull();
  });

  it('one point per value spanning the width; a larger value is higher (smaller y)', () => {
    const { container } = render(<Sparkline values={[1, 3, 2]} label="x" width={100} height={20} />);
    const [run] = runs(container);
    expect(run).toHaveLength(3);
    expect(run?.[0]?.[0]).toBe(0);
    expect(run?.[2]?.[0]).toBe(100);
    expect(run?.[1]?.[1]).toBeLessThan(run?.[0]?.[1] ?? 0);
    expect(run?.[1]?.[1]).toBeLessThan(run?.[2]?.[1] ?? 0);
  });

  it('a non-finite value is a gap: the line breaks and the time axis does not shift', () => {
    const { container } = render(<Sparkline values={[1, 2, Number.NaN, 4, 5]} label="x" width={100} height={20} />);
    const r = runs(container);
    expect(r).toHaveLength(2);
    expect(r[0]?.map((p) => p[0])).toEqual([0, 25]);
    expect(r[1]?.map((p) => p[0])).toEqual([75, 100]); // slots 3 and 4 of 0..4, not 2 and 3
    expect(r.flat().flat().every(Number.isFinite)).toBe(true);
  });

  it('an isolated value between gaps is drawn as a dot, not lost', () => {
    const { container } = render(<Sparkline values={[1, Number.NaN, 3, Number.POSITIVE_INFINITY, 5, 6]} label="x" width={50} />);
    expect(container.querySelectorAll('circle')).toHaveLength(2); // slots 0 and 2
    expect(runs(container)).toHaveLength(1);
  });

  it('a constant series is a flat line in the middle', () => {
    const { container } = render(<Sparkline values={[5, 5, 5]} label="x" height={20} />);
    expect(new Set(runs(container).flat().map((q) => q[1]))).toEqual(new Set([10]));
  });

  it('empty input draws nothing; a single value is a dot', () => {
    const empty = render(<Sparkline values={[]} label="e" />);
    expect(empty.container.querySelector('path')).toBeNull();
    cleanup();
    const one = render(<Sparkline values={[4]} label="o" />);
    expect(one.container.querySelector('circle')).not.toBeNull();
  });

  it('problem tone adds the accent class', () => {
    const { container } = render(<Sparkline values={[1, 2]} label="x" tone="problem" />);
    expect(container.querySelector('svg')?.getAttribute('class')).toContain('dz-spark-problem');
  });
});

describe('Sparkline bars', () => {
  it('start at zero: a bar is proportional to its value, not to the distance from the minimum', () => {
    const { container } = render(<Sparkline variant="bars" values={[2, 4, 8]} label="x" width={30} height={40} />);
    expect(rects(container).map((r) => Number(r.getAttribute('height')))).toEqual([10, 20, 40]);
  });

  it('a gap leaves its slot empty and the other bars keep their place', () => {
    const { container } = render(<Sparkline variant="bars" values={[1, Number.NaN, 3]} label="x" width={30} height={30} />);
    const r = rects(container);
    expect(r).toHaveLength(2);
    expect(r.map((x) => Number(x.getAttribute('x')))).toEqual([0, 20]);
  });

  it('highlights a run of the last bars, not only one', () => {
    const { container } = render(<Sparkline variant="bars" values={[1, 2, 3, 4, 5, 6]} label="x" hot={3} />);
    expect(rects(container).map((r) => r.getAttribute('class') === 'dz-spark-hot')).toEqual([false, false, false, true, true, true]);
  });

  it.each([0, -2, Number.NaN, 1.5])('hot=%s highlights nothing', (hot) => {
    const { container } = render(<Sparkline variant="bars" values={[1, 2, 3]} label="x" hot={hot} />);
    expect(container.querySelectorAll('.dz-spark-hot')).toHaveLength(0);
  });

  it('all zeros are 1px stubs, not invisible or NaN; bad sizes fall back', () => {
    const { container } = render(<Sparkline variant="bars" values={[0, 0]} label="x" width={Number.NaN} height={-5} />);
    expect(rects(container).map((r) => r.getAttribute('height'))).toEqual(['1', '1']);
    expect(container.querySelector('svg')?.getAttribute('width')).toBe('120');
    expect(container.querySelector('svg')?.getAttribute('height')).toBe('32');
  });
});
