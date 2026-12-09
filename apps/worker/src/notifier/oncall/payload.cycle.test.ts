// core/payload.ts reads the schemas of digest/payload.ts, and both need the DECISION_AT_* bounds of oncall/instants.ts. They must never
// import each other (a cycle leaves the bindings of one unset while the other is evaluated: ReferenceError in native ESM, undefined
// schemas under the vite transform). This file loads core/payload.ts FIRST; payload.digest-first.test.ts loads digest/payload.ts first
// (as digest.test.ts and the job tests do). Vitest evaluates every test file in its own module graph, so each order is really taken.
import { readFileSync } from 'node:fs';
import { DECISION_AT_MAX, DECISION_AT_MIN, isDecisionAt, readMessage } from '../core/payload.ts';
import { describe, expect, it } from 'vitest';
import { ShiftReminderSchema } from '../digest/payload.ts';

const USER = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const CONTACT = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const START = Date.UTC(2026, 11, 10, 9);
const reminder = { v: 1, source: 'shift_reminder', userId: USER, scheduleId: SCHEDULE, layer: 'primary', shiftStart: START, remindAt: START - 86_400_000 };
const notice = { v: 1, source: 'notice', parent: '40', key: 'notice:v1:k', channel: 'email', about: reminder, target: { type: 'contact', userId: USER, contactId: CONTACT } };

describe('the payload modules, core/payload.ts loaded first', () => {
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

  it('reads a notice (its `about` union is built from set schemas)', () => {
    expect(readMessage('notify', notice)?.kind).toBe('notice');
    expect(readMessage('notify', { ...notice, about: { ...reminder, remindAt: 5 } })).toBeNull();
  });

  it('digest/payload.ts does not import core/payload.ts (no cycle in either order)', () => {
    const source = readFileSync(new URL('../digest/payload.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/from '\.\.\/core\/payload(\.ts)?'/);
    expect(source).toMatch(/from '\.\.\/oncall\/instants\.ts'/);
  });
});
