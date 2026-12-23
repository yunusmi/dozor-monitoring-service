// T-437: the one read of the live policy a new incident copies, shared by the worker engine and the API's manual opening.
import { describe, expect, it } from 'vitest';
import * as shared from './index.ts';
import type { IncidentQuery } from './lock.ts';
import { openingPolicy } from './policy.ts';
import { POLICY_READ_SQL, readPolicy } from './policy-read.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const POLICY = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';

function recording(rows: readonly Record<string, unknown>[]): { query: IncidentQuery; calls: { sql: string; values: readonly unknown[] }[] } {
  const calls: { sql: string; values: readonly unknown[] }[] = [];
  const query: IncidentQuery = (sql, values = []) => {
    calls.push({ sql, values });
    return Promise.resolve(rows);
  };
  return { query, calls };
}

const flat = (sql: string): string => sql.replace(/\s+/g, ' ').trim();
const head = { id: POLICY, version: 4, repeat_times: 2, repeat_pause_min: 30 };

describe('readPolicy', () => {
  it('reads head and steps in ONE statement of the company, steps ordered by position, none as an empty list, no row lock', async () => {
    const { query, calls } = recording([{ ...head, steps: [] }]);
    await readPolicy(query, ORG, POLICY);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toBe(POLICY_READ_SQL);
    expect(calls[0]?.values).toEqual([ORG, POLICY]);
    const sql = flat(POLICY_READ_SQL);
    expect(sql).toContain('FROM escalation_policies p WHERE p.org_id = $1 AND p.id = $2');
    expect(sql).toContain('FROM policy_steps s WHERE s.org_id = p.org_id AND s.policy_id = p.id');
    expect(sql).toContain('ORDER BY s.position');
    expect(sql).toContain("COALESCE(json_agg(json_build_object('delay_min', s.delay_min, 'targets', s.targets) ORDER BY s.position), '[]'::json)");
    expect(sql).not.toMatch(/\bFOR (SHARE|UPDATE|NO KEY UPDATE|KEY SHARE)\b/);
  });

  it('maps the head and the aggregated steps in their order', async () => {
    const targets = [{ type: 'user', id: 'u-1' }];
    const { query } = recording([{ ...head, steps: [{ delay_min: 5, targets }, { delay_min: 0, targets: [{ type: 'schedule', id: 's-1' }] }] }]);
    expect(await readPolicy(query, ORG, POLICY)).toEqual({
      id: POLICY,
      version: 4,
      repeatTimes: 2,
      repeatPauseMin: 30,
      steps: [
        { delayMin: 5, targets },
        { delayMin: 0, targets: [{ type: 'schedule', id: 's-1' }] },
      ],
    });
  });

  it('no row is no policy (deleted, or another company): null', async () => {
    expect(await readPolicy(recording([]).query, ORG, POLICY)).toBeNull();
  });

  it('a policy without steps reads as an empty list', async () => {
    expect((await readPolicy(recording([{ ...head, steps: [] }]).query, ORG, POLICY))?.steps).toEqual([]);
  });

  it('steps of an unexpected shape never vanish: they become a step the copy refuses, so the admins get the copy and the problem is named', async () => {
    for (const steps of [null, undefined, '[]', { delay_min: 5 }, [null], [[1, 2]], ['step'], [{ delay_min: 5, targets: [{ type: 'user', id: 'u' }] }, 7]]) {
      const rows = await readPolicy(recording([{ ...head, steps }]).query, ORG, POLICY);
      expect(rows, JSON.stringify(steps)).not.toBeNull();
      expect(rows?.steps.length, JSON.stringify(steps)).toBeGreaterThan(0);
      const copy = openingPolicy(rows, ['u-owner']);
      expect(copy, JSON.stringify(steps)).toMatchObject({ policyId: POLICY, snapshot: { policyId: 'admins' } });
      expect(copy.problem, JSON.stringify(steps)).toMatch(/^invalid_policy/);
    }
  });

  it('the package entry exports it', () => {
    expect(shared.readPolicy).toBe(readPolicy);
    expect(shared.POLICY_READ_SQL).toBe(POLICY_READ_SQL);
  });
});
