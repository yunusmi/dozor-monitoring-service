// Test support (not part of the kit): runs a page in the Chromium that Playwright installed, headless, by the browser binary itself
// (no package, no download). The browser is a real CSS and layout engine, so computed values are checked where jsdom cannot.
//
// Hygiene of the harness:
// - every run has its own folder from mkdtemp (never a fixed name in the shared temp folder), removed by cleanupRun() and on exit;
// - every launch has its own profile folder (--user-data-dir), removed right after the launch;
// - the binary comes only from a validated absolute path (PLAYWRIGHT_BROWSERS_PATH must be absolute and not "0"; the binary must
//   resolve to a file inside that folder); builds are compared as numbers, so chromium-1255 beats chromium-999;
// - the browser gets no network (background networking, component updates, sync off; every host name unresolvable);
// - the sandbox stays ON. It is switched off only where it cannot start: running as root on Linux (detected with getuid), or when the
//   browser itself reports that it has no usable sandbox (one retry), or when DZ_CHROMIUM_NO_SANDBOX=1 is set on purpose.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const BINARIES = [
  'chrome-win64/chrome.exe',
  'chrome-win/chrome.exe',
  'chrome-linux64/chrome',
  'chrome-linux/chrome',
  'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
  'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
];

function validRoot(candidate: string | undefined): string | undefined {
  if (candidate === undefined || candidate === '' || candidate === '0' || !isAbsolute(candidate)) return undefined;
  try {
    return statSync(candidate).isDirectory() ? realpathSync(candidate) : undefined;
  } catch {
    return undefined;
  }
}

/** Highest chromium-<number> build first; a name that is not chromium-<digits> is ignored. */
export function sortBuilds(dirs: readonly string[]): string[] {
  return dirs
    .map((d) => ({ d, m: /^chromium-(\d+)$/.exec(d) }))
    .filter((x): x is { d: string; m: RegExpExecArray } => x.m !== null)
    .sort((a, b) => Number(b.m[1]) - Number(a.m[1]))
    .map((x) => x.d);
}

export function chromiumPath(): string {
  const roots = [
    process.env['PLAYWRIGHT_BROWSERS_PATH'],
    process.env['LOCALAPPDATA'] === undefined ? undefined : join(process.env['LOCALAPPDATA'], 'ms-playwright'),
    join(homedir(), '.cache', 'ms-playwright'),
    join(homedir(), 'Library', 'Caches', 'ms-playwright'),
  ];
  for (const candidate of roots) {
    const root = validRoot(candidate);
    if (root === undefined) continue;
    for (const build of sortBuilds(readdirSync(root))) {
      for (const rel of BINARIES) {
        const file = join(root, build, rel);
        if (!existsSync(file)) continue;
        const real = realpathSync(file);
        if (real.startsWith(root + sep) && statSync(real).isFile()) return real;
      }
    }
  }
  // not a skip: a missing browser is a red test (skipped tests are red in this repository anyway)
  throw new Error('Chromium of Playwright was not found (looked in an absolute PLAYWRIGHT_BROWSERS_PATH and the default ms-playwright folders)');
}

// ---- the folder of this run -------------------------------------------------------------------------------------------------
let runDir: string | undefined;

function run(): string {
  runDir ??= mkdtempSync(join(tmpdir(), 'dozor-ui-'));
  return runDir;
}

/** Removes the folder of this run (pages, screenshots, profiles). Called by the browser tests in afterAll, and on process exit. */
export function cleanupRun(): void {
  if (runDir === undefined) return;
  rmSync(runDir, { recursive: true, force: true });
  runDir = undefined;
}

process.once('exit', cleanupRun);

function subdir(name: string): string {
  const dir = join(run(), name);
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

const FIRST_STYLESHEETS = ['tokens/tokens.css', 'tokens/base.css'];

/** Every stylesheet of the kit, in the order the apps would load them (tokens first). */
export function kitCss(): string {
  const src = join(process.cwd(), 'src');
  const all = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.css')).map((f) => f.replaceAll('\\', '/'));
  const rest = all.filter((f) => !FIRST_STYLESHEETS.includes(f)).sort();
  return [...FIRST_STYLESHEETS, ...rest].map((f) => readFileSync(join(src, f), 'utf8')).join('\n');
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
  const runScript =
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
  return `<!doctype html><html${attr}><head><meta charset="utf-8"><style>${fonts ? fontCss() : ''}\n${kitCss()}\n${extraCss}</style></head><body>${body}${runScript}</body></html>`;
}

// ---- launching ----------------------------------------------------------------------------------------------------------------
function rootWithoutSandbox(): boolean {
  if (process.env['DZ_CHROMIUM_NO_SANDBOX'] === '1') return true;
  return process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0;
}

const NO_NETWORK = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-default-apps',
  '--disable-extensions',
  '--metrics-recording-only',
  '--disable-breakpad',
  '--host-resolver-rules=MAP * ~NOTFOUND',
];

let launches = 0;

function launchOnce(binary: string, file: string, extra: string[], noSandbox: boolean): string {
  launches += 1;
  const profile = join(subdir('profiles'), `p${launches}`);
  try {
    return execFileSync(
      binary,
      [
        '--headless',
        '--disable-gpu',
        '--hide-scrollbars',
        '--force-color-profile=srgb',
        '--virtual-time-budget=2000',
        `--user-data-dir=${profile}`,
        ...NO_NETWORK,
        ...(noSandbox ? ['--no-sandbox'] : []),
        ...extra,
        pathToFileURL(file).href,
      ],
      { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

function launch(file: string, extra: string[]): string {
  const binary = chromiumPath();
  const first = rootWithoutSandbox();
  try {
    return launchOnce(binary, file, extra, first);
  } catch (error) {
    const text = error instanceof Error ? `${error.message} ${String(Reflect.get(error, 'stderr') ?? '')}` : String(error);
    // the browser says it cannot start its sandbox here (a container without user namespaces): retry once without it
    if (!first && /sandbox/i.test(text)) return launchOnce(binary, file, extra, true);
    throw error;
  }
}

/** Loads the page in Chromium and returns what `script` returned (JSON, untyped: assert it with toEqual). A script error is thrown here. */
export function runPage(name: string, options: PageOptions): unknown {
  const file = join(subdir('pages'), `${name}.html`);
  writeFileSync(file, pageHtml(options));
  const dom = launch(file, ['--dump-dom', ...(options.args ?? [])]);
  const m = /<script type="application\/json" id="__out">([\s\S]*?)<\/script>/.exec(dom);
  if (!m || m[1] === undefined) throw new Error(`page ${name} produced no result`);
  const value: unknown = JSON.parse(m[1]);
  if (typeof value === 'object' && value !== null && '__error' in value) throw new Error(`page script failed: ${String(value.__error)}`);
  return value;
}

/**
 * Writes a PNG of the page and returns its path. The file lives in the folder of this run and goes away with it; to keep the pictures
 * set DZ_SHOTS_DIR to an absolute folder (they are copied there).
 */
export function screenshot(name: string, options: PageOptions, size: { width: number; height: number }): string {
  const file = join(subdir('pages'), `${name}.html`);
  const out = join(subdir('shots'), `${name}.png`);
  writeFileSync(file, pageHtml(options));
  launch(file, [`--screenshot=${out}`, `--window-size=${size.width},${size.height}`, ...(options.args ?? [])]);
  if (!existsSync(out)) throw new Error(`screenshot ${name} was not written`);
  const keep = process.env['DZ_SHOTS_DIR'];
  if (keep !== undefined && isAbsolute(keep)) {
    mkdirSync(keep, { recursive: true });
    const copy = join(keep, `${name}.png`);
    copyFileSync(out, copy);
    return copy;
  }
  return out;
}

/** Width and height of a PNG from its header (IHDR), to prove that a screenshot has the size that was asked for. */
export function pngSize(file: string): { width: number; height: number } {
  const head = readFileSync(file).subarray(0, 24);
  if (head.toString('latin1', 1, 4) !== 'PNG') throw new Error(`${file} is not a PNG`);
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}
