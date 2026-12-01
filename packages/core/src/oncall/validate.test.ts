import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePolicy, validateSchedule } from './index.ts';
import type { Policy, Schedule, ValidationContext } from './index.ts';

const ctx: ValidationContext = {
  userIds: new Set(['u1', 'u2']),
  schedules: new Map([['s1', new Set<'primary' | 'secondary'>(['primary'])]]),
  channelIds: new Set(['ch1']),
};

const good: Policy = {
  id: 'p',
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

test('policy: empty levels, bad delays, no targets, unknown users, schedules, layers and channels', () => {
  assert.deepEqual(codes(validatePolicy({ ...good, levels: [] }, ctx)), ['levels:no_levels']);
  const bad: Policy = {
    id: 'p',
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
  layers: [{ kind: 'primary', rotationDays: 7, members: ['u1', 'u2'], offsetDays: 0, restrictions: [{ type: 'critical_only', from: '00:00', to: '08:00' }] }],
  overrides: [{ id: 'o', userId: 'u1', startsAt: 1, endsAt: 2 }],
  vacations: [{ userId: 'u2', startsAt: 1, endsAt: 2 }],
};

test('a correct schedule has no issues', () => {
  assert.deepEqual(validateSchedule(schedule, ctx), []);
});

test('schedule: zone, handoff, anchor, layers, members, restrictions, overrides and vacations', () => {
  const bad: Schedule = {
    ...schedule,
    timezone: 'Mars/Base',
    handoffDow: 7,
    handoffTime: '25:00',
    anchorDate: '2026-02-30',
    layers: [
      { kind: 'primary', rotationDays: 0, members: [], offsetDays: 1.5 },
      { kind: 'primary', rotationDays: 7, members: ['ghost'], offsetDays: 0, restrictions: [{ type: 'critical_only', from: '08:00', to: '08:00' }, { type: 'critical_only', from: '1:00', to: '24:00' }] },
    ],
    overrides: [{ id: 'o', userId: 'ghost', startsAt: 5, endsAt: 5 }],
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
  assert.deepEqual(validateSchedule({ ...schedule, layers: [{ ...(schedule.layers[0] as Schedule['layers'][number]), restrictions: [{ type: 'critical_only', from: '22:00', to: '24:00' }] }] }, ctx), []);
});
