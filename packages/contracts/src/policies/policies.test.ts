import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import * as core from '@dozor/core/oncall';
import { toClient } from '../common/index.ts';
import {
  CreatePolicyRequest,
  DEFAULT_REPEAT_PAUSE_MIN,
  MAX_REPEAT_PAUSE_MIN,
  Policy,
  SNAPSHOT_ID_PATTERN,
  SnapshotRefId,
  Target,
  TargetInput,
  UpdatePolicyRequest,
  policiesSimulate,
  policiesUpdate,
} from './index.ts';

const ID = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
const OTHER = '0f1e2d3c-0000-4000-8000-0000000000bb';
const step = { delay_min: 0, targets: [{ type: 'schedule', id: OTHER, layer: 'primary' }] };
const create = (over: object = {}): object => ({ name: 'Backend', repeat_times: 2, steps: [step], bindings: [], ...over });
const stored = (over: object = {}): object => ({
  id: ID,
  version: 3,
  name: 'Backend',
  repeat_times: 2,
  repeat_pause_min: 15,
  steps: [{ position: 0, ...step }],
  bindings: [{ service_id: null, check_kind: null, severity: 'critical' }],
  ...over,
});

describe('repeat_pause_min (Q-19): whole minutes 0..1440, a new policy gets 15', () => {
  it('the bounds and the default are the ones of @dozor/core/oncall', () => {
    expect(MAX_REPEAT_PAUSE_MIN).toBe(core.MAX_REPEAT_PAUSE_MIN);
    expect(DEFAULT_REPEAT_PAUSE_MIN).toBe(core.DEFAULT_REPEAT_PAUSE_MIN);
    expect(DEFAULT_REPEAT_PAUSE_MIN).toBe(15);
  });

  it('create fills in 15 when the field is absent and keeps a given value', () => {
    const absent = CreatePolicyRequest.parse(create());
    expect(absent.repeat_pause_min).toBe(15);
    for (const v of [0, 1, 40, 1440]) expect(CreatePolicyRequest.parse(create({ repeat_pause_min: v })).repeat_pause_min).toBe(v);
  });

  it('create, update and the stored policy refuse anything but a whole number in range', () => {
    for (const v of [-1, 1441, 1.5, '15', null, Number.NaN, Infinity]) {
      expect(CreatePolicyRequest.safeParse(create({ repeat_pause_min: v })).success, String(v)).toBe(false);
      expect(UpdatePolicyRequest.safeParse({ repeat_pause_min: v }).success, String(v)).toBe(false);
      expect(Policy.safeParse(stored({ repeat_pause_min: v })).success, String(v)).toBe(false);
    }
  });

  it('update has no default: a change without the field keeps the pause', () => {
    expect(UpdatePolicyRequest.parse({ name: 'Renamed' })).toEqual({ name: 'Renamed' });
    expect(UpdatePolicyRequest.parse({ repeat_pause_min: 0 })).toEqual({ repeat_pause_min: 0 });
    expect(policiesUpdate.body.safeParse({ repeat_pause_min: 30, repeat_times: 1 }).success).toBe(true);
  });

  it('the stored policy always carries the pause and the version', () => {
    expect(Policy.safeParse(stored()).success).toBe(true);
    expect(Policy.safeParse(stored({ repeat_pause_min: undefined })).success).toBe(false);
    expect(Policy.safeParse(stored({ version: undefined })).success).toBe(false);
  });
});

describe('version: the policy says which edit it is', () => {
  it('is a whole number from 0', () => {
    for (const v of [1, 2, Number.MAX_SAFE_INTEGER]) expect(Policy.safeParse(stored({ version: v })).success, String(v)).toBe(true);
    for (const v of [0, -1, 1.5, '3', null, Number.MAX_SAFE_INTEGER + 1]) expect(Policy.safeParse(stored({ version: v })).success, String(v)).toBe(false);
  });

  it('is not something a client sends', () => {
    expect(CreatePolicyRequest.safeParse(create({ version: 1 })).success).toBe(false);
    expect(UpdatePolicyRequest.safeParse({ version: 1 }).success).toBe(false);
  });

  it('a client reads both new fields', () => {
    const read = toClient(Policy).parse(stored({ version: 7, repeat_pause_min: 40 }));
    expect(read.version).toBe(7);
    expect(read.repeat_pause_min).toBe(40);
    expectTypeOf<z.output<typeof Policy>['version']>().toEqualTypeOf<number>();
    expectTypeOf<z.output<typeof Policy>['repeat_pause_min']>().toEqualTypeOf<number>();
  });
});

describe('policy and target ids follow the snapshot rule of T-013 ([A-Za-z0-9_-]{1,64})', () => {
  // Shared cases with core's isSnapshotId: the pattern here must agree with it on every one.
  const cases = [ID, OTHER, ID.toUpperCase(), 'a', 'p'.repeat(64), 'p'.repeat(65), '', 'bad id!', 'a:b', 'a,b', 'a.b', 'юникод', 'a\u0000', 'a\n'];

  it('the pattern is a copy of isSnapshotId and MAX_SNAPSHOT_ID_LENGTH of @dozor/core/oncall', () => {
    for (const c of cases) expect(SNAPSHOT_ID_PATTERN.test(c), JSON.stringify(c)).toBe(core.isSnapshotId(c));
    expect(SNAPSHOT_ID_PATTERN.test('p'.repeat(core.MAX_SNAPSHOT_ID_LENGTH))).toBe(true);
    expect(SNAPSHOT_ID_PATTERN.test('p'.repeat(core.MAX_SNAPSHOT_ID_LENGTH + 1))).toBe(false);
  });

  it('every id the schema accepts is one a copy accepts', () => {
    for (const c of cases) {
      if (SnapshotRefId.safeParse(c).success) expect(core.isSnapshotId(c), c).toBe(true);
    }
    expect(SnapshotRefId.safeParse(ID).success).toBe(true);
    expect(SnapshotRefId.safeParse(ID.toUpperCase()).success).toBe(true);
  });

  it('the policy id, the path id and every target id refuse what a copy would refuse', () => {
    for (const bad of ['p'.repeat(65), '', 'bad id!', `${ID}:x`, 'not-a-uuid']) {
      expect(Policy.safeParse(stored({ id: bad })).success, bad).toBe(false);
      expect(policiesSimulate.params.safeParse({ id: bad }).success, bad).toBe(false);
      for (const type of ['schedule', 'user', 'channel']) {
        expect(Target.safeParse({ type, id: bad }).success, `${type} ${bad}`).toBe(false);
        expect(TargetInput.safeParse({ type, id: bad }).success, `${type} ${bad}`).toBe(false);
      }
    }
    for (const type of ['schedule', 'user', 'channel']) {
      expect(Target.safeParse({ type, id: ID }).success).toBe(true);
      expect(TargetInput.safeParse({ type, id: ID }).success).toBe(true);
    }
  });

  it('a stored policy turns into a copy that readSnapshot accepts', () => {
    const p = Policy.parse(stored({ repeat_pause_min: 0 }));
    const engine: core.Policy = {
      id: p.id,
      version: p.version,
      repeatTimes: p.repeat_times,
      levels: p.steps.map((s) => ({
        delayMin: s.delay_min,
        targets: s.targets.map((t): core.Target => (t.type === 'user' ? { type: 'user', userId: t.id } : t.type === 'channel' ? { type: 'channel', channelId: t.id } : { type: 'schedule', scheduleId: t.id, layer: t.layer ?? 'primary' })),
      })),
    };
    const copy = core.snapshotPolicy(engine, { repeatPauseMin: p.repeat_pause_min });
    expect(core.readSnapshot(JSON.parse(JSON.stringify(copy)))).toEqual(copy);
    expect(copy.repeatPauseMin).toBe(0);
    expect(copy.version).toBe(3);
  });
});
