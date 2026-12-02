// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Tabs } from './index';

afterEach(cleanup);

describe('Tabs aria-controls', () => {
  it('only the selected tab points at a panel, and that panel exists (no dangling references)', () => {
    render(
      <Tabs
        label="t"
        value="a"
        onChange={() => undefined}
        items={[{ id: 'a', label: 'A', panel: 'pa' }, { id: 'b', label: 'B', panel: 'pb' }, { id: 'c', label: 'C', panel: 'pc' }]}
      />,
    );
    const withControls = screen.getAllByRole('tab').filter((t) => t.hasAttribute('aria-controls'));
    expect(withControls).toHaveLength(1);
    expect(document.getElementById(withControls[0]?.getAttribute('aria-controls') ?? '')?.textContent).toBe('pa');
  });

  it('an unknown value leaves no tab with aria-controls', () => {
    render(<Tabs label="t" value="zzz" onChange={() => undefined} items={[{ id: 'a', label: 'A', panel: 'pa' }]} />);
    expect(screen.getAllByRole('tab').some((t) => t.hasAttribute('aria-controls'))).toBe(false);
  });
});
