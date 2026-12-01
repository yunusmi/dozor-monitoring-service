import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { budgetPlugin, type Budget } from './src/app/build/budget.ts';
import { cspPlugin } from './src/app/build/csp.ts';

/** Gzip budget of a production build (see src/app/build/budget.ts); raise it deliberately, in review, never to make a build pass. */
const BUDGET: Budget = { initialJs: 200 * 1024, initialCss: 30 * 1024, anyChunk: 200 * 1024 };

// The API (REST under /api, WebSocket under /ws) runs separately in development; the browser sees one origin, so the cookie
// session is same-site and there is no CORS. DOZOR_API_ORIGIN overrides the address of the local API.
const apiOrigin = process.env['DOZOR_API_ORIGIN'] ?? 'http://127.0.0.1:3000';

/**
 * WORKAROUND for packages/ui (not this task's zone, reported): the header comment of tokens/tokens.css names a path with a star and a slash in a row
 * (the ds folder glob), which ends the comment early. The rest of the comment then glues itself to the next selector, so the whole `:root {...}` rule with every
 * token is thrown away by the browser and by the minifier (the page renders unstyled). Remove this plugin when the comment is fixed.
 */
function fixKitTokensComment(): Plugin {
  return {
    name: 'dozor-fix-kit-tokens-comment',
    enforce: 'pre',
    transform(code, id) {
      if (!/packages[\/]ui[\/]src[\/]tokens[\/]tokens\.css$/.test(id.split('?')[0] ?? '')) return null;
      return code.replace('designs/_ds/*/styles.css', 'designs/_ds/<name>/styles.css');
    },
  };
}

export default defineConfig({
  plugins: [fixKitTokensComment(), react(), cspPlugin(), budgetPlugin(BUDGET)],
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': { target: apiOrigin, changeOrigin: false },
      '/ws': { target: apiOrigin, ws: true, changeOrigin: false },
    },
  },
  preview: { host: '127.0.0.1' },
  build: {
    // Hashed file names (the Vite default) make assets cacheable for a year; index.html is the only file that must not be cached.
    sourcemap: false,
    cssCodeSplit: true,
    chunkSizeWarningLimit: 400,
  },
});
