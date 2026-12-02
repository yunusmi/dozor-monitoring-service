// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PasswordMeter } from './index';

afterEach(cleanup);

function on(container: HTMLElement): number {
  return container.querySelectorAll('.dz-meter-seg-on').length;
}

describe('PasswordMeter', () => {
  it('has four segments and exposes name, value and its meaning in words', () => {
    const { container } = render(<PasswordMeter score={3} label="Strength" valueText="Good" />);
    const m = screen.getByRole('meter', { name: 'Strength' });
    expect(container.querySelectorAll('.dz-meter-seg')).toHaveLength(4);
    expect(m.getAttribute('aria-valuenow')).toBe('3');
    expect(m.getAttribute('aria-valuemax')).toBe('4');
    expect(m.getAttribute('aria-valuetext')).toBe('Good');
    expect(on(container)).toBe(3);
  });

  it.each([
    [0, 0], [4, 4], [-1, 0], [9, 4], [2.4, 2], [Number.NaN, 0], [Number.POSITIVE_INFINITY, 0],
  ])('score %s fills %s segments (never fails open)', (score, filled) => {
    const { container } = render(<PasswordMeter score={score} label="x" valueText="y" />);
    expect(on(container)).toBe(filled);
    expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe(String(filled));
  });
});
