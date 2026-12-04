// The start-up path of main.ts finds this module and the maintenance one by directory, and their routes pass the start checks.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectRoutes } from '../../app/bootstrap.ts';
import { discoverModules } from '../../app/modules.ts';

describe('discovery', () => {
  it('src/modules holds deploys and maintenance with valid routes', async () => {
    const found = await discoverModules(join(import.meta.dirname, '..'));
    const names = found.map((m) => m.name);
    expect(names).toEqual(expect.arrayContaining(['deploys', 'maintenance']));
    const mine = found.filter((m) => m.name === 'deploys' || m.name === 'maintenance');
    expect(() => collectRoutes(mine)).not.toThrow();
  });
});
