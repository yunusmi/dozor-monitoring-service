// The production bundle lists the modules itself (T-143): a module directory that does not get into the bundle fails the build.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildBundle, verifyBundle } from './bundle.mjs';

const work = mkdtempSync(join(tmpdir(), 'dozor-bundle-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('API bundle', () => {
  it('contains every module directory, without warnings (no import.meta in cjs)', async () => {
    // A fixture module without imports (a temporary directory resolves no packages).
    const fixtures = join(work, 'modules');
    mkdirSync(join(fixtures, 'probe'), { recursive: true });
    writeFileSync(join(fixtures, 'probe', 'module.ts'), "export const apiModule = { name: 'probe', module: class ProbeModule {} };");
    const outfile = join(work, 'main.cjs');
    const result = await buildBundle({ modulesDir: fixtures, outfile, logLevel: 'silent' });
    expect(result.modules).toEqual(['probe']);
    expect(result.warnings).toBe(0);
    expect(readFileSync(outfile, 'utf8')).toContain('apiModule');
  }, 60_000);

  it('fails the build when a module directory has no module.ts', async () => {
    const dir = join(work, 'broken');
    mkdirSync(join(dir, 'ghost'), { recursive: true });
    await expect(buildBundle({ modulesDir: dir, outfile: join(work, 'x.cjs'), logLevel: 'silent' })).rejects.toThrow('modules/ghost has no module.ts');
  });

  it('fails the check when a module is missing from the bundle inputs', () => {
    const dir = join(work, 'listed');
    mkdirSync(join(dir, 'alpha'), { recursive: true });
    mkdirSync(join(dir, 'beta'), { recursive: true });
    writeFileSync(join(dir, 'alpha', 'module.ts'), '');
    writeFileSync(join(dir, 'beta', 'module.ts'), '');
    const metafile = { inputs: { 'x/modules/alpha/module.ts': {} } };
    expect(() => verifyBundle(metafile, dir)).toThrow('not in the bundle: modules/beta');
    expect(() => verifyBundle({ inputs: { ...metafile.inputs, 'x/modules/beta/module.ts': {} } }, dir)).not.toThrow();
  });
});
