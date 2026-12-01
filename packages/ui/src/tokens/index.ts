// Tokens, Inter and the global base. Import once per app: `import '@dozor/ui/tokens'`.
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import './tokens.css';
import './base.css';

export type Theme = 'dark' | 'light';

/** The attribute of <html> for a theme (dark is the default and has none). Pure: use it when rendering `<html>` on the server. */
export function themeAttributes(theme: Theme): { 'data-theme'?: 'light' } {
  return theme === 'light' ? { 'data-theme': 'light' } : {};
}

/** Sets the theme on an element (default: <html>). Does nothing, and does not throw, where there is no document (the server). */
export function applyTheme(theme: Theme, root?: HTMLElement): void {
  const target = root ?? (typeof document === 'undefined' ? undefined : document.documentElement);
  if (target === undefined) return;
  if (theme === 'light') target.setAttribute('data-theme', 'light');
  else target.removeAttribute('data-theme');
}
