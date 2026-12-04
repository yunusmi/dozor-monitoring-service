import 'reflect-metadata';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectRoutes } from './bootstrap.ts';
import { discoverModules } from './modules.ts';

const fixtures = join(import.meta.dirname, 'fixtures');

describe('modules are discovered by directory, no shared registry', () => {
  it('finds every src/modules/<name>/module.ts, sorted; dot entries (.gitkeep, .DS_Store, .hidden/) are ignored', async () => {
    const found = await discoverModules(join(fixtures, 'modules-ok'));
    expect(found.map((m) => m.name)).toEqual(['alpha', 'beta-two']);
    expect(typeof found[0]?.module).toBe('function');
  });

  it('a missing directory fails the start; a broken one fails instead of being skipped', async () => {
    await expect(discoverModules(join(fixtures, 'no-such-dir'))).rejects.toThrow(/the modules directory does not exist/);
    await expect(discoverModules(join(fixtures, 'modules-ok', 'alpha', 'module.ts'))).rejects.toThrow(/only directories|not a directory|ENOTDIR/);
    await expect(discoverModules(join(fixtures, 'modules-missing'))).rejects.toThrow(/has no module.ts/);
    await expect(discoverModules(join(fixtures, 'modules-misnamed'))).rejects.toThrow(/apiModule.name is epsilon/);
    await expect(discoverModules(join(fixtures, 'modules-ok', 'alpha'))).rejects.toThrow(/only directories/);
  });

  it('the source tree of the API: every module directory is discovered and its routes pass the start-up checks', async () => {
    const dir = join(import.meta.dirname, '..', 'modules');
    if (!existsSync(dir)) {
      // A tree without src/modules (before the first module is merged) does not start: main.ts never runs without its modules.
      await expect(discoverModules(dir)).rejects.toThrow(/does not exist/);
      return;
    }
    const directories = readdirSync(dir).filter((entry) => !entry.startsWith('.')).sort();
    const found = await discoverModules(dir);
    expect(found.map((m) => m.name)).toEqual(directories);
    expect(() => collectRoutes(found)).not.toThrow();
  });
});
