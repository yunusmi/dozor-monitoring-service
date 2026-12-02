// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button, ButtonLink, IconButton } from './index';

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

  it('loading shows the spinner, is busy and cannot be clicked, keeping the label and the focus', () => {
    const onClick = vi.fn();
    render(<Button loading onClick={onClick}>Save</Button>);
    const b = screen.getByRole('button', { name: 'Save' });
    expect(b.getAttribute('aria-busy')).toBe('true');
    expect(b.getAttribute('aria-disabled')).toBe('true');
    // not `disabled`: a disabled button drops keyboard focus to <body>, which is fatal in the middle of a dialog
    expect((b as HTMLButtonElement).disabled).toBe(false);
    b.focus();
    expect(document.activeElement).toBe(b);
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

  it('loading blocks a form submit too', () => {
    const onSubmit = vi.fn((e: { preventDefault: () => void }) => { e.preventDefault(); });
    render(<form onSubmit={onSubmit}><Button type="submit" loading>Go</Button></form>);
    fireEvent.click(screen.getByRole('button'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('a button that stops loading works again', () => {
    const onClick = vi.fn();
    const { rerender } = render(<Button loading onClick={onClick}>Go</Button>);
    rerender(<Button onClick={onClick}>Go</Button>);
    fireEvent.click(screen.getByRole('button'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('IconButton while loading shows only the spinner', () => {
    render(<IconButton label="Sync" loading icon={<svg data-testid="own" />} />);
    expect(screen.queryByTestId('own')).toBeNull();
    expect(document.querySelector('.dz-btn-spinner')).not.toBeNull();
  });
});

describe('ButtonLink', () => {
  it('is a real link that looks like a button', () => {
    render(<ButtonLink href="/x" variant="primary" size="touch">Open</ButtonLink>);
    const a = screen.getByRole('link', { name: 'Open' });
    expect(a.getAttribute('href')).toBe('/x');
    expect(a.className).toContain('dz-btn-primary');
    expect(a.className).toContain('dz-btn-touch');
  });

  it('disabled leaves the tab order, is aria-disabled and cancels the navigation', () => {
    const onClick = vi.fn();
    render(<ButtonLink href="/x" disabled onClick={onClick}>Open</ButtonLink>);
    const a = screen.getByRole('link');
    expect(a.getAttribute('aria-disabled')).toBe('true');
    expect(a.getAttribute('tabindex')).toBe('-1');
    expect(fireEvent.click(a)).toBe(false); // preventDefault was called
    expect(onClick).not.toHaveBeenCalled();
  });

  it('an enabled link clicks through', () => {
    const onClick = vi.fn();
    render(<ButtonLink href="/x" onClick={onClick}>Open</ButtonLink>);
    fireEvent.click(screen.getByRole('link'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
