// Test support (not part of the kit): runs a page in the Chromium that Playwright installed, headless, by the browser binary itself
// (no package, no download). The browser is a real CSS and layout engine, so computed values are checked where jsdom cannot.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const BINARIES = [
  'chrome-win64/chrome.exe',
  'chrome-win/chrome.exe',
  'chrome-linux64/chrome',
  'chrome-linux/chrome',
  'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
  'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
];

export function chromiumPath(): string {
  const roots = [
    process.env['PLAYWRIGHT_BROWSERS_PATH'],
    process.env['LOCALAPPDATA'] === undefined ? undefined : join(process.env['LOCALAPPDATA'], 'ms-playwright'),
    join(homedir(), '.cache', 'ms-playwright'),
    join(homedir(), 'Library', 'Caches', 'ms-playwright'),
  ];
  for (const root of roots) {
    if (root === undefined || !existsSync(root)) continue;
    const builds = readdirSync(root).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const build of builds) {
      for (const rel of BINARIES) {
        const candidate = join(root, build, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  // not a skip: a missing browser is a red test (skipped tests are red in this repository anyway)
  throw new Error('Chromium of Playwright was not found (looked in PLAYWRIGHT_BROWSERS_PATH and the default ms-playwright folders)');
}

/** A folder of our own in the OS temp directory. */
export function workDir(name: string): string {
  const dir = join(tmpdir(), 'dozor-ui-t026', name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function fontCss(): string {
  const root = join(process.cwd(), 'node_modules', '@fontsource', 'inter');
  const base = pathToFileURL(join(root, 'files')).href;
  return ['400', '500', '600', '700']
    .map((w) => readFileSync(join(root, `${w}.css`), 'utf8').replaceAll('./files/', `${base}/`))
    .join('\n');
}

const COMPONENT_CSS_ORDER = ['tokens/tokens.css', 'tokens/base.css'];

/** Every stylesheet of the kit, in the order the apps would load them (tokens first). */
export function kitCss(): string {
  const src = join(process.cwd(), 'src');
  const all = (readdirSync(src, { recursive: true, encoding: 'utf8' })).filter((f) => f.endsWith('.css')).map((f) => f.replaceAll('\\', '/'));
  const rest = all.filter((f) => !COMPONENT_CSS_ORDER.includes(f)).sort();
  return [...COMPONENT_CSS_ORDER, ...rest].map((f) => readFileSync(join(src, f), 'utf8')).join('\n');
}

export interface PageOptions {
  theme?: 'dark' | 'light';
  body: string;
  /** Runs in the page after load; its return value (JSON-able) is what `runPage` returns. */
  script?: string;
  /** Inline the Inter font files so a screenshot looks like the product. */
  fonts?: boolean;
  extraCss?: string;
  /** Extra Chromium switches, e.g. --force-prefers-reduced-motion. */
  args?: string[];
}

export function pageHtml({ theme = 'dark', body, script, fonts = false, extraCss = '' }: PageOptions): string {
  const attr = theme === 'light' ? ' data-theme="light"' : '';
  const run =
    script === undefined
      ? ''
      : `<script>
(function () {
  var out = document.createElement('script');
  out.type = 'application/json';
  out.id = '__out';
  try { out.textContent = JSON.stringify((function () { ${script} })()); }
  catch (e) { out.textContent = JSON.stringify({ __error: String(e && e.stack || e) }); }
  document.body.appendChild(out);
})();
</script>`;
  return `<!doctype html><html${attr}><head><meta charset="utf-8"><style>${fonts ? fontCss() : ''}\n${kitCss()}\n${extraCss}</style></head><body>${body}${run}</body></html>`;
}

function launch(file: string, extra: string[]): string {
  return execFileSync(
    chromiumPath(),
    ['--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars', '--force-color-profile=srgb', '--virtual-time-budget=2000', ...extra, pathToFileURL(file).href],
    { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
  );
}

/** Loads the page in Chromium and returns what `script` returned (JSON, untyped: assert it with toEqual). A script error is thrown here. */
export function runPage(name: string, options: PageOptions): unknown {
  const file = join(workDir('pages'), `${name}.html`);
  writeFileSync(file, pageHtml(options));
  const dom = launch(file, ['--dump-dom', ...(options.args ?? [])]);
  const m = /<script type="application\/json" id="__out">([\s\S]*?)<\/script>/.exec(dom);
  if (!m || m[1] === undefined) throw new Error(`page ${name} produced no result`);
  const value: unknown = JSON.parse(m[1]);
  if (typeof value === 'object' && value !== null && '__error' in value) throw new Error(`page script failed: ${String(value.__error)}`);
  return value;
}

/** Writes a PNG of the page. */
export function screenshot(name: string, options: PageOptions, size: { width: number; height: number }): string {
  const dir = workDir('shots');
  const file = join(workDir('pages'), `${name}.html`);
  const out = join(dir, `${name}.png`);
  writeFileSync(file, pageHtml(options));
  launch(file, [`--screenshot=${out}`, `--window-size=${size.width},${size.height}`, ...(options.args ?? [])]);
  if (!existsSync(out)) throw new Error(`screenshot ${name} was not written`);
  return out;
}
