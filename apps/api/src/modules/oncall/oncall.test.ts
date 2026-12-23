// Pure rules of the on-call module: stored rows to core and to the contract, request paths, swap refusals and outbox payloads.
import { SWAP_STATUSES, Schedule, ScheduleView, SwapRequest } from '@dozor/contracts/oncall';
import {
  criticalOnlyIntervals,
  effectiveTimeline,
  finalTimeline,
  ignoredEntries,
  sameInBothLayers,
  timeline,
  type Schedule as CoreSchedule,
} from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { ApiError, FoundationError } from '../../app/index.ts';
import {
  adminsInstead,
  appliedRestrictions,
  capped,
  coreScheduleOf,
  departedOf,
  duplicateBinding,
  ignoredWarning,
  inWinningOrder,
  instantOf,
  policyField,
  refuseLongTimeline,
  refuseTruncated,
  requestField,
  sameSettings,
  scheduleAnswer,
  settingsField,
  storedRestrictions,
  swapAnswer,
  truncatedWarning,
} from './rules.ts';
import type { OverrideRecord, ScheduleRecord, SwapRecord } from './store.ts';
import { SWAP_SOURCE, coreSwapOf, swapOutboxPayload, swapRefusal } from './swaps.ts';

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

  it('every override carries its row id, swaps too (as the worker): of two created at the same instant the greater id wins', () => {
    const swap: OverrideRecord = { id: id(301), scheduleId: rec.id, kind: 'swap', userId: B, startsAt: new Date(MONDAY), endsAt: new Date(MONDAY + DAY), createdBy: B, swapId: id(400), createdAt: new Date(5) };
    const manual: OverrideRecord = { ...swap, id: id(300), kind: 'manual', userId: C, swapId: null, createdBy: null };
    for (const order of [[swap, manual], [manual, swap]]) {
      const { schedule } = coreScheduleOf(rec, order, [], { from: MONDAY, to: MONDAY + DAY });
      expect(schedule.overrides.map((x) => x.id).sort()).toEqual([id(300), id(301)]);
      expect(finalTimeline(schedule, MONDAY, MONDAY + DAY).map((seg) => seg.userId)).toEqual([B]);
    }
    const { schedule } = coreScheduleOf(rec, [manual], [], { from: MONDAY, to: MONDAY + DAY });
    expect(schedule.overrides[0]).not.toHaveProperty('createdBy');
  });

  it('overrides are listed in the order they win: newest first, of the same instant the greater id, as core ranks them', () => {
    const at = (n: number, createdAt: number, userId: string): OverrideRecord => ({
      id: id(n),
      scheduleId: rec.id,
      kind: 'manual',
      userId,
      startsAt: new Date(MONDAY),
      endsAt: new Date(MONDAY + DAY),
      createdBy: null,
      swapId: null,
      createdAt: new Date(createdAt),
    });
    // the worker's read order (created_at DESC, id): of a tie the lesser id, the loser, first
    const read = [at(310, 9, A), at(300, 5, B), at(301, 5, C), at(302, 5, A)];
    const listed = inWinningOrder(read);
    expect(listed.map((o) => o.id)).toEqual([id(310), id(302), id(301), id(300)]);
    expect(read.map((o) => o.id)).toEqual([id(310), id(300), id(301), id(302)]);
    // the first listed of overlapping overrides is the one core puts on call, also once each winner is gone (A, A, C, B)
    for (let k = 0; k < listed.length; k += 1) {
      const rest = listed.slice(k);
      const { schedule } = coreScheduleOf(rec, rest, [], { from: MONDAY, to: MONDAY + DAY });
      expect(finalTimeline(schedule, MONDAY, MONDAY + DAY).map((seg) => seg.userId)).toEqual([rest[0]?.userId]);
    }
    // one id stored twice (never in the database) falls back to the user id, as core does
    expect(inWinningOrder([at(300, 5, A), at(300, 5, C)]).map((o) => o.userId)).toEqual([C, A]);
  });

  it('a write is never judged on a cut window: refused with 409 invalid_state at the given field', () => {
    expect(() => refuseTruncated(false, 2000, 'body.ends_at')).not.toThrow();
    expect(() => refuseTruncated(true, 2000, 'body.ends_at')).toThrow(expect.objectContaining({ code: 'invalid_state', field: 'body.ends_at' }));
    expect(() => refuseTruncated(true, 2000)).toThrow(expect.objectContaining({ code: 'invalid_state', field: undefined }));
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
    expect(ScheduleView.safeParse(answer).success).toBe(true);
    expect(scheduleAnswer(rec).layers[0]?.restrictions).toBeNull();
    expect(scheduleAnswer(rec).layers[0]?.restriction_list).toEqual([]);
  });

  it('restriction_list (T-261): every restriction the engine applies, in stored order; the one record is its first', () => {
    const night = { type: 'critical_only', from: '22:00', to: '08:00' };
    const noon = { type: 'critical_only', from: '12:00:30', to: '24:00' };
    const skipped = [{ type: 'quiet' }, { type: 'critical_only', from: '25:00', to: '08:00' }, { type: 'critical_only', from: '10:00', to: '10:00' }, { ...night, from: 7 }, 'x', null];
    const stored = [...skipped, night, { ...noon, note: 'an older writer' }];
    const answer = scheduleAnswer({ ...rec, layers: [{ ...rec.layers[0]!, restrictions: stored }] });
    expect(answer.layers[0]?.restriction_list).toEqual([night, noon]);
    expect(answer.layers[0]?.restrictions).toEqual(night);
    expect(ScheduleView.safeParse(answer).success).toBe(true);
    // the engine applies the first MAX_RESTRICTIONS elements only: an eleventh is not listed (core reports it)
    const many = Array.from({ length: 11 }, (_, i) => ({ type: 'critical_only', from: `${String(i).padStart(2, '0')}:00`, to: '23:00' }));
    expect(appliedRestrictions(many).map((r) => r.from)).toEqual(many.slice(0, 10).map((r) => r.from));
    expect(ignoredEntries(coreScheduleOf({ ...rec, layers: [{ ...rec.layers[0]!, restrictions: many }] }, [], [], { from: MONDAY, to: MONDAY + DAY }).schedule)).toEqual(['layers[0].restrictions[10]']);
    // what core would apply and what is listed agree element by element
    const converted = coreScheduleOf({ ...rec, layers: [{ ...rec.layers[0]!, restrictions: stored }] }, [], [], { from: MONDAY, to: MONDAY + DAY });
    expect(ignoredEntries(converted.schedule)).toEqual(skipped.map((_, i) => `layers[0].restrictions[${i}]`));
    for (const column of [null, { type: 'critical_only', from: '22:00', to: '08:00' }, 'x', 5]) expect(appliedRestrictions(column)).toEqual([]);
  });
});

/**
 * The same stored rows as the API reads them (coreScheduleOf) and as the worker reads them (apps/worker escalation schedules.ts
 * toCoreSchedule). apps/api cannot import apps/worker (package boundary), so the worker's result is written out here as a literal,
 * by its rules: row ids for every override, createdBy only when it is text, a restriction element of another shape dropped (reported
 * as a problem), the members who left on vacation over [at - 1 day, at + 1 day]. The API keeps a placeholder at the index of the
 * dropped element instead; the engine must answer the same for both.
 */
describe('the API and the worker read a stored schedule alike (vector)', () => {
  const D = id(4);
  const AT = MONDAY + 2 * DAY + 12 * 3_600_000;
  const FROM = AT - DAY;
  const TO = AT + DAY;
  const night = { type: 'critical_only', from: '22:00', to: '08:00', note: 'stored by an older writer' };
  const stored: ScheduleRecord = {
    ...rec,
    samePersonBothLayers: false,
    layers: [
      { id: id(200), kind: 'primary', rotationDays: 7, members: [A, B, C], offsetDays: 0, restrictions: [night, { type: 'quiet' }] },
      { id: id(201), kind: 'secondary', rotationDays: 1, members: [D, C, A], offsetDays: 2, restrictions: null },
    ],
  };
  const T1 = MONDAY - 9 * DAY;
  const overrides: OverrideRecord[] = [
    { id: id(302), scheduleId: rec.id, kind: 'manual', userId: C, startsAt: new Date(AT), endsAt: new Date(AT + 3 * 3_600_000), createdBy: A, swapId: null, createdAt: new Date(T1 + 1) },
    { id: id(301), scheduleId: rec.id, kind: 'swap', userId: B, startsAt: new Date(AT - 6 * 3_600_000), endsAt: new Date(AT + 6 * 3_600_000), createdBy: B, swapId: id(400), createdAt: new Date(T1) },
    { id: id(300), scheduleId: rec.id, kind: 'manual', userId: A, startsAt: new Date(AT - 8 * 3_600_000), endsAt: new Date(AT + 2 * 3_600_000), createdBy: null, swapId: null, createdAt: new Date(T1) },
  ];
  // what toCoreSchedule gives for these rows with members {A, B, C} at AT
  const worker: CoreSchedule = {
    id: rec.id,
    timezone: 'UTC',
    handoffDow: 1,
    handoffTime: '00:00:00',
    anchorDate: '2030-01-07',
    rules: { samePersonBothLayers: 'forbid' },
    layers: [
      { kind: 'primary', rotationDays: 7, members: [A, B, C], offsetDays: 0, restrictions: [{ type: 'critical_only', from: '22:00', to: '08:00' }] },
      { kind: 'secondary', rotationDays: 1, members: [D, C, A], offsetDays: 2 },
    ],
    overrides: [
      { id: id(302), kind: 'manual', createdAt: T1 + 1, userId: C, startsAt: AT, endsAt: AT + 3 * 3_600_000, createdBy: A },
      { id: id(301), kind: 'swap', createdAt: T1, userId: B, startsAt: AT - 6 * 3_600_000, endsAt: AT + 6 * 3_600_000, createdBy: B },
      { id: id(300), kind: 'manual', createdAt: T1, userId: A, startsAt: AT - 8 * 3_600_000, endsAt: AT + 2 * 3_600_000 },
    ],
    vacations: [{ userId: D, startsAt: FROM, endsAt: TO }],
  };
  const workerProblems = ['layers[0].restrictions[1]'];

  it('the converted schedules differ only by the placeholder of the dropped element', () => {
    const api = coreScheduleOf(stored, overrides, departedOf(stored, new Set([A, B, C])), { from: FROM, to: TO });
    expect({ ...api.schedule, layers: api.schedule.layers.map((l) => ({ ...l, restrictions: (l.restrictions ?? []).filter((r) => r.from !== '' || r.to !== '') })) }).toEqual({
      ...worker,
      layers: worker.layers.map((l) => ({ ...l, restrictions: [...(l.restrictions ?? [])] })),
    });
    expect([...api.problems, ...ignoredEntries(api.schedule)]).toEqual(workerProblems);
  });

  it('the engine answers the same for both: timeline, critical-only windows, the same person on both layers', () => {
    const api = coreScheduleOf(stored, overrides, departedOf(stored, new Set([A, B, C])), { from: FROM, to: TO }).schedule;
    expect(timeline(api, FROM, TO)).toEqual(timeline(worker, FROM, TO));
    for (const kind of ['primary', 'secondary'] as const) {
      expect(effectiveTimeline(api, kind, FROM, TO)).toEqual(effectiveTimeline(worker, kind, FROM, TO));
      expect(criticalOnlyIntervals(api, kind, FROM, TO)).toEqual(criticalOnlyIntervals(worker, kind, FROM, TO));
    }
    expect(sameInBothLayers(api, FROM, TO)).toEqual(sameInBothLayers(worker, FROM, TO));
    // of the two overrides created at T1 the greater id (the swap) wins where the newest (C) does not cover
    expect(finalTimeline(api, AT - 6 * 3_600_000, AT - 3_600_000).map((seg) => seg.userId)).toEqual([B]);
    expect(criticalOnlyIntervals(api, 'primary', FROM, TO).length).toBeGreaterThan(0);
  });
});

describe('limits of the answers', () => {
  it('instants outside 1970..9999 (UTC) are refused at their field', () => {
    expect(instantOf('2030-01-07T00:00:00Z', 'body.starts_at')).toBe(MONDAY);
    expect(instantOf('1970-01-01T00:00:00Z', 'f')).toBe(0);
    for (const text of ['1970-01-01T00:00:00+01:00', '9999-12-31T23:00:00-05:00', 'not a time']) {
      expect(() => instantOf(text, 'query.from')).toThrow(expect.objectContaining({ code: 'validation_failed', field: 'query.from' }));
    }
  });

  it('a list read one past its limit is cut and says so', () => {
    expect(capped([1, 2, 3], 2)).toEqual({ rows: [1, 2], truncated: true });
    expect(capped([1, 2], 2)).toEqual({ rows: [1, 2], truncated: false });
    expect(truncatedWarning(rec.id, 2000)).toEqual({ code: 'overrides_truncated', schedule_id: rec.id, limit: 2000 });
  });

  it('a timeline with more segments in a layer than the answer holds is refused at query.to', () => {
    // unreachable with today's bounds (731 days of 1-day rotations plus 2 x 2000 override cuts < 5000); checked with a small cap
    const layers = [{ segments: [1, 2] }, { segments: [1, 2, 3] }];
    expect(() => refuseLongTimeline(layers, 3)).not.toThrow();
    expect(() => refuseLongTimeline(layers, 2)).toThrow(expect.objectContaining({ code: 'validation_failed', field: 'query.to' }));
  });
});

describe('requests', () => {
  it('a restriction is exactly {type: critical_only, from, to}; anything else is refused at its field', () => {
    const night = { type: 'critical_only', from: '22:00', to: '08:00' };
    expect(storedRestrictions(null, 'f')).toBeNull();
    expect(storedRestrictions(night, 'f')).toEqual([night]);
    for (const bad of [{ type: 'critical_only', from: '22:00' }, { type: 'quiet', from: '1', to: '2' }, { ...night, extra: 1 }, { type: 'critical_only', from: 1, to: 2 }]) {
      expect(() => storedRestrictions(bad, 'body.layers[0].restrictions')).toThrow(expect.objectContaining({ code: 'validation_failed', field: 'body.layers[0].restrictions' }));
    }
  });

  it('a list of restrictions (T-261) is stored in its order; an empty list is none', () => {
    const night = { type: 'critical_only' as const, from: '22:00', to: '08:00' };
    const noon = { type: 'critical_only' as const, from: '12:00', to: '13:00' };
    expect(storedRestrictions([night, noon], 'f')).toEqual([night, noon]);
    expect(storedRestrictions([], 'f')).toBeNull();
    // the contract lets only this shape through; a value of another shape is still refused here, at the index of the element
    const extra = { ...noon, extra: 1 };
    expect(() => storedRestrictions([night, extra], 'body.layers[2].restrictions')).toThrow(expect.objectContaining({ field: 'body.layers[2].restrictions[1]' }));
  });

  it('paths of core issues become fields of the request', () => {
    expect(requestField('anchorDate')).toBe('body.anchor_date');
    expect(requestField('layers[1].rotationDays')).toBe('body.layers[1].rotation_days');
    expect(requestField('layers[0].restrictions[3]')).toBe('body.layers[0].restrictions');
    // a layer that sent a list keeps the index of the element; another layer of the same request does not
    expect(requestField('layers[1].restrictions[3]', new Set([1]))).toBe('body.layers[1].restrictions[3]');
    expect(requestField('layers[0].restrictions[3]', new Set([1]))).toBe('body.layers[0].restrictions');
    expect(requestField('layers[1].restrictions', new Set([1]))).toBe('body.layers[1].restrictions');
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
    expect(swapRefusal('oncall.swap.not_requester')).toMatchObject({ code: 'forbidden', status: 403 });
  });

  it('every stored status is answered (T-261), with when it was made and decided', () => {
    const base: SwapRecord = { id: id(9), scheduleId: rec.id, fromUserId: A, toUserId: B, startsAt: new Date(MONDAY), endsAt: new Date(MONDAY + DAY), status: 'pending', createdAt: new Date(MONDAY - DAY), decidedAt: null };
    expect(swapAnswer(base)).toEqual({ id: id(9), schedule_id: rec.id, from_user_id: A, to_user_id: B, starts_at: '2030-01-07T00:00:00.000Z', ends_at: '2030-01-08T00:00:00.000Z', status: 'pending', created_at: '2030-01-06T00:00:00.000Z', decided_at: null });
    for (const status of SWAP_STATUSES) {
      const row = { ...base, status, decidedAt: status === 'pending' ? null : new Date(MONDAY - 3_600_000) };
      const answer = swapAnswer(row);
      expect(SwapRequest.safeParse(answer).success, status).toBe(true);
      expect(answer.decided_at).toBe(status === 'pending' ? null : '2030-01-06T23:00:00.000Z');
    }
  });

  it('a stored request as core reads it: decidedAt only when decided', () => {
    const row: SwapRecord = { id: id(9), scheduleId: rec.id, fromUserId: A, toUserId: B, startsAt: new Date(MONDAY), endsAt: new Date(MONDAY + DAY), status: 'pending', createdAt: new Date(5), decidedAt: null };
    expect(coreSwapOf(row)).toEqual({ id: id(9), scheduleId: rec.id, fromUserId: A, toUserId: B, startsAt: MONDAY, endsAt: MONDAY + DAY, createdAt: 5, status: 'pending' });
    expect(coreSwapOf({ ...row, status: 'declined', decidedAt: new Date(7) })).toMatchObject({ status: 'declined', decidedAt: 7 });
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

describe('the settings of a layer (T-387)', () => {
  const night = { type: 'critical_only', from: '22:00', to: '08:00' } as const;
  const noon = { type: 'critical_only', from: '12:00', to: '13:00' } as const;
  const layer = (restrictions: unknown): ScheduleRecord['layers'][number] => ({ id: id(200), kind: 'primary', rotationDays: 7, members: [A], offsetDays: 3, restrictions });

  it('sameSettings: the length, the lag and the applied restrictions in stored order, nothing else', () => {
    const read = { rotation_days: 7, offset_days: 3, restrictions: [night, noon] };
    expect(sameSettings(layer([night, noon]), read)).toBe(true);
    expect(sameSettings(layer([night, noon]), { ...read, rotation_days: 8 })).toBe(false);
    expect(sameSettings(layer([night, noon]), { ...read, offset_days: 0 })).toBe(false);
    expect(sameSettings(layer([noon, night]), read)).toBe(false);
    expect(sameSettings(layer([night]), read)).toBe(false);
    expect(sameSettings(layer([night, noon, night]), read)).toBe(false);
    expect(sameSettings(layer([night, { ...noon, to: '13:00:00' }]), read)).toBe(false);
    // what core skips was never answered: not part of the version
    expect(sameSettings(layer([night, { type: 'quiet' }, noon, { ...night, to: '22:00' }]), read)).toBe(true);
    expect(sameSettings(layer(null), { ...read, restrictions: [] })).toBe(true);
    expect(sameSettings(layer(night), { ...read, restrictions: [] })).toBe(true);
    expect(sameSettings(layer(null), read)).toBe(false);
  });

  it('settingsField: the paths of core for the edited layer in the words of the request; any other path is not this request', () => {
    expect(settingsField('layers[1].rotationDays', 1)).toBe('body.rotation_days');
    expect(settingsField('layers[1].offsetDays', 1)).toBe('body.offset_days');
    expect(settingsField('layers[1].restrictions', 1)).toBe('body.restrictions');
    expect(settingsField('layers[1].restrictions[9]', 1)).toBe('body.restrictions[9]');
    for (const other of ['layers[0].rotationDays', 'layers[1].members[0]', 'layers[1].kind', 'layers[11].rotationDays', 'anchorDate', 'timezone', 'layers[1].restrictions[1].from', 'layers[1].restrictions[x]', 'layers[1].restrictions[123]']) {
      expect(settingsField(other, 1), other).toBeNull();
    }
  });
});
