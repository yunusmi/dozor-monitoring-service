// T-437 against the real database of a slot (DOZOR_IT_DATABASES): the policy a manual incident opens with (policyForOpening, what
// openManual calls inside its transaction) is one version of the bound policy, never the head of version N with the steps of N+1,
// whatever a concurrent PATCH commits meanwhile. Modelled on apps/worker/src/incidents/policy-copy.integration.ts (T-275): the PATCH
// writes as apps/api oncall store updatePolicy does (the head locked FOR NO KEY UPDATE, its version raised, its steps deleted and
// inserted again, one transaction), committed by a hook right after the first statement of the reader that names escalation_policies.
import { readSnapshot } from '@dozor/core/oncall';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Company, createCompany, createPerson, appDatabase } from '../../../test/support.ts';
import type { ApiDatabase } from '../../app/index.ts';
import type { Query } from './escalate.ts';
import { type OpeningPolicy, policyForOpening, type PolicyRows } from './policy.ts';

let db: ApiDatabase;
let c: Company;

beforeAll(async () => {
  db = appDatabase();
  c = await createCompany(db, await createPerson(db));
});
afterAll(async () => {
  await db.close();
});

interface Version {
  readonly version: number;
  readonly repeatTimes: number;
  readonly repeatPauseMin: number;
  readonly steps: readonly { readonly delayMin: number; readonly target: string }[];
}

// Two versions that differ in every part a copy takes: head (version, repeats, pause) and steps (count, delays, targets).
const userA = uuidv7();
const userB = uuidv7();
const userC = uuidv7();
const V1: Version = { version: 1, repeatTimes: 0, repeatPauseMin: 15, steps: [{ delayMin: 5, target: userA }, { delayMin: 0, target: userB }] };
const V2: Version = {
  version: 2,
  repeatTimes: 2,
  repeatPauseMin: 30,
  steps: [{ delayMin: 1, target: userC }, { delayMin: 7, target: userA }, { delayMin: 0, target: userB }],
};
const MATCH = { serviceId: null, checkKind: null, severity: 'critical' };

async function insertSteps(query: Query, policyId: string, v: Version): Promise<void> {
  for (const [position, step] of v.steps.entries()) {
    await query('INSERT INTO policy_steps (org_id, id, policy_id, position, delay_min, targets) VALUES ($1, $2, $3, $4, $5, $6)', [
      c.orgId,
      uuidv7(),
      policyId,
      position,
      step.delayMin,
      JSON.stringify([{ type: 'user', id: step.target }]),
    ]);
  }
}

/**
 * A policy at V1, bound to every incident of the company (a binding that names nothing). The binding of the previous test is removed
 * first, so exactly one binding matches.
 */
async function boundPolicyAtV1(): Promise<string> {
  const policyId = uuidv7();
  await db.tenant(c.orgId, async ({ query }) => {
    await query('DELETE FROM policy_bindings WHERE org_id = $1', [c.orgId]);
    await query('INSERT INTO escalation_policies (org_id, id, name, repeat_times, repeat_pause_min, version) VALUES ($1, $2, $3, $4, $5, $6)', [
      c.orgId,
      policyId,
      `Night ${policyId.slice(-6)}`,
      V1.repeatTimes,
      V1.repeatPauseMin,
      V1.version,
    ]);
    await insertSteps(query, policyId, V1);
    await query('INSERT INTO policy_bindings (org_id, id, policy_id) VALUES ($1, $2, $3)', [c.orgId, uuidv7(), policyId]);
  });
  return policyId;
}

/** A whole PATCH to V2, as the API writes it, committed before it returns. */
async function patch(policyId: string): Promise<void> {
  await db.tenant(c.orgId, async ({ query }) => {
    expect(await query('SELECT 1 AS locked FROM escalation_policies WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [c.orgId, policyId])).toHaveLength(1);
    await query('UPDATE escalation_policies SET repeat_times = $3, repeat_pause_min = $4, version = $5 WHERE org_id = $1 AND id = $2', [
      c.orgId,
      policyId,
      V2.repeatTimes,
      V2.repeatPauseMin,
      V2.version,
    ]);
    await query('DELETE FROM policy_steps WHERE org_id = $1 AND policy_id = $2', [c.orgId, policyId]);
    await insertSteps(query, policyId, V2);
  });
}

/** A query of the reader that commits a PATCH to V2 right after its first statement naming escalation_policies has answered. */
function patchingAfterHead(query: Query, policyId: string): { query: Query; patched: () => boolean } {
  let patched = false;
  return {
    query: async (sql, values) => {
      const rows = await query(sql, values);
      if (!patched && sql.includes('FROM escalation_policies')) {
        patched = true;
        await patch(policyId);
      }
      return rows;
    },
    patched: () => patched,
  };
}

/** What a copy holds, comparable with a Version; the copy must be of the bound policy, not the admins' copy. */
function copied(opening: OpeningPolicy, policyId: string): Version {
  expect(opening.problem).toBeNull();
  expect(opening.policyId).toBe(policyId);
  const s = readSnapshot(opening.snapshot);
  expect(s.policyId).toBe(policyId);
  return {
    version: s.version,
    repeatTimes: s.repeatTimes,
    repeatPauseMin: s.repeatPauseMin,
    steps: s.levels.map((level) => {
      const [target] = level.targets;
      return { delayMin: level.delayMin, target: target?.type === 'user' ? target.userId : 'not a user' };
    }),
  };
}

/** The read of the API before T-437, kept as the control: head, then steps, each statement its own snapshot. */
async function twoStatementRead(query: Query, orgId: string, policyId: string): Promise<PolicyRows | null> {
  const head = (await query('SELECT id, version, repeat_times, repeat_pause_min FROM escalation_policies WHERE org_id = $1 AND id = $2', [orgId, policyId]))[0];
  if (head === undefined) return null;
  const steps = await query('SELECT delay_min, targets FROM policy_steps WHERE org_id = $1 AND policy_id = $2 ORDER BY position', [orgId, policyId]);
  return {
    id: String(head['id']),
    version: Number(head['version']),
    repeatTimes: Number(head['repeat_times']),
    repeatPauseMin: Number(head['repeat_pause_min']),
    steps: steps.map((row) => ({ delayMin: Number(row['delay_min']), targets: row['targets'] })),
  };
}

describe('T-437: a manual opening copies one version of the bound policy', () => {
  it('the two-statement read of before T-437 mixes the versions under the same hook (the race the API must not have)', async () => {
    // The control: if this stops mixing, the hook no longer puts the PATCH where the race is, and the next test proves nothing.
    const policyId = await boundPolicyAtV1();
    const rows = await db.tenant(c.orgId, async ({ query }) => {
      const reader = patchingAfterHead(query, policyId);
      const read = await twoStatementRead(reader.query, c.orgId, policyId);
      expect(reader.patched()).toBe(true);
      return read;
    });
    expect({ version: rows?.version, delays: rows?.steps.map((step) => step.delayMin) }).toEqual({ version: V1.version, delays: V2.steps.map((s) => s.delayMin) });
  });

  it('policyForOpening under a PATCH committed right after its read of the head: all of version 1, the next opening all of version 2', async () => {
    const policyId = await boundPolicyAtV1();
    const first = await db.tenant(c.orgId, async ({ query }) => {
      const reader = patchingAfterHead(query, policyId);
      const opening = await policyForOpening(reader.query, c.orgId, c.envId, MATCH);
      // the PATCH did commit inside the opening's transaction (otherwise the test would show nothing)
      expect(reader.patched()).toBe(true);
      return opening;
    });
    expect(copied(first, policyId)).toEqual(V1);
    expect(first.gap).toEqual({ kind: 'gap', ms: 5 * 60_000 });
    const next = await db.tenant(c.orgId, async ({ query }) => policyForOpening(query, c.orgId, c.envId, MATCH));
    expect(copied(next, policyId)).toEqual(V2);
    expect(next.gap).toEqual({ kind: 'gap', ms: 60_000 });
  });

  it('a PATCH still open neither blocks the opening nor leaks into it; after its commit the copy is version 2', async () => {
    const policyId = await boundPolicyAtV1();
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let written: () => void = () => undefined;
    const writesDone = new Promise<void>((resolve) => {
      written = resolve;
    });
    // the PATCH holds the head FOR NO KEY UPDATE and its new steps, uncommitted, until released; a failed write still lets the test go
    // on (written in finally) and fails it at `await open`
    const open = db.tenant(c.orgId, async ({ query }) => {
      try {
        expect(await query('SELECT 1 AS locked FROM escalation_policies WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [c.orgId, policyId])).toHaveLength(1);
        await query('UPDATE escalation_policies SET repeat_times = $3, repeat_pause_min = $4, version = $5 WHERE org_id = $1 AND id = $2', [
          c.orgId,
          policyId,
          V2.repeatTimes,
          V2.repeatPauseMin,
          V2.version,
        ]);
        await query('DELETE FROM policy_steps WHERE org_id = $1 AND policy_id = $2', [c.orgId, policyId]);
        await insertSteps(query, policyId, V2);
      } finally {
        written();
      }
      await released;
    });
    try {
      await writesDone;
      const read = db.tenant(c.orgId, async ({ query }) => policyForOpening(query, c.orgId, c.envId, MATCH));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<'waited'>((resolve) => {
        timer = setTimeout(() => resolve('waited'), 5_000);
      });
      const during = await Promise.race([read, waited]);
      clearTimeout(timer);
      if (during === 'waited') throw new Error('the opening waited for the open PATCH');
      expect(copied(during, policyId)).toEqual(V1);
    } finally {
      release();
      await open;
    }
    const after = await db.tenant(c.orgId, async ({ query }) => policyForOpening(query, c.orgId, c.envId, MATCH));
    expect(copied(after, policyId)).toEqual(V2);
  });
});
