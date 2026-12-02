// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { UptimeBars, type UptimeDay } from './index';

afterEach(cleanup);

const days: UptimeDay[] = [{ state: 'up' }, { state: 'degraded', title: 'slow' }, { state: 'down' }, { state: 'none' }];

describe('UptimeBars', () => {
  it('one bar per day, summarised for assistive technology as a single image', () => {
    const { container } = render(<UptimeBars days={days} label="90 days: 1 down" />);
    expect(screen.getByRole('img', { name: '90 days: 1 down' })).not.toBeNull();
    expect(container.querySelectorAll('.dz-bar')).toHaveLength(4);
  });

  it('every state has its own class; healthy carries no state class', () => {
    const { container } = render(<UptimeBars days={days} label="x" />);
    const bars = Array.from(container.querySelectorAll('.dz-bar'));
    expect(bars[0]?.className).toBe('dz-bar');
    expect(bars[1]?.className).toContain('dz-bar-degraded');
    expect(bars[2]?.className).toContain('dz-bar-down');
    expect(bars[3]?.className).toContain('dz-bar-none');
  });

  it('the shape cue for up/down is on by default and switchable (Q-45)', () => {
    const { container, rerender } = render(<UptimeBars days={days} label="x" />);
    expect(container.firstElementChild?.className).toContain('dz-bars-cue');
    rerender(<UptimeBars days={days} label="x" cue="none" />);
    expect(container.firstElementChild?.className).not.toContain('dz-bars-cue');
  });

  it('keeps the title of a bar, and sets none when none is given', () => {
    const { container } = render(<UptimeBars days={days} label="x" />);
    expect(container.querySelectorAll('.dz-bar')[1]?.getAttribute('title')).toBe('slow');
    expect(container.querySelectorAll('.dz-bar')[0]?.hasAttribute('title')).toBe(false);
  });

  it('an empty list renders an empty strip, not a crash', () => {
    const { container } = render(<UptimeBars days={[]} label="no data" />);
    expect(container.querySelectorAll('.dz-bar')).toHaveLength(0);
  });
});

describe('UptimeBars is memoised by content (a page holds 45 x 90 bars)', () => {
  const compare: unknown = Reflect.get(UptimeBars, 'compare');
  const same = (x: object, y: object): boolean => (typeof compare === 'function' ? Boolean(Reflect.apply(compare, undefined, [x, y])) : false);
  const props = { days, label: 'x' };

  it('is a React.memo component with its own comparator', () => {
    expect(Reflect.get(UptimeBars, '$$typeof')).toBe(Symbol.for('react.memo'));
    expect(typeof compare).toBe('function');
  });

  it('a fresh but equal array of days is the same props, so the strip is not rendered again', () => {
    expect(same(props, { ...props, days: days.map((d) => ({ ...d })) })).toBe(true);
    expect(same(props, props)).toBe(true);
  });

  it('a changed state, title, length, label, size, cue or class is different props', () => {
    expect(same(props, { ...props, days: [...days.slice(0, 3), { state: 'down' }] })).toBe(false);
    expect(same(props, { ...props, days: [{ state: 'up', title: 'x' }, ...days.slice(1)] })).toBe(false);
    expect(same(props, { ...props, days: days.slice(0, 3) })).toBe(false);
    expect(same(props, { ...props, label: 'y' })).toBe(false);
    expect(same(props, { ...props, size: 'lg' })).toBe(false);
    expect(same(props, { ...props, cue: 'none' })).toBe(false);
    expect(same(props, { ...props, className: 'c' })).toBe(false);
  });

  it('renders the new content when a day changes', () => {
    const { container, rerender } = render(<UptimeBars days={days} label="x" />);
    rerender(<UptimeBars days={[...days.slice(0, 3), { state: 'down' }]} label="x" />);
    expect(container.querySelectorAll('.dz-bar')[3]?.className).toContain('dz-bar-down');
  });

  it('45 strips of 90 days are 4050 bare spans: one class attribute each, no title, no style, no data attributes (no wall-clock assertion)', () => {
    const strip = Array.from({ length: 90 }, (_, i): UptimeDay => ({ state: i % 31 === 0 ? 'down' : 'up' }));
    render(<div>{Array.from({ length: 45 }, (_, i) => <UptimeBars key={i} days={strip} label={`s${i}`} />)}</div>);
    const bars = Array.from(document.querySelectorAll('.dz-bar'));
    expect(bars).toHaveLength(45 * 90);
    expect(bars.every((b) => b.tagName === 'SPAN' && b.attributes.length === 1 && b.childElementCount === 0)).toBe(true);
  });

  it('xl is the 28px size of the service page', () => {
    const { container } = render(<UptimeBars days={days} label="x" size="xl" />);
    expect(container.firstElementChild?.className).toContain('dz-bars-xl');
  });
});
