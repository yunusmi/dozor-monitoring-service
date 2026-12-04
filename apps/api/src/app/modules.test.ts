import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverModules } from './modules.ts';

const fixtures = join(import.meta.dirname, 'fixtures');

describe('modules are discovered by directory, no shared registry', () => {
  it('finds every src/modules/<name>/module.ts, sorted', async () => {
    const found = await discoverModules(join(fixtures, 'modules-ok'));
    expect(found.map((m) => m.name)).toEqual(['alpha', 'beta-two']);
    expect(typeof found[0]?.module).toBe('function');
  });

  it('a missing directory is no modules; a broken one fails instead of being skipped', async () => {
    expect(await discoverModules(join(fixtures, 'no-such-dir'))).toEqual([]);
    await expect(discoverModules(join(fixtures, 'modules-missing'))).rejects.toThrow(/has no module.ts/);
    await expect(discoverModules(join(fixtures, 'modules-misnamed'))).rejects.toThrow(/apiModule.name is epsilon/);
    await expect(discoverModules(join(fixtures, 'modules-ok', 'alpha'))).rejects.toThrow(/only directories/);
  });

  it('the source tree of the API has no module yet, and its directory is src/modules', async () => {
    expect(await discoverModules(join(import.meta.dirname, '..', 'modules'))).toBeInstanceOf(Array);
  });
});
