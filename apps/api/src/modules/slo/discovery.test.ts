// The modules of T-149 are found by their directory and their routes pass the start checks of the foundation (action vs minRole).
import 'reflect-metadata';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectRoutes } from '../../app/bootstrap.ts';
import { discoverModules } from '../../app/modules.ts';

describe('discovery', () => {
  it('slo and analytics are modules with well-formed routes', async () => {
    const found = await discoverModules(join(import.meta.dirname, '..'));
    const mine = found.filter((m) => m.name === 'slo' || m.name === 'analytics');
    expect(mine.map((m) => m.name)).toEqual(['analytics', 'slo']);
    expect(() => collectRoutes(mine)).not.toThrow();
  });
});
