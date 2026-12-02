import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';
import { budgetPlugin, type Budget } from './src/app/build/budget.ts';
import { cspPlugin } from './src/app/build/csp.ts';
import { cssOrderPlugin } from './src/app/build/css-order.ts';
import { assertNoDemoSwitches, demoMarkerPlugin } from './src/app/build/demo-guard.ts';

/** Gzip budget of a production build (see src/app/build/budget.ts); raise it deliberately, in review, never to make a build pass. */
const BUDGET: Budget = { initialJs: 200 * 1024, initialCss: 30 * 1024, anyChunk: 200 * 1024 };

// The API (REST under /api, WebSocket under /ws) runs separately in development; the browser sees one origin, so the cookie
// session is same-site and there is no CORS. DOZOR_API_ORIGIN overrides the address of the local API.
const apiOrigin = process.env['DOZOR_API_ORIGIN'] ?? 'http://127.0.0.1:3000';

// Env files are read from the folder of this config (where vite itself looks), not from wherever the command was started.
const configDir = dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ command, mode }) => {
  // A build with the demo mode or the fake session on is refused, whatever NODE_ENV is (vite derives DEV from NODE_ENV, and
  // `NODE_ENV=development vite build --mode demo` would otherwise ship them). The environment is read the way vite reads it.
  assertNoDemoSwitches({ command, mode, env: { ...loadEnv(mode, configDir, 'VITE_'), ...process.env } });
  return {
    // the same folder for the env files of the app itself as for the guard above
    envDir: configDir,
    plugins: [react(), cspPlugin(), cssOrderPlugin(), demoMarkerPlugin(), budgetPlugin(BUDGET)],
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
  };
});
