import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { cspPlugin } from './csp.ts';
import { cssOrderPlugin } from './css-order.ts';
import { DEMO_DATA_DEFINE } from './demo-guard.ts';

// Separate, build-only entry. Production still uses vite.config.ts and refuses any demo marker, demo module and this define.
// The define is the ONE switch of the fake sources (app/demo/env.d.ts): every screen brings its fake instead of the API.
export default defineConfig(({ command }) => {
  if (command !== 'build') throw new Error('Static demo builds only');
  return {
    envDir: false,
    define: { [DEMO_DATA_DEFINE]: 'true' },
    publicDir: 'public',
    build: { outDir: 'demo/dist', sourcemap: false },
    plugins: [
      react(),
      {
        name: 'dozor-isolated-preview',
        transformIndexHtml: {
          order: 'pre',
          handler(html) {
            if (!html.includes('/src/main.tsx')) throw new Error('Missing production entry');
            return html.replace('/src/main.tsx', '/src/app/demo/static.tsx')
              .replace('<head>', `<head>
    <meta http-equiv="Content-Security-Policy" content="connect-src 'none'; form-action 'none'; object-src 'none'" />
    <meta name="robots" content="noindex,nofollow" />`);
          },
        },
      },
      cspPlugin(),
      cssOrderPlugin(),
    ],
  };
});
