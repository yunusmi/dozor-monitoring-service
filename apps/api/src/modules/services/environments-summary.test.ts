import { describe, expect, it } from 'vitest';
import { FoundationError } from '../../app/index.ts';
import { readSummaries } from './environments-summary.ts';
import type { Tenant } from './store.ts';

const ORG = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d90';
const E1 = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d91';
const E2 = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d92';

function stub(rows: Record<string, unknown>[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const tenant = { orgId: ORG, query: (sql: string, params: unknown[]) => { calls.push({ sql, params }); return Promise.resolve(rows); } } as unknown as Tenant;
  return { tenant, calls };
}

describe('readSummaries (S1, T-350)', () => {
  it('one statement for every environment of the list; pg bigint strings become numbers', async () => {
    const { tenant, calls } = stub([
      { id: E1, services: '16', checks: '41', open_incidents: '1' },
      { id: E2.toUpperCase(), services: 0, checks: '0', open_incidents: '0' },
    ]);
    const out = await readSummaries(tenant, [E1, E2]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual([ORG, [E1, E2]]);
    expect(out.get(E1)).toEqual({ services: 16, checks: 41, open_incidents: 1 });
    expect(out.get(E2)).toEqual({ services: 0, checks: 0, open_incidents: 0 });
  });

  it('no environments: nothing is asked', async () => {
    const tenant = { orgId: ORG, query: () => Promise.reject(new Error('must not query')) } as unknown as Tenant;
    expect((await readSummaries(tenant, [])).size).toBe(0);
  });

  it('an environment without its row, or a count that is not a whole non-negative number, is a defect, never a zero', async () => {
    await expect(readSummaries(stub([{ id: E1, services: '1', checks: '1', open_incidents: '0' }]).tenant, [E1, E2])).rejects.toBeInstanceOf(FoundationError);
    for (const bad of [null, undefined, '-1', '1.5', 'x', '', -1, 1.5, Number.NaN, '1234567890123456']) {
      await expect(readSummaries(stub([{ id: E1, services: bad, checks: '1', open_incidents: '0' }]).tenant, [E1]), String(bad)).rejects.toBeInstanceOf(FoundationError);
    }
    await expect(readSummaries(stub([{ id: 7, services: '1', checks: '1', open_incidents: '0' }]).tenant, [E1])).rejects.toBeInstanceOf(FoundationError);
  });
});
