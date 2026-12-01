// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Menu, type MenuEntry } from './index';

afterEach(cleanup);

function items(onSelect: () => void): MenuEntry[] {
  return [
    { id: 'a', label: 'Edit', onSelect },
    { id: 'b', label: 'Disabled', onSelect, disabled: true },
    { id: 'c', label: 'Delete', onSelect, danger: true },
  ];
}

describe('Menu', () => {
  it('trigger announces haspopup and expanded state; menu is closed initially', () => {
    render(<Menu items={items(() => undefined)} trigger="More" />);
    const t = screen.getByRole('button', { name: 'More' });
    expect(t.getAttribute('aria-haspopup')).toBe('menu');
    expect(t.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('I9: the visible trigger text is its accessible name; label is only for an icon-only trigger and then replaces it', () => {
    const { rerender } = render(<Menu items={items(() => undefined)} trigger="More actions" />);
    expect(screen.getByRole('button', { name: 'More actions' }).hasAttribute('aria-label')).toBe(false);
    rerender(<Menu items={items(() => undefined)} trigger={<svg />} label="Row actions" />);
    expect(screen.getByRole('button', { name: 'Row actions' })).not.toBeNull();
  });

  it('click opens, focuses the first enabled item, and names the menu by the trigger text', () => {
    render(<Menu items={items(() => undefined)} trigger="More" />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByRole('menu', { name: 'More' })).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Edit' }));
    expect(screen.getByRole('button', { name: 'More' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('arrows move between enabled items, skipping disabled, with wrap; Home/End', () => {
    render(<Menu items={items(() => undefined)} trigger="More" />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete' }));
  });

  it('ArrowUp on the trigger opens it on the last item', () => {
    render(<Menu items={items(() => undefined)} trigger="More" />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'More' }), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete' }));
  });

  it('Escape closes and returns focus to the trigger', () => {
    render(<Menu items={items(() => undefined)} trigger="More" />);
    const t = screen.getByRole('button', { name: 'More' });
    fireEvent.click(t);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(t);
  });

  it('selecting runs the action once, closes and returns focus', () => {
    const onSelect = vi.fn();
    render(<Menu items={items(onSelect)} trigger="More" />);
    const t = screen.getByRole('button', { name: 'More' });
    fireEvent.click(t);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(t);
  });

  it('a disabled item is aria-disabled and does nothing', () => {
    const onSelect = vi.fn();
    render(<Menu items={items(onSelect)} trigger="More" />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const d = screen.getByRole('menuitem', { name: 'Disabled' });
    expect(d.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(d);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).not.toBeNull();
  });

  it('a click outside closes (also when a modal stops propagation: the listener is in the capture phase); Tab closes', () => {
    render(<Menu items={items(() => undefined)} trigger="More" />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('a mousedown inside the menu does not close it', () => {
    render(<Menu items={items(() => undefined)} trigger="More" />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.mouseDown(screen.getByRole('menuitem', { name: 'Edit' }));
    expect(screen.getByRole('menu')).not.toBeNull();
  });

  it('an empty menu opens without crashing on keys', () => {
    render(<Menu items={[]} trigger="More" />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowUp' });
    expect(screen.getByRole('menu').children).toHaveLength(0);
  });

  it('a composing keystroke is ignored', () => {
    render(<Menu items={items(() => undefined)} trigger="More" />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape', isComposing: true });
    expect(screen.getByRole('menu')).not.toBeNull();
  });
});

describe('Menu entry kinds', () => {
  it('checked items are menuitemradio / menuitemcheckbox with aria-checked and a visible check mark', () => {
    render(
      <Menu
        trigger="View"
        items={[
          { id: 'd', label: 'Day', type: 'radio', checked: true },
          { id: 'w', label: 'Week', type: 'radio', checked: false },
          { id: 'g', label: 'Grid', type: 'checkbox', checked: true },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'View' }));
    const day = screen.getByRole('menuitemradio', { name: 'Day' });
    expect(day.getAttribute('aria-checked')).toBe('true');
    expect(day.querySelector('svg')).not.toBeNull();
    const week = screen.getByRole('menuitemradio', { name: 'Week' });
    expect(week.getAttribute('aria-checked')).toBe('false');
    expect(week.querySelector('svg')).toBeNull();
    expect(screen.getByRole('menuitemcheckbox', { name: 'Grid' }).getAttribute('aria-checked')).toBe('true');
  });

  it('a plain item has no aria-checked', () => {
    render(<Menu trigger="M" items={[{ id: 'a', label: 'A' }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'M' }));
    expect(screen.getByRole('menuitem').hasAttribute('aria-checked')).toBe(false);
  });

  it('link items are real links with role menuitem; selecting one runs onSelect and closes', () => {
    const onSelect = vi.fn();
    render(<Menu trigger="Go" items={[{ id: 'l', label: 'Docs', href: '/docs', onSelect }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    const link = screen.getByRole('menuitem', { name: 'Docs' });
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe('/docs');
    fireEvent.click(link);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('Space activates a focused link item like Enter does', () => {
    render(<Menu trigger="Go" items={[{ id: 'l', label: 'Docs', href: '/docs' }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    const link = screen.getByRole('menuitem', { name: 'Docs' });
    const click = vi.fn((e: Event) => { e.preventDefault(); });
    link.addEventListener('click', click);
    fireEvent.keyDown(link, { key: ' ' });
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('a disabled link item is not a link', () => {
    render(<Menu trigger="Go" items={[{ id: 'l', label: 'Docs', href: '/docs', disabled: true }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(screen.getByRole('menuitem', { name: 'Docs' }).hasAttribute('href')).toBe(false);
  });

  it('separators are role=separator, are not items, and are skipped by the arrows', () => {
    render(
      <Menu
        trigger="M"
        items={[
          { id: 'a', label: 'A' },
          { id: 's', type: 'separator' },
          { id: 'b', label: 'B' },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'M' }));
    expect(screen.getByRole('separator')).not.toBeNull();
    expect(screen.getAllByRole('menuitem')).toHaveLength(2);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'B' }));
  });

  it('touch makes the items and the trigger 44px high', () => {
    render(<Menu trigger="M" touch items={[{ id: 'a', label: 'A' }]} />);
    expect(screen.getByRole('button', { name: 'M' }).className).toContain('dz-btn-touch');
    fireEvent.click(screen.getByRole('button', { name: 'M' }));
    expect(screen.getByRole('menuitem').className).toContain('dz-menu-item-touch');
  });
});
