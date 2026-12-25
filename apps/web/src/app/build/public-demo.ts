import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { cspPlugin } from './csp.ts';
import { cssOrderPlugin } from './css-order.ts';

// Separate, build-only entry. Production still uses vite.config.ts and refuses any demo marker.
export default defineConfig(({ command }) => {
  if (command !== 'build') throw new Error('Static demo builds only');
  return {
    envDir: false,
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
