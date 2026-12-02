// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Banner } from './index';

afterEach(cleanup);

describe('Banner', () => {
  it('is plain content by default: no live role, not even for a problem (a banner present at load must not shout)', () => {
    const { container, rerender } = render(<Banner title="Agent offline">Alerts are not sent</Banner>);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(container.textContent).toContain('Agent offline');
    expect(container.textContent).toContain('Alerts are not sent');
    rerender(<Banner tone="problem" title="payments-api" />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(container.firstElementChild?.className).toContain('dz-banner-problem');
  });

  it('announce=polite is a status, announce=assertive is an alert', () => {
    const { rerender } = render(<Banner title="t" announce="polite" />);
    expect(screen.getByRole('status')).not.toBeNull();
    rerender(<Banner title="t" announce="assertive" action={<a href="#i">Open</a>} />);
    expect(screen.getByRole('alert')).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Open' })).not.toBeNull();
  });

  it('the title and body are blocks, not paragraphs: a block-level title cannot nest in a <p>', () => {
    const { container } = render(<Banner title={<div>block</div>}>body</Banner>);
    expect(container.querySelector('p')).toBeNull();
  });

  it('the icon is decorative', () => {
    const { container } = render(<Banner icon={<svg />} title="t" />);
    expect(container.querySelector('.dz-banner-icon')?.getAttribute('aria-hidden')).toBe('true');
  });
});
