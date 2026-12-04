import { onCallAt, pagesAllowed } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { toCoreSchedule } from './schedules.ts';
import { T0 } from './testing.ts';

const A = '0190a1b2-c3d4-7e5f-8a9b-00000000aaa1';
const B = '0190a1b2-c3d4-7e5f-8a9b-00000000aaa2';
const C = '0190a1b2-c3d4-7e5f-8a9b-00000000aaa3';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-0000000005c1';
const DAY = 86_400_000;

// Weekly rotation A, B, C from Monday 2026-11-30 10:00 Berlin; T0 (Saturday 2026-12-05) lies in the week of A.
const head = (over: Readonly<Record<string, unknown>> = {}) => ({
  id: SCHEDULE,
  timezone: 'Europe/Berlin',
  handoff_dow: 1,
  handoff_time: '10:00:00',
  anchor_date: '2026-11-30',
  same_person_both_layers: false,
  ...over,
});
const layer = (over: Readonly<Record<string, unknown>> = {}) => ({
  schedule_id: SCHEDULE,
  kind: 'primary',
  rotation_days: 7,
  members: [A, B, C],
  offset_days: 0,
  restrictions: null,
  ...over,
});
const everybody = new Set([A, B, C]);

describe('toCoreSchedule', () => {
  it('reads the stored rows as core does: text times, the Q-40 rule, the rotation', () => {
    const { schedule, problems } = toCoreSchedule({ schedule: head(), layers: [layer()], overrides: [] }, everybody, T0);
    expect(problems).toEqual([]);
    expect(schedule).toMatchObject({ handoffTime: '10:00:00', anchorDate: '2026-11-30', rules: { samePersonBothLayers: 'forbid' }, vacations: [] });
    expect(onCallAt(schedule!, T0).userId).toBe(A);
    expect(onCallAt(schedule!, T0 + 3 * DAY).userId).toBe(B);
    const allowed = toCoreSchedule({ schedule: head({ same_person_both_layers: true }), layers: [layer()], overrides: [] }, everybody, T0);
    expect(allowed.schedule?.rules.samePersonBothLayers).toBe('allow');
  });

  it('a member who left is skipped without shifting the rotation (Q-40), all of them gone is nobody', () => {
    const { schedule } = toCoreSchedule({ schedule: head(), layers: [layer()], overrides: [] }, new Set([B, C]), T0);
    expect(schedule?.vacations).toEqual([{ userId: A, startsAt: T0 - DAY, endsAt: T0 + DAY }]);
    expect(onCallAt(schedule!, T0).userId).toBe(B);
    const later = toCoreSchedule({ schedule: head(), layers: [layer()], overrides: [] }, new Set([B, C]), T0 + 3 * DAY);
    // The next week is still B's, not C's: a cover does not shift the rotation.
    expect(onCallAt(later.schedule!, T0 + 3 * DAY).userId).toBe(B);
    const none = toCoreSchedule({ schedule: head(), layers: [layer()], overrides: [] }, new Set(), T0);
    expect(onCallAt(none.schedule!, T0)).toMatchObject({ userId: null, nobody: 'all_on_vacation' });
  });

  it('an override that covers the instant wins over the layer', () => {
    const override = { schedule_id: SCHEDULE, id: 'o1', kind: 'manual', user_id: C, starts_at: new Date(T0 - DAY), ends_at: new Date(T0 + DAY), created_by: null, created_at: new Date(T0 - 2 * DAY) };
    const { schedule } = toCoreSchedule({ schedule: head(), layers: [layer()], overrides: [override] }, everybody, T0);
    expect(schedule?.overrides).toEqual([{ id: 'o1', kind: 'manual', createdAt: T0 - 2 * DAY, userId: C, startsAt: T0 - DAY, endsAt: T0 + DAY }]);
    expect(onCallAt(schedule!, T0)).toMatchObject({ userId: C, source: 'override' });
  });

  it('a critical-only restriction mutes warnings of the person on call at night', () => {
    const night = Date.UTC(2026, 11, 5, 23, 0, 0); // 00:00 in Berlin
    const restricted = layer({ restrictions: [{ type: 'critical_only', from: '22:00', to: '08:00' }] });
    const { schedule, problems } = toCoreSchedule({ schedule: head(), layers: [restricted], overrides: [] }, everybody, night);
    expect(problems).toEqual([]);
    const who = onCallAt(schedule!, night);
    expect(pagesAllowed(who, 'warning')).toBe(false);
    expect(pagesAllowed(who, 'critical')).toBe(true);
  });

  it('what cannot be read errs towards paging and is reported', () => {
    const odd = [
      layer({ restrictions: [{ type: 'critical_only', from: '22:00', to: '08:00' }, { type: 'weekends' }, 'x'] }),
      layer({ kind: 'tertiary' }),
      layer({ kind: 'secondary', restrictions: { from: '22:00' } }),
    ];
    const override = { schedule_id: SCHEDULE, id: 'o1', kind: 'trade', user_id: C, starts_at: new Date(T0), ends_at: new Date(T0 + DAY), created_by: null, created_at: new Date(T0) };
    const { schedule, problems } = toCoreSchedule({ schedule: head(), layers: odd, overrides: [override] }, everybody, T0);
    expect(problems).toEqual(['layers[0].restrictions[1]', 'layers[0].restrictions[2]', 'layers[1].kind', 'layers[2].restrictions', 'overrides[0].kind']);
    expect(schedule?.layers.map((l) => [l.kind, l.restrictions?.length ?? 0])).toEqual([
      ['primary', 1],
      ['secondary', 0],
    ]);
    expect(schedule?.overrides).toEqual([]);
    // A rule that is not a boolean: the schedule is not used at all (its targets page the admins).
    expect(toCoreSchedule({ schedule: head({ same_person_both_layers: null }), layers: [layer()], overrides: [] }, everybody, T0)).toEqual({
      schedule: null,
      problems: ['same_person_both_layers'],
    });
  });

  it('broken numbers and dates reach core as broken values, never as defaults', () => {
    const { schedule } = toCoreSchedule(
      { schedule: head({ handoff_dow: '1' }), layers: [layer({ rotation_days: null })], overrides: [] },
      everybody,
      T0,
    );
    expect(schedule?.handoffDow).toBeNaN();
    expect(schedule?.layers[0]?.rotationDays).toBeNaN();
    expect(onCallAt(schedule!, T0)).toMatchObject({ userId: null, nobody: 'invalid_schedule' });
  });
});
