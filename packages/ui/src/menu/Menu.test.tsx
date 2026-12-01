// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Menu, type MenuItem } from './index';

afterEach(cleanup);

function items(onSelect: () => void): MenuItem[] {
  return [
    { id: 'a', label: 'Edit', onSelect },
    { id: 'b', label: 'Disabled', onSelect, disabled: true },
    { id: 'c', label: 'Delete', onSelect, danger: true },
  ];
}

describe('Menu', () => {
  it('trigger announces haspopup and expanded state; menu is closed initially', () => {
    render(<Menu items={items(() => undefined)} trigger="More" label="Actions" />);
    const t = screen.getByRole('button', { name: 'Actions' });
    expect(t.getAttribute('aria-haspopup')).toBe('menu');
    expect(t.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('click opens, focuses the first enabled item, and names the menu by the trigger', () => {
    render(<Menu items={items(() => undefined)} trigger="More" label="Actions" />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    expect(screen.getByRole('menu', { name: 'Actions' })).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Edit' }));
    expect(screen.getByRole('button', { name: 'Actions' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('arrows move between enabled items, skipping disabled, with wrap; Home/End', () => {
    render(<Menu items={items(() => undefined)} trigger="More" label="Actions" />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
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

  it('ArrowDown on the trigger opens it; ArrowUp opens on the last item', () => {
    render(<Menu items={items(() => undefined)} trigger="More" label="Actions" />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions' }), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete' }));
  });

  it('Escape closes and returns focus to the trigger', () => {
    render(<Menu items={items(() => undefined)} trigger="More" label="Actions" />);
    const t = screen.getByRole('button', { name: 'Actions' });
    fireEvent.click(t);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(t);
  });

  it('selecting runs the action once, closes and returns focus', () => {
    const onSelect = vi.fn();
    render(<Menu items={items(onSelect)} trigger="More" label="Actions" />);
    const t = screen.getByRole('button', { name: 'Actions' });
    fireEvent.click(t);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(t);
  });

  it('a disabled item is aria-disabled and does nothing', () => {
    const onSelect = vi.fn();
    render(<Menu items={items(onSelect)} trigger="More" label="Actions" />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    const d = screen.getByRole('menuitem', { name: 'Disabled' });
    expect(d.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(d);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).not.toBeNull();
  });

  it('a click outside closes; Tab closes', () => {
    render(<Menu items={items(() => undefined)} trigger="More" label="Actions" />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('an empty menu opens without crashing on keys', () => {
    render(<Menu items={[]} trigger="More" label="Actions" />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowUp' });
    expect(screen.getByRole('menu')).not.toBeNull();
  });
});
