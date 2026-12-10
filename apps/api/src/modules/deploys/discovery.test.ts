// The start-up path of main.ts finds this module and the maintenance one by directory, and their routes pass the start checks.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { collectRoutes } from '../../app/bootstrap.ts';
import { discoverModules, MODULE_FILE } from '../../app/modules.ts';

// discoverModules imports every module of src/modules with its graph, the first import of the whole API in this file run: 7 s alone
// (T-278), past the shared 60 s budget of vitest.workspace.ts under parallel runs (T-054), and it grows with every module. Hence its
// own budget of 3 minutes, as the source-tree test of app/modules.test.ts (T-247); a real hang still fails, only later.
const MODULE_TREE_BUDGET_MS = 180_000;

describe('discovery', () => {
  it(
    'src/modules holds deploys and maintenance with valid routes',
    async () => {
      const dir = join(import.meta.dirname, '..');
      // One parallel import of all modules first (discoverModules imports them one after another, a round trip to the transformer per
      // file of the graph in sequence). Failures are not hidden: discoverModules loads a module that failed again, with its own message.
      const directories = readdirSync(dir).filter((entry) => !entry.startsWith('.'));
      await Promise.allSettled(directories.map((entry) => import(pathToFileURL(join(dir, entry, MODULE_FILE)).href)));
      const found = await discoverModules(dir);
      const names = found.map((m) => m.name);
      expect(names).toEqual(expect.arrayContaining(['deploys', 'maintenance']));
      const mine = found.filter((m) => m.name === 'deploys' || m.name === 'maintenance');
      expect(() => collectRoutes(mine)).not.toThrow();
    },
    MODULE_TREE_BUDGET_MS,
  );
});
