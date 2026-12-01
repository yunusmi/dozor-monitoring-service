// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Card } from './index';

afterEach(cleanup);

describe('Card', () => {
  it('renders kicker, a heading at the requested level, body and meta', () => {
    render(<Card kicker="K" title="T" titleLevel={4} meta="M">body</Card>);
    expect(screen.getByRole('heading', { level: 4, name: 'T' })).not.toBeNull();
    expect(screen.getByText('K').className).toContain('dz-card-kicker');
    expect(screen.getByText('body')).not.toBeNull();
    expect(screen.getByText('M').className).toContain('dz-card-meta');
  });

  it('omits empty parts instead of rendering empty boxes', () => {
    const { container } = render(<Card title="only" />);
    expect(container.querySelector('.dz-card-kicker')).toBeNull();
    expect(container.querySelector('.dz-card-body')).toBeNull();
    expect(container.querySelector('.dz-card-meta')).toBeNull();
  });

  it('elevation and problem map to classes (outline and glow, not a fill)', () => {
    const { container } = render(<Card title="x" elevation="md" problem />);
    const cls = (container.firstElementChild as HTMLElement).className;
    expect(cls).toContain('dz-elev-md');
    expect(cls).toContain('dz-card-problem');
  });
});
