// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Banner } from './index';

afterEach(cleanup);

describe('Banner', () => {
  it('notice is a status, quiet (no problem class)', () => {
    render(<Banner title="Agent offline">Alerts are not sent</Banner>);
    const b = screen.getByRole('status');
    expect(b.className).not.toContain('dz-banner-problem');
    expect(b.textContent).toContain('Agent offline');
    expect(b.textContent).toContain('Alerts are not sent');
  });

  it('problem is an alert with the accent outline class', () => {
    render(<Banner tone="problem" title="payments-api" action={<a href="#i">Open</a>} />);
    expect(screen.getByRole('alert').className).toContain('dz-banner-problem');
    expect(screen.getByRole('link', { name: 'Open' })).not.toBeNull();
  });

  it('the icon is decorative', () => {
    const { container } = render(<Banner icon={<svg />} title="t" />);
    expect(container.querySelector('.dz-banner-icon')?.getAttribute('aria-hidden')).toBe('true');
  });
});
