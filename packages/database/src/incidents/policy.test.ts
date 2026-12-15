// T-240: the policy of a new incident, one copy for the engine, the agent sweep and a manual opening; and the engine's round parameters.
import { readSnapshot } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import * as shared from './index.ts';
import { INTERIM_ROUND_PARAMS } from './params.ts';
import { ADMINS_POLICY_ID, adminsCopy, chooseBinding, gapAfterStepZero, NO_GAP, openingPolicy, toCoreTarget } from './policy.ts';

describe('chooseBinding', () => {
  const bindings = [
    { policyId: 'p-any', serviceId: null, checkKind: null, severity: null },
    { policyId: 'p-kind', serviceId: null, checkKind: 'http', severity: null },
    { policyId: 'p-sev-b', serviceId: null, checkKind: null, severity: 'critical' },
    { policyId: 'p-sev-a', serviceId: null, checkKind: null, severity: 'critical' },
    { policyId: 'p-svc', serviceId: 'svc', checkKind: null, severity: null },
    { policyId: 'p-other', serviceId: 'other', checkKind: 'http', severity: 'critical' },
  ];

  it('the most specific binding wins (service > kind > severity), equal ones by policy id', () => {
    expect(chooseBinding(bindings, { serviceId: 'svc', checkKind: 'http', severity: 'critical' })).toBe('p-svc');
    expect(chooseBinding(bindings, { serviceId: 'x', checkKind: 'http', severity: 'critical' })).toBe('p-kind');
    expect(chooseBinding(bindings, { serviceId: 'x', checkKind: 'tcp', severity: 'critical' })).toBe('p-sev-a');
    expect(chooseBinding([...bindings].reverse(), { serviceId: 'x', checkKind: 'tcp', severity: 'critical' })).toBe('p-sev-a');
    expect(chooseBinding(bindings, { serviceId: 'x', checkKind: 'tcp', severity: 'warning' })).toBe('p-any');
    expect(chooseBinding([], { serviceId: 'x', checkKind: 'tcp', severity: 'warning' })).toBeNull();
  });

  it('a null in the match (a manual incident) is bound only by bindings that leave that field open', () => {
    expect(chooseBinding(bindings, { serviceId: 'svc', checkKind: null, severity: 'critical' })).toBe('p-svc');
    expect(chooseBinding(bindings, { serviceId: null, checkKind: null, severity: 'critical' })).toBe('p-sev-a');
    expect(chooseBinding(bindings.filter((b) => b.serviceId !== null || b.checkKind !== null), { serviceId: null, checkKind: null, severity: 'warning' })).toBeNull();
  });
});

describe('the copy of a policy', () => {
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

  it('reads stored targets; a schedule without a layer is its primary layer', () => {
    expect(toCoreTarget({ type: 'schedule', id: 's1' })).toEqual({ type: 'schedule', scheduleId: 's1', layer: 'primary' });
    expect(toCoreTarget({ type: 'schedule', id: 's1', layer: 'secondary' })).toMatchObject({ layer: 'secondary' });
    expect(toCoreTarget({ type: 'user', id: 'u1' })).toEqual({ type: 'user', userId: 'u1' });
    expect(toCoreTarget({ type: 'channel', id: 'c1' })).toEqual({ type: 'channel', channelId: 'c1' });
    for (const bad of [{ type: 'schedule', id: 's1', layer: 'tertiary' }, { type: 'user' }, { type: 'pager', id: 'x' }, null, 'u1']) expect(toCoreTarget(bad)).toBeNull();
  });

  it('copies the bound policy and arms the timer with the wait after step 0', () => {
    const p = openingPolicy(rows, []);
    expect(p).toMatchObject({ policyId: 'pol-1', problem: null, gap: { kind: 'gap', ms: 5 * 60_000 } });
    expect(readSnapshot(JSON.parse(JSON.stringify(p.snapshot)))).toMatchObject({ policyId: 'pol-1', version: 3, repeatPauseMin: 15 });
    expect(gapAfterStepZero(p.snapshot, 0, 'pol-1')).toEqual({ kind: 'gap', ms: 5 * 60_000 });
  });

  it('without a policy, or with one that cannot be copied, the admins get a readable copy (at most 20)', () => {
    const none = openingPolicy(null, ['u-owner', 'u-admin']);
    expect(none).toMatchObject({ policyId: null, gap: NO_GAP, problem: null });
    expect(readSnapshot(JSON.parse(JSON.stringify(none.snapshot)))).toEqual({
      policyId: ADMINS_POLICY_ID,
      version: 1,
      repeatTimes: 0,
      repeatPauseMin: 15,
      levels: [{ delayMin: 0, targets: [{ type: 'user', userId: 'u-owner' }, { type: 'user', userId: 'u-admin' }] }],
    });
    for (const steps of [[{ delayMin: 5, targets: [{ type: 'pager', id: 'x' }] }], [{ delayMin: 5, targets: 'u-1' }]]) {
      const broken = openingPolicy({ ...rows, steps }, ['u-owner']);
      expect(broken).toMatchObject({ policyId: 'pol-1', snapshot: { policyId: ADMINS_POLICY_ID }, gap: { kind: 'none' } });
      expect(broken.problem).toMatch(/^invalid_policy: targets/);
    }
    expect(adminsCopy(Array.from({ length: 30 }, (_, i) => `u${String(i)}`)).levels[0]?.targets).toHaveLength(20);
  });

  it('the copy of an existing incident: empty without a policy is none, empty with one or unreadable is unknown', () => {
    expect(gapAfterStepZero({}, 0, null)).toEqual({ kind: 'none' });
    expect(gapAfterStepZero({}, 0, 'pol-1')).toEqual({ kind: 'unknown' });
    expect(gapAfterStepZero('garbage', 0, null)).toEqual({ kind: 'unknown' });
    const p = openingPolicy(rows, []);
    // a plan restarted at base 1 waits after its own step 0 as long as the first plan did
    expect(gapAfterStepZero(p.snapshot, 1, 'pol-1')).toEqual({ kind: 'gap', ms: 5 * 60_000 });
    const one = openingPolicy({ ...rows, steps: rows.steps.slice(0, 1) }, []);
    expect(gapAfterStepZero(one.snapshot, 0, 'pol-1')).toEqual({ kind: 'none' });
  });
});

describe('INTERIM_ROUND_PARAMS', () => {
  it('pins every interim value and cannot be changed by a caller', () => {
    expect(INTERIM_ROUND_PARAMS).toEqual({
      severityRaise: { mode: 'ignore' },
      ownVsGrouping: 'own_first',
      groupIntoMutedRoot: 'group',
      muteExistingDuringWindow: true,
      groupThroughHealthyService: true,
      unconfirmedCountsAs: 'ok',
      windowAfterClose: 'keep',
      recoveryForMaintenance: false,
      ackOnResolve: 'leave_null',
    });
    expect(Object.isFrozen(INTERIM_ROUND_PARAMS)).toBe(true);
    expect(Object.isFrozen(INTERIM_ROUND_PARAMS.severityRaise)).toBe(true);
  });

  it('the package entry exports the shared pieces', () => {
    for (const name of ['changeStatement', 'eventsStatement', 'toIncident', 'notificationsOf', 'notifyOutboxStatement', 'lockIncident', 'checkState', 'incidentValues', 'openingPolicy', 'INTERIM_ROUND_PARAMS']) {
      expect(shared, name).toHaveProperty(name);
    }
  });
});
