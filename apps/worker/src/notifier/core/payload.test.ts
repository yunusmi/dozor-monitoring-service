// T-260: the payload of on-call swap notices (source oncall_swap). Writers: the API (requested, accepted) and the expiry sweep (expired).
import { expireSwapRequests, type SwapRequest } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { OncallSwapSchema, oncallSwapPayload, readMessage, SWAP_EVENTS } from './payload.ts';

const FROM = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const TO = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const OTHER = '0190a1b2-c3d4-7e5f-8a9b-000000000009';
const REQUEST = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const STARTS = Date.UTC(2026, 11, 10, 9);
const ENDS = STARTS + 86_400_000;

// Exactly the row the API writes for a request (apps/api/src/modules/oncall/oncall.integration.ts).
const requested = {
  v: 1,
  source: 'oncall_swap',
  event: 'oncall.swap.requested',
  userId: TO,
  requestId: REQUEST,
  scheduleId: SCHEDULE,
  fromUserId: FROM,
  toUserId: TO,
  startsAt: STARTS,
  endsAt: ENDS,
};

describe('oncall_swap payload', () => {
  it('reads the rows of the API: a request to the person asked, an accept to each of the two', () => {
    expect(OncallSwapSchema.safeParse(requested).success).toBe(true);
    expect(OncallSwapSchema.safeParse({ ...requested, event: 'oncall.swap.accepted', userId: FROM }).success).toBe(true);
    expect(OncallSwapSchema.safeParse({ ...requested, event: 'oncall.swap.accepted', userId: TO }).success).toBe(true);
  });

  it('refuses a notice addressed to the wrong person of the swap or to somebody outside it', () => {
    const wrong: readonly [string, string][] = [
      ['oncall.swap.requested', FROM],
      ['oncall.swap.cancelled', FROM],
      ['oncall.swap.declined', TO],
      ['oncall.swap.expired', TO],
      ['oncall.swap.accepted', OTHER],
      ['oncall.swap.requested', OTHER],
    ];
    for (const [event, userId] of wrong) expect(OncallSwapSchema.safeParse({ ...requested, event, userId }).success, `${event} ${userId}`).toBe(false);
    for (const [event, userId] of [
      ['oncall.swap.cancelled', TO],
      ['oncall.swap.declined', FROM],
      ['oncall.swap.expired', FROM],
    ] as const) {
      expect(OncallSwapSchema.safeParse({ ...requested, event, userId }).success, event).toBe(true);
    }
  });

  it('refuses malformed values: unknown event, extra key, empty or reversed range, a swap with oneself, NaN and fractions', () => {
    const bad: readonly Record<string, unknown>[] = [
      { event: 'oncall.swap.reminded' },
      { extra: 1 },
      { v: 2 },
      { source: 'oncall' },
      { endsAt: STARTS },
      { endsAt: STARTS - 1 },
      { startsAt: Number.NaN },
      { startsAt: STARTS + 0.5 },
      { startsAt: -1 },
      { endsAt: '1' },
      { toUserId: FROM },
      { requestId: 'not-a-uuid' },
      { scheduleId: REQUEST.toUpperCase() },
    ];
    for (const change of bad) expect(OncallSwapSchema.safeParse({ ...requested, ...change }).success, JSON.stringify(change)).toBe(false);
    for (const key of Object.keys(requested)) {
      expect(OncallSwapSchema.safeParse(Object.fromEntries(Object.entries(requested).filter(([k]) => k !== key))).success, key).toBe(false);
    }
  });

  it('the builder writes what core notifies on expiry and throws on what the reader would refuse', () => {
    const pending: SwapRequest = { id: REQUEST, scheduleId: SCHEDULE, fromUserId: FROM, toUserId: TO, startsAt: STARTS, endsAt: ENDS, createdAt: STARTS - 10, status: 'pending' };
    const [note] = expireSwapRequests([pending], STARTS + 1).notify;
    if (note === undefined) throw new Error('core expired nothing');
    const payload = oncallSwapPayload({ event: note.key, userId: note.userId, ...note.params });
    expect(payload).toEqual({ ...requested, event: 'oncall.swap.expired', userId: FROM });
    expect(OncallSwapSchema.parse(JSON.parse(JSON.stringify(payload)))).toEqual(payload);
    expect(() => oncallSwapPayload({ event: 'oncall.swap.expired', userId: TO, ...note.params })).toThrow();
    expect(SWAP_EVENTS).toContain(note.key);
  });

  it('is not delivered yet: the notifier still fails such a row closed, like any unknown source', () => {
    expect(readMessage('notify', requested)).toBeNull();
    expect(readMessage('webhook', requested)).toBeNull();
    expect(readMessage('notify', { ...requested, source: 'oncall_swap_v2' })).toBeNull();
    expect(readMessage('notify', null)).toBeNull();
    expect(readMessage('notify', 'oncall_swap')).toBeNull();
  });
});
