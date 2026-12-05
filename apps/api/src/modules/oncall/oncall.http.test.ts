// HTTP tests of the on-call module with an in-memory store: what only a race can produce (Q-44 under concurrency) and the instants the
// engine cannot compute. The database behaviour itself is in oncall.integration.ts.
import { Module, type INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FoundationError } from '../../app/index.ts';
import { call, errorCode, fakeDatabase, startApi, type TestMember } from '../slo/test-support.ts';
import { PoliciesController } from './policies.controller.ts';
import { SchedulesController } from './schedules.controller.ts';
import type { NewOverride, OnCallStore, OverrideRecord, ScheduleRecord, SwapRecord } from './store.ts';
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

const members: Record<string, TestMember> = {
  [A]: { role: 'owner', envScope: null },
  [B]: { role: 'admin', envScope: null },
  [C]: { role: 'admin', envScope: null },
};

/** The store of one test: the overrides already stored, the created_at the database gives the new row, what was written. */
interface Scene {
  stored: OverrideRecord[];
  insertedAt: number;
  swap: SwapRecord | null;
  readonly inserted: NewOverride[];
  readonly outbox: unknown[];
}

const scene: Scene = { stored: [], insertedAt: NOW, swap: null, inserted: [], outbox: [] };

const unused = (): never => {
  throw new FoundationError('oncall http test: not used by these routes');
};

const store: OnCallStore = {
  lockCompany: unused,
  countSchedules: unused,
  listSchedules: unused,
  findSchedule: (_t, sid) => Promise.resolve(sid === SCHEDULE ? rec : null),
  insertSchedule: unused,
  updateLayerMembers: unused,
  overridesIn: () => Promise.resolve([...scene.stored]),
  countOverridesEndingAfter: () => Promise.resolve(scene.stored.length),
  insertOverride: (_t, o) => {
    scene.inserted.push(o);
    return Promise.resolve({ ...o, createdAt: new Date(scene.insertedAt) });
  },
  membersAmong: (_t, ids) => Promise.resolve(new Set(ids.filter((u) => members[u] !== undefined))),
  unlimitedAdmins: unused,
  companyEnvIds: () => Promise.resolve([]),
  pendingSwaps: unused,
  countPendingSwaps: unused,
  insertSwap: unused,
  findSwap: (_t, sid) => Promise.resolve(sid === SWAP ? scene.swap : null),
  acceptSwap: (_t, sid, decidedAt) => Promise.resolve(sid === SWAP && scene.swap !== null ? { ...scene.swap, status: 'accepted', decidedAt } : null),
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

function override(userId: string, createdAt: number, n: number): OverrideRecord {
  return { id: id(n), scheduleId: SCHEDULE, kind: 'manual', userId, startsAt: new Date(MONDAY), endsAt: new Date(MONDAY + DAY), createdBy: A, swapId: null, createdAt: new Date(createdAt) };
}

const iso = (ms: number): string => new Date(ms).toISOString();

describe('on-call routes with an in-memory store', () => {
  let app: INestApplication;
  let base: string;
  const audits: unknown[] = [];

  beforeAll(async () => {
    @Module({ controllers: [SchedulesController, PoliciesController], providers: [{ provide: ONCALL_STORE, useValue: store }] })
    class TestOnCallModule {}
    ({ app, base } = await startApi(TestOnCallModule, 'oncall', fakeDatabase(members, audits), () => new Date(NOW)));
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    scene.stored = [];
    scene.insertedAt = NOW;
    scene.swap = null;
    scene.inserted.length = 0;
    scene.outbox.length = 0;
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
});
