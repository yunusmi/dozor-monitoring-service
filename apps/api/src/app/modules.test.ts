import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverModules } from './modules.ts';

const fixtures = join(import.meta.dirname, 'fixtures');

describe('modules are discovered by directory, no shared registry', () => {
  it('finds every src/modules/<name>/module.ts, sorted; dot entries (.gitkeep, .DS_Store, .hidden/) are ignored', async () => {
    const found = await discoverModules(join(fixtures, 'modules-ok'));
    expect(found.map((m) => m.name)).toEqual(['alpha', 'beta-two']);
    expect(typeof found[0]?.module).toBe('function');
  });

  it('a missing directory fails the start unless zero modules are allowed; a broken one fails instead of being skipped', async () => {
    await expect(discoverModules(join(fixtures, 'no-such-dir'))).rejects.toThrow(/the modules directory does not exist/);
    expect(await discoverModules(join(fixtures, 'no-such-dir'), { allowMissing: true })).toEqual([]);
    await expect(discoverModules(join(fixtures, 'modules-ok', 'alpha', 'module.ts'), { allowMissing: true })).rejects.toThrow(/only directories|not a directory|ENOTDIR/);
    await expect(discoverModules(join(fixtures, 'modules-missing'))).rejects.toThrow(/has no module.ts/);
    await expect(discoverModules(join(fixtures, 'modules-misnamed'))).rejects.toThrow(/apiModule.name is epsilon/);
    await expect(discoverModules(join(fixtures, 'modules-ok', 'alpha'))).rejects.toThrow(/only directories/);
  });

  it('the source tree of the API has no module yet: src/modules is missing, which main.ts allows explicitly', async () => {
    const dir = join(import.meta.dirname, '..', 'modules');
    expect(await discoverModules(dir, { allowMissing: true })).toEqual([]);
    await expect(discoverModules(dir)).rejects.toThrow(/does not exist/);
  });
});
