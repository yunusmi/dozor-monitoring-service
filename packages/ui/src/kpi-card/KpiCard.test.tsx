// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { KpiCard } from './index';

afterEach(cleanup);

describe('KpiCard', () => {
  it('reads label, value and sub in order', () => {
    const { container } = render(<KpiCard label="Uptime" value="99,94%" sub="SLO 99,9%" />);
    expect(container.firstElementChild?.textContent).toBe('Uptime99,94%SLO 99,9%');
  });

  it('is neutral by default; only the value of a problem takes the accent', () => {
    const { container, rerender } = render(<KpiCard label="a" value="1" />);
    expect((container.firstElementChild as HTMLElement).className).not.toContain('dz-kpi-problem');
    rerender(<KpiCard label="a" value="1" tone="problem" />);
    expect((container.firstElementChild as HTMLElement).className).toContain('dz-kpi-problem');
  });

  it('renders without sub', () => {
    const { container } = render(<KpiCard label="a" value="1" />);
    expect(container.querySelector('.dz-kpi-sub')).toBeNull();
  });
});
