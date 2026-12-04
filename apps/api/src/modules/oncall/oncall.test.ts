// Pure rules of the on-call module: stored rows to core and to the contract, request paths, swap refusals and outbox payloads.
import { Schedule } from '@dozor/contracts/oncall';
import { finalTimeline, ignoredEntries } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { ApiError, FoundationError } from '../../app/index.ts';
import {
  adminsInstead,
  coreScheduleOf,
  departedOf,
  duplicateBinding,
  ignoredWarning,
  policyField,
  requestField,
  scheduleAnswer,
  storedRestrictions,
} from './rules.ts';
import type { OverrideRecord, ScheduleRecord } from './store.ts';
import { SWAP_SOURCE, swapOutboxPayload, swapRefusal } from './swaps.ts';

const id = (n: number): string => `0190a5b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const A = id(1);
const B = id(2);
const C = id(3);
const DAY = 86_400_000;
const MONDAY = Date.UTC(2030, 0, 7);

const rec: ScheduleRecord = {
  id: id(100),
  name: 'Backend',
  team: null,
  timezone: 'UTC',
  handoffDow: 1,
  handoffTime: '00:00:00',
  anchorDate: '2030-01-07',
  samePersonBothLayers: false,
  createdAt: new Date(0),
  layers: [{ id: id(200), kind: 'primary', rotationDays: 7, members: [A, B, C], offsetDays: 0, restrictions: null }],
};

describe('stored schedules to core', () => {
  it('who left the company is on vacation for the window and the next member covers: the rotation does not shift', () => {
    const departed = departedOf(rec, new Set([A, B]));
    expect(departed).toEqual([C]);
    const { schedule } = coreScheduleOf(rec, [], departed, { from: MONDAY, to: MONDAY + 28 * DAY });
    expect(schedule.vacations).toEqual([{ userId: C, startsAt: MONDAY, endsAt: MONDAY + 28 * DAY }]);
    expect(schedule.rules).toEqual({ samePersonBothLayers: 'forbid' });
    expect(finalTimeline(schedule, MONDAY, MONDAY + 28 * DAY).map((s) => [s.userId, (s.start - MONDAY) / DAY])).toEqual([
      [A, 0],
      [B, 7],
      [A, 14],
    ]);
  });

  it('an override of a swap carries the id core gives it, so a second accept is "already handled"', () => {
    const o: OverrideRecord = { id: id(300), scheduleId: rec.id, kind: 'swap', userId: B, startsAt: new Date(MONDAY), endsAt: new Date(MONDAY + DAY), createdBy: B, swapId: id(400), createdAt: new Date(5) };
    const { schedule } = coreScheduleOf(rec, [o, { ...o, kind: 'manual', swapId: null, createdBy: null }], [], { from: MONDAY, to: MONDAY + DAY });
    expect(schedule.overrides.map((x) => x.id)).toEqual([`swap:${id(400)}`, id(300)]);
    expect(schedule.overrides[1]).not.toHaveProperty('createdBy');
  });

  it('restrictions: an element of another shape keeps its index and is reported by core; a column that is not a list is reported too', () => {
    const odd = { ...rec, layers: [{ ...rec.layers[0]!, restrictions: [{ type: 'critical_only', from: '22:00', to: '08:00' }, { type: 'quiet' }, 'x'] }] };
    const converted = coreScheduleOf(odd, [], [], { from: MONDAY, to: MONDAY + DAY });
    expect(ignoredEntries(converted.schedule)).toEqual(['layers[0].restrictions[1]', 'layers[0].restrictions[2]']);
    expect(ignoredWarning(converted)).toEqual({ code: 'ignored_entries', schedule_id: rec.id, paths: ['layers[0].restrictions[1]', 'layers[0].restrictions[2]'] });
    const object = coreScheduleOf({ ...rec, layers: [{ ...rec.layers[0]!, restrictions: { type: 'critical_only' } }] }, [], [], { from: MONDAY, to: MONDAY + DAY });
    expect(ignoredWarning(object)?.paths).toEqual(['layers[0].restrictions']);
    expect(ignoredWarning(coreScheduleOf(rec, [], [], { from: MONDAY, to: MONDAY + DAY }))).toBeNull();
  });

  it('the answer fits the contract: HH:MM, the first usable restriction as the one record of the contract', () => {
    const answer = scheduleAnswer({ ...rec, layers: [{ ...rec.layers[0]!, restrictions: [{ type: 'quiet' }, { type: 'critical_only', from: '22:00', to: '08:00' }] }] });
    expect(answer.handoff_time).toBe('00:00');
    expect(answer.layers[0]?.restrictions).toEqual({ type: 'critical_only', from: '22:00', to: '08:00' });
    expect(Schedule.safeParse(answer).success).toBe(true);
    expect(scheduleAnswer(rec).layers[0]?.restrictions).toBeNull();
  });
});

describe('requests', () => {
  it('a restriction is exactly {type: critical_only, from, to}; anything else is refused at its field', () => {
    expect(storedRestrictions(null, 'f')).toBeNull();
    expect(storedRestrictions({ type: 'critical_only', from: '22:00', to: '08:00' }, 'f')).toEqual([{ type: 'critical_only', from: '22:00', to: '08:00' }]);
    for (const bad of [{ type: 'critical_only', from: '22:00' }, { type: 'quiet', from: '1', to: '2' }, { type: 'critical_only', from: '22:00', to: '08:00', extra: 1 }, { type: 'critical_only', from: 1, to: 2 }]) {
      expect(() => storedRestrictions(bad, 'body.layers[0].restrictions')).toThrow(ApiError);
    }
  });

  it('paths of core issues become fields of the request', () => {
    expect(requestField('anchorDate')).toBe('body.anchor_date');
    expect(requestField('layers[1].rotationDays')).toBe('body.layers[1].rotation_days');
    expect(requestField('layers[0].restrictions[3]')).toBe('body.layers[0].restrictions');
    expect(policyField('levels[1].targets[0].userId')).toBe('body.steps[1].targets[0].id');
    expect(policyField('levels[0].delayMin')).toBe('body.steps[0].delay_min');
    expect(policyField('repeatTimes')).toBe('body.repeat_times');
  });

  it('a duplicate binding is found by its index', () => {
    const one = { serviceId: A, checkKind: null, severity: 'critical' };
    expect(duplicateBinding([one, { ...one, severity: null }])).toBe(-1);
    expect(duplicateBinding([one, { ...one, severity: null }, { ...one }])).toBe(2);
  });
});

describe('swaps', () => {
  it('the outbox payload carries ids, the event key and instants only', () => {
    const payload = swapOutboxPayload({ userId: B, key: 'oncall.swap.accepted', params: { requestId: id(9), scheduleId: rec.id, fromUserId: A, toUserId: B, startsAt: 1, endsAt: 2 } });
    expect(payload).toEqual({ v: 1, source: SWAP_SOURCE, event: 'oncall.swap.accepted', userId: B, requestId: id(9), scheduleId: rec.id, fromUserId: A, toUserId: B, startsAt: 1, endsAt: 2 });
  });

  it('refusals of core keep their key in the message; asking about another schedule is a fault of the server', () => {
    const refused = swapRefusal('oncall.swap.not_recipient');
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ code: 'forbidden', status: 403 });
    expect(refused.message.startsWith('oncall.swap.not_recipient')).toBe(true);
    expect(swapRefusal('oncall.swap.overlaps_pending')).toMatchObject({ code: 'conflict' });
    expect(swapRefusal('oncall.swap.in_past')).toMatchObject({ code: 'validation_failed', field: 'body.starts_at' });
    expect(swapRefusal('oncall.swap.wrong_schedule')).toBeInstanceOf(FoundationError);
  });
});

describe('simulation', () => {
  it('a step whose people all left pages the admins with the fallback marker, as the worker does; nobody without admins', () => {
    expect(adminsInstead([A, A, B], 1)).toEqual({
      recipients: [{ type: 'user', userId: A, via: null, muted: false, fallback: { to: 'admins', reason: 'all_on_vacation' } }],
      warnings: [{ code: 'admins_truncated' }],
    });
    expect(adminsInstead([], 5).recipients).toEqual([{ type: 'nobody', scheduleId: null, layer: null, reason: 'no_targets' }]);
  });
});
