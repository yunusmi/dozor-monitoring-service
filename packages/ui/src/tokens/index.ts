// Tokens, Inter and the global base. Import once per app: `import '@dozor/ui/tokens'`.
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import './tokens.css';
import './base.css';

export type Theme = 'dark' | 'light';

/** Sets the theme on <html>; dark is the default and carries no attribute. Call in the browser only. */
export function applyTheme(theme: Theme, root: HTMLElement = document.documentElement): void {
  if (theme === 'light') root.setAttribute('data-theme', 'light');
  else root.removeAttribute('data-theme');
}
