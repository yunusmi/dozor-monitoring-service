// Shared vectors of the policy of a new incident: the cases of apps/worker/src/incidents/pure.test.ts "policy of a new incident" are
// repeated here against the API's copy (policy.ts) with the same rows and expectations, so the engine and a manual opening cannot copy
// a policy differently without a failing test. A change of either side must change both files. The manual match is new here.
import { readSnapshot } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import type { Query } from './escalate.ts';
import { adminsCopy, chooseBinding, gapAfterStepZero, openingPolicy, policyForOpening, toCoreTarget } from './policy.ts';
import type { Row } from './rows.ts';

describe('policy of a new incident (worker pure.test.ts, value for value)', () => {
  const svc = 'svc';
  it('takes the most specific binding, equal ones by policy id', () => {
    const bindings = [
      { policyId: 'p-any', serviceId: null, checkKind: null, severity: null },
      { policyId: 'p-kind', serviceId: null, checkKind: 'http', severity: null },
      { policyId: 'p-sev-b', serviceId: null, checkKind: null, severity: 'critical' },
      { policyId: 'p-sev-a', serviceId: null, checkKind: null, severity: 'critical' },
      { policyId: 'p-svc', serviceId: svc, checkKind: null, severity: null },
      { policyId: 'p-other', serviceId: 'other', checkKind: 'http', severity: 'critical' },
    ];
    expect(chooseBinding(bindings, { serviceId: svc, checkKind: 'http', severity: 'critical' })).toBe('p-svc');
    expect(chooseBinding(bindings, { serviceId: 'x', checkKind: 'http', severity: 'critical' })).toBe('p-kind');
    expect(chooseBinding(bindings, { serviceId: 'x', checkKind: 'tcp', severity: 'critical' })).toBe('p-sev-a');
    expect(chooseBinding(bindings, { serviceId: 'x', checkKind: 'tcp', severity: 'warning' })).toBe('p-any');
    expect(chooseBinding([], { serviceId: 'x', checkKind: 'tcp', severity: 'warning' })).toBeNull();
  });

  it('reads stored targets; a schedule without a layer is its primary layer', () => {
    expect(toCoreTarget({ type: 'schedule', id: 's1' })).toEqual({ type: 'schedule', scheduleId: 's1', layer: 'primary' });
    expect(toCoreTarget({ type: 'schedule', id: 's1', layer: 'secondary' })).toMatchObject({ layer: 'secondary' });
    expect(toCoreTarget({ type: 'user', id: 'u1' })).toEqual({ type: 'user', userId: 'u1' });
    expect(toCoreTarget({ type: 'channel', id: 'c1' })).toEqual({ type: 'channel', channelId: 'c1' });
    expect(toCoreTarget({ type: 'schedule', id: 's1', layer: 'tertiary' })).toBeNull();
    expect(toCoreTarget({ type: 'user' })).toBeNull();
  });

  const rows = {
    id: 'pol-1',
    version: 3,
    repeatTimes: 0,
    repeatPauseMin: 15,
    steps: [
      { delayMin: 5, targets: [{ type: 'schedule', id: 'sch-1' }] },
      { delayMin: 0, targets: [{ type: 'user', id: 'u-1' }] },
    ],
  };

  it('copies the policy and arms the timer with the wait after step 0', () => {
    const p = openingPolicy(rows, []);
    expect(p.policyId).toBe('pol-1');
    expect(p.problem).toBeNull();
    expect(p.gap).toEqual({ kind: 'gap', ms: 5 * 60_000 });
    expect(readSnapshot(JSON.parse(JSON.stringify(p.snapshot)))).toMatchObject({ policyId: 'pol-1', version: 3, repeatPauseMin: 15 });
    expect(gapAfterStepZero(p.snapshot, 0, 'pol-1')).toEqual({ kind: 'gap', ms: 5 * 60_000 });
  });

  it('a one-step plan arms nothing; without a policy, or with one that cannot be copied, the admins get a readable copy', () => {
    const [first] = rows.steps;
    if (first === undefined) throw new Error('fixture');
    expect(openingPolicy({ ...rows, steps: [first] }, []).gap).toEqual({ kind: 'none' });
    const none = openingPolicy(null, ['u-owner', 'u-admin']);
    expect(none).toMatchObject({ policyId: null, gap: { kind: 'none' }, problem: null });
    expect(readSnapshot(JSON.parse(JSON.stringify(none.snapshot)))).toEqual({
      policyId: 'admins',
      version: 1,
      repeatTimes: 0,
      repeatPauseMin: 15,
      levels: [{ delayMin: 0, targets: [{ type: 'user', userId: 'u-owner' }, { type: 'user', userId: 'u-admin' }] }],
    });
    const broken = openingPolicy({ ...rows, steps: [{ delayMin: 5, targets: [{ type: 'pager', id: 'x' }] }] }, ['u-owner']);
    expect(broken).toMatchObject({ policyId: 'pol-1', snapshot: { policyId: 'admins', version: 1 }, gap: { kind: 'none' } });
    expect(broken.problem).toMatch(/^invalid_policy/);
    expect(adminsCopy(Array.from({ length: 30 }, (_, i) => `u${i}`)).levels[0]?.targets).toHaveLength(20);
  });

  it('reads the copy of an existing incident: empty without a policy is none, empty with one is unknown', () => {
    expect(gapAfterStepZero({}, 0, null)).toEqual({ kind: 'none' });
    expect(gapAfterStepZero({}, 0, 'pol-1')).toEqual({ kind: 'unknown' });
  });
});

describe('the match of a manual incident (T-233)', () => {
  const bindings = [
    { policyId: 'p-any', serviceId: null, checkKind: null, severity: null },
    { policyId: 'p-kind', serviceId: null, checkKind: 'http', severity: null },
    { policyId: 'p-crit', serviceId: null, checkKind: null, severity: 'critical' },
    { policyId: 'p-svc-http', serviceId: 'svc', checkKind: 'http', severity: null },
    { policyId: 'p-svc', serviceId: 'svc', checkKind: null, severity: null },
  ];

  it('a binding that names a check kind never binds an incident without one; service and severity bind as for the engine', () => {
    expect(chooseBinding(bindings, { serviceId: 'svc', checkKind: null, severity: 'critical' })).toBe('p-svc');
    expect(chooseBinding(bindings, { serviceId: 'other', checkKind: null, severity: 'critical' })).toBe('p-crit');
    expect(chooseBinding(bindings, { serviceId: 'other', checkKind: null, severity: 'warning' })).toBe('p-any');
  });

  it('an incident without a service is bound only by bindings that name no service', () => {
    expect(chooseBinding(bindings, { serviceId: null, checkKind: null, severity: 'critical' })).toBe('p-crit');
    expect(chooseBinding(bindings.filter((b) => b.serviceId !== null), { serviceId: null, checkKind: null, severity: 'warning' })).toBeNull();
  });
});

describe('policyForOpening: the reads of the worker store', () => {
  const POLICY = '0190a1b2-c3d4-7e5f-8a9b-00000000p001';
  function scripted(o: { bindings: Row[]; policy?: Row | null; steps?: Row[]; admins?: Row[] }): { query: Query; sql: string[] } {
    const sql: string[] = [];
    const query: Query = (text) => {
      sql.push(text);
      if (text.includes('FROM policy_bindings')) return Promise.resolve(o.bindings);
      if (text.includes('FROM escalation_policies')) return Promise.resolve(o.policy === undefined || o.policy === null ? [] : [o.policy]);
      if (text.includes('FROM policy_steps')) return Promise.resolve(o.steps ?? []);
      if (text.includes('FROM memberships')) return Promise.resolve(o.admins ?? []);
      return Promise.reject(new Error(`unexpected statement: ${text.slice(0, 60)}`));
    };
    return { query, sql };
  }
  const match = { serviceId: 'svc', checkKind: null, severity: 'critical' };

  it('copies the bound policy without reading the admins', async () => {
    const db = scripted({
      bindings: [{ policy_id: POLICY, service_id: 'svc', check_kind: null, severity: null }],
      policy: { id: POLICY, version: 2, repeat_times: 1, repeat_pause_min: 10 },
      steps: [{ delay_min: 3, targets: [{ type: 'user', id: 'u-1' }] }, { delay_min: 0, targets: [{ type: 'user', id: 'u-2' }] }],
    });
    const p = await policyForOpening(db.query, 'org', 'env', match);
    expect(p).toMatchObject({ policyId: POLICY, gap: { kind: 'gap', ms: 3 * 60_000 }, problem: null, snapshot: { policyId: POLICY, version: 2 } });
    expect(db.sql.some((s) => s.includes('FROM memberships'))).toBe(false);
  });

  it('without a binding, or a bound policy that is gone, the admins of the environment get the copy', async () => {
    const admins = [{ user_id: 'u-owner' }, { user_id: 'u-admin' }];
    const none = await policyForOpening(scripted({ bindings: [], admins }).query, 'org', 'env', match);
    expect(none).toMatchObject({ policyId: null, gap: { kind: 'none' }, snapshot: { policyId: 'admins' } });
    expect(none.snapshot.levels[0]?.targets).toEqual([{ type: 'user', userId: 'u-owner' }, { type: 'user', userId: 'u-admin' }]);
    const gone = await policyForOpening(scripted({ bindings: [{ policy_id: POLICY, service_id: null, check_kind: null, severity: null }], policy: null, admins }).query, 'org', 'env', match);
    expect(gone).toMatchObject({ policyId: null, snapshot: { policyId: 'admins' } });
  });
});
