// @vitest-environment jsdom
// Review round 2: the smaller findings, each pinned.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Avatar } from './avatar';
import { ButtonLink } from './button';
import { Checkbox } from './checkbox';
import { Field } from './field';
import { Radio } from './radio';
import { SidebarItem } from './shell';
import { Sparkline } from './sparkline';
import { Tabs } from './tabs';
import { applyTheme, themeAttributes } from './theme';
import { ToastProvider, useToast } from './toast';
import * as tokens from './tokens';

afterEach(cleanup);

const css = (file: string): string => readFileSync(join(process.cwd(), 'src', file), 'utf8');

describe('N2: Avatar keeps its `active` prop (T-027 uses it)', () => {
  it('active adds the accent outline class, and it combines with tone and size', () => {
    render(<Avatar name="Аня К" active tone="neutral" size="lg" decorative />);
    const cls = document.querySelector('.dz-avatar')?.className ?? '';
    expect(cls).toContain('dz-avatar-active');
    expect(cls).toContain('dz-avatar-neutral');
    expect(cls).toContain('dz-avatar-lg');
    expect(css('avatar/avatar.css')).toMatch(/\.dz-avatar-active \{ box-shadow: 0 0 0 1px var\(--color-accent\); \}/);
  });

  it('is not active by default', () => {
    render(<Avatar name="Аня К" />);
    expect(screen.getByRole('img').className).not.toContain('dz-avatar-active');
  });
});

describe('toast: tone and a late show()', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function Fire({ options }: { options?: { tone: 'problem' | 'success' } }) {
    const toast = useToast();
    return <button onClick={() => { toast.show('msg', options); }}>go</button>;
  }

  it('success shows the check-circle, problem a different (warning) icon', () => {
    const { rerender } = render(<ToastProvider><Fire /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    const success = document.querySelector('.dz-toast-icon')?.innerHTML ?? '';
    cleanup();
    render(<ToastProvider><Fire options={{ tone: 'problem' }} /></ToastProvider>);
    fireEvent.click(screen.getByText('go'));
    const problem = document.querySelector('.dz-toast-icon')?.innerHTML ?? '';
    expect(success).not.toBe('');
    expect(problem).not.toBe('');
    expect(problem).not.toBe(success);
    void rerender;
  });

  it('show() after the provider unmounted starts no timer and changes nothing', () => {
    let api: { show: (m: string) => void } | undefined;
    function Grab() {
      api = useToast();
      return null;
    }
    const { unmount } = render(<ToastProvider><Grab /></ToastProvider>);
    unmount();
    act(() => { api?.show('late'); });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('under StrictMode a toast still shows and goes away after its time', () => {
    render(<StrictMode><ToastProvider><Fire /></ToastProvider></StrictMode>);
    fireEvent.click(screen.getByText('go'));
    expect(document.querySelectorAll('.dz-toast')).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(2400); });
    expect(document.querySelectorAll('.dz-toast')).toHaveLength(0);
  });
});

describe('ButtonLink disabled', () => {
  it('has no href (a middle click or "open in a new tab" cannot navigate), keeps the link role and aria-disabled', () => {
    render(<ButtonLink href="/x" disabled>Open</ButtonLink>);
    const a = screen.getByRole('link', { name: 'Open' });
    expect(a.hasAttribute('href')).toBe(false);
    expect(a.getAttribute('aria-disabled')).toBe('true');
  });

  it('enabled keeps its href', () => {
    render(<ButtonLink href="/x">Open</ButtonLink>);
    expect(screen.getByRole('link').getAttribute('href')).toBe('/x');
  });
});

describe('Checkbox and Radio inside a Field keep their own text in the name', () => {
  it('the name is the Field label and the checkbox text', () => {
    render(<Field label="Copy" hint="h">{(c) => <Checkbox {...c} label="Rules" />}</Field>);
    expect(screen.getByRole('checkbox', { name: 'Copy Rules' })).not.toBeNull();
  });

  it('the same for a radio', () => {
    render(<Field label="Channel">{(c) => <Radio {...c} name="n" label="Telegram" />}</Field>);
    expect(screen.getByRole('radio', { name: 'Channel Telegram' })).not.toBeNull();
  });

  it('outside a Field the name is just the text, and no aria-labelledby is set', () => {
    render(<Checkbox label="Rules" />);
    expect(screen.getByRole('checkbox', { name: 'Rules' }).hasAttribute('aria-labelledby')).toBe(false);
  });
});

describe('SidebarItem badgeLabel', () => {
  it('a bare badge is read after the name; with badgeLabel the meaning is read instead of the bare number', () => {
    const { rerender } = render(<SidebarItem href="/i" label="Incidents" badge="1" />);
    expect(screen.getByRole('link').textContent).toBe('Incidents1');
    rerender(<SidebarItem href="/i" label="Incidents" badge="1" badgeLabel="1 open" />);
    expect(document.querySelector('.dz-side-badge')?.getAttribute('aria-hidden')).toBe('true');
    expect(document.querySelector('.dz-sr-only')?.textContent).toBe('1 open');
  });

  it('passes rest props and the aria-label through', () => {
    render(<SidebarItem href="/i" label="Incidents" data-x="1" aria-label="Open incidents" />);
    const a = screen.getByRole('link', { name: 'Open incidents' });
    expect(a.getAttribute('data-x')).toBe('1');
  });
});

describe('Tabs ids are built from the position', () => {
  it('a tab id with spaces and quotes does not break aria-controls or aria-labelledby', () => {
    render(
      <Tabs
        label="t"
        value={'a b "c"'}
        onChange={() => undefined}
        items={[{ id: 'a b "c"', label: 'A', panel: 'pa' }, { id: 'x y', label: 'B', panel: 'pb' }]}
      />,
    );
    const tab = screen.getByRole('tab', { name: 'A' });
    const panel = screen.getByRole('tabpanel');
    expect(tab.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('aria-labelledby')).toBe(tab.id);
    expect(/\s/.test(tab.id) || /\s/.test(panel.id)).toBe(false);
  });
});

describe('Sparkline on a very long series', () => {
  it('does not overflow the stack (no Math.min(...values))', () => {
    const values = Array.from({ length: 300_000 }, (_, i) => i % 100);
    expect(() => render(<Sparkline values={values} label="long" />)).not.toThrow();
    expect(document.querySelector('path')).not.toBeNull();
  });
});

describe('theme helpers have their own entry', () => {
  it('@dozor/ui/theme exports them without the global CSS, and tokens re-exports the same functions', () => {
    expect(readFileSync(join(process.cwd(), 'src/theme/index.ts'), 'utf8')).not.toMatch(/\.css'|fontsource/);
    expect(tokens.applyTheme).toBe(applyTheme);
    expect(tokens.themeAttributes).toBe(themeAttributes);
  });

  it('applyTheme sets and removes the attribute on an element', () => {
    const el = document.createElement('div');
    applyTheme('light', el);
    expect(el.getAttribute('data-theme')).toBe('light');
    applyTheme('dark', el);
    expect(el.hasAttribute('data-theme')).toBe(false);
  });
});

describe('css details of round 2', () => {
  it('the toggle row is at least 24px high without touch', () => {
    expect(css('toggle/toggle.css')).toMatch(/\.dz-toggle \{[^}]*min-height: 24px/);
  });

  it('the sidebar and the rail do not shrink', () => {
    expect(css('shell/shell.css')).toMatch(/\.dz-sidebar, \.dz-rail \{ flex: none; \}/);
  });

  it('the card content is not a box of its own and the dialog body spaces its parts 14px apart', () => {
    expect(css('card/card.css')).toMatch(/\.dz-card-content \{ display: contents; \}/);
    expect(css('dialog/dialog.css')).toMatch(/\.dz-dialog-body \{[^}]*flex-direction: column; gap: 14px/);
  });
});
