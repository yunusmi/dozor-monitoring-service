import { MAX_RESULTS_PER_INSERT } from '@dozor/database/models/ops';
import { describe, expect, it } from 'vitest';
import { type AgentCheckRow, noDataResults } from './offline.ts';
import { writeResults } from './sweep.ts';

const AGENT = '01900000-0000-7000-8000-00000000000a';
const ORG = '01900000-0000-7000-8000-0000000000aa';

function checks(count: number): AgentCheckRow[] {
  return Array.from({ length: count }, (_, i) => ({
    checkId: `01900000-0000-7000-8000-${String(i).padStart(12, '0')}`,
    serviceId: '01900000-0000-7000-8000-0000000000f1',
    envId: '01900000-0000-7000-8000-0000000000e1',
  }));
}

/** A query that records the rows of every INSERT (11 parameters per row). */
function recorder(): { query: (sql: string, values?: readonly unknown[]) => Promise<Record<string, unknown>[]>; rows: number[] } {
  const rows: number[] = [];
  return {
    rows,
    query: (sql, values = []) => {
      expect(sql).toMatch(/^INSERT INTO check_results_of_org /);
      rows.push(values.length / 11);
      return Promise.resolve([]);
    },
  };
}

describe('writeResults', () => {
  it('splits more pairs than one statement takes into statements of at most MAX_RESULTS_PER_INSERT rows', async () => {
    expect(MAX_RESULTS_PER_INSERT).toBe(500);
    const fake = recorder();
    const results = noDataResults(AGENT, checks(2 * MAX_RESULTS_PER_INSERT + 1), 0);
    expect(await writeResults(fake.query, ORG, results)).toBe(3);
    expect(fake.rows).toEqual([MAX_RESULTS_PER_INSERT, MAX_RESULTS_PER_INSERT, 1]);
  });

  it('writes exactly one full statement at the limit and none for an agent without checks', async () => {
    const full = recorder();
    expect(await writeResults(full.query, ORG, noDataResults(AGENT, checks(MAX_RESULTS_PER_INSERT), 0))).toBe(1);
    expect(full.rows).toEqual([MAX_RESULTS_PER_INSERT]);
    const none = recorder();
    expect(await writeResults(none.query, ORG, [])).toBe(0);
    expect(none.rows).toEqual([]);
  });
});
