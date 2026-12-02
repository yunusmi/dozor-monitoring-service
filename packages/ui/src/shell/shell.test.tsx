// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button } from '../button';
import { BottomActions, IconRail, IconRailItem, Sidebar, SidebarItem, TopBar } from './index';

afterEach(cleanup);

describe('Sidebar', () => {
  it('is a named navigation; the active item is aria-current=page', () => {
    render(
      <Sidebar label="Main">
        <SidebarItem href="/" label="Overview" active />
        <SidebarItem href="/inc" label="Incidents" badge="1" />
      </Sidebar>,
    );
    expect(screen.getByRole('navigation', { name: 'Main' })).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Overview' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: /^Incidents/ }).hasAttribute('aria-current')).toBe(false);
  });

  it('without an href it is a button that clicks', () => {
    const onClick = vi.fn();
    render(<SidebarItem label="Theme" onClick={onClick} />);
    fireEvent.click(screen.getByRole('button', { name: 'Theme' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('touch makes the item 44px high', () => {
    render(<SidebarItem label="x" touch />);
    expect(screen.getByRole('button').className).toContain('dz-side-touch');
    expect(readFileSync(join(process.cwd(), 'src/shell/shell.css'), 'utf8')).toMatch(/\.dz-side-touch \{ min-height: 44px/);
  });
});

describe('IconRail', () => {
  it('items are named for assistive technology and are 44x44 in CSS', () => {
    render(<IconRail label="Rail"><IconRailItem icon={<svg />} label="Incidents" href="/i" /></IconRail>);
    expect(screen.getByRole('link', { name: 'Incidents' })).not.toBeNull();
    expect(readFileSync(join(process.cwd(), 'src/shell/shell.css'), 'utf8')).toMatch(/\.dz-rail-item \{[^}]*width: 44px; height: 44px/);
  });

  it('the badge dot comes with text in the name', () => {
    const { container } = render(<IconRailItem icon={<svg />} label="Incidents" badgeLabel="1 open" />);
    expect(screen.getByRole('button', { name: 'Incidents, 1 open' })).not.toBeNull();
    expect(container.querySelector('.dz-rail-dot')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('active rail item is aria-current', () => {
    render(<IconRailItem icon={<svg />} label="Home" active />);
    expect(screen.getByRole('button').getAttribute('aria-current')).toBe('page');
  });
});

describe('TopBar and BottomActions', () => {
  it('TopBar renders leading, title and actions in a banner', () => {
    render(<TopBar leading={<button aria-label="Menu" />} title="Incidents" actions={<button aria-label="Search" />} />);
    expect(screen.getByRole('banner').textContent).toBe('Incidents');
    expect(screen.getByRole('button', { name: 'Menu' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Search' })).not.toBeNull();
  });

  it('BottomActions is a named group of buttons that are 48px in CSS', () => {
    render(<BottomActions label="Incident actions"><Button size="lg">Status</Button><Button size="lg">Resolve</Button></BottomActions>);
    expect(screen.getByRole('group', { name: 'Incident actions' }).querySelectorAll('button')).toHaveLength(2);
    const css = readFileSync(join(process.cwd(), 'src/shell/shell.css'), 'utf8');
    expect(css).toMatch(/\.dz-bottom-actions \.dz-btn \{[^}]*min-height: 48px/);
    expect(css).toContain('safe-area-inset-bottom');
    expect(css).toMatch(/position: sticky; bottom: 0/);
  });
});
