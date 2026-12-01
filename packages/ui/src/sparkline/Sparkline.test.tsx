// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Sparkline } from './index';

afterEach(cleanup);

function points(container: HTMLElement): Array<[number, number]> {
  const attr = container.querySelector('polyline')?.getAttribute('points') ?? '';
  return attr.split(' ').filter(Boolean).map((p) => {
    const [x, y] = p.split(',').map(Number);
    return [x ?? Number.NaN, y ?? Number.NaN];
  });
}

describe('Sparkline', () => {
  it('is an image with a label', () => {
    render(<Sparkline values={[1, 2]} label="p95" />);
    expect(screen.getByRole('img', { name: 'p95' })).not.toBeNull();
  });

  it('draws one point per value, spans the width, and a larger value is higher (smaller y)', () => {
    const { container } = render(<Sparkline values={[1, 3, 2]} label="x" width={100} height={20} />);
    const p = points(container);
    expect(p).toHaveLength(3);
    expect(p[0]?.[0]).toBe(0);
    expect(p[2]?.[0]).toBe(100);
    expect(p[1]?.[1]).toBeLessThan(p[0]?.[1] ?? 0);
    expect(p[1]?.[1]).toBeLessThan(p[2]?.[1] ?? 0);
  });

  it('drops NaN and Infinity instead of drawing garbage', () => {
    const { container } = render(<Sparkline values={[1, Number.NaN, 3, Number.POSITIVE_INFINITY]} label="x" />);
    const p = points(container);
    expect(p).toHaveLength(2);
    expect(p.flat().every(Number.isFinite)).toBe(true);
  });

  it('a constant series is a flat line in the middle', () => {
    const { container } = render(<Sparkline values={[5, 5, 5]} label="x" height={20} />);
    expect(new Set(points(container).map((q) => q[1]))).toEqual(new Set([10]));
  });

  it('empty and single-value inputs do not crash (nothing / a dot)', () => {
    const empty = render(<Sparkline values={[]} label="e" />);
    expect(empty.container.querySelector('polyline')).toBeNull();
    cleanup();
    const one = render(<Sparkline values={[4]} label="o" />);
    expect(one.container.querySelector('circle')).not.toBeNull();
  });

  it('bars variant draws one rect per value; bad size falls back', () => {
    const { container } = render(<Sparkline values={[1, 2, 3]} label="x" variant="bars" width={Number.NaN} height={-5} />);
    expect(container.querySelectorAll('rect')).toHaveLength(3);
    expect(container.querySelector('svg')?.getAttribute('width')).toBe('120');
    expect(container.querySelector('svg')?.getAttribute('height')).toBe('32');
  });

  it('problem tone adds the accent class', () => {
    const { container } = render(<Sparkline values={[1, 2]} label="x" tone="problem" />);
    expect(container.querySelector('svg')?.getAttribute('class')).toContain('dz-spark-problem');
  });
});
