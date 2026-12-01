import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inlineScripts } from '../build/csp';
import { THEME_STORAGE_KEY, ThemeProvider, useTheme } from './ThemeProvider';

afterEach(cleanup);
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

function Probe() {
  const { theme, toggle, setTheme } = useTheme();
  return (
    <>
      <p data-testid="theme">{theme}</p>
      <button onClick={toggle}>toggle</button>
      <button onClick={() => { setTheme('dark'); }}>dark</button>
    </>
  );
}

const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
function runSnippet(): void {
  // The way a browser runs it: as an inline <script> element (jsdom executes it synchronously).
  const el = document.createElement('script');
  el.textContent = snippet();
  document.head.append(el);
  el.remove();
}

const snippet = (): string => {
  const [code] = inlineScripts(html);
  if (code === undefined) throw new Error('no inline theme script');
  return code;
};

describe('ThemeProvider', () => {
  it('is dark by default and carries no attribute (the UI kit default)', () => {
    render(<ThemeProvider><Probe /></ThemeProvider>);
    expect(screen.getByTestId('theme').textContent).toBe('dark');
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });

  it('toggles data-theme and stores only the word "light" or "dark"', () => {
    render(<ThemeProvider><Probe /></ThemeProvider>);
    fireEvent.click(screen.getByText('toggle'));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    fireEvent.click(screen.getByText('toggle'));
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(Object.keys(localStorage)).toEqual([THEME_STORAGE_KEY]);
  });

  it('starts from the attribute the inline snippet already set, so React and the first paint agree', () => {
    document.documentElement.setAttribute('data-theme', 'light');
    render(<ThemeProvider><Probe /></ThemeProvider>);
    expect(screen.getByTestId('theme').textContent).toBe('light');
  });

  it('a blocked localStorage does not stop the switch', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    try {
      render(<ThemeProvider><Probe /></ThemeProvider>);
      fireEvent.click(screen.getByText('toggle'));
      expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    } finally {
      spy.mockRestore();
    }
  });

  it('follows a change made in another tab (storage event), and ignores other keys and garbage values', () => {
    render(<ThemeProvider><Probe /></ThemeProvider>);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'light' })); });
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(screen.getByTestId('theme').textContent).toBe('light');
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: 'dark' })); });
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'purple' })); });
    expect(screen.getByTestId('theme').textContent).toBe('light');
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'dark' })); });
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });

  it('useTheme outside the provider is a programming error', () => {
    expect(() => render(<Probe />)).toThrow(/ThemeProvider/);
  });
});

describe('the no-flash snippet of index.html', () => {
  it('sets data-theme="light" before React runs when the stored choice is light', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    runSnippet();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('leaves the default (dark) for nothing, "dark", or garbage', () => {
    for (const stored of [null, 'dark', 'purple', '']) {
      document.documentElement.removeAttribute('data-theme');
      localStorage.clear();
      if (stored !== null) localStorage.setItem(THEME_STORAGE_KEY, stored);
      runSnippet();
      expect(document.documentElement.hasAttribute('data-theme'), String(stored)).toBe(false);
    }
  });

  it('does not throw when storage is blocked', () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    try {
      expect(() => { runSnippet(); }).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it('uses the same storage key as the provider, and it is the only inline script', () => {
    expect(snippet()).toContain(`'${THEME_STORAGE_KEY}'`);
    expect(inlineScripts(html)).toHaveLength(1);
  });
});
