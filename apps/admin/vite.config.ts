// Operator panel (apps/admin): a SEPARATE ORIGIN from the tenant panel (apps/web).
//
// Origin and ports
//   dev:      http://127.0.0.1:5174 (strict: it fails instead of moving to another port; apps/web owns vite's default 5173)
//   preview:  http://127.0.0.1:4174
//   production: its own host (for example admin.<domain>), never a path under the tenant host. Its reverse proxy sends the header form
//   of the CSP from dist/csp.txt and routes /api/admin/* to the API. That proxy MUST send on EVERY response (not only index.html): the
//   CSP from dist/csp.txt (it includes frame-ancestors 'none'), X-Content-Type-Options: nosniff, Referrer-Policy: no-referrer and
//   X-Frame-Options: DENY.
// API in dev: /api (REST) is proxied to DOZOR_API_ORIGIN (default http://127.0.0.1:3000), so the browser sees one origin and needs no
//   CORS. The proxy drops the Cookie request header and the Set-Cookie response header: on one host the browser sends cookies to every
//   port, so without this a tenant session of apps/web (on 127.0.0.1:5173) would reach the operator API and the other way round.
//   There is NO /ws proxy on purpose: the panel opens no WebSocket, and a vite websocket upgrade bypasses the cookie stripping above
//   (only proxyReqWs fires, and the 101 headers go to the browser unfiltered), so a /ws route would forward the tenant cookie.
//   Add one only together with its own proxyReqWs handling.
// Nothing is shared with apps/web
//   - localStorage / sessionStorage are per origin, and a different port or host is a different origin. This app writes to neither
//     (the operator credential lives in memory only, src/auth/credential.ts) and has no storage key, in particular not `dozor.theme`.
//   - This app sets and reads no cookie. In production the two apps are on different hosts and the tenant cookie is host-only
//     (no Domain attribute), so it is not sent here.
// Security headers
//   - The build adds a CSP meta to index.html and writes the full header form to dist/csp.txt: default-src 'none', script-src 'self'
//     with NO inline allowance and no hash (the page has no inline script, the build fails if one appears), style-src 'self',
//     connect-src 'self' (the API is the same origin), frame-ancestors 'none' (header form only; a meta cannot carry it).
//   - dev and preview send frame-ancestors 'none', nosniff, no-referrer and X-Frame-Options DENY as headers. The full CSP is not
//     applied in dev: vite's HMR client needs an inline script and a websocket.
import react from '@vitejs/plugin-react';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin, type ProxyOptions } from 'vite';
import { assertNoInlineScript, buildCsp } from './src/build/csp.ts';
import { assertProductionBuild } from './src/build/guards.ts';

const apiOrigin = process.env['DOZOR_API_ORIGIN'] ?? 'http://127.0.0.1:3000';

function cspPlugin(): Plugin {
  let outDir = '';
  return {
    name: 'dozor-admin-csp',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        assertNoInlineScript(html);
        const meta = `<meta http-equiv="Content-Security-Policy" content="${buildCsp(false)}" />`;
        return html.replace(/(<meta charset[^>]*>)/i, `$1\n    ${meta}`);
      },
    },
    writeBundle(options) {
      const dir = options.dir === undefined ? outDir : resolve(options.dir);
      const html = readFileSync(join(dir, 'index.html'), 'utf8');
      if (!html.includes(buildCsp(false))) this.error('CSP: the meta policy is missing from the written index.html');
      writeFileSync(join(dir, 'csp.txt'), `${buildCsp(true)}\n`);
    },
  };
}

const securityHeaders = {
  'Content-Security-Policy': "frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

/** Proxy of the REST API that never carries cookies in either direction (see the header comment). */
const apiProxy: ProxyOptions = {
  target: apiOrigin,
  changeOrigin: false,
  configure(proxy) {
    proxy.on('proxyReq', (req) => req.removeHeader('cookie'));
    proxy.on('proxyRes', (res) => {
      delete res.headers['set-cookie'];
    });
  },
};

export default defineConfig(({ command, mode }) => {
  assertProductionBuild({ command, mode, nodeEnv: process.env['NODE_ENV'] });
  return {
  plugins: [react(), cspPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    headers: securityHeaders,
    proxy: { '/api': apiProxy },
  },
  preview: { host: '127.0.0.1', port: 4174, strictPort: true, headers: securityHeaders },
  build: { sourcemap: false, cssCodeSplit: true, chunkSizeWarningLimit: 400 },
  };
});
