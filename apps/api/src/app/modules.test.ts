import 'reflect-metadata';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { collectRoutes } from './bootstrap.ts';
import { discoverModules, MODULE_FILE } from './modules.ts';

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

  // The cost of this test is the first import of the whole API: every src/modules/<name>/module.ts with its graph (workspace packages
  // included) is transformed by Vite and evaluated, once per file run. Measured (T-247): 2-7 s alone (warm/cold disk cache), about
  // 30 s on the shared machine under load (T-055), which is half of the shared 60 s budget of vitest.workspace.ts, and it grows with
  // every module. Hence its own budget of 3 minutes; a real hang still fails, only later.
  const MODULE_TREE_BUDGET_MS = 180_000;

  it(
    'the source tree of the API: every module directory is discovered and its routes pass the start-up checks',
    async () => {
      const dir = join(import.meta.dirname, '..', 'modules');
      if (!existsSync(dir)) {
        // A tree without src/modules (before the first module is merged) does not start: main.ts never runs without its modules.
        await expect(discoverModules(dir)).rejects.toThrow(/does not exist/);
        return;
      }
      const directories = readdirSync(dir).filter((entry) => !entry.startsWith('.')).sort();
      // One parallel import of all modules first: discoverModules imports them one after another (one round trip to the transformer
      // per file of the graph, in sequence); in parallel the requests overlap. Failures are not hidden: a module that does not load is
      // loaded again by discoverModules below, which fails with its own message (no module.ts, no apiModule, a throwing import).
      await Promise.allSettled(directories.map((entry) => import(pathToFileURL(join(dir, entry, MODULE_FILE)).href)));
      const found = await discoverModules(dir);
      expect(found.map((m) => m.name)).toEqual(directories);
      expect(() => collectRoutes(found)).not.toThrow();
    },
    MODULE_TREE_BUDGET_MS,
  );
});
