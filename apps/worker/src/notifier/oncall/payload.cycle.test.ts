// core/payload.ts and digest/payload.ts import each other (T-340). This file loads core/payload.ts FIRST, the order in which the cycle
// could leave digest/payload.ts with unset bounds (its schemas are built while core/payload.ts is still being evaluated). The bounds come
// from oncall/instants.ts through a re-export, so the schemas must still refuse an instant out of the range.
import { DECISION_AT_MAX, DECISION_AT_MIN, isDecisionAt, readMessage } from '../core/payload.ts';
import { describe, expect, it } from 'vitest';
import { ShiftReminderSchema } from '../digest/payload.ts';

const USER = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const START = Date.UTC(2026, 11, 10, 9);
const reminder = { v: 1, source: 'shift_reminder', userId: USER, scheduleId: SCHEDULE, layer: 'primary', shiftStart: START, remindAt: START - 86_400_000 };

describe('the import cycle of the payloads', () => {
  it('leaves the bounds set in both modules', () => {
    expect(DECISION_AT_MIN).toBe(Date.UTC(2020, 0, 1));
    expect(DECISION_AT_MAX).toBe(Date.UTC(2100, 0, 1));
    expect(isDecisionAt(START)).toBe(true);
    expect(ShiftReminderSchema.safeParse(reminder).success).toBe(true);
    // below and above the bounds: refused only when the bounds were set when the schema was built
    expect(ShiftReminderSchema.safeParse({ ...reminder, remindAt: 5 }).success).toBe(false);
    expect(ShiftReminderSchema.safeParse({ ...reminder, shiftStart: Date.UTC(2101, 0, 1) }).success).toBe(false);
    expect(readMessage('notify', reminder)?.kind).toBe('shift_reminder');
    expect(readMessage('notify', { ...reminder, remindAt: 5 })).toBeNull();
  });
});
