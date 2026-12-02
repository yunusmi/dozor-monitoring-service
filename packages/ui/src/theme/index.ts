// Theme helpers only: no stylesheet is imported here, so an app (or a server render) can use them without pulling in the global CSS.
// `@dozor/ui/tokens` re-exports them for the apps that already import them from there.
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
