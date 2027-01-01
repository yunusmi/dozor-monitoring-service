// HTTP tests of the on-call module with an in-memory store: what only a race can produce (Q-44 under concurrency) and the instants the
// engine cannot compute. The database behaviour itself is in oncall.integration.ts.
import { Module, type INestApplication } from '@nestjs/common';
import { MAX_CALENDAR_VACATIONS } from '@dozor/contracts/oncall';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FoundationError } from '../../app/index.ts';
import { type Answer, call, errorCode, fakeDatabase, startApi, type TestMember } from '../../../test/http.ts';
import { PoliciesController } from './policies.controller.ts';
import { SchedulesController } from './schedules.controller.ts';
import type { LayerSettings, NewOverride, NewSwap, OnCallStore, OverrideRecord, ScheduleHandoff, ScheduleRecord, SwapRecord, VacationRecord } from './store.ts';
import { SwapsController } from './swaps.controller.ts';
import { ONCALL_STORE } from './tokens.ts';

const id = (n: number): string => `0190a5b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const A = id(1);
const B = id(2);
const C = id(3);
const DAY = 86_400_000;
const MONDAY = Date.UTC(2030, 0, 7);
const NOW = MONDAY - 3 * DAY;
const SCHEDULE = id(100);
const SWAP = id(400);

const rec: ScheduleRecord = {
  id: SCHEDULE,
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

const ENGINEER = id(4);
const VIEWER = id(5);
/** Engineers limited to some environments (T-469): one whose environment exists, one whose environment is gone. */
const LIMITED = id(6);
const LIMITED_GONE = id(7);
const LIMITED_OTHER = id(8);
/** A viewer limited to some environments. */
const LIMITED_VIEWER = id(9);

const members: Record<string, TestMember> = {
  [A]: { role: 'owner', envScope: null },
  [B]: { role: 'admin', envScope: null },
  [C]: { role: 'admin', envScope: null },
  [ENGINEER]: { role: 'engineer', envScope: null },
  [VIEWER]: { role: 'viewer', envScope: null },
  [LIMITED]: { role: 'engineer', envScope: [id(900)] },
  [LIMITED_GONE]: { role: 'engineer', envScope: [id(901)] },
  [LIMITED_OTHER]: { role: 'engineer', envScope: [id(900)] },
  [LIMITED_VIEWER]: { role: 'viewer', envScope: [id(900)] },
};

/**
 * The store of one test: the overrides already stored (read back in this order, whatever the range), how many have not ended (null: all
 * of them), the created_at the database gives the new row, what was written.
 */
interface Scene {
  stored: OverrideRecord[];
  notEnded: number | null;
  insertedAt: number;
  swap: SwapRecord | null;
  handledMeanwhile: boolean;
  /** The schedule findSchedule answers (null: the default `rec`). */
  schedule: ScheduleRecord | null;
  /** deleteOverride finds the row gone (a writer the lock did not stop). */
  goneAtDelete: boolean;
  readonly closed: string[];
  readonly inserted: NewOverride[];
  readonly outbox: unknown[];
  readonly swaps: NewSwap[];
  readonly reordered: (readonly string[])[];
  readonly deleted: string[];
  readonly settings: (LayerSettings & { readonly layerId: string })[];
  readonly handoffs: (ScheduleHandoff & { readonly scheduleId: string })[];
  /** The company calendar (T-263): vacationsIn answers the rows that touch the range; saveVacation records what was written. */
  vacations: VacationRecord[];
  readonly savedVacations: { readonly row: VacationRecord; readonly create: boolean }[];
}

const scene: Scene = {
  stored: [],
  notEnded: null,
  insertedAt: NOW,
  swap: null,
  handledMeanwhile: false,
  schedule: null,
  goneAtDelete: false,
  closed: [],
  inserted: [],
  outbox: [],
  swaps: [],
  reordered: [],
  deleted: [],
  settings: [],
  handoffs: [],
  vacations: [],
  savedVacations: [],
};

const unused = (): never => {
  throw new FoundationError('oncall http test: not used by these routes');
};

const store: OnCallStore = {
  lockCompany: () => Promise.resolve(),
  countSchedules: unused,
  listSchedules: unused,
  findSchedule: (_t, sid) => Promise.resolve(sid === SCHEDULE ? (scene.schedule ?? rec) : null),
  insertSchedule: unused,
  updateLayerMembers: (_t, _layerId, list) => {
    scene.reordered.push([...list]);
    return Promise.resolve();
  },
  updateLayerSettings: (_t, layerId, settings) => {
    scene.settings.push({ layerId, ...settings });
    return Promise.resolve();
  },
  updateHandoff: (_t, scheduleId, handoff) => {
    scene.handoffs.push({ scheduleId, ...handoff });
    return Promise.resolve();
  },
  vacationsIn: (_t, from, to) => Promise.resolve(scene.vacations.filter((v) => v.startsAt < to && v.endsAt > from)),
  lockVacation: (_t, vid) => Promise.resolve(scene.vacations.find((v) => v.id === vid) ?? null),
  shareMember: (_t, userId) => Promise.resolve(members[userId] !== undefined),
  saveVacation: (_t, row, create) => {
    scene.savedVacations.push({ row, create });
    return Promise.resolve();
  },
  deleteVacation: unused,
  affectedSchedules: () => Promise.resolve([]),
  overridesIn: () => Promise.resolve([...scene.stored]),
  countOverridesEndingAfter: () => Promise.resolve(scene.notEnded ?? scene.stored.length),
  insertOverride: (_t, o) => {
    scene.inserted.push(o);
    return Promise.resolve({ ...o, createdAt: new Date(scene.insertedAt) });
  },
  findOverride: (_t, sid, oid) => Promise.resolve(scene.stored.find((o) => o.scheduleId === sid && o.id === oid) ?? null),
  deleteOverride: (_t, sid, oid) => {
    if (scene.goneAtDelete || !scene.stored.some((o) => o.scheduleId === sid && o.id === oid)) return Promise.resolve(false);
    scene.deleted.push(oid);
    return Promise.resolve(true);
  },
  membersAmong: (_t, ids) => Promise.resolve(new Set(ids.filter((u) => members[u] !== undefined))),
  unlimitedAdmins: unused,
  companyEnvIds: () => Promise.resolve([]),
  pendingSwaps: () => Promise.resolve([]),
  countPendingSwaps: () => Promise.resolve(0),
  insertSwap: (_t, sw) => {
    scene.swaps.push(sw);
    return Promise.resolve({ ...sw, status: 'pending', createdAt: new Date(NOW), decidedAt: null });
  },
  findSwap: (_t, sid) => Promise.resolve(sid === SWAP ? scene.swap : null),
  acceptSwap: (_t, sid, decidedAt) => Promise.resolve(sid === SWAP && scene.swap !== null ? { ...scene.swap, status: 'accepted', decidedAt } : null),
  closeSwap: (_t, sid, status, decidedAt) => {
    // handledMeanwhile: another writer changed the row between the read and the conditional update
    if (sid !== SWAP || scene.swap === null || scene.handledMeanwhile) return Promise.resolve(null);
    scene.closed.push(status);
    return Promise.resolve({ ...scene.swap, status, decidedAt });
  },
  swapsOfPerson: unused,
  insertOutbox: (_t, payload) => {
    scene.outbox.push(payload);
    return Promise.resolve();
  },
  countPolicies: unused,
  listPolicies: unused,
  findPolicy: () => Promise.resolve(null),
  insertPolicy: unused,
  updatePolicy: unused,
  channelsAmong: unused,
  scheduleKinds: unused,
  schedulesAmong: unused,
  overridesOfSchedules: unused,
  servicesAmong: unused,
  serviceEnvIds: unused,
};

function override(userId: string, createdAt: number, n: number, from = MONDAY, to = MONDAY + DAY): OverrideRecord {
  return { id: id(n), scheduleId: SCHEDULE, kind: 'manual', userId, startsAt: new Date(from), endsAt: new Date(to), createdBy: A, swapId: null, createdAt: new Date(createdAt) };
}

/** `count` overrides of C on Monday, the newest first (the read order of the store). */
const manyOverrides = (count: number): OverrideRecord[] => Array.from({ length: count }, (_, i) => override(C, NOW - 10_000 - i, 1000 + i));

const iso = (ms: number): string => new Date(ms).toISOString();
const messageOf = (answer: Answer): string => String((answer.body['error'] as Record<string, unknown> | undefined)?.['message']);

describe('on-call routes with an in-memory store', () => {
  let app: INestApplication;
  let base: string;
  const audits: unknown[] = [];

  beforeAll(async () => {
    @Module({ controllers: [SchedulesController, PoliciesController, SwapsController], providers: [{ provide: ONCALL_STORE, useValue: store }] })
    class TestOnCallModule {}
    ({ app, base } = await startApi(TestOnCallModule, 'oncall', fakeDatabase(members, audits), () => new Date(NOW)));
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    scene.stored = [];
    scene.notEnded = null;
    scene.insertedAt = NOW;
    scene.swap = null;
    scene.handledMeanwhile = false;
    scene.schedule = null;
    scene.goneAtDelete = false;
    scene.deleted.length = 0;
    scene.closed.length = 0;
    scene.inserted.length = 0;
    scene.outbox.length = 0;
    scene.swaps.length = 0;
    scene.reordered.length = 0;
    scene.settings.length = 0;
    scene.handoffs.length = 0;
    scene.vacations = [];
    scene.savedVacations.length = 0;
    audits.length = 0;
  });

  const createOverride = (userId: string, from = iso(MONDAY), to = iso(MONDAY + DAY)) =>
    call(base, `/api/v1/schedules/${SCHEDULE}/overrides`, { method: 'POST', user: A, body: { user_id: userId, starts_at: from, ends_at: to } });

  it('Q-44 under concurrency: the stored override is older than one committed meanwhile, so the request is refused (409) unaudited', async () => {
    // C's override was committed while this request waited for the schedule lock; the transaction of this request began earlier.
    scene.stored = [override(C, NOW - 1_000, 300)];
    scene.insertedAt = NOW - 5_000;
    const answer = await createOverride(B);
    expect(answer.status).toBe(409);
    expect(errorCode(answer)).toBe('conflict');
    expect(scene.inserted).toHaveLength(1);
    expect(audits).toEqual([]);
  });

  it('the same request whose stored row is the newest is created and audited', async () => {
    scene.stored = [override(C, NOW - 5_000, 300)];
    scene.insertedAt = NOW - 1_000;
    const answer = await createOverride(B);
    expect(answer.status).toBe(201);
    expect(audits).toHaveLength(1);
  });

  it('a swap accepted while a newer override took the range is refused (409): no outbox row, no audit', async () => {
    // A holds Monday through an override committed meanwhile; the accept stores B's override with an older created_at.
    scene.stored = [override(A, NOW - 1_000, 300)];
    scene.insertedAt = NOW - 5_000;
    scene.swap = { id: SWAP, scheduleId: SCHEDULE, fromUserId: A, toUserId: B, startsAt: new Date(MONDAY), endsAt: new Date(MONDAY + DAY), status: 'pending', createdAt: new Date(NOW - DAY), decidedAt: null };
    const answer = await call(base, `/api/v1/swap-requests/${SWAP}/accept`, { method: 'POST', user: B });
    expect(answer.status).toBe(409);
    expect(errorCode(answer)).toBe('conflict');
    expect(scene.outbox).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('instants the engine cannot compute are refused at their field and never echoed', async () => {
    const early = await createOverride(B, '1969-12-31T23:00:00.000Z', iso(MONDAY));
    expect(early.body).toMatchObject({ error: { code: 'validation_failed', field: 'body.starts_at' } });
    // within the text format of the contract, yet past 9999 in UTC
    const late = await createOverride(B, iso(MONDAY), '9999-12-31T23:00:00-05:00');
    expect(late.body).toMatchObject({ error: { code: 'validation_failed', field: 'body.ends_at' } });
    expect(JSON.stringify(late.body)).not.toContain('+010000');
    const timeline = await call(base, `/api/v1/schedules/${SCHEDULE}/timeline?from=${encodeURIComponent('1970-01-01T00:00:00+01:00')}&to=${encodeURIComponent('1970-01-02T00:00:00Z')}`, { user: A });
    expect(timeline.body).toMatchObject({ error: { code: 'validation_failed', field: 'query.from' } });
    expect(JSON.stringify(timeline.body)).not.toContain('1969');
    for (const path of ['overrides', 'vacations']) {
      const answer = await call(base, `/api/v1/schedules/${SCHEDULE}/${path}?from=${encodeURIComponent('9999-12-30T00:00:00Z')}&to=${encodeURIComponent('9999-12-31T23:00:00-05:00')}`, { user: A });
      expect(answer.body).toMatchObject({ error: { code: 'validation_failed', field: 'query.to' } });
      expect(JSON.stringify(answer.body)).not.toContain('+010000');
    }
    expect(scene.inserted).toEqual([]);
  });

  it('a timeline whose overrides were cut at the limit says so', async () => {
    scene.stored = Array.from({ length: 2001 }, (_, i) => override(i % 2 === 0 ? B : C, NOW - i, 1000 + i));
    const answer = await call(base, `/api/v1/schedules/${SCHEDULE}/timeline?from=${encodeURIComponent(iso(MONDAY))}&to=${encodeURIComponent(iso(MONDAY + 7 * DAY))}`, { user: A });
    expect(answer.status).toBe(200);
    expect(answer.body['warnings']).toEqual([{ code: 'overrides_truncated', schedule_id: SCHEDULE, limit: 2000 }]);
  });

  it('Q-44 under concurrency, partial overlap: a newer override took part of the range, so the stored row is refused (409)', async () => {
    // C took Monday afternoon meanwhile; B's row is older and would hold only the morning.
    scene.stored = [override(C, NOW - 1_000, 300, MONDAY + DAY / 2, MONDAY + DAY)];
    scene.insertedAt = NOW - 5_000;
    const refused = await createOverride(B);
    expect(refused.status).toBe(409);
    expect(errorCode(refused)).toBe('conflict');
    expect(audits).toEqual([]);
    // the same partial overlap with B's row the newer one: B holds the whole range
    scene.insertedAt = NOW;
    const created = await createOverride(B);
    expect(created.status).toBe(201);
    expect(audits).toHaveLength(1);
  });

  it('an override whose range touches more overrides than are read is refused (409) instead of judged on the newest 2000', async () => {
    // the newest 2000 would let B's override through; past the limit nothing is decided, nothing written
    scene.notEnded = 0;
    scene.stored = manyOverrides(2001);
    const refused = await createOverride(B);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { code: 'invalid_state', field: 'body.ends_at' } });
    expect(scene.inserted).toEqual([]);
    expect(audits).toEqual([]);
    // exactly at the limit the window is whole and the override is judged (and taken)
    scene.stored = manyOverrides(2000);
    const created = await createOverride(B);
    expect(created.status).toBe(201);
    expect(scene.inserted).toHaveLength(1);
  });

  it('a swap request and a swap accept on a cut window are refused (409): no request, no override, no outbox row, no audit', async () => {
    // A is on call all week (rotation A, B, C from Monday); the swap asks B to take Wednesday
    const wednesday = { starts_at: iso(MONDAY + 2 * DAY), ends_at: iso(MONDAY + 3 * DAY) };
    const ask = () => call(base, `/api/v1/schedules/${SCHEDULE}/swap-requests`, { method: 'POST', user: A, body: { to_user_id: B, ...wednesday } });
    const accept = () => call(base, `/api/v1/swap-requests/${SWAP}/accept`, { method: 'POST', user: B });
    scene.swap = { id: SWAP, scheduleId: SCHEDULE, fromUserId: A, toUserId: B, startsAt: new Date(MONDAY + 2 * DAY), endsAt: new Date(MONDAY + 3 * DAY), status: 'pending', createdAt: new Date(NOW - DAY), decidedAt: null };
    scene.stored = manyOverrides(2001);
    for (const answer of [await ask(), await accept()]) {
      expect(answer.status).toBe(409);
      expect(errorCode(answer)).toBe('invalid_state');
      expect(messageOf(answer)).toContain('more than 2000 overrides');
    }
    // core's own refusal comes first on a cut window: a swap with oneself, an accept by someone else, a request handled already
    const self = await call(base, `/api/v1/schedules/${SCHEDULE}/swap-requests`, { method: 'POST', user: A, body: { to_user_id: A, ...wednesday } });
    expect(self.body).toMatchObject({ error: { code: 'validation_failed', field: 'body.to_user_id' } });
    const stranger = await call(base, `/api/v1/swap-requests/${SWAP}/accept`, { method: 'POST', user: C });
    expect(stranger.status).toBe(403);
    expect(errorCode(stranger)).toBe('forbidden');
    scene.swap = { ...scene.swap, status: 'accepted', decidedAt: new Date(NOW - 1_000) };
    const handled = await accept();
    expect(handled.status).toBe(409);
    expect(errorCode(handled)).toBe('invalid_state');
    expect(messageOf(handled)).toContain('oncall.swap.already_handled');
    scene.swap = { ...scene.swap, status: 'pending', decidedAt: null };
    expect(scene.swaps).toEqual([]);
    expect(scene.inserted).toEqual([]);
    expect(scene.outbox).toEqual([]);
    expect(audits).toEqual([]);
    // at the limit both are judged and go through
    scene.stored = manyOverrides(2000);
    expect((await ask()).status).toBe(201);
    expect((await accept()).status).toBe(200);
    expect(scene.swaps).toHaveLength(1);
    expect(scene.inserted).toHaveLength(1);
  });

  it('GET overrides lists ties in winning order: of the same created_at the greater id first, the one the timeline puts on call', async () => {
    // the store reads created_at DESC, id: of the tie the lesser id (the loser) first
    scene.stored = [override(A, NOW - 1_000, 303, MONDAY + DAY, MONDAY + 2 * DAY), override(B, NOW - 5_000, 301), override(C, NOW - 5_000, 302)];
    const range = `from=${encodeURIComponent(iso(MONDAY))}&to=${encodeURIComponent(iso(MONDAY + 2 * DAY))}`;
    const listed = await call(base, `/api/v1/schedules/${SCHEDULE}/overrides?${range}`, { user: A });
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject([{ id: id(303) }, { id: id(302), user_id: C }, { id: id(301), user_id: B }]);
    const timeline = await call(base, `/api/v1/schedules/${SCHEDULE}/timeline?${range}`, { user: A });
    const primary = (timeline.body['layers'] as { segments: { user_id: string | null }[] }[])[0];
    expect(primary?.segments[0]?.user_id).toBe(C);
  });

  describe('T-263: the company calendar', () => {
    const VACATION = id(4999);
    const span = { starts_at: iso(MONDAY), ends_at: iso(MONDAY + DAY) };
    /** `count` vacations of other people on Monday (not members: only their number counts here). */
    const neighbours = (count: number): VacationRecord[] =>
      Array.from({ length: count }, (_, i) => ({ id: id(5000 + i), userId: id(20_000 + i), startsAt: MONDAY, endsAt: MONDAY + DAY }));
    const errorOf = (answer: Answer): Record<string, unknown> => (answer.body['error'] as Record<string, unknown> | undefined) ?? {};

    it('MAX_CALENDAR_VACATIONS - 1 others within 731 days pass; MAX of them give limit_reached with nothing written', async () => {
      scene.vacations = neighbours(MAX_CALENDAR_VACATIONS - 1);
      const passed = await call(base, '/api/v1/vacations', { method: 'POST', user: A, body: { user_id: B, ...span } });
      expect(passed.status, JSON.stringify(passed.body)).toBe(201);
      expect(scene.savedVacations.map((s) => [s.row.userId, s.create])).toEqual([[B, true]]);
      scene.savedVacations.length = 0;
      scene.vacations = neighbours(MAX_CALENDAR_VACATIONS);
      const refused = await call(base, '/api/v1/vacations', { method: 'POST', user: A, body: { user_id: B, ...span } });
      expect(errorOf(refused)['code']).toBe('limit_reached');
      expect(scene.savedVacations).toEqual([]);
      // Far away (more than 731 days from the new one) the same crowd does not count.
      const far = await call(base, '/api/v1/vacations', { method: 'POST', user: A, body: { user_id: B, starts_at: iso(MONDAY + 800 * DAY), ends_at: iso(MONDAY + 801 * DAY) } });
      expect(far.status, JSON.stringify(far.body)).toBe(201);
    });

    it('a PATCH does not count the vacation it changes', async () => {
      scene.vacations = [...neighbours(MAX_CALENDAR_VACATIONS - 1), { id: VACATION, userId: B, startsAt: MONDAY, endsAt: MONDAY + DAY }];
      const moved = await call(base, `/api/v1/vacations/${VACATION}`, { method: 'PATCH', user: A, body: { user_id: B, starts_at: iso(MONDAY + DAY), ends_at: iso(MONDAY + 2 * DAY) } });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      expect(scene.savedVacations.map((s) => [s.row.id, s.create])).toEqual([[VACATION, false]]);
    });

    it('an overlap of one person is conflict on body.starts_at (not a retry conflict); adjacent and other people pass', async () => {
      scene.vacations = [{ id: VACATION, userId: B, startsAt: MONDAY, endsAt: MONDAY + DAY }];
      const overlap = await call(base, '/api/v1/vacations', { method: 'POST', user: A, body: { user_id: B, starts_at: iso(MONDAY + DAY - 1), ends_at: iso(MONDAY + 2 * DAY) } });
      expect([overlap.status, errorOf(overlap)['code'], errorOf(overlap)['field']]).toEqual([409, 'conflict', 'body.starts_at']);
      expect(scene.savedVacations).toEqual([]);
      expect((await call(base, '/api/v1/vacations', { method: 'POST', user: A, body: { user_id: B, starts_at: iso(MONDAY + DAY), ends_at: iso(MONDAY + 2 * DAY) } })).status).toBe(201);
      expect((await call(base, '/api/v1/vacations', { method: 'POST', user: A, body: { user_id: C, ...span } })).status).toBe(201);
      // A PATCH onto itself is no overlap.
      expect((await call(base, `/api/v1/vacations/${VACATION}`, { method: 'PATCH', user: A, body: { user_id: B, starts_at: iso(MONDAY), ends_at: iso(MONDAY + 2 * DAY) } })).status).toBe(200);
    });
  });

  it('a new rotation order whose next 120 days hold more overrides than are read is refused (409) before Q-40 is judged', async () => {
    const reorder = () => call(base, `/api/v1/schedules/${SCHEDULE}/layers/primary`, { method: 'PATCH', user: A, body: { members: [C, B, A] } });
    scene.stored = manyOverrides(2001);
    const refused = await reorder();
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { code: 'invalid_state', field: 'body.members' } });
    expect(scene.reordered).toEqual([]);
    expect(audits).toEqual([]);
    // exactly at the limit the window is whole: judged and stored
    scene.stored = manyOverrides(2000);
    const changed = await reorder();
    expect(changed.status).toBe(200);
    expect(scene.reordered).toEqual([[C, B, A]]);
    expect(audits).toHaveLength(1);
  });

  describe('the version of a rotation order (T-367)', () => {
    const reorder = (body: Record<string, unknown>) => call(base, `/api/v1/schedules/${SCHEDULE}/layers/primary`, { method: 'PATCH', user: ENGINEER, body });

    it('the order the client read is stored: the change is made and audited', async () => {
      const answer = await reorder({ members: [C, B, A], expected_members: [A, B, C] });
      expect(answer.status).toBe(200);
      expect(scene.reordered).toEqual([[C, B, A]]);
      expect(audits).toHaveLength(1);
    });

    it('a stale version is refused with 409 conflict at body.expected_members; nothing written, nothing audited', async () => {
      // another order, the same people in another order, a prefix, one more, a repeat in place of another
      for (const expected of [[B, A, C], [A, B], [A, B, C, A], [A, B, B], [C]]) {
        const answer = await reorder({ members: [C, B, A], expected_members: expected });
        expect(answer.status, JSON.stringify(expected)).toBe(409);
        expect(answer.body, JSON.stringify(expected)).toMatchObject({ error: { code: 'conflict', field: 'body.expected_members' } });
      }
      expect(scene.reordered).toEqual([]);
      expect(audits).toEqual([]);
    });

    it('the version is checked before anything else of the request is judged', async () => {
      // a stranger in the new order would be validation_failed; the stale version answers first
      const answer = await reorder({ members: [id(99)], expected_members: [B, A, C] });
      expect(errorCode(answer)).toBe('conflict');
    });

    it('without a version (clients before T-367) the last save wins', async () => {
      expect((await reorder({ members: [B, C, A] })).status).toBe(200);
      expect(scene.reordered).toEqual([[B, C, A]]);
    });

    it('a malformed version is refused by the contract', async () => {
      for (const bad of [[], ['x'], null, A]) {
        const answer = await reorder({ members: [C, B, A], expected_members: bad });
        expect(answer.status, JSON.stringify(bad)).toBe(400);
      }
      expect(scene.reordered).toEqual([]);
    });
  });

  describe('the settings of a layer (T-387)', () => {
    const night = { type: 'critical_only', from: '22:00', to: '08:00' };
    const noon = { type: 'critical_only', from: '12:00', to: '13:00' };
    const read = { rotation_days: 7, offset_days: 0, restrictions: [] as unknown[] };
    const put = (kind: string, body: Record<string, unknown>, user = ENGINEER, schedule = SCHEDULE) =>
      call(base, `/api/v1/schedules/${schedule}/layers/${kind}/settings`, { method: 'PUT', user, body });
    const settings = (changes: Record<string, unknown> = {}, expected: Record<string, unknown> = read): Record<string, unknown> => ({ ...read, restrictions: null, ...changes, expected });
    /** A primary [A, B] and a reserve [B, A], both weekly from the anchor: never the same person at once. */
    const twoLayers = (secondary: Partial<ScheduleRecord['layers'][number]> = {}): ScheduleRecord => ({
      ...rec,
      layers: [
        { id: id(200), kind: 'primary', rotationDays: 7, members: [A, B], offsetDays: 0, restrictions: null },
        { id: id(201), kind: 'secondary', rotationDays: 7, members: [B, A], offsetDays: 0, restrictions: null, ...secondary },
      ],
    });
    const written = () => scene.settings.map((s) => ({ ...s }));

    it('an engineer replaces them: stored, audited with before and after, answered with the new restriction_list', async () => {
      scene.schedule = twoLayers();
      const answer = await put('primary', settings({ restrictions: [night, noon] }));
      expect(answer.status).toBe(200);
      expect(written()).toEqual([{ layerId: id(200), rotationDays: 7, offsetDays: 0, restrictions: [night, noon] }]);
      expect(answer.body).toMatchObject({ id: SCHEDULE, layers: [{ kind: 'primary', restrictions: night, restriction_list: [night, noon] }, { kind: 'secondary', restriction_list: [] }] });
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: 'schedules.layers.settings',
        objectType: 'schedule',
        objectId: SCHEDULE,
        actorId: ENGINEER,
      });
      // the layer is named in the diff, which keeps only what changed
      expect((audits[0] as { diff: unknown }).diff).toEqual({
        before: { primary: { rotation_days: 7, offset_days: 0, restrictions: null } },
        after: { primary: { rotation_days: 7, offset_days: 0, restrictions: [night, noon] } },
      });
    });

    it('none is stored as null: a null and an empty list alike; the reserve layer has its own settings', async () => {
      scene.schedule = twoLayers({ restrictions: [night] });
      expect((await put('secondary', settings({ restrictions: [], offset_days: 14 }, { ...read, restrictions: [night] }))).status).toBe(200);
      scene.schedule = twoLayers();
      expect((await put('secondary', settings({ restrictions: null, offset_days: 14 }))).status).toBe(200);
      expect(written()).toEqual([
        { layerId: id(201), rotationDays: 7, offsetDays: 14, restrictions: null },
        { layerId: id(201), rotationDays: 7, offsetDays: 14, restrictions: null },
      ]);
    });

    it('a stale version is refused with 409 conflict at body.expected: any of the three differs; nothing written, nothing audited', async () => {
      scene.schedule = twoLayers({ restrictions: [night, noon] });
      const stored = { rotation_days: 7, offset_days: 0, restrictions: [night, noon] };
      for (const expected of [
        { ...stored, rotation_days: 14 },
        { ...stored, offset_days: 7 },
        { ...stored, restrictions: [] },
        { ...stored, restrictions: [night] },
        { ...stored, restrictions: [noon, night] },
        { ...stored, restrictions: [night, { ...noon, to: '13:30' }] },
        { ...stored, restrictions: [night, noon, night] },
      ]) {
        const answer = await put('secondary', settings({}, expected));
        expect(answer.status, JSON.stringify(expected)).toBe(409);
        expect(answer.body, JSON.stringify(expected)).toMatchObject({ error: { code: 'conflict', field: 'body.expected' } });
      }
      expect([written(), audits]).toEqual([[], []]);
      expect((await put('secondary', settings({}, stored))).status).toBe(200);
    });

    it('the version is checked before anything else of the request is judged', async () => {
      scene.schedule = twoLayers();
      // a restriction core refuses would be validation_failed, one person on both layers invalid_state: the stale version answers first
      const answer = await put('primary', settings({ rotation_days: 14, restrictions: [{ ...night, to: '22:00' }] }, { ...read, offset_days: 3 }));
      expect(errorCode(answer)).toBe('conflict');
    });

    it('the version holds the restrictions core applies: a stored element it skips was never shown and is not part of it', async () => {
      scene.schedule = twoLayers({ restrictions: [night, { type: 'quiet' }, { ...noon, from: '25:00' }] });
      expect((await put('secondary', settings({}, { ...read, restrictions: [night] }))).status).toBe(200);
      // a column that is not a list (written by hand): nothing applied, the version has no restrictions
      scene.schedule = twoLayers({ restrictions: night });
      expect((await put('secondary', settings({}, read))).status).toBe(200);
      expect(written()).toHaveLength(2);
    });

    it('core refuses a restriction it cannot use at its index; nothing written', async () => {
      scene.schedule = twoLayers();
      for (const [restrictions, field] of [
        [[night, { ...noon, to: '12:00' }], 'body.restrictions[1]'],
        [[{ ...night, from: '25:00' }], 'body.restrictions[0]'],
        [[{ ...night, from: '24:00' }], 'body.restrictions[0]'],
      ] as const) {
        const answer = await put('primary', settings({ restrictions }));
        expect(answer.body, field).toMatchObject({ error: { code: 'validation_failed', field } });
      }
      expect([written(), audits]).toEqual([[], []]);
      // 24:00 is a usable end of a window
      expect((await put('primary', settings({ restrictions: [{ ...night, to: '24:00' }] }))).status).toBe(200);
    });

    it('the members are not judged here: a person who left stays listed and the settings change', async () => {
      scene.schedule = { ...rec, layers: [{ id: id(200), kind: 'primary', rotationDays: 7, members: [A, id(9)], offsetDays: 0, restrictions: null }] };
      expect((await put('primary', settings({ rotation_days: 3 }))).status).toBe(200);
      expect(written()).toEqual([{ layerId: id(200), rotationDays: 3, offsetDays: 0, restrictions: null }]);
    });

    it('Q-40: settings that put one person on both layers at once are refused (409) at the field that changed; others go', async () => {
      // primary every 14 days: A holds the second week, when the weekly reserve is A too
      scene.schedule = twoLayers();
      const longer = await put('primary', settings({ rotation_days: 14 }));
      expect(longer.body).toMatchObject({ error: { code: 'invalid_state', field: 'body.rotation_days' } });
      // the reserve a week behind: A in the first week, as the primary
      const lagging = await put('secondary', settings({ offset_days: 7 }));
      expect(lagging.body).toMatchObject({ error: { code: 'invalid_state', field: 'body.offset_days' } });
      expect([written(), audits]).toEqual([[], []]);
      // two weeks behind is the same order as no lag
      expect((await put('secondary', settings({ offset_days: 14 }))).status).toBe(200);
    });

    it('Q-40 is judged on every change, also one of the restrictions alone (field body); overrides count', async () => {
      // A is primary and reserve all the time: B's override on Monday does not cover the rest
      scene.schedule = { ...rec, layers: [{ id: id(200), kind: 'primary', rotationDays: 7, members: [A], offsetDays: 0, restrictions: null }, { id: id(201), kind: 'secondary', rotationDays: 7, members: [A], offsetDays: 0, restrictions: null }] };
      scene.stored = [override(B, NOW - 1_000, 300)];
      const refused = await put('primary', settings({ restrictions: [night] }));
      expect(refused.body).toMatchObject({ error: { code: 'invalid_state', field: 'body' } });
      // an override that holds the next 120 days apart makes the same change acceptable
      scene.stored = [override(B, NOW - 1_000, 300, NOW - DAY, NOW + 121 * DAY)];
      expect((await put('primary', settings({ restrictions: [night] }))).status).toBe(200);
    });

    it('more overrides in the next 120 days than are read is refused (409) before Q-40 is judged; exactly at the limit it is judged', async () => {
      scene.stored = manyOverrides(2001);
      const refused = await put('primary', settings({ rotation_days: 14 }));
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ error: { code: 'invalid_state', field: 'body.rotation_days' } });
      expect(messageOf(refused)).toContain('more than 2000 overrides');
      expect([written(), audits]).toEqual([[], []]);
      scene.stored = manyOverrides(2000);
      expect((await put('primary', settings({ rotation_days: 14 }))).status).toBe(200);
      expect(written()).toHaveLength(1);
    });

    it('a schedule core cannot compute (its zone, handoff or anchor) is refused (409), whatever the layer', async () => {
      scene.schedule = { ...rec, anchorDate: '2030-01-08' };
      const answer = await put('primary', settings({ rotation_days: 14 }));
      expect(answer.body).toMatchObject({ error: { code: 'invalid_state' } });
      expect(written()).toEqual([]);
    });

    it('a viewer may not (403); no such layer, no such schedule (404); a malformed body (400); nothing written', async () => {
      expect((await put('primary', settings({ rotation_days: 14 }), VIEWER)).status).toBe(403);
      const noLayer = await put('secondary', settings());
      expect(noLayer.body).toMatchObject({ error: { code: 'not_found', field: 'params.kind' } });
      expect((await put('primary', settings(), ENGINEER, id(101))).status).toBe(404);
      for (const body of [{ ...settings(), expected: undefined }, { ...settings(), rotation_days: 0 }, { ...settings(), offset_days: 366 }, { ...settings(), members: [A] }, { ...settings(), restrictions: night }]) {
        expect((await put('primary', body)).status, JSON.stringify(body)).toBe(400);
      }
      expect((await put('tertiary', settings())).status).toBe(400);
      expect([written(), audits]).toEqual([[], []]);
      // an owner and an admin may
      expect((await put('primary', settings({ rotation_days: 14 }), A)).status).toBe(200);
      expect((await put('primary', settings({ rotation_days: 14 }), B)).status).toBe(200);
    });
  });

  describe('the handover of a schedule (T-429)', () => {
    // the default schedule: weekly from Monday 7 Jan 2030 00:00 UTC, A, B, C; now is Friday 4 Jan 00:00, C's shift (until Monday)
    const read = { handoff_dow: 1, handoff_time: '00:00' };
    const patch = (body: Record<string, unknown>, user = ENGINEER, schedule = SCHEDULE) => call(base, `/api/v1/schedules/${schedule}`, { method: 'PATCH', user, body });
    const handoff = (dow: number, time: string, expected: Record<string, unknown> = read): Record<string, unknown> => ({ handoff_dow: dow, handoff_time: time, expected });
    /** A primary [A, B] and a reserve [B, A], both weekly from the anchor: never the same person at once. */
    const twoLayers = (): ScheduleRecord => ({
      ...rec,
      layers: [
        { id: id(200), kind: 'primary', rotationDays: 7, members: [A, B], offsetDays: 0, restrictions: null },
        { id: id(201), kind: 'secondary', rotationDays: 7, members: [B, A], offsetDays: 0, restrictions: null },
      ],
    });
    const nothingWritten = () => expect([scene.handoffs, scene.reordered, audits]).toEqual([[], [], []]);

    it('an engineer moves it: the day, the time and the anchor are written, audited, answered; C stays on until the new handover', async () => {
      const answer = await patch(handoff(5, '10:00'));
      expect(answer.status).toBe(200);
      // Friday 10:00 is the first new handover after now: the anchor moves to Friday 4 Jan, the rotation keeps its places (no turn)
      expect(scene.handoffs).toEqual([{ scheduleId: SCHEDULE, handoffDow: 5, handoffTime: '10:00', anchorDate: '2030-01-04' }]);
      expect(scene.reordered).toEqual([]);
      expect(answer.body).toMatchObject({ id: SCHEDULE, handoff_dow: 5, handoff_time: '10:00', anchor_date: '2030-01-04', layers: [{ kind: 'primary', members: [A, B, C] }] });
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ action: 'schedules.update', objectType: 'schedule', objectId: SCHEDULE, actorId: ENGINEER });
      // the members did not change: the diff keeps the handover and the anchor only
      expect((audits[0] as { diff: unknown }).diff).toEqual({
        before: { handoff_dow: 1, handoff_time: '00:00', anchor_date: '2030-01-07' },
        after: { handoff_dow: 5, handoff_time: '10:00', anchor_date: '2030-01-04' },
      });
    });

    it('the lists turn so that the people on call now stay on: both layers written, the diff names them', async () => {
      scene.schedule = twoLayers();
      // Friday 00:00 is now: the new shift starts now, and B (primary) and A (reserve) keep it until next Friday
      const answer = await patch(handoff(5, '00:00'));
      expect(answer.status).toBe(200);
      expect(scene.handoffs).toEqual([{ scheduleId: SCHEDULE, handoffDow: 5, handoffTime: '00:00', anchorDate: '2030-01-04' }]);
      expect(scene.reordered).toEqual([[B, A], [A, B]]);
      expect(answer.body).toMatchObject({ layers: [{ kind: 'primary', members: [B, A] }, { kind: 'secondary', members: [A, B] }] });
      expect((audits[0] as { diff: unknown }).diff).toEqual({
        before: { handoff_dow: 1, anchor_date: '2030-01-07', primary: { members: [A, B] }, secondary: { members: [B, A] } },
        after: { handoff_dow: 5, anchor_date: '2030-01-04', primary: { members: [B, A] }, secondary: { members: [A, B] } },
      });
    });

    it('the same handover as stored writes nothing; the request is audited with an empty diff', async () => {
      const answer = await patch(handoff(1, '00:00'));
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({ handoff_dow: 1, handoff_time: '00:00', anchor_date: '2030-01-07' });
      expect([scene.handoffs, scene.reordered]).toEqual([[], []]);
      expect(audits).toHaveLength(1);
      expect((audits[0] as { diff: unknown }).diff).toEqual({ before: {}, after: {} });
    });

    it('a stale version is refused with 409 conflict at body.expected: the day or the time differs; nothing written', async () => {
      for (const expected of [{ ...read, handoff_dow: 2 }, { ...read, handoff_time: '00:01' }, { handoff_dow: 5, handoff_time: '10:00' }]) {
        const answer = await patch(handoff(5, '10:00', expected));
        expect(answer.body, JSON.stringify(expected)).toMatchObject({ error: { code: 'conflict', field: 'body.expected' } });
        expect(answer.status).toBe(409);
      }
      // the same handover as stored, sent with a stale version, is a conflict too (never a silent success)
      expect(errorCode(await patch(handoff(1, '00:00', { ...read, handoff_dow: 5 })))).toBe('conflict');
      nothingWritten();
    });

    it('the version is checked before anything else of the request is judged', async () => {
      // a schedule core cannot compute would be invalid_state: the stale version answers first
      scene.schedule = { ...rec, anchorDate: '2030-01-08' };
      expect(errorCode(await patch(handoff(5, '10:00', { ...read, handoff_dow: 3 })))).toBe('conflict');
    });

    it('Q-40 is judged on every change (field: the day, else the time); overrides count; nothing written when refused', async () => {
      // A is primary and reserve all the time: B's override on Monday does not cover the rest
      scene.schedule = { ...rec, layers: [{ id: id(200), kind: 'primary', rotationDays: 7, members: [A], offsetDays: 0, restrictions: null }, { id: id(201), kind: 'secondary', rotationDays: 7, members: [A], offsetDays: 0, restrictions: null }] };
      scene.stored = [override(B, NOW - 1_000, 300)];
      expect((await patch(handoff(5, '10:00'))).body).toMatchObject({ error: { code: 'invalid_state', field: 'body.handoff_dow' } });
      expect((await patch(handoff(1, '10:00'))).body).toMatchObject({ error: { code: 'invalid_state', field: 'body.handoff_time' } });
      nothingWritten();
      // an override that holds the next 120 days apart makes the same change acceptable
      scene.stored = [override(B, NOW - 1_000, 300, NOW - DAY, NOW + 121 * DAY)];
      expect((await patch(handoff(5, '10:00'))).status).toBe(200);
    });

    it('Q-40 is judged on the moved schedule: a stored schedule without overlap whose move puts B on both layers is refused', async () => {
      // the review scenario (anchor Fri 10:00, now Wed 12:00, new Tue 10:00) moved 12.5 days back onto NOW, all in UTC:
      // primary A, B, C weekly Sat 22:00 from Sat 22 Dec; reserve C, A, B three days behind; B primary, A reserve now
      scene.schedule = {
        ...rec,
        handoffDow: 6,
        handoffTime: '22:00:00',
        anchorDate: '2029-12-22',
        layers: [
          { id: id(200), kind: 'primary', rotationDays: 7, members: [A, B, C], offsetDays: 0, restrictions: null },
          { id: id(201), kind: 'secondary', rotationDays: 7, members: [C, A, B], offsetDays: 3, restrictions: null },
        ],
      };
      // Wed 22:00: the primary turns to [C, A, B] to keep B until Wed 9 Jan, the reserve hands over to B on Sat 5 Jan 22:00
      const refused = await patch(handoff(3, '22:00', { handoff_dow: 6, handoff_time: '22:00' }));
      expect(refused.body).toMatchObject({ error: { code: 'invalid_state', field: 'body.handoff_dow' } });
      expect(messageOf(refused)).toContain('Q-40');
      nothingWritten();
    });

    it('more overrides in the next 120 days than are read is refused (409) before Q-40 is judged; exactly at the limit it is judged', async () => {
      scene.stored = manyOverrides(2001);
      const refused = await patch(handoff(5, '10:00'));
      expect(refused.body).toMatchObject({ error: { code: 'invalid_state', field: 'body.handoff_dow' } });
      expect(messageOf(refused)).toContain('more than 2000 overrides');
      nothingWritten();
      scene.stored = manyOverrides(2000);
      expect((await patch(handoff(5, '10:00'))).status).toBe(200);
      expect(scene.handoffs).toHaveLength(1);
    });

    it('a schedule core cannot compute (its anchor or zone as stored) is refused (409 invalid_state); nothing written', async () => {
      for (const broken of [{ ...rec, anchorDate: '2030-01-08' }, { ...rec, timezone: 'Mars/Olympus' }]) {
        scene.schedule = broken;
        const answer = await patch(handoff(5, '10:00'));
        expect(answer.body, broken.timezone).toMatchObject({ error: { code: 'invalid_state' } });
      }
      nothingWritten();
    });

    it('a viewer may not (403); no such schedule (404); a malformed body (400); an owner and an admin may', async () => {
      expect((await patch(handoff(5, '10:00'), VIEWER)).status).toBe(403);
      expect((await patch(handoff(5, '10:00'), ENGINEER, id(101))).status).toBe(404);
      for (const body of [
        { ...handoff(5, '10:00'), expected: undefined },
        handoff(0, '10:00'),
        handoff(8, '10:00'),
        handoff(5, '24:00'),
        handoff(5, '10:00:00'),
        { ...handoff(5, '10:00'), anchor_date: '2030-01-04' },
        { ...handoff(5, '10:00'), expected: { ...read, handoff_time: '0:00' } },
      ]) {
        expect((await patch(body)).status, JSON.stringify(body)).toBe(400);
      }
      nothingWritten();
      expect((await patch(handoff(5, '10:00'), A)).status).toBe(200);
      expect((await patch(handoff(5, '10:00'), B)).status).toBe(200);
    });
  });

  describe('deleting an override (T-367)', () => {
    const remove = (overrideId: string, user = ENGINEER, schedule = SCHEDULE) =>
      call(base, `/api/v1/schedules/${schedule}/overrides/${overrideId}`, { method: 'DELETE', user });

    it('an engineer deletes a future override: 204 without a body, deleted, audited with the override as before', async () => {
      scene.stored = [override(B, NOW - 1_000, 300)];
      const answer = await remove(id(300));
      expect(answer.status).toBe(204);
      expect(scene.deleted).toEqual([id(300)]);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: 'schedules.overrides.delete',
        objectType: 'schedule_override',
        objectId: id(300),
        actorId: ENGINEER,
        diff: { before: { id: id(300), user_id: B, starts_at: iso(MONDAY) } },
      });
    });

    it('an admin and the owner may delete; a viewer may not (403, nothing deleted, nothing audited)', async () => {
      scene.stored = [override(B, NOW - 1_000, 300)];
      const refused = await remove(id(300), VIEWER);
      expect(refused.status).toBe(403);
      expect(scene.deleted).toEqual([]);
      expect(audits).toEqual([]);
      expect((await remove(id(300), B)).status).toBe(204);
      expect((await remove(id(300), A)).status).toBe(204);
    });

    it('a swap override can be deleted too', async () => {
      scene.stored = [{ ...override(B, NOW - 1_000, 300), kind: 'swap', swapId: SWAP }];
      expect((await remove(id(300))).status).toBe(204);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ diff: { before: { kind: 'swap', swap_request_id: SWAP } } });
    });

    it('an override that ended exactly now is kept (409 invalid_state); one that ends a millisecond later is running and goes', async () => {
      scene.stored = [override(B, NOW - 5 * DAY, 300, NOW - DAY, NOW), override(B, NOW - 5 * DAY, 301, NOW - DAY, NOW + 1)];
      const ended = await remove(id(300));
      expect(ended.status).toBe(409);
      expect(ended.body).toMatchObject({ error: { code: 'invalid_state', field: 'params.override_id' } });
      expect(scene.deleted).toEqual([]);
      expect(audits).toEqual([]);
      expect((await remove(id(301))).status).toBe(204);
      expect(scene.deleted).toEqual([id(301)]);
    });

    it('no such override, one of another schedule, no such schedule: 404, nothing deleted', async () => {
      scene.stored = [{ ...override(B, NOW - 1_000, 300), scheduleId: id(101) }];
      for (const answer of [await remove(id(300)), await remove(id(301)), await remove(id(300), ENGINEER, id(101))]) {
        expect(answer.status).toBe(404);
        expect(errorCode(answer)).toBe('not_found');
      }
      expect(scene.deleted).toEqual([]);
      expect(audits).toEqual([]);
    });

    it('a row gone between the read and the delete is 404, never audited', async () => {
      scene.stored = [override(B, NOW - 1_000, 300)];
      scene.goneAtDelete = true;
      const answer = await remove(id(300));
      expect(answer.status).toBe(404);
      expect(audits).toEqual([]);
    });

    it('Q-40: a deletion that would put one person on both layers at once is refused (409); with another reserve it goes', async () => {
      // A is primary and reserve all the time; B's override on Monday is what keeps them apart there
      const layers = (reserve: string): ScheduleRecord['layers'] => [
        { id: id(200), kind: 'primary', rotationDays: 7, members: [A], offsetDays: 0, restrictions: null },
        { id: id(201), kind: 'secondary', rotationDays: 7, members: [reserve], offsetDays: 0, restrictions: null },
      ];
      scene.schedule = { ...rec, layers: layers(A) };
      scene.stored = [override(B, NOW - 1_000, 300)];
      const refused = await remove(id(300));
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ error: { code: 'invalid_state', field: 'params.override_id' } });
      expect(scene.deleted).toEqual([]);
      expect(audits).toEqual([]);
      scene.schedule = { ...rec, layers: layers(C) };
      expect((await remove(id(300))).status).toBe(204);
    });

    it('a remaining range touched by more overrides than are read is refused (409) instead of judged on the newest 2000', async () => {
      scene.stored = [...manyOverrides(2000), override(B, NOW - 1_000, 300)];
      const refused = await remove(id(300));
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ error: { code: 'invalid_state', field: 'params.override_id' } });
      expect(scene.deleted).toEqual([]);
      scene.stored = [...manyOverrides(1999), override(B, NOW - 1_000, 300)];
      expect((await remove(id(300))).status).toBe(204);
    });

    it('a malformed id is refused by the contract', async () => {
      expect((await remove('not-a-uuid')).status).toBe(400);
    });
  });

  describe('decline and cancel (T-261)', () => {
    const pending = (): SwapRecord => ({ id: SWAP, scheduleId: SCHEDULE, fromUserId: A, toUserId: B, startsAt: new Date(MONDAY + 2 * DAY), endsAt: new Date(MONDAY + 3 * DAY), status: 'pending', createdAt: new Date(NOW - DAY), decidedAt: null });
    const act = (verb: 'decline' | 'cancel', user: string) => call(base, `/api/v1/swap-requests/${SWAP}/${verb}`, { method: 'POST', user });

    it('the person asked declines: declined at the request instant, the person who asked is told, audited', async () => {
      scene.swap = pending();
      const answer = await act('decline', B);
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({ id: SWAP, status: 'declined', decided_at: iso(NOW), created_at: iso(NOW - DAY) });
      expect(scene.closed).toEqual(['declined']);
      expect(scene.outbox).toEqual([expect.objectContaining({ source: 'oncall_swap', event: 'oncall.swap.declined', userId: A, requestId: SWAP })]);
      expect(audits).toHaveLength(1);
    });

    it('the person who asked cancels: the person asked is told', async () => {
      scene.swap = pending();
      const answer = await act('cancel', A);
      expect(answer.body).toMatchObject({ id: SWAP, status: 'cancelled', decided_at: iso(NOW) });
      expect(scene.outbox).toEqual([expect.objectContaining({ event: 'oncall.swap.cancelled', userId: B })]);
    });

    it('nobody else: the requester may not decline, the person asked may not cancel, a third member (an admin) neither (403, nothing written)', async () => {
      scene.swap = pending();
      for (const [verb, user, key] of [['decline', A, 'not_recipient'], ['cancel', B, 'not_requester'], ['decline', C, 'not_recipient'], ['cancel', C, 'not_requester']] as const) {
        const refused = await act(verb, user);
        expect(refused.status, `${verb} ${user}`).toBe(403);
        expect(messageOf(refused)).toMatch(new RegExp(`^oncall\\.swap\\.${key}`));
      }
      expect([scene.closed, scene.outbox, audits]).toEqual([[], [], []]);
    });

    it('a request handled already, one whose shift has started, one of another company: refused, nothing written', async () => {
      scene.swap = { ...pending(), status: 'accepted', decidedAt: new Date(NOW - 1_000) };
      const handled = await act('decline', B);
      expect([handled.status, errorCode(handled)]).toEqual([409, 'invalid_state']);
      expect(messageOf(handled)).toMatch(/^oncall\.swap\.already_handled/);
      // exactly at the start the shift has not started (core: starts_at < now is expired)
      scene.swap = { ...pending(), startsAt: new Date(NOW) };
      expect((await act('cancel', A)).status).toBe(200);
      scene.closed.length = 0;
      scene.outbox.length = 0;
      audits.length = 0;
      scene.swap = { ...pending(), startsAt: new Date(NOW - 1) };
      const started = await act('cancel', A);
      expect([started.status, errorCode(started)]).toEqual([409, 'invalid_state']);
      expect(messageOf(started)).toMatch(/^oncall\.swap\.expired/);
      scene.swap = null;
      expect((await act('decline', B)).status).toBe(404);
      expect([scene.closed, scene.outbox, audits]).toEqual([[], [], []]);
    });

    it('handled by another writer between the read and the update: already_handled (409), no outbox row, no audit', async () => {
      scene.swap = pending();
      scene.handledMeanwhile = true;
      const raced = await act('decline', B);
      expect([raced.status, errorCode(raced)]).toEqual([409, 'invalid_state']);
      expect(messageOf(raced)).toMatch(/^oncall\.swap\.already_handled/);
      expect([scene.outbox, audits]).toEqual([[], []]);
    });
  });

  describe('the person asked answers, also when limited to some environments (Q-58, T-469)', () => {
    // The limited engineers are in the rotation (A is on call all week); the request asks one of them to take Wednesday.
    const rotation = (): ScheduleRecord => ({ ...rec, layers: rec.layers.map((l) => ({ ...l, members: [A, B, C, LIMITED, LIMITED_GONE] })) });
    const askedOf = (to: string): SwapRecord => ({ id: SWAP, scheduleId: SCHEDULE, fromUserId: A, toUserId: to, startsAt: new Date(MONDAY + 2 * DAY), endsAt: new Date(MONDAY + 3 * DAY), status: 'pending', createdAt: new Date(NOW - DAY), decidedAt: null });
    const act = (verb: 'accept' | 'decline' | 'cancel', user: string, swapId = SWAP) => call(base, `/api/v1/swap-requests/${swapId}/${verb}`, { method: 'POST', user });
    const nothingWritten = (): void => expect([scene.inserted, scene.closed, scene.outbox, audits]).toEqual([[], [], [], []]);

    it('a limited person asked accepts: the override is theirs, both are told, audited', async () => {
      scene.schedule = rotation();
      scene.swap = askedOf(LIMITED);
      const answer = await act('accept', LIMITED);
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({ id: SWAP, status: 'accepted', to_user_id: LIMITED });
      expect(scene.inserted).toEqual([expect.objectContaining({ kind: 'swap', userId: LIMITED, swapId: SWAP, createdBy: LIMITED, startsAt: new Date(MONDAY + 2 * DAY), endsAt: new Date(MONDAY + 3 * DAY) })]);
      expect(scene.outbox).toEqual([
        expect.objectContaining({ event: 'oncall.swap.accepted', userId: A, requestId: SWAP }),
        expect.objectContaining({ event: 'oncall.swap.accepted', userId: LIMITED, requestId: SWAP }),
      ]);
      expect(audits).toHaveLength(1);
    });

    it('a limited person asked declines, also one whose environments are gone: declined, no override, the person who asked is told', async () => {
      scene.schedule = rotation();
      for (const person of [LIMITED, LIMITED_GONE]) {
        scene.swap = askedOf(person);
        const answer = await act('decline', person);
        expect(answer.status, person).toBe(200);
        expect(answer.body).toMatchObject({ id: SWAP, status: 'declined', decided_at: iso(NOW) });
        expect(scene.outbox.at(-1)).toEqual(expect.objectContaining({ event: 'oncall.swap.declined', userId: A }));
      }
      expect(scene.closed).toEqual(['declined', 'declined']);
      expect(scene.inserted).toEqual([]);
      expect(audits).toHaveLength(2);
    });

    it('any other limited member is refused as before (403 env_scope_denied), for a missing request alike: no oracle, nothing written', async () => {
      scene.schedule = rotation();
      scene.swap = askedOf(LIMITED);
      const accepted = await act('accept', LIMITED_OTHER);
      const declined = await act('decline', LIMITED_OTHER);
      const missingAccept = await act('accept', LIMITED_OTHER, id(401));
      const missingDecline = await act('decline', LIMITED_OTHER, id(401));
      for (const answer of [accepted, declined, await act('accept', LIMITED_GONE), missingAccept, missingDecline]) {
        expect([answer.status, errorCode(answer)]).toEqual([403, 'env_scope_denied']);
      }
      // the answer for a request addressed to another and for none at all is the same
      expect(missingAccept.body).toEqual(accepted.body);
      expect(missingDecline.body).toEqual(declined.body);
      // the person asked of another request, too: their own request ids only
      expect((await act('accept', LIMITED, id(401))).status).toBe(403);
      nothingWritten();
    });

    it('asking and cancelling stay schedules.manage: a limited member may not, the person asked neither; a limited viewer may not answer', async () => {
      scene.schedule = rotation();
      scene.swap = askedOf(LIMITED);
      const ask = await call(base, `/api/v1/schedules/${SCHEDULE}/swap-requests`, { method: 'POST', user: LIMITED, body: { to_user_id: B, starts_at: iso(MONDAY + 7 * DAY), ends_at: iso(MONDAY + 8 * DAY) } });
      expect([ask.status, errorCode(ask)]).toEqual([403, 'env_scope_denied']);
      const cancel = await act('cancel', LIMITED);
      expect([cancel.status, errorCode(cancel)]).toEqual([403, 'env_scope_denied']);
      scene.swap = askedOf(LIMITED_VIEWER);
      for (const verb of ['accept', 'decline'] as const) {
        const refused = await act(verb, LIMITED_VIEWER);
        expect([refused.status, errorCode(refused)], verb).toEqual([403, 'forbidden']);
      }
      expect(scene.swaps).toEqual([]);
      nothingWritten();
    });

    it('a member of every environment who is not the person asked gets what they got before: not_recipient, and 404 for none', async () => {
      scene.schedule = rotation();
      scene.swap = askedOf(LIMITED);
      for (const [verb, user] of [['accept', ENGINEER], ['decline', ENGINEER], ['accept', A], ['decline', A]] as const) {
        const refused = await act(verb, user);
        expect([refused.status, errorCode(refused)], `${verb} ${user}`).toEqual([403, 'forbidden']);
        expect(messageOf(refused)).toMatch(/^oncall\.swap\.not_recipient/);
      }
      for (const verb of ['accept', 'decline'] as const) expect((await act(verb, ENGINEER, id(401))).status, verb).toBe(404);
      nothingWritten();
    });

    it('a request that is final already is 409 already_handled for the limited person asked; nothing written', async () => {
      scene.schedule = rotation();
      for (const status of ['accepted', 'declined', 'cancelled', 'expired'] as const) {
        scene.swap = { ...askedOf(LIMITED), status, decidedAt: new Date(NOW - 1_000) };
        for (const verb of ['accept', 'decline'] as const) {
          const handled = await act(verb, LIMITED);
          expect([handled.status, errorCode(handled)], `${status} ${verb}`).toEqual([409, 'invalid_state']);
          expect(messageOf(handled)).toMatch(/^oncall\.swap\.already_handled/);
        }
      }
      nothingWritten();
    });
  });
});
