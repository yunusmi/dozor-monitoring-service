// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button, IconButton } from './index';

afterEach(cleanup);

describe('Button', () => {
  it('is type=button by default, so it never submits a form by accident', () => {
    render(<Button>Save</Button>);
    expect(screen.getByRole('button', { name: 'Save' }).getAttribute('type')).toBe('button');
  });

  it('keeps an explicit type=submit', () => {
    render(<Button type="submit">Go</Button>);
    expect(screen.getByRole('button').getAttribute('type')).toBe('submit');
  });

  it('primary maps to the outline class', () => {
    render(<Button variant="primary">Go</Button>);
    expect(screen.getByRole('button').className).toContain('dz-btn-primary');
  });

  it('clicks, and does not click when disabled', () => {
    const onClick = vi.fn();
    render(<><Button onClick={onClick}>a</Button><Button disabled onClick={onClick}>b</Button></>);
    fireEvent.click(screen.getByText('a'));
    fireEvent.click(screen.getByText('b'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('loading shows the spinner, is busy and cannot be clicked, keeping the label', () => {
    const onClick = vi.fn();
    render(<Button loading onClick={onClick}>Save</Button>);
    const b = screen.getByRole('button', { name: 'Save' });
    expect(b.getAttribute('aria-busy')).toBe('true');
    expect((b as HTMLButtonElement).disabled).toBe(true);
    expect(b.querySelector('svg.dz-btn-spinner')).not.toBeNull();
    fireEvent.click(b);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('not loading: no aria-busy, no spinner', () => {
    render(<Button>Save</Button>);
    expect(screen.getByRole('button').hasAttribute('aria-busy')).toBe(false);
    expect(document.querySelector('.dz-btn-spinner')).toBeNull();
  });

  it('block and touch sizes map to classes', () => {
    render(<Button block size="lg">x</Button>);
    const cls = screen.getByRole('button').className;
    expect(cls).toContain('dz-btn-block');
    expect(cls).toContain('dz-btn-lg');
  });

  it('IconButton takes its accessible name from label', () => {
    render(<IconButton label="Close" icon={<svg />} />);
    const b = screen.getByRole('button', { name: 'Close' });
    expect(b.className).toContain('dz-btn-icon');
  });

  it('IconButton while loading shows only the spinner', () => {
    render(<IconButton label="Sync" loading icon={<svg data-testid="own" />} />);
    expect(screen.queryByTestId('own')).toBeNull();
    expect(document.querySelector('.dz-btn-spinner')).not.toBeNull();
  });
});
