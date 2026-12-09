// shiftOf (GET /me/shift, T-311): the stretch of one person over every schedule and layer, the horizon, and schedules core cannot read.
import type { Schedule } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { shiftOf } from './shift.ts';

const id = (n: number): string => `0190a5b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const A = id(1);
const B = id(2);
const C = id(3);
const DAY = 86_400_000;
const MONDAY = Date.UTC(2030, 0, 7);
const iso = (ms: number): string => new Date(ms).toISOString();

function schedule(n: number, members: string[], extra: Partial<Schedule> = {}): Schedule {
  return {
    id: id(100 + n),
    timezone: 'UTC',
    handoffDow: 1,
    handoffTime: '00:00',
    anchorDate: '2030-01-07',
    rules: { samePersonBothLayers: 'forbid' },
    layers: [{ kind: 'primary', rotationDays: 7, members, offsetDays: 0 }],
    overrides: [],
    vacations: [],
    ...extra,
  };
}

describe('shiftOf', () => {
  it('on call in a weekly rotation: until the handoff; off call: false and null', () => {
    const s = schedule(1, [A, B]);
    expect(shiftOf([s], A, MONDAY + DAY)).toEqual({ on_shift: true, until: iso(MONDAY + 7 * DAY) });
    expect(shiftOf([s], B, MONDAY + DAY)).toEqual({ on_shift: false, until: null });
    expect(shiftOf([s], C, MONDAY + DAY)).toEqual({ on_shift: false, until: null });
    // exactly at the handoff the next person holds it
    expect(shiftOf([s], A, MONDAY + 7 * DAY)).toEqual({ on_shift: false, until: null });
    expect(shiftOf([s], B, MONDAY + 7 * DAY)).toEqual({ on_shift: true, until: iso(MONDAY + 14 * DAY) });
  });

  it('an override counts; stretches of two schedules that touch are one', () => {
    const covered = schedule(1, [A, B], { overrides: [{ id: id(300), kind: 'manual', createdAt: MONDAY, userId: C, startsAt: MONDAY + DAY, endsAt: MONDAY + 2 * DAY }] });
    expect(shiftOf([covered], C, MONDAY + DAY)).toEqual({ on_shift: true, until: iso(MONDAY + 2 * DAY) });
    expect(shiftOf([covered], A, MONDAY + DAY)).toEqual({ on_shift: false, until: null });
    // C covers in one schedule until day 2, then holds the other schedule from day 2 to day 7: one stretch until day 7
    const other = schedule(2, [A], { overrides: [{ id: id(301), kind: 'manual', createdAt: MONDAY, userId: C, startsAt: MONDAY + 2 * DAY, endsAt: MONDAY + 7 * DAY }] });
    expect(shiftOf([covered, other], C, MONDAY + DAY)).toEqual({ on_shift: true, until: iso(MONDAY + 7 * DAY) });
  });

  it('the reserve layer counts too', () => {
    const s = schedule(1, [A, B], { layers: [{ kind: 'primary', rotationDays: 7, members: [A, B], offsetDays: 0 }, { kind: 'secondary', rotationDays: 7, members: [C, A], offsetDays: 0 }] });
    expect(shiftOf([s], C, MONDAY + DAY)).toEqual({ on_shift: true, until: iso(MONDAY + 7 * DAY) });
  });

  it('a stretch past the horizon has no known end; a one-person rotation is one stretch', () => {
    expect(shiftOf([schedule(1, [A])], A, MONDAY + DAY)).toEqual({ on_shift: true, until: null });
    expect(shiftOf([schedule(1, [A, B])], A, MONDAY + DAY, 2 * DAY)).toEqual({ on_shift: true, until: null });
  });

  it('a schedule core cannot read adds nobody; no schedules: off call', () => {
    const broken = schedule(1, [A], { timezone: 'Not/AZone' });
    expect(shiftOf([broken], A, MONDAY + DAY)).toEqual({ on_shift: false, until: null });
    expect(shiftOf([], A, MONDAY)).toEqual({ on_shift: false, until: null });
  });

  it('refuses an instant or a horizon that is not a safe integer', () => {
    expect(() => shiftOf([], A, Number.NaN)).toThrow(RangeError);
    expect(() => shiftOf([], A, MONDAY, 0)).toThrow(RangeError);
  });
});
