// Tokens, Inter and the global base. Import once per app: `import '@dozor/ui/tokens'`.
// (The theme helpers live in `@dozor/ui/theme`, which injects no CSS; they are re-exported here for existing callers.)
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import './tokens.css';
import './base.css';

export { applyTheme, themeAttributes, type Theme } from '../theme';
