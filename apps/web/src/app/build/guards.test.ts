import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, loadEnv } from 'vite';
import type * as ViteModule from 'vite';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// the real loadEnv, observed: the test asks WHERE the guard reads env files from
vi.mock('vite', async (original) => {
  const real = await original<typeof ViteModule>();
  return { ...real, loadEnv: vi.fn(real.loadEnv) };
});
import configFactory from '../../../vite.config';
import { cssOrderPlugin, cssOrderProblems, cssOrderProblemsOfBundle, cssOrderProblemsOfPage, linkedStylesheets, APP_MARKER } from './css-order';
import { demoLoaders } from '../demo';
import { createFakeBootstrap } from '../session/fake';
import { DEMO_MARKER, demoMarkerPlugin, assertNoDemoSwitches, demoSwitchProblem, filesWithDemoMarker } from './demo-guard';

afterEach(() => {
  delete process.env['VITE_DOZOR_FAKE_SESSION'];
  delete process.env['VITE_DOZOR_DEMO'];
});

function resolve(command: 'build' | 'serve', mode: string) {
  if (typeof configFactory !== 'function') throw new Error('the config is a function of command and mode');
  return configFactory({ command, mode, isSsrBuild: false, isPreview: false });
}

// m1: the demo mode and the fake session must never reach a production build, whatever NODE_ENV (and so import.meta.env.DEV) is
describe('the demo guard of the build', () => {
  it('refuses demo mode, the fake session and the demo switch for a BUILD, in every spelling', () => {
    const env = {};
    expect(demoSwitchProblem({ command: 'build', mode: 'demo', env })).toMatch(/demo/);
    expect(demoSwitchProblem({ command: 'build', mode: 'production', env: { VITE_DOZOR_FAKE_SESSION: 'true' } })).toMatch(/FAKE_SESSION/);
    expect(demoSwitchProblem({ command: 'build', mode: 'development', env: { VITE_DOZOR_DEMO: 'true' } })).toMatch(/VITE_DOZOR_DEMO/);
    expect(demoSwitchProblem({ command: 'build', mode: 'production', env: {} })).toBeNull();
    expect(demoSwitchProblem({ command: 'build', mode: 'production', env: { VITE_DOZOR_FAKE_SESSION: 'false' } })).toBeNull();
    // the dev server is what the demo is FOR
    expect(demoSwitchProblem({ command: 'serve', mode: 'demo', env: { VITE_DOZOR_FAKE_SESSION: 'true' } })).toBeNull();
    expect(() => { assertNoDemoSwitches({ command: 'build', mode: 'demo', env }); }).toThrow(/refusing to build/);
  });

  it('the real config throws for build in demo mode, with a set fake-session variable, and not for the dev server', () => {
    expect(() => resolve('build', 'demo')).toThrow(/refusing to build/);
    process.env['VITE_DOZOR_FAKE_SESSION'] = 'true';
    expect(() => resolve('build', 'production')).toThrow(/FAKE_SESSION/);
    expect(() => resolve('serve', 'demo')).not.toThrow();
    delete process.env['VITE_DOZOR_FAKE_SESSION'];
    expect(() => resolve('build', 'production')).not.toThrow();
  });

  it('even with NODE_ENV=development (DEV true in the bundle) the demo build is refused', () => {
    const before = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'development';
    try {
      expect(() => resolve('build', 'demo')).toThrow(/refusing to build/);
    } finally {
      if (before === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = before;
    }
  });

  it('the bundle check names the files that contain the demo marker and passes clean files', () => {
    const files = [
      { fileName: 'assets/index-a.js', code: 'console.log(1)' },
      { fileName: 'assets/leak-b.js', code: `const x = "${DEMO_MARKER}";` },
    ];
    expect(filesWithDemoMarker(files)).toEqual(['assets/leak-b.js']);
    expect(filesWithDemoMarker([files[0] ?? { fileName: '', code: '' }])).toEqual([]);
    expect(filesWithDemoMarker([])).toEqual([]);
  });

  it('the build plugins are in the config', () => {
    const names = (resolve('build', 'production').plugins ?? []).flat().map((p) => (p !== null && typeof p === 'object' && 'name' in p ? p.name : ''));
    expect(names).toContain('dozor-demo-marker');
    expect(names).toContain('dozor-css-order');
  });
});

// m7: the cascade is checked in the emitted stylesheet, not in the source text
describe('the CSS order check', () => {
  it('passes when the kit comes before the rules of the app and fails when a kit rule comes after', () => {
    const good = `.dz-btn{a:b}.dz-sidebar{a:b}.dz-menu{a:b}${APP_MARKER}{c:d}.app-main{c:d}`;
    expect(cssOrderProblems(good)).toEqual([]);
    const bad = `.dz-btn{a:b}${APP_MARKER}{c:d}.dz-menu{a:b}.dz-sidebar{a:b}`;
    const problems = cssOrderProblems(bad);
    expect(problems).toHaveLength(2);
    expect(problems.join()).toContain('.dz-menu');
    expect(cssOrderProblems('.dz-btn{a:b}')).toEqual([]);
    expect(cssOrderProblems('')).toEqual([]);
  });

  it('checks what the linked files make together, in link order: the kit in an earlier file is fine, a kit file linked after the app is not', () => {
    const files: Record<string, string> = {
      '/a/kit.css': '.dz-menu{a:b}.dz-btn{a:b}',
      // the app's own file names a kit class as an override: not a kit rule coming late
      '/a/app.css': `${APP_MARKER}{c:d}.app-x .dz-menu{c:d}`,
    };
    const page = (order: string[]): string => order.map((h) => `<link rel="stylesheet" crossorigin href="${h}">`).join('');
    expect(linkedStylesheets(page(['/a/kit.css', '/a/app.css']))).toEqual(['/a/kit.css', '/a/app.css']);
    expect(cssOrderProblemsOfPage(page(['/a/kit.css', '/a/app.css']), (h) => files[h])).toEqual([]);
    expect(cssOrderProblemsOfPage(page(['/a/app.css', '/a/kit.css']), (h) => files[h]).join()).toContain('.dz-menu');
  });

  it('fails closed when ctx.bundle is undefined, a linked href is missing, APP_MARKER is absent, or an unlinked CSS asset carries a kit rule', () => {
    const page = (order: string[]): string => order.map((h) => `<link rel="stylesheet" crossorigin href="${h}">`).join('');
    // 1. ctx.bundle is undefined
    expect(cssOrderProblemsOfBundle(page(['/assets/app.css']), undefined).join()).toContain('ctx.bundle is undefined');
    const plugin = cssOrderPlugin();
    const transform = plugin.transformIndexHtml;
    if (typeof transform !== 'object' || transform === null || !('handler' in transform)) throw new Error('plugin shape');
    const handler = transform.handler as (html: string, ctx: { path: string; filename: string; bundle?: unknown }) => unknown;
    expect(() => handler(page(['/assets/app.css']), { path: '/index.html', filename: 'index.html' })).toThrow(/ctx\.bundle is undefined/);

    // 2. a linked stylesheet href is not found in the bundle
    const missingProblems = cssOrderProblemsOfPage(page(['/a/kit.css', '/a/app.css']), (h) => (h === '/a/app.css' ? `${APP_MARKER}{c:d}` : undefined));
    expect(missingProblems.join()).toContain('/a/kit.css');

    // 3. no linked stylesheet contains APP_MARKER (either empty links or no marker inside linked CSS)
    expect(cssOrderProblemsOfPage('', () => undefined).join()).toContain(APP_MARKER);
    expect(cssOrderProblemsOfPage(page(['/a/kit.css']), () => '.dz-btn{a:b}').join()).toContain(APP_MARKER);

    // 4. unlinked stylesheet in the bundle outside page links contains a kit marker rule
    const bundleWithLazyKit = {
      'assets/kit.css': { type: 'asset' as const, fileName: 'assets/kit.css', source: '.dz-btn{a:b}' },
      'assets/app.css': { type: 'asset' as const, fileName: 'assets/app.css', source: `${APP_MARKER}{c:d}` },
      'assets/lazy.css': { type: 'asset' as const, fileName: 'assets/lazy.css', source: '.dz-dialog{display:flex}' },
      'assets/other.css': { type: 'asset' as const, fileName: 'assets/other.css', source: '.search-page{padding:4px}' },
    };
    const lazyProblems = cssOrderProblemsOfBundle(page(['/assets/kit.css', '/assets/app.css']), bundleWithLazyKit);
    expect(lazyProblems).toHaveLength(1);
    expect(lazyProblems[0]).toContain('assets/lazy.css');
    expect(lazyProblems[0]).toContain('.dz-dialog');

    // clean bundle without kit rules in unlinked CSS passes
    const cleanBundle = {
      'assets/kit.css': { type: 'asset' as const, fileName: 'assets/kit.css', source: '.dz-btn{a:b}' },
      'assets/app.css': { type: 'asset' as const, fileName: 'assets/app.css', source: `${APP_MARKER}{c:d}` },
      'assets/other.css': { type: 'asset' as const, fileName: 'assets/other.css', source: '.search-page{padding:4px}' },
    };
    expect(cssOrderProblemsOfBundle(page(['/assets/kit.css', '/assets/app.css']), cleanBundle)).toEqual([]);
  });

  it('counts a kit marker only where it starts a selector and ends at a class boundary', () => {
    const page = ['/assets/kit.css', '/assets/app.css'].map((h) => `<link rel="stylesheet" href="${h}">`).join('');
    const bundleWith = (lazy: string): Parameters<typeof cssOrderProblemsOfBundle>[1] => ({
      'assets/kit.css': { type: 'asset', fileName: 'assets/kit.css', source: '.dz-btn{a:b}' },
      'assets/app.css': { type: 'asset', fileName: 'assets/app.css', source: `${APP_MARKER}{c:d}` },
      'assets/lazy.css': { type: 'asset', fileName: 'assets/lazy.css', source: lazy },
    });
    const run = (lazy: string): string[] => cssOrderProblemsOfBundle(page, bundleWith(lazy));
    // an override after a combinator and a longer class name are not kit rules
    expect(run('.x .dz-btn{a:b}')).toEqual([]);
    expect(run('.x>.dz-btn{a:b}')).toEqual([]);
    expect(run('.dz-menu-wrap{a:b}')).toEqual([]);
    expect(run('.x{a:b}.dz-menu-wrap .dz-menu-item{a:b}')).toEqual([]);
    // a real kit rule fails: plain, in a comma list, minified, inside @media, with state
    expect(run('.dz-btn{a:b}')).toHaveLength(1);
    expect(run('.x .y,.dz-btn{a:b}')).toHaveLength(1);
    expect(run('.x .y, .dz-btn:hover{a:b}')).toHaveLength(1);
    expect(run('.a{b:c}@media(min-width:1px){.dz-dialog.is-open{a:b}}')).toHaveLength(1);
    expect(run('.a{b:c}.dz-drawer{a:b}')).toHaveLength(1);
    // a comment does not count as a selector start
    expect(run('/* .dz-btn */.x{a:b}')).toEqual([]);
    expect(run('.a{b:c}/*! x */.dz-btn{a:b}')).toHaveLength(1);
    // `(` and `&` start a selector; a compound with a prefix stays undetected on purpose
    expect(run('.a{b:c}:is(.dz-btn){a:b}')).toHaveLength(1);
    expect(run('.a{b:c}.x{&.dz-btn{a:b}}')).toHaveLength(1);
    expect(run('button.dz-btn{a:b}.is-open.dz-dialog{a:b}')).toEqual([]);
    // order inside one sheet uses the same rule
    expect(cssOrderProblems(`.dz-btn{a:b}${APP_MARKER}{c:d}.x .dz-menu{a:b}.dz-menu-wrap{a:b}`)).toEqual([]);
    expect(cssOrderProblems(`${APP_MARKER}{c:d}.x,.dz-menu{a:b}`)).toHaveLength(1);
  });

  it('reads a Uint8Array source and a base-prefixed href', () => {
    const bytes = (t: string): Uint8Array => new TextEncoder().encode(t);
    const bundle = {
      'assets/kit.css': { type: 'asset' as const, fileName: 'assets/kit.css', source: bytes('.dz-btn{a:b}') },
      'assets/app.css': { type: 'asset' as const, fileName: 'assets/app.css', source: bytes(`${APP_MARKER}{c:d}`) },
      'assets/lazy.css': { type: 'asset' as const, fileName: 'assets/lazy.css', source: bytes('.dz-btn{a:b}') },
    };
    const link = (h: string): string => `<link rel="stylesheet" href="${h}">`;
    const page = link('/dozor/assets/kit.css') + link('/dozor/assets/app.css');
    const problems = cssOrderProblemsOfBundle(page, bundle);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('assets/lazy.css');
    expect(cssOrderProblemsOfBundle(page, { ...bundle, 'assets/lazy.css': { ...bundle['assets/lazy.css'], source: bytes('.x .dz-btn{a:b}') } })).toEqual([]);
  });
});

// F1: the marker is carried by what the demo and fake code DO, so a real bundle with either contains it and the plugin fails it
describe('the demo marker in a real bundle', () => {
  const tempDirs: string[] = [];
  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });
  const appDir = resolvePath(fileURLToPath(new URL('..', import.meta.url)));

  async function bundle(entrySource: string): Promise<unknown> {
    const dir = mkdtempSync(join(tmpdir(), 'dozor-t088-'));
    tempDirs.push(dir);
    const entry = join(dir, 'entry.ts');
    writeFileSync(entry, entrySource);
    return build({
      configFile: false,
      root: dir,
      logLevel: 'silent',
      plugins: [demoMarkerPlugin()],
      build: { write: false, minify: true, lib: { entry, formats: ['es'], fileName: 'out' } },
    });
  }
  const fromApp = (path: string): string => JSON.stringify(join(appDir, path).replaceAll('\\', '/'));

  it('the fake session and the demo loaders carry the marker at run time', () => {
    expect(createFakeBootstrap().marker).toBe(DEMO_MARKER);
    expect(Object.getOwnPropertyDescriptor(demoLoaders, 'marker')).toMatchObject({ value: DEMO_MARKER, enumerable: false });
    expect(Object.keys(demoLoaders).every((k) => typeof demoLoaders[k] === 'function')).toBe(true);
  });

  it('fails a bundle that imports and uses the fake session', async () => {
    await expect(bundle(`import { createFakeBootstrap } from ${fromApp('session/fake.ts')};
console.log(createFakeBootstrap().loads);`)).rejects.toThrow(/fake session is in the bundle/);
  });

  it('fails a bundle that imports the demo loaders', async () => {
    await expect(bundle(`import { demoLoaders } from ${fromApp('demo/index.ts')};
console.log(Object.keys(demoLoaders));`)).rejects.toThrow(/in the bundle/);
  });

  it('passes a bundle without them', async () => {
    await expect(bundle('console.log(1);')).resolves.toBeDefined();
  });
});

describe('where the guard reads env files', () => {
  it('vite itself reads the env files of the app from the same folder (envDir)', () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(tmpdir());
    try {
      expect(resolve('serve', 'development')).toMatchObject({ envDir: resolvePath(fileURLToPath(new URL('../../..', import.meta.url))) });
    } finally {
      cwd.mockRestore();
    }
  });

  it('the folder of the config, not the working directory', () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(tmpdir());
    try {
      vi.mocked(loadEnv).mockClear();
      resolve('build', 'production');
      const dir = vi.mocked(loadEnv).mock.calls[0]?.[1];
      expect(dir).toBe(resolvePath(fileURLToPath(new URL('../../..', import.meta.url))));
    } finally {
      cwd.mockRestore();
    }
  });
});
