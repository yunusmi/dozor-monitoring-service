// T-260: the payload of on-call swap notices (source oncall_swap). Writers: the API (requested, accepted) and the expiry sweep (expired).
// T-340: they are read for delivery, with their children (source notice).
import { expireSwapRequests, type SwapRequest } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { NoticeSchema, OncallSwapSchema, oncallSwapPayload, readMessage, SWAP_EVENTS } from './payload.ts';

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

  it('is read for delivery (T-340) as it is written; a malformed one, another kind of row and an unknown source fail closed', () => {
    expect(readMessage('notify', requested)).toEqual({ kind: 'oncall_swap', payload: requested });
    expect(readMessage('notify', { ...requested, event: 'oncall.swap.expired', userId: FROM })?.kind).toBe('oncall_swap');
    expect(readMessage('notify', { ...requested, userId: FROM })).toBeNull();
    expect(readMessage('webhook', requested)).toBeNull();
    expect(readMessage('status_email', requested)).toBeNull();
    expect(readMessage('notify', { ...requested, source: 'oncall_swap_v2' })).toBeNull();
    expect(readMessage('notify', null)).toBeNull();
    expect(readMessage('notify', 'oncall_swap')).toBeNull();
  });
});

describe('notice payload (T-340)', () => {
  const notice = {
    v: 1,
    source: 'notice',
    parent: '12',
    key: 'notice:v1:2:12',
    channel: 'email',
    about: requested,
    target: { type: 'contact', userId: TO, contactId: OTHER },
  };

  it('reads a notice of a swap, of each scheduled send, to a contact or to an address of a channel', () => {
    expect(readMessage('notify', notice)).toEqual({ kind: 'notice', payload: notice });
    expect(NoticeSchema.safeParse({ ...notice, channel: 'push' }).success).toBe(true);
    expect(NoticeSchema.safeParse({ ...notice, channel: 'telegram', target: { type: 'channel', channelId: OTHER } }).success).toBe(true);
    expect(NoticeSchema.safeParse({ ...notice, target: { type: 'channel', channelId: OTHER, address: 'ops@example.test' } }).success).toBe(true);
    const reminder = { v: 1, source: 'shift_reminder', userId: TO, scheduleId: SCHEDULE, layer: 'primary', shiftStart: STARTS, remindAt: STARTS - 86_400_000 };
    expect(readMessage('notify', { ...notice, about: reminder })?.kind).toBe('notice');
  });

  it('refuses a webhook notice, a notice in a webhook row, a malformed parent payload, an unknown key and bad values', () => {
    const bad: readonly Record<string, unknown>[] = [
      { channel: 'webhook' },
      { channel: 'sms' },
      { parent: '0' },
      { parent: 'x' },
      { key: '' },
      { key: 'k'.repeat(1_001) },
      { about: { ...requested, userId: FROM } },
      { about: { ...requested, source: 'incident' } },
      { about: null },
      { target: { type: 'contact', userId: TO } },
      { extra: true },
      { v: 2 },
    ];
    for (const change of bad) expect(readMessage('notify', { ...notice, ...change }), JSON.stringify(change)).toBeNull();
    expect(readMessage('webhook', notice)).toBeNull();
  });

  it('every source that is not known stays unreadable: the consumer fails the row (fail closed)', () => {
    for (const source of ['digest_v2', 'reminder', 'burn', 'swap', '', undefined, 1]) expect(readMessage('notify', { ...requested, source })).toBeNull();
  });
});

describe('channel_test payload (T-333)', () => {
  const test = { v: 1, source: 'channel_test', channel: 'push', channelId: SCHEDULE, userId: TO };

  it('is read from a notify row only, as the API writes it', () => {
    expect(readMessage('notify', test)).toEqual({ kind: 'channel_test', payload: test });
    expect(readMessage('webhook', test)).toBeNull();
    expect(readMessage('notify', { ...test, channel: 'email' })).toBeNull();
    expect(readMessage('notify', { ...test, to: 'a@example.com' })).toBeNull();
  });
});
