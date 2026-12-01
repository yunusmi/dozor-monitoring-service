// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { UptimeBars, type UptimeDay } from './index';

afterEach(cleanup);

describe('UptimeBars', () => {
  const days: UptimeDay[] = [{ state: 'up' }, { state: 'degraded', title: 'slow' }, { state: 'down' }, { state: 'none' }];

  it('one bar per day, summarised for assistive technology as a single image', () => {
    const { container } = render(<UptimeBars days={days} label="90 days: 1 down" />);
    expect(screen.getByRole('img', { name: '90 days: 1 down' })).not.toBeNull();
    expect(container.querySelectorAll('.dz-bar')).toHaveLength(4);
  });

  it('every state has its own class (shape differs, not only colour); healthy has no extra class', () => {
    const { container } = render(<UptimeBars days={days} label="x" />);
    const bars = Array.from(container.querySelectorAll('.dz-bar'));
    expect(bars.map((b) => b.getAttribute('data-state'))).toEqual(['up', 'degraded', 'down', 'none']);
    expect(bars[0]?.className).toBe('dz-bar');
    expect(bars[1]?.className).toContain('dz-bar-degraded');
    expect(bars[2]?.className).toContain('dz-bar-down');
    expect(bars[3]?.className).toContain('dz-bar-none');
  });

  it('keeps the title of a bar', () => {
    const { container } = render(<UptimeBars days={days} label="x" />);
    expect(container.querySelectorAll('.dz-bar')[1]?.getAttribute('title')).toBe('slow');
  });

  it('an empty list renders an empty strip, not a crash', () => {
    const { container } = render(<UptimeBars days={[]} label="no data" />);
    expect(container.querySelectorAll('.dz-bar')).toHaveLength(0);
  });
});
