import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import * as core from '@dozor/core/oncall';
import { toClient } from '../common/index.ts';
import { NOBODY_REASONS as ONCALL_NOBODY_REASONS } from '../oncall/index.ts';
import {
  CreatePolicyRequest,
  DEFAULT_REPEAT_PAUSE_MIN,
  type FALLBACK_REASONS,
  MAX_READ_OVERRIDES,
  MAX_RECIPIENTS,
  MAX_REPEAT,
  MAX_REPEAT_PAUSE_MIN,
  MAX_REPORTED_PATHS,
  MAX_STEP_WARNINGS,
  MAX_STEPS,
  NOBODY_REASONS,
  Policy,
  RECIPIENT_NOBODY_REASONS,
  SNAPSHOT_ID_PATTERN,
  SimulateRequest,
  SimulateResponse,
  SimulateView,
  SimulatedStepView,
  SnapshotRefId,
  type StepWarning,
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

describe('T-261: simulate with severity, recipients, warnings, cycle, level and offset', () => {
  type CoreNobody = Extract<core.Recipient, { type: 'nobody' }>['reason'];

  it('the reasons and limits are copies of @dozor/core/oncall', () => {
    expectTypeOf<(typeof NOBODY_REASONS)[number]>().toEqualTypeOf<core.NobodyReason>();
    expectTypeOf<(typeof FALLBACK_REASONS)[number]>().toEqualTypeOf<core.Fallback['reason']>();
    expectTypeOf<(typeof RECIPIENT_NOBODY_REASONS)[number]>().toEqualTypeOf<CoreNobody>();
    expectTypeOf<Exclude<z.output<typeof StepWarning>['code'], 'overrides_truncated'>>().toEqualTypeOf<core.ResolveWarning['code']>();
    expect(NOBODY_REASONS).toEqual(ONCALL_NOBODY_REASONS);
    expect(MAX_REPORTED_PATHS).toBe(core.MAX_REPORTED_PATHS);
    expect(MAX_READ_OVERRIDES).toBe(core.MAX_OVERRIDES);
    expect(new Set(RECIPIENT_NOBODY_REASONS).size).toBe(RECIPIENT_NOBODY_REASONS.length);
  });

  it('the body may name a severity; nothing else is added', () => {
    expect(SimulateRequest.safeParse({ severity: 'warning' }).success).toBe(true);
    expect(SimulateRequest.safeParse({ start_at: '2030-01-07T00:00:00Z', severity: 'critical' }).success).toBe(true);
    expect(SimulateRequest.safeParse({ severity: 'info' }).success).toBe(false);
    expect(SimulateRequest.safeParse({ severity: null }).success).toBe(false);
    expect(SimulateRequest.safeParse({ level: 1 }).success).toBe(false);
    expect(policiesSimulate.body).toBe(SimulateRequest);
  });

  const step = {
    at: '2030-01-07T00:05:00.000Z',
    targets: [{ type: 'schedule', id: OTHER, layer: 'primary' }],
    cycle: 0,
    level: 2,
    offset_min: 5,
    recipients: [
      { type: 'user', user_id: ID, via: { schedule_id: OTHER, layer: 'primary' }, muted: true },
      { type: 'user', user_id: ID, via: null, muted: false, fallback: { to: 'admins', reason: 'all_on_vacation' } },
      { type: 'channel', channel_id: ID },
      { type: 'nobody', schedule_id: null, layer: null, reason: 'no_targets' },
    ],
    warnings: [
      { code: 'ignored_entries', schedule_id: OTHER, paths: ['overrides[0]'] },
      { code: 'primary_equals_reserve', schedule_id: OTHER, user_id: ID },
      { code: 'members_truncated', schedule_id: OTHER },
      { code: 'admins_truncated' },
      { code: 'overrides_truncated', schedule_id: OTHER, limit: 2000 },
    ],
  };

  it('a step says which cycle and level it is, who is paged and what the engine noticed', () => {
    expect(SimulatedStepView.safeParse(step).success).toBe(true);
    expect(policiesSimulate.response).toBe(SimulateView);
    for (const bad of [
      { cycle: -1 },
      { cycle: MAX_REPEAT + 1 },
      { level: 0 },
      { level: MAX_STEPS + 1 },
      { offset_min: -1 },
      { offset_min: 1.5 },
      { recipients: undefined },
      { warnings: undefined },
      { recipients: [{ type: 'nobody', schedule_id: null, layer: null, reason: 'asleep' }] },
      { recipients: [{ type: 'user', user_id: ID, via: null, muted: false, fallback: { to: 'everyone', reason: 'no_layer' } }] },
      { recipients: [{ type: 'user', user_id: ID, via: null, muted: false, fallback: { to: 'admins', reason: 'invalid_target' } }] },
      { recipients: [{ type: 'user', user_id: 'u'.repeat(65), via: null, muted: false }] },
      { warnings: [{ code: 'ignored_entries', schedule_id: OTHER, paths: Array.from({ length: MAX_REPORTED_PATHS + 1 }, () => 'x') }] },
      { warnings: Array.from({ length: MAX_STEP_WARNINGS + 1 }, () => ({ code: 'admins_truncated' })) },
      { recipients: Array.from({ length: MAX_RECIPIENTS + 1 }, () => ({ type: 'channel', channel_id: ID })) },
    ]) {
      expect(SimulatedStepView.safeParse({ ...step, ...bad }).success, JSON.stringify(bad).slice(0, 120)).toBe(false);
    }
  });

  it('a client of the old answer reads the new one; a client of the new one keeps an unknown recipient or warning', () => {
    expect(toClient(SimulateResponse).safeParse([step]).success).toBe(true);
    expect(SimulateResponse.safeParse([step]).success).toBe(true);
    const later = { ...step, recipients: [{ type: 'phone_tree', id: 'x' }], warnings: [{ code: 'something_new' }] };
    expect(SimulateView.safeParse([later]).success).toBe(false);
    expect(toClient(SimulateView).safeParse([later]).success).toBe(true);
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
