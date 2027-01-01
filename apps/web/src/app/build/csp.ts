// Build-time CSP: "strict, CSP-friendly output". Everything the page runs or loads comes from its own origin as files, EXCEPT one
// inline script, the theme snippet of index.html, which must run before the first paint or the page flashes the wrong theme.
// It is allowed by its SHA-256 hash, not by 'unsafe-inline': any other inline script (an injected one) stays blocked, and a change to
// the snippet changes the hash in the same build. The build FAILS if there is more than one inline script.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openingScript } from '../../../../../packages/ui/src/loader/startup.ts';
import { loaderHtml } from '../../../../../packages/ui/src/loader/markup.ts';
import type { Plugin } from 'vite';

const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)([^>]*)>([\s\S]*?)<\/script>/gi;

/** Contents of the inline (no src) scripts of an HTML document, byte for byte as the browser will hash them. */
export function inlineScripts(html: string): string[] {
  return [...html.matchAll(INLINE_SCRIPT)].flatMap((m) => (m[2] === undefined ? [] : [m[2]]));
}

export function sha256Source(content: string): string {
  return `'sha256-${createHash('sha256').update(content, 'utf8').digest('base64')}'`;
}

export interface CspOptions {
  /** Directives that a <meta> element cannot carry (frame-ancestors, report-uri) are only part of the header form. */
  forHeader: boolean;
}

export function buildCsp(scriptHashes: readonly string[], options: CspOptions): string {
  const directives = [
    "default-src 'none'",
    `script-src 'self' ${scriptHashes.join(' ')}`.trim(),
    // CSS is linked files; React sets inline styles through the CSSOM, which style-src does not block.
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:",
    // site.webmanifest (T-483): default-src 'none' would block it
    "manifest-src 'self'",
    // API and WebSocket are on the same origin (dev proxy and production reverse proxy alike).
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    ...(options.forHeader ? ["frame-ancestors 'none'"] : []),
  ];
  return directives.join('; ');
}

/** Hash sources of the inline scripts of a FINAL html document (what the browser will get). */
export function hashesOf(html: string): string[] {
  return inlineScripts(html).map(sha256Source);
}

/**
 * Adds the CSP meta to index.html and, after the files are written, the full header form to `csp.txt` next to it (for the reverse
 * proxy). The header form is computed from the WRITTEN index.html, so it can never disagree with what is served. Build only.
 */
export function cspPlugin(): Plugin {
  let outDir = '';
  return {
    name: 'dozor-csp',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        // The isolated static demo shares this document. Expand before hashing.
        const kind = html.includes('connect-src \'none\'') ? 'demo' : 'panel';
        html = html.replace('/* opening-loader */', () => openingScript)
          .replace('<div id="opening-loader"></div>', () => loaderHtml(kind));
        const scripts = inlineScripts(html);
        if (scripts.length > 1) throw new Error(`CSP: ${scripts.length} inline scripts in index.html, only the theme snippet is allowed`);
        const meta = `<meta http-equiv="Content-Security-Policy" content="${buildCsp(hashesOf(html), { forHeader: false })}" />`;
        // right after the charset declaration, which must stay within the first 1024 bytes
        return html.replace(/(<meta charset[^>]*>)/i, `$1
    ${meta}`);
      },
    },
    writeBundle(options) {
      const dir = options.dir === undefined ? outDir : resolve(options.dir);
      const html = readFileSync(join(dir, 'index.html'), 'utf8');
      const hashes = hashesOf(html);
      if (!html.includes(buildCsp(hashes, { forHeader: false }))) this.error('CSP: the meta policy of index.html does not match its inline scripts');
      writeFileSync(join(dir, 'csp.txt'), `${buildCsp(hashes, { forHeader: true })}
`);
    },
  };
}
