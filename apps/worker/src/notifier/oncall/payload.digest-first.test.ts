// The other order of payload.cycle.test.ts: digest/payload.ts is loaded FIRST (as digest.test.ts and the job tests do), then
// core/payload.ts. With the old cycle, the notice union of core/payload.ts was built from unset schemas here and every notice was lost.
import { ShiftReminderSchema } from '../digest/payload.ts';
import { readMessage } from '../core/payload.ts';
import { describe, expect, it } from 'vitest';

const USER = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const CONTACT = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const START = Date.UTC(2026, 11, 10, 9);
const reminder = { v: 1, source: 'shift_reminder', userId: USER, scheduleId: SCHEDULE, layer: 'primary', shiftStart: START, remindAt: START - 86_400_000 };
const notice = { v: 1, source: 'notice', parent: '40', key: 'notice:v1:k', channel: 'email', about: reminder, target: { type: 'contact', userId: USER, contactId: CONTACT } };

describe('the payload modules, digest/payload.ts loaded first', () => {
  it('reads a notice and a scheduled row, and refuses instants out of the bounds', () => {
    expect(ShiftReminderSchema.safeParse(reminder).success).toBe(true);
    expect(ShiftReminderSchema.safeParse({ ...reminder, remindAt: 5 }).success).toBe(false);
    expect(readMessage('notify', notice)?.kind).toBe('notice');
    expect(readMessage('notify', reminder)?.kind).toBe('shift_reminder');
    expect(readMessage('notify', { ...notice, about: { ...reminder, remindAt: 5 } })).toBeNull();
  });
});
