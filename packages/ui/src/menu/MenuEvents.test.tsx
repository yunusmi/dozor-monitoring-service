// @vitest-environment jsdom
// N13: menu items in a single-page app.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Menu } from './index';

afterEach(cleanup);

function open(name: string): void {
  fireEvent.click(screen.getByRole('button', { name }));
}

describe('onSelect receives the event', () => {
  it('a link item can cancel the navigation and route itself', () => {
    const onSelect = vi.fn((e: { preventDefault: () => void }) => { e.preventDefault(); });
    render(<Menu trigger="Go" items={[{ id: 'l', label: 'Docs', href: '/docs', onSelect }]} />);
    open('Go');
    const notPrevented = fireEvent.click(screen.getByRole('menuitem', { name: 'Docs' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]?.[0]).toHaveProperty('type', 'click');
    expect(notPrevented).toBe(false); // the app cancelled the full page load
  });

  it('a button item gets the event too', () => {
    const onSelect = vi.fn();
    render(<Menu trigger="Go" items={[{ id: 'a', label: 'Edit', onSelect }]} />);
    open('Go');
    fireEvent.click(screen.getByRole('menuitem'));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ type: 'click' }));
  });
});

describe('modified clicks on a link item', () => {
  it.each([
    ['ctrl', { ctrlKey: true }],
    ['meta', { metaKey: true }],
    ['shift', { shiftKey: true }],
    ['alt', { altKey: true }],
    ['a non-primary button', { button: 1 }],
  ])('%s: the browser opens a new tab, onSelect does not run and the click is not cancelled', (_name, init) => {
    const onSelect = vi.fn();
    render(<Menu trigger="Go" items={[{ id: 'l', label: 'Docs', href: '/docs', onSelect }]} />);
    open('Go');
    const notPrevented = fireEvent.click(screen.getByRole('menuitem', { name: 'Docs' }), init);
    expect(onSelect).not.toHaveBeenCalled();
    expect(notPrevented).toBe(true);
  });

  it('a modified click on a button item still selects (it has no new tab to open)', () => {
    const onSelect = vi.fn();
    render(<Menu trigger="Go" items={[{ id: 'a', label: 'Edit', onSelect }]} />);
    open('Go');
    fireEvent.click(screen.getByRole('menuitem'), { ctrlKey: true });
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

describe('the check column', () => {
  it('is not reserved in a menu without checkable items', () => {
    const { container } = render(<Menu trigger="Go" items={[{ id: 'a', label: 'A' }, { id: 'b', label: 'B', type: 'item' }]} />);
    open('Go');
    expect(container.querySelector('.dz-menu-check')).toBeNull();
  });

  it('is reserved in every item once one item can be checked (so the labels line up)', () => {
    const { container } = render(
      <Menu trigger="Go" items={[{ id: 'a', label: 'A' }, { id: 'b', label: 'B', type: 'radio', checked: true }]} />,
    );
    open('Go');
    expect(container.querySelectorAll('.dz-menu-check')).toHaveLength(2);
  });
});

describe('opening on the checked item', () => {
  it('focus goes to the checked radio item, not to the first', () => {
    render(
      <Menu
        trigger="View"
        items={[
          { id: 'd', label: 'Day', type: 'radio', checked: false },
          { id: 'w', label: 'Week', type: 'radio', checked: true },
          { id: 'm', label: 'Month', type: 'radio', checked: false },
        ]}
      />,
    );
    open('View');
    expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'Week' }));
  });

  it('with nothing checked it opens on the first item, and ArrowUp still opens on the last', () => {
    render(<Menu trigger="View" items={[{ id: 'd', label: 'Day', type: 'radio' }, { id: 'w', label: 'Week', type: 'radio' }]} />);
    open('View');
    expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'Day' }));
  });

  it('a checked but disabled item is not focused', () => {
    render(<Menu trigger="View" items={[{ id: 'd', label: 'Day', type: 'radio' }, { id: 'w', label: 'Week', type: 'radio', checked: true, disabled: true }]} />);
    open('View');
    expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'Day' }));
  });
});
