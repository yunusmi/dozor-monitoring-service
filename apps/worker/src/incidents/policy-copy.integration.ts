// T-275 against the dev stand (slot DOZOR_IT_SLOT, e.g. t275a): the copy of the escalation policy an incident opens with is one version
// of the policy, never the head of version N with the steps of N+1, whatever a concurrent PATCH of the API commits meanwhile
// (IncidentStore.policy reads head and steps in one statement). The PATCH here writes as the API does (apps/api oncall store
// updatePolicy): the head locked FOR NO KEY UPDATE, its version raised, its steps deleted and inserted again, in one transaction.
import { readSnapshot } from '@dozor/core/oncall';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany } from '../integration/support.ts';
import { openingPolicy } from './policy.ts';
import { IncidentStore, type Query } from './store.ts';

let app: App;
beforeAll(() => {
  app = appDatabase();
});
afterAll(async () => {
  await app.close();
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

async function insertSteps(query: Query, c: Company, policyId: string, v: Version): Promise<void> {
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

/** A company with one policy at V1. */
async function policyAtV1(): Promise<{ c: Company; policyId: string }> {
  const c = await createCompany(app, 0);
  const policyId = uuidv7();
  await app.tenant(c.orgId, async ({ query }) => {
    await query('INSERT INTO escalation_policies (org_id, id, name, repeat_times, repeat_pause_min, version) VALUES ($1, $2, $3, $4, $5, $6)', [
      c.orgId,
      policyId,
      'Night',
      V1.repeatTimes,
      V1.repeatPauseMin,
      V1.version,
    ]);
    await insertSteps(query, c, policyId, V1);
  });
  return { c, policyId };
}

/** The writes of a PATCH to V2, in the transaction of `query`, as the API makes them. */
async function patchWrites(query: Query, c: Company, policyId: string): Promise<void> {
  expect(await query('SELECT 1 AS locked FROM escalation_policies WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [c.orgId, policyId])).toHaveLength(1);
  await query('UPDATE escalation_policies SET repeat_times = $3, repeat_pause_min = $4, version = $5 WHERE org_id = $1 AND id = $2', [
    c.orgId,
    policyId,
    V2.repeatTimes,
    V2.repeatPauseMin,
    V2.version,
  ]);
  await query('DELETE FROM policy_steps WHERE org_id = $1 AND policy_id = $2', [c.orgId, policyId]);
  await insertSteps(query, c, policyId, V2);
}

/** A whole PATCH to V2, committed before it returns. */
const patch = (c: Company, policyId: string): Promise<void> => app.tenant(c.orgId, async ({ query }) => patchWrites(query, c, policyId));

/** What a copy holds, comparable with a Version. */
function copied(rows: Awaited<ReturnType<IncidentStore['policy']>>): Version {
  const opening = openingPolicy(rows, []);
  // a copy the store could not make would be the admins' copy, with the problem named
  expect(opening.problem).toBeNull();
  const s = readSnapshot(opening.snapshot);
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

/** A query of the reader that commits a PATCH to V2 right after its first statement naming escalation_policies has answered. */
function patchingAfterHead(query: Query, c: Company, policyId: string): { query: Query; patched: () => boolean } {
  let patched = false;
  return {
    query: async (sql, values) => {
      const rows = await query(sql, values);
      if (!patched && sql.includes('FROM escalation_policies')) {
        patched = true;
        await patch(c, policyId);
      }
      return rows;
    },
    patched: () => patched,
  };
}

describe('T-275: the copy of a policy is one version of it', () => {
  it('a PATCH committed between the reads of a two-statement copy mixes the versions (the race the store must not have)', async () => {
    // The control: the reads of before T-275 (head, then steps, each its own snapshot) through the same interleaving. If this stops
    // mixing, the hook no longer puts the PATCH where the race is, and the next test proves nothing.
    const { c, policyId } = await policyAtV1();
    const mixed = await app.tenant(c.orgId, async ({ query }) => {
      const reader = patchingAfterHead(query, c, policyId);
      const [head] = await reader.query('SELECT version FROM escalation_policies WHERE org_id = $1 AND id = $2', [c.orgId, policyId]);
      const steps = await reader.query('SELECT delay_min FROM policy_steps WHERE org_id = $1 AND policy_id = $2 ORDER BY position', [c.orgId, policyId]);
      expect(reader.patched()).toBe(true);
      return { version: Number(head?.['version']), delays: steps.map((row) => Number(row['delay_min'])) };
    });
    expect(mixed).toEqual({ version: V1.version, delays: V2.steps.map((step) => step.delayMin) });
  });

  it('IncidentStore.policy under a PATCH committed right after its read of the head: all of version 1, then all of version 2', async () => {
    const { c, policyId } = await policyAtV1();
    const first = await app.tenant(c.orgId, async ({ query }) => {
      const reader = patchingAfterHead(query, c, policyId);
      const rows = await new IncidentStore(reader.query, c.orgId, uuidv7).policy(policyId);
      // the PATCH did commit inside the read (otherwise the test would show nothing)
      expect(reader.patched()).toBe(true);
      return rows;
    });
    expect(first?.id).toBe(policyId);
    expect(copied(first)).toEqual(V1);
    // the next opening copies the new version, whole
    const next = await app.tenant(c.orgId, async ({ query }) => new IncidentStore(query, c.orgId, uuidv7).policy(policyId));
    expect(copied(next)).toEqual(V2);
  });

  it('a PATCH still open neither blocks the copy nor leaks into it; after its commit the copy is version 2', async () => {
    const { c, policyId } = await policyAtV1();
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let written: () => void = () => undefined;
    const writesDone = new Promise<void>((resolve) => {
      written = resolve;
    });
    // the PATCH holds the head FOR NO KEY UPDATE and its new steps, uncommitted, until released
    const open = app.tenant(c.orgId, async ({ query }) => {
      await patchWrites(query, c, policyId);
      written();
      await released;
    });
    try {
      await writesDone;
      const read = app.tenant(c.orgId, async ({ query }) => new IncidentStore(query, c.orgId, uuidv7).policy(policyId));
      // a read that waited for the lock of the PATCH (FOR SHARE on the head) would still be waiting: the PATCH commits only when released
      const waited = new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), 5_000));
      const during = await Promise.race([read, waited]);
      expect(during).not.toBe('waited');
      expect(copied(during === 'waited' ? null : during)).toEqual(V1);
    } finally {
      release();
      await open;
    }
    const after = await app.tenant(c.orgId, async ({ query }) => new IncidentStore(query, c.orgId, uuidv7).policy(policyId));
    expect(copied(after)).toEqual(V2);
  });

  it('a policy without steps copies as none and a missing policy reads as null', async () => {
    const { c, policyId } = await policyAtV1();
    await app.tenant(c.orgId, async ({ query }) => {
      await query('DELETE FROM policy_steps WHERE org_id = $1 AND policy_id = $2', [c.orgId, policyId]);
    });
    const rows = await app.tenant(c.orgId, async ({ query }) => new IncidentStore(query, c.orgId, uuidv7).policy(policyId));
    expect(rows).toEqual({ id: policyId, version: V1.version, repeatTimes: V1.repeatTimes, repeatPauseMin: V1.repeatPauseMin, steps: [] });
    const gone = await app.tenant(c.orgId, async ({ query }) => new IncidentStore(query, c.orgId, uuidv7).policy(uuidv7()));
    expect(gone).toBeNull();
  });
});
