// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { EmptyState } from './index';

afterEach(cleanup);

describe('EmptyState', () => {
  it('has a heading, a description and one action; the icon is decorative', () => {
    const { container } = render(<EmptyState icon={<svg />} title="No services" description="Add one" action={<button>Add</button>} />);
    expect(screen.getByRole('heading', { name: 'No services' })).not.toBeNull();
    expect(screen.getByText('Add one')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Add' })).not.toBeNull();
    expect(container.querySelector('.dz-empty-icon')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('works with only an icon and a title', () => {
    const { container } = render(<EmptyState icon={<svg />} title="Nothing" titleLevel={2} />);
    expect(screen.getByRole('heading', { level: 2 })).not.toBeNull();
    expect(container.querySelector('.dz-empty-desc')).toBeNull();
  });
});
