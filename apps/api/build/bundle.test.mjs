// The production bundle lists the modules itself (T-143): a module directory that does not get into the bundle fails the build.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { discoverModules } from '../src/app/modules.ts';
import { buildBundle, buildOperatorCli, GENERATED_INPUT, verifyBundle } from './bundle.mjs';

const work = mkdtempSync(join(tmpdir(), 'dozor-bundle-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const here = dirname(fileURLToPath(import.meta.url));
const REAL_MODULES = resolve(here, '..', 'src', 'app', 'modules.ts').split(String.fromCharCode(92)).join('/');

function fixtureModule(dir, name, source) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, 'module.ts'), source);
}
const valid = (name) => `export const apiModule = { name: '${name}', module: class M {} };`;

describe('API bundle', () => {
  // Cold esbuild of the whole API takes 15-30 s on a slow machine (about 26 s measured); 180 s leaves room for a loaded CI runner.
  it('contains every module directory, without warnings (no import.meta in cjs)', async () => {
    // A fixture module without imports (a temporary directory resolves no packages).
    const fixtures = join(work, 'modules');
    fixtureModule(fixtures, 'probe', valid('probe'));
    const outfile = join(work, 'main.cjs');
    const result = await buildBundle({ modulesDir: fixtures, outfile, logLevel: 'silent' });
    expect(result.modules).toEqual(['probe']);
    expect(result.warnings).toBe(0);
    expect(readFileSync(outfile, 'utf8')).toContain('apiModule');
  }, 180_000);

  it('packages the operator CLI as a non-server command and refuses a missing database', async () => {
    const outfile = join(work, 'operator.cjs');
    await buildOperatorCli(outfile);
    const run = spawnSync(process.execPath, [outfile, 'issue', '--name', 'local-test'], {
      env: { NODE_ENV: 'production' },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('DATABASE_OPERATOR_URL: not set');
    expect(run.stdout).toBe('');
  }, 60_000);

  it('fails the build when a module directory has no module.ts', async () => {
    const dir = join(work, 'broken');
    mkdirSync(join(dir, 'ghost'), { recursive: true });
    await expect(buildBundle({ modulesDir: dir, outfile: join(work, 'x.cjs'), logLevel: 'silent' })).rejects.toThrow('modules/ghost has no module.ts');
  });

  it('fails the check when a module is missing from the bundle inputs (exact path)', () => {
    const dir = join(work, 'listed');
    fixtureModule(dir, 'alpha', '');
    fixtureModule(dir, 'beta', '');
    const inputs = { [GENERATED_INPUT]: {}, [join(dir, 'alpha', 'module.ts')]: {}, [join(work, 'elsewhere', 'beta', 'module.ts')]: {} };
    expect(() => verifyBundle({ inputs }, dir)).toThrow('not in the bundle: modules/beta');
    expect(() => verifyBundle({ inputs: { ...inputs, [join(dir, 'beta', 'module.ts')]: {} } }, dir)).not.toThrow();
  });

  it('fails the check when the generated module list is not in the bundle', async () => {
    const empty = join(work, 'none');
    mkdirSync(empty, { recursive: true });
    expect(() => verifyBundle({ inputs: { 'src/app/modules.ts': {} } }, empty)).toThrow('modules.ts plugin did not match');
    // An entry that never imports modules.ts: the plugin has nothing to replace.
    const entry = join(work, 'plain.ts');
    writeFileSync(entry, 'export const x = 1;');
    await expect(buildBundle({ entry, modulesDir: empty, outfile: join(work, 'plain.cjs'), logLevel: 'silent' })).rejects.toThrow('did not match');
  }, 180_000);

  // Drift guard: the generated list repeats the checks of discoverModules (src/app/modules.ts); the same tree gives the same result.
  it('the generated list and discoverModules agree on the same tree', async () => {
    const trees = {
      ok: { b: valid('b'), a: valid('a') },
      renamed: { c: valid('other') },
      noExport: { d: 'export const nothing = 1;' },
      badShape: { e: "export const apiModule = { name: 'e', module: 5 };" },
      badAuthenticators: { f: "export const apiModule = { name: 'f', module: class M {}, authenticators: 1 };" },
    };
    for (const [label, modules] of Object.entries(trees)) {
      const dir = join(work, 'drift', label, 'modules');
      for (const [name, source] of Object.entries(modules)) fixtureModule(dir, name, source);
      const entry = join(work, 'drift', label, 'entry.ts');
      writeFileSync(entry, `export { discoverModules } from ${JSON.stringify(REAL_MODULES)};`);
      const outfile = join(work, 'drift', label, 'out.cjs');
      await buildBundle({ entry, modulesDir: dir, outfile, logLevel: 'silent' });
      const outcome = async (discover) => {
        try {
          return { names: (await discover(dir)).map((m) => m.name) };
        } catch (error) {
          return { error: error.message };
        }
      };
      const generated = await outcome(createRequire(import.meta.url)(outfile).discoverModules);
      const real = await outcome(discoverModules);
      expect(generated, label).toEqual(real);
    }
  }, 180_000);
});
