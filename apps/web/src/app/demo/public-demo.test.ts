import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin, type UserConfig } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';
import prodConfig from '../../../vite.config';
import demoConfig from '../build/public-demo';
import { DEMO_DATA_DEFINE, demoDefineProblem, demoMarkerPlugin, demoModules } from '../build/demo-guard';
import { DEMO_ANCHOR_MS, installDemoClock } from './clock';
import { demoLoaders } from './index';

// T-501: the public demo runs the real screens on their fake sources through ONE define; a production build must never carry it or a fake.

type Factory = (env: { command: 'build' | 'serve'; mode: string; isSsrBuild: boolean; isPreview: boolean }) => UserConfig;
const resolveConfig = (factory: unknown, command: 'build' | 'serve', mode = 'production'): UserConfig => {
  if (typeof factory !== 'function') throw new Error('the config is a function of command and mode');
  return (factory as Factory)({ command, mode, isSsrBuild: false, isPreview: false });
};
const appDir = resolvePath(fileURLToPath(new URL('..', import.meta.url)));
const srcDir = resolvePath(appDir, '..');

describe('the switch of the fake sources', () => {
  it('only the public demo build defines it; the production config does not', () => {
    expect(resolveConfig(demoConfig, 'build').define).toEqual({ [DEMO_DATA_DEFINE]: 'true' });
    expect(resolveConfig(demoConfig, 'build').build?.outDir).toBe('demo/dist');
    expect(() => resolveConfig(demoConfig, 'serve')).toThrow(/builds only/);
    expect(resolveConfig(prodConfig, 'build').define?.[DEMO_DATA_DEFINE]).toBeUndefined();
    // tests run without it: every screen takes its HTTP source here
    expect(import.meta.env.DOZOR_DEMO_DATA).toBeUndefined();
  });

  it('the guard plugin turns it on for the dev server in demo mode only', () => {
    const plugin = demoMarkerPlugin();
    const hook = plugin.config;
    if (typeof hook !== 'function') throw new Error('the plugin has a config hook');
    const call = (command: 'build' | 'serve', mode: string): unknown => (hook as (c: UserConfig, e: { command: string; mode: string }) => unknown).call({}, {}, { command, mode });
    expect(call('serve', 'demo')).toEqual({ define: { [DEMO_DATA_DEFINE]: 'true' } });
    expect(call('serve', 'development')).toBeUndefined();
    expect(call('build', 'production')).toBeUndefined();
    expect(call('build', 'demo')).toBeUndefined();
  });

  it('a define of the switch is a problem unless it is off', () => {
    expect(demoDefineProblem(undefined)).toBeNull();
    expect(demoDefineProblem({})).toBeNull();
    expect(demoDefineProblem({ [DEMO_DATA_DEFINE]: 'false' })).toBeNull();
    expect(demoDefineProblem({ [DEMO_DATA_DEFINE]: 'true' })).toMatch(/DOZOR_DEMO_DATA/);
    expect(demoDefineProblem({ [DEMO_DATA_DEFINE]: true })).toMatch(/DOZOR_DEMO_DATA/);
    expect(demoDefineProblem({ [DEMO_DATA_DEFINE]: '1' })).toMatch(/DOZOR_DEMO_DATA/);
  });

  it('every screen that loads a fake chooses it by the one switch (no local condition is left)', () => {
    const files = import.meta.glob<string>('../../features/*/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });
    const sources = Object.entries(files).filter(([name]) => !/\.test\.|test-utils|\/fake[A-Za-z]*\.ts$/.test(name));
    const loaders = sources.filter(([, code]) => /import\('\.\/fake[A-Za-z]*'\)/.test(code));
    expect(loaders.length).toBeGreaterThan(20);
    const without = loaders.filter(([name, code]) => !code.includes('import.meta.env.DOZOR_DEMO_DATA')).map(([name]) => name);
    expect(without).toEqual([]);
    const local = sources.filter(([, code]) => code.includes("import.meta.env.MODE === 'demo'")).map(([name]) => name);
    expect(local).toEqual([]);
  });
});

describe('demo modules in a bundle', () => {
  it('names the fakes of the features, the fake session and the demo directory, and nothing else', () => {
    const ids = [
      join(srcDir, 'features/services/fake.ts'),
      join(srcDir, 'features/checks/fakeList.ts'),
      join(srcDir, 'features/states/fakeNotices.ts'),
      join(srcDir, 'app/session/fake.ts'),
      `${join(srcDir, 'app/demo/index.ts')}?import`,
      '/src/app/demo/features/overview/OverviewPage.tsx',
    ];
    const clean = [
      join(srcDir, 'features/services/source.ts'),
      join(srcDir, 'features/services/useSource.ts'),
      join(srcDir, 'app/boot.tsx'),
      '/node_modules/some-lib/fake.js',
      '/src/features/x/fake.test.ts',
      '/src/features/x/fakeness/source.ts',
    ];
    expect(demoModules([...ids, ...clean])).toEqual(ids);
    expect(demoModules(clean)).toEqual([]);
    expect(demoModules([])).toEqual([]);
  });
});

describe('the production guard on a real bundle', () => {
  const tempDirs: string[] = [];
  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  async function bundle(files: Record<string, string>, extra: { define?: Record<string, string>; plugins?: Plugin[] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'dozor-t501-'));
    tempDirs.push(dir);
    for (const [name, code] of Object.entries(files)) {
      mkdirSync(join(dir, name, '..'), { recursive: true });
      writeFileSync(join(dir, name), code);
    }
    const out = await build({
      configFile: false,
      root: dir,
      logLevel: 'silent',
      ...(extra.define === undefined ? {} : { define: extra.define }),
      plugins: extra.plugins ?? [demoMarkerPlugin()],
      build: { write: false, minify: true, rollupOptions: { input: join(dir, 'main.ts') } },
    });
    return (Array.isArray(out) ? out : [out]).flatMap((o) => ('output' in o ? o.output : [])).map((o) => o.fileName);
  }

  // a screen the way the features write it: the fake behind the switch, read inside a hook of a lazy chunk shared by two pages
  const screen = {
    'features/a/fake.ts': "export const sample = 'FAKE_A';",
    'features/a/useSource.ts': "export function useSource(): string { const demo = import.meta.env.DOZOR_DEMO_DATA; if (demo) void import('./fake').then((m) => console.log(m.sample)); return demo ? 'demo' : 'http'; }",
    'pages/one.ts': "import { useSource } from '../features/a/useSource'; export const one = (): string => useSource();",
    'pages/two.ts': "import { useSource } from '../features/a/useSource'; export const two = (): string => useSource();",
    'main.ts': "void import('./pages/one').then((m) => console.log(m.one())); void import('./pages/two').then((m) => console.log(m.two()));",
  };

  it('without the define the fake is not even emitted, and the guard passes', async () => {
    const names = await bundle(screen);
    expect(names.some((n) => n.includes('fake'))).toBe(false);
  });

  it('with the define the fake is emitted (the public demo), so the switch really is the define', async () => {
    const names = await bundle(screen, { define: { [DEMO_DATA_DEFINE]: 'true' }, plugins: [] });
    expect(names.some((n) => n.includes('fake'))).toBe(true);
  });

  it('a production build that defines the switch is refused', async () => {
    await expect(bundle(screen, { define: { [DEMO_DATA_DEFINE]: 'true' } })).rejects.toThrow(/refusing to build: define import\.meta\.env\.DOZOR_DEMO_DATA/);
  });

  it('a bundle that reaches a fake source by any route fails', async () => {
    await expect(bundle({
      'features/b/fake.ts': "export const sample = 'FAKE_B';",
      'main.ts': "import { sample } from './features/b/fake'; console.log(sample);",
    })).rejects.toThrow(/demo modules \(fake sources\) are in the bundle .*features\/b\/fake\.ts/);
  });
});

describe('the static demo entry', () => {
  it('runs the real features with the demo pages as optional ones, offline, with the fake session and the demo clock', () => {
    const files = import.meta.glob<string>('./static.tsx', { query: '?raw', import: 'default', eager: true });
    const code = files['./static.tsx'] ?? '';
    expect(code).toContain('loaders: featureLoaders');
    expect(code).toContain('optionalLoaders: demoLoaders');
    expect(code).toContain('fetch: offlineFetch');
    expect(code).toContain('wsUrl: null');
    expect(code).toContain('bootstrap: createFakeBootstrap()');
    expect(code).toContain('installDemoClock();');
    expect(code).toContain('Демоверсия · Пример данных');
    expect(code).toMatch(/if \(!import\.meta\.env\.DOZOR_DEMO_DATA\) throw/);
  });

  it('the placeholder pages are gone: no demo page says "section comes later"', () => {
    expect(Object.keys(demoLoaders).some((k) => k.includes('/sections/'))).toBe(false);
    const pages = import.meta.glob<string>('./features/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });
    expect(Object.values(pages).some((code) => /Раздел появится позже|This section comes later/.test(code))).toBe(false);
  });
});

describe('the demo clock', () => {
  it('starts at the moment of the sample data and runs on; a date built from a value is untouched', async () => {
    const target = { Date };
    const restore = installDemoClock(DEMO_ANCHOR_MS, target);
    try {
      const DemoDate = target.Date;
      expect(Math.abs(DemoDate.now() - DEMO_ANCHOR_MS)).toBeLessThan(1000);
      expect(Math.abs(new DemoDate().getTime() - DEMO_ANCHOR_MS)).toBeLessThan(1000);
      expect(new DemoDate(0).getTime()).toBe(0);
      expect(new DemoDate('2027-01-01T00:00:00Z').toISOString()).toBe('2027-01-01T00:00:00.000Z');
      expect(new DemoDate(2026, 0, 2).getFullYear()).toBe(2026);
      expect(DemoDate.parse('2026-12-03T12:00:00.000Z')).toBe(DEMO_ANCHOR_MS);
      expect(new DemoDate() instanceof Date).toBe(true);
      const before = DemoDate.now();
      await new Promise((r) => setTimeout(r, 20));
      expect(DemoDate.now()).toBeGreaterThan(before);
    } finally {
      restore();
    }
    expect(target.Date).toBe(Date);
  });
});
