// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Progress } from './index';

afterEach(cleanup);

function fill(): HTMLElement | null {
  return document.querySelector('.dz-progress-fill');
}

describe('Progress', () => {
  it('exposes name, range and value', () => {
    render(<Progress value={40} label="Budget" />);
    const p = screen.getByRole('progressbar', { name: 'Budget' });
    expect(p.getAttribute('aria-valuenow')).toBe('40');
    expect(p.getAttribute('aria-valuemin')).toBe('0');
    expect(p.getAttribute('aria-valuemax')).toBe('100');
    expect(fill()?.style.width).toBe('40%');
  });

  it('clamps below 0 and above max (boundaries)', () => {
    const { rerender } = render(<Progress value={-5} label="x" />);
    expect(fill()?.style.width).toBe('0%');
    rerender(<Progress value={150} label="x" />);
    expect(fill()?.style.width).toBe('100%');
    rerender(<Progress value={100} label="x" />);
    expect(fill()?.style.width).toBe('100%');
  });

  it('uses a custom max', () => {
    render(<Progress value={5} max={20} label="x" />);
    expect(fill()?.style.width).toBe('25%');
  });

  it.each([null, Number.NaN, Number.POSITIVE_INFINITY])('%s is indeterminate: no valuenow, never shown as full or empty', (v) => {
    render(<Progress value={v} label="x" />);
    const p = screen.getByRole('progressbar');
    expect(p.hasAttribute('aria-valuenow')).toBe(false);
    expect(p.className).toContain('dz-progress-indeterminate');
    expect(fill()?.style.width).toBe('');
  });

  it('a nonsense max falls back to 100 instead of dividing by zero', () => {
    render(<Progress value={50} max={0} label="x" />);
    expect(fill()?.style.width).toBe('50%');
  });
});
