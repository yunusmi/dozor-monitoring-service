// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { KpiCard } from './index';

afterEach(cleanup);

describe('KpiCard', () => {
  it('reads label, value and sub in order', () => {
    render(<KpiCard label="Uptime" value="99,94%" sub="SLO 99,9%" />);
    expect(screen.getByRole('group').textContent).toBe('Uptime99,94%SLO 99,9%');
  });

  it('is neutral by default and takes the accent outline only as a problem', () => {
    const { rerender } = render(<KpiCard label="a" value="1" />);
    expect(screen.getByRole('group').className).not.toContain('dz-kpi-problem');
    rerender(<KpiCard label="a" value="1" tone="problem" />);
    expect(screen.getByRole('group').className).toContain('dz-kpi-problem');
  });

  it('renders without sub', () => {
    const { container } = render(<KpiCard label="a" value="1" />);
    expect(container.querySelector('.dz-kpi-sub')).toBeNull();
  });
});
