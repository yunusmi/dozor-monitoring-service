import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_MEMBERS, MAX_OVERRIDES, MAX_RESTRICTIONS, MAX_VACATIONS, isPlannable, validatePolicy, validateSchedule } from './index.ts';
import type { Policy, Schedule, ValidationContext } from './index.ts';

const ctx: ValidationContext = {
  userIds: new Set(['u1', 'u2']),
  schedules: new Map([['s1', new Set<'primary' | 'secondary'>(['primary'])]]),
  channelIds: new Set(['ch1']),
};

const good: Policy = {
  id: 'p',
  version: 1,
  repeatTimes: 2,
  levels: [
    { delayMin: 1, targets: [{ type: 'user', userId: 'u1' }] },
    { delayMin: 1440, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }, { type: 'channel', channelId: 'ch1' }] },
  ],
};

const codes = (issues: readonly { path: string; code: string }[]): string[] => issues.map((i) => `${i.path}:${i.code}`);

test('a correct policy has no issues, the delay bounds 1 and 1440 are inclusive', () => {
  assert.deepEqual(validatePolicy(good, ctx), []);
});

test('the last level needs no delay: 0 is valid there, but not on the levels before it', () => {
  const last0: Policy = { ...good, levels: [good.levels[0] as Policy['levels'][number], { delayMin: 0, targets: [{ type: 'user', userId: 'u2' }] }] };
  assert.deepEqual(validatePolicy(last0, ctx), []);
  const first0: Policy = { ...good, levels: [{ delayMin: 0, targets: [{ type: 'user', userId: 'u2' }] }, ...good.levels.slice(1)] };
  assert.deepEqual(codes(validatePolicy(first0, ctx)), ['levels[0].delayMin:delay_out_of_range']);
  const nan: Policy = { ...good, levels: [{ delayMin: Number.NaN, targets: [{ type: 'user', userId: 'u2' }] }, ...good.levels.slice(1)] };
  assert.deepEqual(codes(validatePolicy(nan, ctx)), ['levels[0].delayMin:delay_out_of_range']);
});

test('policy bounds and duplicate targets are reported', () => {
  const u = { type: 'user', userId: 'u1' } as const;
  const many: Policy = {
    ...good,
    repeatTimes: 21,
    levels: [
      { delayMin: 1, targets: [u, u] },
      { delayMin: 1, targets: Array.from({ length: 21 }, (_, i) => ({ type: 'channel' as const, channelId: i === 0 ? 'ch1' : `x${i}` })) },
    ],
  };
  const found = codes(validatePolicy(many, ctx));
  assert.ok(found.includes('repeatTimes:repeat_times_invalid'));
  assert.ok(found.includes('levels[0].targets[1]:duplicate_target'));
  assert.ok(found.includes('levels[1].targets:too_many_targets'));
  const levels = Array.from({ length: 21 }, () => ({ delayMin: 1, targets: [u] }));
  assert.ok(codes(validatePolicy({ ...good, levels }, ctx)).includes('levels:too_many_levels'));
});

test('policy: empty levels, bad delays, no targets, unknown users, schedules, layers and channels', () => {
  assert.deepEqual(codes(validatePolicy({ ...good, levels: [] }, ctx)), ['levels:no_levels']);
  const bad: Policy = {
    id: 'p',
    version: 1,
    repeatTimes: -1,
    levels: [
      { delayMin: 0, targets: [] },
      { delayMin: 1441, targets: [{ type: 'user', userId: 'ghost' }] },
      { delayMin: 2.5, targets: [{ type: 'schedule', scheduleId: 'nope', layer: 'primary' }, { type: 'schedule', scheduleId: 's1', layer: 'secondary' }, { type: 'channel', channelId: 'x' }] },
    ],
  };
  assert.deepEqual(codes(validatePolicy(bad, ctx)), [
    'repeatTimes:repeat_times_invalid',
    'levels[0].delayMin:delay_out_of_range',
    'levels[0].targets:no_targets',
    'levels[1].delayMin:delay_out_of_range',
    'levels[1].targets[0].userId:unknown_user',
    'levels[2].delayMin:delay_out_of_range',
    'levels[2].targets[0].scheduleId:unknown_schedule',
    'levels[2].targets[1].layer:unknown_layer',
    'levels[2].targets[2].channelId:unknown_channel',
  ]);
});

const schedule: Schedule = {
  id: 's1',
  timezone: 'Europe/Berlin',
  handoffDow: 1,
  handoffTime: '09:00',
  anchorDate: '2026-03-02',
  rules: { samePersonBothLayers: 'allow' },
  layers: [{ kind: 'primary', rotationDays: 7, members: ['u1', 'u2'], offsetDays: 0, restrictions: [{ type: 'critical_only', from: '00:00', to: '08:00' }] }],
  overrides: [{ id: 'o', kind: 'manual', createdAt: 0, userId: 'u1', startsAt: 1, endsAt: 2 }],
  vacations: [{ userId: 'u2', startsAt: 1, endsAt: 2 }],
};

test('a correct schedule has no issues', () => {
  assert.deepEqual(validateSchedule(schedule, ctx), []);
});

test('schedule: zone, handoff, anchor, layers, members, restrictions, overrides and vacations', () => {
  const bad: Schedule = {
    ...schedule,
    timezone: 'Mars/Base',
    handoffDow: 8,
    handoffTime: '25:00',
    anchorDate: '2026-02-30',
    layers: [
      { kind: 'primary', rotationDays: 0, members: [], offsetDays: 1.5 },
      { kind: 'primary', rotationDays: 7, members: ['ghost'], offsetDays: 0, restrictions: [{ type: 'critical_only', from: '08:00', to: '08:00' }, { type: 'critical_only', from: '1:00', to: '24:00' }] },
    ],
    overrides: [{ id: 'o', kind: 'manual', createdAt: 0, userId: 'ghost', startsAt: 5, endsAt: 5 }],
    vacations: [{ userId: 'ghost', startsAt: 9, endsAt: 1 }],
  };
  assert.deepEqual(codes(validateSchedule(bad, ctx)), [
    'timezone:bad_timezone',
    'handoffDow:bad_handoff_day',
    'handoffTime:bad_handoff_time',
    'anchorDate:bad_anchor_date',
    'layers[0].rotationDays:bad_rotation_days',
    'layers[0].offsetDays:bad_offset_days',
    'layers[0].members:no_members',
    'layers[1].kind:duplicate_layer_kind',
    'layers[1].members[0]:unknown_user',
    'layers[1].restrictions[0]:bad_restriction',
    'layers[1].restrictions[1]:bad_restriction',
    'overrides[0]:bad_range',
    'overrides[0].userId:unknown_user',
    'vacations[0]:bad_range',
    'vacations[0].userId:unknown_user',
  ]);
  assert.deepEqual(codes(validateSchedule({ ...schedule, layers: [] }, ctx)), ['layers:no_layers']);
  assert.deepEqual(codes(validateSchedule({ ...schedule, handoffTime: '09:00:00' }, ctx)), []);
  assert.deepEqual(validateSchedule({ ...schedule, layers: [{ ...(schedule.layers[0] as Schedule['layers'][number]), restrictions: [{ type: 'critical_only', from: '22:00', to: '24:00' }] }] }, ctx), []);
});

test('the anchor date must fall on the handoff weekday, ISO 1 = Monday .. 7 = Sunday', () => {
  assert.deepEqual(codes(validateSchedule({ ...schedule, handoffDow: 2 }, ctx)), ['anchorDate:anchor_dow_mismatch']);
  for (let dow = 1; dow <= 7; dow++) {
    for (let day = 2; day <= 8; day++) { // Monday 2 March .. Sunday 8 March
      const found = codes(validateSchedule({ ...schedule, handoffDow: dow, anchorDate: `2026-03-0${day}` }, ctx));
      assert.deepEqual(found, day - 1 === dow ? [] : ['anchorDate:anchor_dow_mismatch'], `${dow} ${day}`);
    }
  }
  assert.deepEqual(codes(validateSchedule({ ...schedule, handoffDow: 0, anchorDate: '2026-03-01' }, ctx)), ['handoffDow:bad_handoff_day']); // Sunday is 7, not 0
  assert.deepEqual(codes(validateSchedule({ ...schedule, handoffDow: 8 }, ctx)), ['handoffDow:bad_handoff_day']);
  const noAnchor = { ...schedule };
  Reflect.deleteProperty(noAnchor, 'anchorDate');
  assert.deepEqual(codes(validateSchedule(noAnchor, ctx)), ['anchorDate:bad_anchor_date']); // required, never 1970
});

test('being listed in both layers is no problem under either rule; bounds are enforced', () => {
  const both = { ...schedule, layers: [{ kind: 'primary' as const, rotationDays: 7, members: ['u1'], offsetDays: 0 }, { kind: 'secondary' as const, rotationDays: 7, members: ['u1', 'u2'], offsetDays: 0 }] };
  assert.deepEqual(validateSchedule(both, ctx), []);
  assert.deepEqual(validateSchedule({ ...both, rules: { ...both.rules, samePersonBothLayers: 'forbid' } }, ctx), []);
  const big = { ...schedule, layers: [{ kind: 'primary' as const, rotationDays: 367, members: ['u1'], offsetDays: 0 }] };
  assert.deepEqual(codes(validateSchedule(big, ctx)), ['layers[0].rotationDays:bad_rotation_days']);
});

test('schedule: lists are bounded, kinds and ids are checked', () => {
  const layer = schedule.layers[0] as Schedule['layers'][number];
  const found = (over: Partial<Schedule>): string[] => codes(validateSchedule({ ...schedule, ...over }, ctx));
  const overrides = (n: number): Schedule['overrides'] => Array.from({ length: n }, (_, i) => ({ id: `o${i}`, kind: 'manual', createdAt: 0, userId: 'u1', startsAt: 1, endsAt: 2 }));
  const vacations = (n: number): Schedule['vacations'] => Array.from({ length: n }, () => ({ userId: 'u2', startsAt: 1, endsAt: 2 }));
  assert.deepEqual(found({ overrides: overrides(MAX_OVERRIDES), vacations: vacations(MAX_VACATIONS) }), []);
  assert.deepEqual(found({ overrides: overrides(MAX_OVERRIDES + 1), vacations: vacations(MAX_VACATIONS + 1) }), ['overrides:too_many_overrides', 'vacations:too_many_vacations']);
  const window = { type: 'critical_only', from: '00:00', to: '08:00' } as const;
  assert.deepEqual(found({ layers: [{ ...layer, restrictions: Array.from({ length: MAX_RESTRICTIONS }, () => window) }] }), []);
  assert.deepEqual(found({ layers: [{ ...layer, restrictions: Array.from({ length: MAX_RESTRICTIONS + 1 }, () => window) }] }), ['layers[0].restrictions:too_many_restrictions']);
  assert.deepEqual(found({ layers: [{ ...layer, members: Array.from({ length: MAX_MEMBERS + 1 }, () => 'u1') }] }), ['layers[0].members:too_many_members']);
  const o = overrides(1)[0] as Schedule['overrides'][number];
  assert.deepEqual(found({ overrides: [o, { ...o, startsAt: 5, endsAt: 6 }] }), ['overrides[1].id:duplicate_id']);
  assert.deepEqual(found({ overrides: [{ ...o, id: '' }] }), ['overrides[0].id:bad_id']);
  for (const createdAt of [Number.NaN, Infinity, -1, 0.5]) assert.deepEqual(found({ overrides: [{ ...o, createdAt }] }), ['overrides[0].createdAt:bad_created_at']);
  assert.deepEqual(found({ vacations: [{ userId: 'u2', startsAt: 1, endsAt: 1 }] }), ['vacations[0]:bad_range']); // zero length
  const odd = { ...o };
  Reflect.set(odd, 'kind', 'other');
  assert.deepEqual(found({ overrides: [odd] }), ['overrides[0].kind:bad_override_kind']);
  const third = { ...layer };
  Reflect.set(third, 'kind', 'third');
  assert.deepEqual(found({ layers: [layer, third] }), ['layers[1].kind:bad_layer_kind']);
});

test('policy: an unknown target type and a malformed version are reported', () => {
  const odd = { type: 'user', userId: 'u1' } as const;
  const group = { ...odd };
  Reflect.set(group, 'type', 'group');
  assert.deepEqual(codes(validatePolicy({ ...good, levels: [{ delayMin: 1, targets: [group] }] }, ctx)), ['levels[0].targets[0].type:bad_target_type']);
  assert.deepEqual(codes(validatePolicy({ ...good, version: Number.NaN }, ctx)), ['version:bad_version']);
  assert.deepEqual(codes(validatePolicy({ ...good, version: 0 }, ctx)), ['version:bad_version']);
  assert.deepEqual(codes(validatePolicy({ ...good, version: 1 }, ctx)), []);
});

test('policy: the initial version is 1 (as in the database), 0 is not plannable', () => {
  assert.equal(isPlannable({ ...good, version: 1 }), true);
  assert.equal(isPlannable({ ...good, version: 0 }), false);
});
