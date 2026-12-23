// HTTP tests of the on-call module with an in-memory store: what only a race can produce (Q-44 under concurrency) and the instants the
// engine cannot compute. The database behaviour itself is in oncall.integration.ts.
import { Module, type INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FoundationError } from '../../app/index.ts';
import { type Answer, call, errorCode, fakeDatabase, startApi, type TestMember } from '../../../test/http.ts';
import { PoliciesController } from './policies.controller.ts';
import { SchedulesController } from './schedules.controller.ts';
import type { NewOverride, NewSwap, OnCallStore, OverrideRecord, ScheduleRecord, SwapRecord } from './store.ts';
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

const members: Record<string, TestMember> = {
  [A]: { role: 'owner', envScope: null },
  [B]: { role: 'admin', envScope: null },
  [C]: { role: 'admin', envScope: null },
  [ENGINEER]: { role: 'engineer', envScope: null },
  [VIEWER]: { role: 'viewer', envScope: null },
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
};

const unused = (): never => {
  throw new FoundationError('oncall http test: not used by these routes');
};

const store: OnCallStore = {
  lockCompany: unused,
  countSchedules: unused,
  listSchedules: unused,
  findSchedule: (_t, sid) => Promise.resolve(sid === SCHEDULE ? (scene.schedule ?? rec) : null),
  insertSchedule: unused,
  updateLayerMembers: (_t, _layerId, list) => {
    scene.reordered.push([...list]);
    return Promise.resolve();
  },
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
});
