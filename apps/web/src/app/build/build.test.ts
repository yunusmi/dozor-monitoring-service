import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { Plugin } from 'vite';
import { describe, expect, it } from 'vitest';
import configFactory from '../../../vite.config';
import { checkBudget, measure, type Budget, type OutputItem } from './budget';
import { buildCsp, cspPlugin, inlineScripts, LOADER_CSS, sha256Source } from './csp';

const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');

/** The resolved object of the config for a given command and mode (the config is a function of them since the demo guard). */
function resolveConfig(command: 'build' | 'serve' = 'build', mode = 'production') {
  const result = typeof configFactory === 'function' ? configFactory({ command, mode, isSsrBuild: false, isPreview: false }) : configFactory;
  if (result instanceof Promise) throw new Error('the config must be synchronous');
  return result;
}
const config = resolveConfig();

describe('CSP of the build', () => {
  it('finds inline scripts only (a script with src is not inline), byte for byte', () => {
    expect(inlineScripts('<script src="/a.js"></script><script type="module" src="/b.js"></script>')).toEqual([]);
    expect(inlineScripts('<script>a()</script> <script src="x"></script><SCRIPT type="text/javascript"> b() </SCRIPT>')).toEqual(['a()', ' b() ']);
  });

  it('the hash is SHA-256 base64 of the exact script text', () => {
    const text = '\n  var x = 1;\n';
    expect(sha256Source(text)).toBe(`'sha256-${createHash('sha256').update(text).digest('base64')}'`);
  });

  it('the policy allows scripts from self and the hash, never unsafe-inline or unsafe-eval', () => {
    const csp = buildCsp([sha256Source('x')], { forHeader: true });
    expect(csp).toContain("script-src 'self' 'sha256-");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(buildCsp([], { forHeader: false })).not.toContain('frame-ancestors');
  });

  it('the plugin puts a meta CSP with the hash of the index.html theme snippet and refuses a second inline script', () => {
    const [loader, policy] = cspPlugin();
    expect(loader.transformIndexHtml).toMatchObject({ order: 'pre' });
    expect(policy.transformIndexHtml).toMatchObject({ order: 'post' });
    const handler = (h: string): string => htmlHandler(policy)(htmlHandler(loader)(h));
    const out = handler(html);
    const [snippet] = inlineScripts(out);
    expect(inlineScripts(out)).toHaveLength(1);
    expect(snippet).toContain('dozor.loader');
    expect(out).toContain('Панель управления');
    expect(handler(html.replace('<head>', "<head><meta content=\"connect-src 'none'\">"))).toContain('Демо');
    expect(out).toContain('http-equiv="Content-Security-Policy"');
    expect(out).toContain(sha256Source(snippet ?? ''));
    expect(out).not.toContain('unsafe-inline');
    expect(() => handler(`${html}<script>evil()</script>`)).toThrow(/2 inline scripts/);
  });

  // Review I-1: a link outside the Vite root is a 404 on the dev server (and so on the e2e stand). The source keeps no link; the build
  // adds it before Vite's HTML processing, so it turns into a hashed head asset.
  it('the loader stylesheet is linked by the build only, in the head, as a file Vite can resolve', () => {
    expect(html).not.toContain('loader.css');
    const [loader] = cspPlugin();
    expect(loader.apply).toBe('build');
    const out = htmlHandler(loader)(html);
    const link = `<link rel="stylesheet" href="${LOADER_CSS}" />`;
    expect(out.indexOf(link)).toBeGreaterThan(-1);
    expect(out.indexOf(link)).toBeLessThan(out.indexOf('</head>'));
    expect(existsSync(join(process.cwd(), LOADER_CSS))).toBe(true);
  });
});

function htmlHandler(plugin: Plugin): (html: string) => string {
  const transform = plugin.transformIndexHtml;
  if (typeof transform !== 'object' || transform === null || !('handler' in transform)) throw new Error('plugin shape');
  return transform.handler as (html: string) => string;
}

describe('csp.txt and the kit workaround', () => {
  it('the header form is computed from the written index.html and adds frame-ancestors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dozor-t027-csp-'));
    const [loader, plugin] = cspPlugin();
    const final = htmlHandler(plugin)(htmlHandler(loader)(html));
    expect(final.indexOf('<meta charset')).toBeLessThan(final.indexOf('Content-Security-Policy'));
    writeFileSync(join(dir, 'index.html'), final);
    const errors: string[] = [];
    const write = plugin.writeBundle as unknown as (this: { error(m: string): void }, o: { dir: string }) => void;
    write.call({ error: (m) => errors.push(m) }, { dir });
    const header = readFileSync(join(dir, 'csp.txt'), 'utf8');
    expect(errors).toEqual([]);
    expect(header).toContain("frame-ancestors 'none'");
    expect(header).toContain(sha256Source(inlineScripts(final)[0] ?? ''));
  });

  // T-026 fixed the comment of the kit's tokens.css; the workaround plugin of this config is gone. If the comment breaks again the
  // whole `:root` rule is lost and the page renders unstyled, so the real file is checked here.
  it('the kit tokens.css has no comment that ends early (every token rule survives) and the config has no workaround plugin', () => {
    const css = readFileSync(join(process.cwd(), '../../packages/ui/src/tokens/tokens.css'), 'utf8');
    const firstEnd = css.indexOf('*/');
    expect(css.slice(firstEnd + 2).trimStart().startsWith(':root')).toBe(true);
    const names = (config.plugins ?? []).flat().map((p) => (p !== null && typeof p === 'object' && 'name' in p ? p.name : ''));
    expect(names.some((n) => n.includes('fix-kit'))).toBe(false);
  });
});

describe('bundle budget', () => {
  const item = (fileName: string, gzipBytes: number, extra: Partial<OutputItem> = {}): OutputItem => ({
    fileName, kind: 'js', gzipBytes, isEntry: false, imports: [], css: [], ...extra,
  });
  const budget: Budget = { initialJs: 1000, initialCss: 100, anyChunk: 800 };

  it('counts the entry chunk and everything it imports statically, not lazy chunks', () => {
    const items = [
      item('entry.js', 300, { isEntry: true, imports: ['vendor.js'], css: ['a.css'] }),
      item('vendor.js', 500, { imports: ['deep.js'] }),
      item('deep.js', 100),
      item('lazy-feature.js', 700),
      item('a.css', 50, { kind: 'css' }),
      item('unused.css', 5000, { kind: 'css' }),
    ];
    const m = measure(items);
    expect(m.initialJs).toBe(900);
    expect(m.initialCss).toBe(50);
    expect(m.largestChunk).toEqual({ name: 'lazy-feature.js', bytes: 700 });
    expect(checkBudget(items, budget)).toEqual([]);
  });

  it('exactly at the limit passes, one byte over fails, per metric', () => {
    expect(checkBudget([item('e.js', 1000, { isEntry: true })], { ...budget, anyChunk: 1000 })).toEqual([]);
    expect(checkBudget([item('e.js', 1001, { isEntry: true })], { ...budget, anyChunk: 2000 })[0]).toMatch(/initial JS/);
    expect(checkBudget([item('e.js', 10, { isEntry: true, css: ['c.css'] }), item('c.css', 101, { kind: 'css' })], budget)[0]).toMatch(/initial CSS/);
    expect(checkBudget([item('e.js', 10, { isEntry: true }), item('big.js', 801)], budget)[0]).toMatch(/chunk big.js/);
  });

  it('handles shared chunks once and cycles without hanging', () => {
    const items = [
      item('e.js', 10, { isEntry: true, imports: ['a.js', 'b.js'] }),
      item('a.js', 20, { imports: ['shared.js', 'b.js'] }),
      item('b.js', 30, { imports: ['shared.js', 'a.js'] }),
      item('shared.js', 40),
    ];
    expect(measure(items).initialJs).toBe(100);
  });

  it('a build without an entry measures zero rather than passing by accident of NaN', () => {
    expect(measure([]).initialJs).toBe(0);
    expect(checkBudget([], budget)).toEqual([]);
  });
});

describe('vite.config.ts', () => {
  it('builds without source maps, with hashed assets by default and both guard plugins', () => {
    expect(config).toMatchObject({ build: { sourcemap: false } });
    const names = (config.plugins ?? []).flat().map((p) => (p !== null && typeof p === 'object' && 'name' in p ? p.name : ''));
    expect(names).toContain('dozor-csp');
    expect(names).toContain('dozor-opening-loader');
    expect(names).toContain('dozor-budget');
    expect(config.build).not.toHaveProperty('rollupOptions.output.entryFileNames');
  });

  it('proxies /api and the /ws WebSocket to the local API and listens on loopback only', () => {
    const proxy = config.server?.proxy ?? {};
    expect(Object.keys(proxy).sort()).toEqual(['/api', '/ws']);
    expect(proxy['/ws']).toMatchObject({ ws: true });
    expect(config.server?.host).toBe('127.0.0.1');
    expect(config.preview?.host).toBe('127.0.0.1');
  });
});
