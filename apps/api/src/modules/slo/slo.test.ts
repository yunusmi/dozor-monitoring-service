// SLO module: the budget math against core, the rules of an SLO, and the HTTP way through the foundation with an in-memory store.
import { Module, type INestApplication } from '@nestjs/common';
import { budgetMinutes, burnRate, errorBudgetFromCounts } from '@dozor/core/slo';
import { Slo, SloBudget, SloSeries } from '@dozor/contracts/slo';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/index.ts';
import { type BucketCounts, bucketEdges, budgetEdges, budgetWindows, type Counts, DAY_MS, downOf, HOUR_MS, MINUTE_MS, seriesGridMs, sloBudget, sloSeries, targetMilliOf } from './budget.ts';
import { SLO_STORE, SloController } from './module.ts';
import { envFilterFor, sloFields, targetText } from './rules.ts';
import type { BudgetWindows } from './budget.ts';
import { type CheckRef, fastBuckets, type SliQuery, type SloFields, type SloStore, type StoredSlo } from './store.ts';
import { type Answer, call, errorCode, fakeDatabase, ORG, startApi, type TestMember } from './test-support.ts';

const id = (n: number): string => `0190a5b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SVC_A = id(101);
const SVC_B = id(102);
const CHECK_A = id(201);
const CHECK_B = id(202);
const ENV_PROD = id(301);
const ENV_DEV = id(302);

describe('budget numbers are those of core/slo', () => {
  it('99.5% over 30 days: budget 216 min, used and left from the counts, burn rates of core', () => {
    const window: BucketCounts = { good: 99_800, total: 100_000, observedMin: 43_200 };
    const burn: [Counts, Counts] = [{ good: 90, total: 100 }, { good: 594, total: 600 }];
    const answer = sloBudget(99_500, 30, window, burn);
    // fully observed window: the observed-time budget equals the one of the counts
    const minutes = budgetMinutes(errorBudgetFromCounts({ targetMilli: 99_500, windowDays: 30, good: 99_800, total: 100_000 }));
    if (minutes.status !== 'ok') throw new Error('core said no data');
    const rate = (c: Counts): number => {
      const r = burnRate(99_500, c.total - c.good, c.total);
      return r.status === 'ok' ? r.rate : Number.NaN;
    };
    expect(answer).toEqual({
      target: 99.5,
      status: 'ok',
      budget_min: minutes.budgetMin,
      used_min: minutes.usedMin,
      left_pct: minutes.leftPct,
      observed_min: 43_200,
      burn_rate_1h: rate(burn[0]),
      burn_rate_6h: rate(burn[1]),
    });
    expect(answer.budget_min).toBe(216);
    expect(answer.burn_rate_1h).toBe(20);
    expect(answer.burn_rate_6h).toBeCloseTo(2, 12);
    expect(SloBudget.safeParse(answer).success).toBe(true);
  });

  it('no event in the window is status no_data with null numbers, never a full budget; an empty burn window has a null rate, not 0', () => {
    const none = sloBudget(99_900, 7, { good: 0, total: 0, observedMin: 0 }, [{ good: 0, total: 0 }, { good: 0, total: 0 }]);
    expect(none).toEqual({ target: 99.9, status: 'no_data', budget_min: 10.08, used_min: null, left_pct: null, observed_min: 0, burn_rate_1h: null, burn_rate_6h: null });
    expect(SloBudget.safeParse(none).success).toBe(true);
    const answer = sloBudget(99_900, 7, { good: 10, total: 10, observedMin: 10 }, [{ good: 0, total: 0 }, { good: 0, total: 0 }]);
    expect(answer).toMatchObject({ status: 'ok', left_pct: 100, used_min: 0, observed_min: 10, burn_rate_1h: null, burn_rate_6h: null });
    // a burn window of good events only is a rate of 0, which is not "no data"
    expect(sloBudget(99_900, 7, { good: 10, total: 10, observedMin: 10 }, [{ good: 5, total: 5 }, { good: 5, total: 5 }]).burn_rate_1h).toBe(0);
  });

  it('an exhausted budget leaves 0 and keeps the overspend in used_min', () => {
    const answer = sloBudget(99_000, 1, { good: 50, total: 100, observedMin: 100 }, [{ good: 0, total: 10 }, { good: 0, total: 10 }]);
    // 50% failed over 100 observed minutes: 50 min spent of a budget of 14.4
    expect(answer).toMatchObject({ left_pct: 0, budget_min: 14.4, used_min: 50, burn_rate_1h: 100 });
  });

  it('judged on observed time: observed 15 of 30 days at 1.04% failed, target 99%, is normal; events without observed time are no data', () => {
    const burn: [Counts, Counts] = [{ good: 0, total: 0 }, { good: 0, total: 0 }];
    const answer = sloBudget(99_000, 30, { good: 9_896, total: 10_000, observedMin: 15 * 1440 }, burn);
    expect(answer.budget_min).toBe(432);
    expect(answer.used_min).toBeCloseTo(0.0104 * 21_600, 9);
    expect(answer.left_pct).toBeCloseTo(((432 - 224.64) / 432) * 100, 9);
    expect(answer.left_pct).toBeGreaterThan(20);
    // the same events observed the whole window overspend the budget
    expect(sloBudget(99_000, 30, { good: 9_896, total: 10_000, observedMin: 30 * 1440 }, burn)).toMatchObject({ left_pct: 0 });
    // observed minutes beyond the window are clamped, not thrown
    expect(sloBudget(99_000, 1, { good: 0, total: 10, observedMin: 5_000 }, burn)).toMatchObject({ status: 'ok', used_min: 1440, left_pct: 0 });
    const orphan = sloBudget(99_000, 30, { good: 5, total: 10, observedMin: 0 }, burn);
    expect(orphan).toMatchObject({ status: 'no_data', used_min: null, left_pct: null });
    expect(SloBudget.safeParse(answer).success).toBe(true);
  });

  it('targets: 3 decimals, 100% and finer values refused like core', () => {
    expect(targetMilliOf(99.9)).toBe(99_900);
    expect(targetMilliOf(99.995)).toBe(99_995);
    expect(targetText(99.5)).toBe('99.500');
    expect(() => targetText(100)).toThrow(ApiError);
    expect(() => targetText(99.9999)).toThrow(/3 decimals/);
  });

  it('windows end at the last whole minute; whole hours from the start, the hour in progress apart', () => {
    const now = Date.UTC(2026, 11, 4, 12, 34, 56, 789);
    const w = budgetWindows(now, 30);
    expect(w.toMs).toBe(Date.UTC(2026, 11, 4, 12, 34));
    expect(w.hourlyToMs).toBe(Date.UTC(2026, 11, 4, 12));
    expect(w.fromMs).toBe(Date.UTC(2026, 10, 4, 13));
    expect(w.toMs - w.fromMs).toBeLessThanOrEqual(30 * DAY_MS);
    expect(30 * DAY_MS - (w.toMs - w.fromMs)).toBeLessThan(HOUR_MS);
  });

  it('buckets: whole hours for up to 7 days, UTC days for longer windows, then the hour in progress; the budget has two', () => {
    const now = Date.UTC(2026, 11, 4, 12, 34, 56);
    const week = budgetWindows(now, 7);
    const hours = bucketEdges(week, seriesGridMs(7));
    expect(hours[0]).toBe(week.fromMs);
    expect(hours.at(-1)).toBe(week.toMs);
    expect(hours).toHaveLength(7 * 24 + 1);
    const month = budgetWindows(now, 30);
    const days = bucketEdges(month, seriesGridMs(30));
    expect(days.slice(0, 3)).toEqual([month.fromMs, Date.UTC(2026, 10, 5), Date.UTC(2026, 10, 6)]);
    expect(days.slice(-3)).toEqual([Date.UTC(2026, 11, 4), month.hourlyToMs, month.toMs]);
    expect(days).toHaveLength(33);
    expect(budgetEdges(month)).toEqual([month.fromMs, month.hourlyToMs, month.toMs]);
    // at a whole hour there is no hour in progress
    const whole = budgetWindows(Date.UTC(2026, 11, 4, 12), 30);
    expect(budgetEdges(whole)).toEqual([whole.fromMs, whole.hourlyToMs]);
    expect(bucketEdges(whole, DAY_MS).at(-1)).toBe(whole.hourlyToMs);
    const year = bucketEdges(budgetWindows(now, 400), seriesGridMs(400));
    expect(year.length - 1).toBeLessThanOrEqual(402);
  });

  it('series: consecutive buckets from now - window, the part before the first whole hour unobserved, down time never above observed', () => {
    const now = Date.UTC(2026, 11, 4, 12, 34, 56);
    const w = budgetWindows(now, 30);
    const edges = bucketEdges(w, DAY_MS);
    const buckets: BucketCounts[] = edges.slice(1).map(() => ({ good: 0, total: 0, observedMin: 0 }));
    // the first daily bucket is partial (13:00 to midnight, 11 h): a count of more observed hours than it has is clamped to it
    buckets[0] = { good: 0, total: 0, observedMin: 24 * 60 };
    buckets[1] = { good: 990, total: 1000, observedMin: 1440 };
    buckets[2] = { good: 0, total: 5, observedMin: 5 };
    const answer = sloSeries(99_500, 30, w, edges, buckets, [HOUR_MS, 6 * HOUR_MS, 72 * HOUR_MS], [{ good: 9, total: 10 }, { good: 0, total: 0 }, { good: 100, total: 100 }]);
    expect(SloSeries.safeParse(answer).success).toBe(true);
    expect(answer.now).toBe(new Date(w.toMs).toISOString());
    const first = answer.buckets[0];
    expect(first).toEqual({ start: new Date(w.toMs - 30 * DAY_MS).toISOString(), end: new Date(w.fromMs).toISOString(), down_ms: 0, observed_ms: 0 });
    for (let i = 1; i < answer.buckets.length; i++) expect(answer.buckets[i]?.start).toBe(answer.buckets[i - 1]?.end);
    expect(answer.buckets.at(-1)?.end).toBe(answer.now);
    expect(answer.buckets[1]).toMatchObject({ start: new Date(w.fromMs).toISOString(), end: '2026-11-05T00:00:00.000Z', observed_ms: 11 * HOUR_MS, down_ms: 0 });
    expect(answer.buckets[2]).toMatchObject({ observed_ms: DAY_MS, down_ms: DAY_MS / 100 });
    expect(answer.buckets[3]).toMatchObject({ observed_ms: 5 * MINUTE_MS, down_ms: 5 * MINUTE_MS });
    expect(answer.windows).toEqual([
      { window_ms: HOUR_MS, bad: 1, total: 10, burn_rate: 20 },
      { window_ms: 6 * HOUR_MS, bad: 0, total: 0, burn_rate: null },
      { window_ms: 72 * HOUR_MS, bad: 0, total: 100, burn_rate: 0 },
    ]);
    expect(downOf(0, { good: 0, total: 3 })).toBe(0);
    expect(downOf(60_000, { good: 0, total: 0 })).toBe(0);
    expect(() => sloSeries(99_500, 30, w, edges, buckets.slice(1), [], [])).toThrow(RangeError);
  });

  it('latency: the histogram buckets wholly below the threshold', () => {
    expect(fastBuckets(100)).toBe(2);
    expect(fastBuckets(250)).toBe(3);
    expect(fastBuckets(10_000)).toBe(101);
    expect(fastBuckets(600_000)).toBe(101);
  });
});

describe('rules of an SLO', () => {
  const checks: CheckRef[] = [
    { id: CHECK_A, serviceId: SVC_A, envIds: null },
    { id: CHECK_B, serviceId: SVC_B, envIds: [ENV_DEV] },
  ];
  const input = { name: 'API', service_ids: [SVC_A], sli: { kind: 'availability' as const, check_ids: [CHECK_A] }, target: 99.9, window_days: 30 };

  it('stores the SLI of the contract and the target as numeric text', () => {
    expect(sloFields(input, null, [SVC_A], checks)).toEqual({
      name: 'API',
      serviceIds: [SVC_A],
      sli: { kind: 'availability', check_ids: [CHECK_A] },
      target: '99.900',
      windowDays: 30,
    });
  });

  it('refuses unknown services, unknown checks, checks of other services and repeated ids', () => {
    const field = (fn: () => unknown): string | undefined => {
      try {
        fn();
      } catch (error) {
        return error instanceof ApiError ? error.field : 'other';
      }
      return undefined;
    };
    expect(field(() => sloFields(input, null, [], checks))).toBe('body.service_ids');
    expect(field(() => sloFields({ ...input, sli: { kind: 'availability', check_ids: [id(999)] } }, null, [SVC_A], checks))).toBe('body.sli.check_ids');
    expect(field(() => sloFields({ ...input, sli: { kind: 'availability', check_ids: [CHECK_B] } }, null, [SVC_A], checks))).toBe('body.sli.check_ids');
    expect(field(() => sloFields({ ...input, service_ids: [SVC_A, SVC_A] }, null, [SVC_A], checks))).toBe('body.service_ids');
  });

  it('a check or service deleted since may stay in a change, never be added', () => {
    const before: StoredSlo = {
      id: id(1),
      name: 'API',
      serviceIds: [SVC_A, id(103)],
      sli: { kind: 'availability', check_ids: [CHECK_A, id(203)] },
      target: '99.900',
      windowDays: 30,
      createdAt: new Date(0),
    };
    const merged = { ...input, service_ids: [SVC_A, id(103)], sli: { kind: 'availability' as const, check_ids: [CHECK_A, id(203)] } };
    expect(sloFields(merged, before, [SVC_A], checks).sli).toEqual({ kind: 'availability', check_ids: [CHECK_A, id(203)] });
    expect(() => sloFields(merged, null, [SVC_A], checks)).toThrow(ApiError);
  });

  it('a limited member counts only results of the environments core shows them', () => {
    const serviceEnvs = new Map([
      [SVC_A, [ENV_PROD, ENV_DEV]],
      [SVC_B, [ENV_DEV]],
    ]);
    const company = [ENV_PROD, ENV_DEV];
    expect(envFilterFor({ role: 'viewer', envScope: null }, checks, serviceEnvs, company)).toBeNull();
    const dev = envFilterFor({ role: 'engineer', envScope: [ENV_DEV] }, checks, serviceEnvs, company);
    expect(dev).toEqual(new Map([
      [CHECK_A, [ENV_DEV]],
      [CHECK_B, [ENV_DEV]],
    ]));
    const prod = envFilterFor({ role: 'engineer', envScope: [ENV_PROD] }, checks, serviceEnvs, company);
    expect(prod).toEqual(new Map([[CHECK_A, [ENV_PROD]]]));
  });
});

/** An in-memory SloStore: SLOs in an array, fixed counts, the last SLI query kept. */
class MemoryStore implements SloStore {
  slos: StoredSlo[] = [];
  window: BucketCounts = { good: 0, total: 0, observedMin: 0 };
  burn: Counts[] = [{ good: 0, total: 0 }, { good: 0, total: 0 }, { good: 0, total: 0 }];
  lastQuery: SliQuery | null = null;
  lastEdges: readonly number[] = [];
  lastWindows: readonly number[] = [];
  readonly services = [SVC_A, SVC_B];
  readonly checkRows: CheckRef[] = [
    { id: CHECK_A, serviceId: SVC_A, envIds: null },
    { id: CHECK_B, serviceId: SVC_B, envIds: [ENV_DEV] },
  ];
  private clock = 0;

  page(_t: unknown, after: { at: Date; id: string } | undefined, limit: number): Promise<StoredSlo[]> {
    const sorted = [...this.slos].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
    const rest = after === undefined ? sorted : sorted.filter((s) => s.createdAt < after.at || (s.createdAt.getTime() === after.at.getTime() && s.id < after.id));
    return Promise.resolve(rest.slice(0, limit));
  }
  find(_t: unknown, slo: string): Promise<StoredSlo | null> {
    return Promise.resolve(this.slos.find((s) => s.id === slo) ?? null);
  }
  insert(_t: unknown, slo: string, fields: SloFields): Promise<StoredSlo> {
    this.clock += 1000;
    const row = { ...fields, id: slo, createdAt: new Date(Date.UTC(2026, 0, 1) + this.clock) };
    this.slos.push(row);
    return Promise.resolve(row);
  }
  update(_t: unknown, slo: string, fields: SloFields): Promise<StoredSlo> {
    const index = this.slos.findIndex((s) => s.id === slo);
    const row = { ...(this.slos[index] as StoredSlo), ...fields };
    this.slos[index] = row;
    return Promise.resolve(row);
  }
  existingServices(_t: unknown, ids: readonly string[]): Promise<string[]> {
    return Promise.resolve(ids.filter((s) => this.services.includes(s)));
  }
  checks(_t: unknown, ids: readonly string[]): Promise<CheckRef[]> {
    return Promise.resolve(this.checkRows.filter((c) => ids.includes(c.id)));
  }
  /** Archived environments of the company: not in companyEnvIds, answered by archivedEnvIds. */
  archived: string[] = [];
  companyEnvIds(): Promise<string[]> {
    return Promise.resolve([ENV_PROD, ENV_DEV].filter((env) => !this.archived.includes(env)));
  }
  archivedEnvIds(): Promise<string[]> {
    return Promise.resolve([...this.archived]);
  }
  serviceEnvIds(): Promise<Map<string, string[]>> {
    return Promise.resolve(new Map([
      [SVC_A, [ENV_PROD, ENV_DEV]],
      [SVC_B, [ENV_DEV]],
    ]));
  }
  /** The whole window in the first bucket, nothing in the others. */
  windowCounts(_t: unknown, q: SliQuery, _w: BudgetWindows, edges: readonly number[]): Promise<BucketCounts[]> {
    this.lastQuery = q;
    this.lastEdges = edges;
    return Promise.resolve(edges.slice(1).map((_, i) => (i === 0 ? this.window : { good: 0, total: 0, observedMin: 0 })));
  }
  burnCounts(_t: unknown, _q: SliQuery, _toMs: number, windowsMs: readonly number[]): Promise<Counts[]> {
    this.lastWindows = windowsMs;
    return Promise.resolve(this.burn.slice(0, windowsMs.length));
  }
}

describe('HTTP: /api/v1/slos', () => {
  const OWNER = id(11);
  const ENGINEER = id(12);
  const VIEWER = id(13);
  const LIMITED = id(14);
  /** Limited to an environment that no longer exists. */
  const GONE = id(15);
  const members: Record<string, TestMember> = {
    [OWNER]: { role: 'owner', envScope: null },
    [ENGINEER]: { role: 'engineer', envScope: null },
    [VIEWER]: { role: 'viewer', envScope: null },
    [LIMITED]: { role: 'engineer', envScope: [ENV_DEV] },
    [GONE]: { role: 'viewer', envScope: [id(399)] },
  };
  const audits: Record<string, unknown>[] = [];
  const store = new MemoryStore();
  const now = new Date(Date.UTC(2026, 11, 4, 12, 0, 30));
  let app: INestApplication;
  let base = '';

  beforeAll(async () => {
    @Module({ controllers: [SloController], providers: [{ provide: SLO_STORE, useValue: store }] })
    class TestSloModule {}
    ({ app, base } = await startApi(TestSloModule, 'slo', fakeDatabase(members, audits, [ENV_PROD, ENV_DEV]), () => now));
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    store.window = { good: 0, total: 0, observedMin: 0 };
  });

  const create = (user: string, body: unknown): Promise<Answer> => call(base, '/api/v1/slos', { method: 'POST', user, body });
  const body = { name: 'API availability', service_ids: [SVC_A], sli: { kind: 'availability', check_ids: [CHECK_A] }, target: 99.5 };

  it('an engineer creates an SLO: 201 by the contract, window 30 days by default, audited', async () => {
    const before = audits.length;
    const answer = await create(ENGINEER, body);
    expect(answer.status).toBe(201);
    expect(Slo.parse(answer.body)).toMatchObject({ name: 'API availability', target: 99.5, window_days: 30, service_ids: [SVC_A] });
    expect(audits.length).toBe(before + 1);
    expect(audits.at(-1)).toMatchObject({ action: 'slos.create', objectType: 'slo', objectId: answer.body['id'] });
  });

  it('deny by default: a viewer and a limited engineer may not create; nobody without a session', async () => {
    expect(errorCode(await create(VIEWER, body))).toBe('forbidden');
    expect(errorCode(await create(LIMITED, body))).toBe('env_scope_denied');
    expect((await call(base, '/api/v1/slos', { method: 'POST', body })).status).toBe(401);
    expect(errorCode(await create(id(99), body))).toBe('not_found');
  });

  it('validation: 100%, unknown service, a check of another service', async () => {
    expect(await create(ENGINEER, { ...body, target: 100 })).toMatchObject({ status: 400, body: { error: { code: 'validation_failed', field: 'body.target' } } });
    expect((await create(ENGINEER, { ...body, service_ids: [id(999)] })).body).toMatchObject({ error: { field: 'body.service_ids' } });
    expect((await create(ENGINEER, { ...body, sli: { kind: 'availability', check_ids: [CHECK_B] } })).body).toMatchObject({ error: { field: 'body.sli.check_ids' } });
    expect((await create(ENGINEER, { ...body, sli: { kind: 'latency', check_ids: [CHECK_A] } })).status).toBe(400);
  });

  it('lists newest first with a cursor; a limited member sees SLOs too (Q-51)', async () => {
    await create(OWNER, { ...body, name: 'second' });
    const first = await call(base, '/api/v1/slos?limit=1', { user: LIMITED });
    expect(first.status).toBe(200);
    expect((first.body['items'] as { name: string }[]).map((s) => s.name)).toEqual(['second']);
    const cursor = first.body['next_cursor'] as string;
    const second = await call(base, `/api/v1/slos?limit=1&cursor=${cursor}`, { user: VIEWER });
    expect(errorCode(await call(base, '/api/v1/slos', { user: GONE }))).toBe('env_scope_denied');
    expect((second.body['items'] as { name: string }[]).map((s) => s.name)).toEqual(['API availability']);
  });

  it('PATCH changes only the given fields, audits before and after, 404 for an unknown id', async () => {
    const created = await create(ENGINEER, { ...body, name: 'to change' });
    const sloId = created.body['id'] as string;
    const changed = await call(base, `/api/v1/slos/${sloId}`, { method: 'PATCH', user: ENGINEER, body: { target: 99.95, window_days: 7 } });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({ name: 'to change', target: 99.95, window_days: 7, sli: { kind: 'availability', check_ids: [CHECK_A] } });
    // only what changed, before and after
    expect(audits.at(-1)).toMatchObject({
      action: 'slos.update',
      objectType: 'slo',
      objectId: sloId,
      diff: { before: { target: 99.5, window_days: 30 }, after: { target: 99.95, window_days: 7 } },
    });
    const diff = (audits.at(-1) as { diff: { before: Record<string, unknown> } }).diff;
    expect(Object.keys(diff.before).sort()).toEqual(['target', 'window_days']);
    expect(errorCode(await call(base, `/api/v1/slos/${id(998)}`, { method: 'PATCH', user: ENGINEER, body: { name: 'x' } }))).toBe('not_found');
    expect(errorCode(await call(base, `/api/v1/slos/${sloId}`, { method: 'PATCH', user: LIMITED, body: { name: 'x' } }))).toBe('env_scope_denied');
  });

  it('budget: the numbers of core; no data is status no_data with null numbers, not a full budget and not an error', async () => {
    const created = await create(ENGINEER, body);
    const path = `/api/v1/slos/${String(created.body['id'])}/budget`;
    store.burn = [{ good: 0, total: 0 }, { good: 0, total: 0 }];
    const empty = await call(base, path, { user: VIEWER });
    expect(empty).toMatchObject({ status: 200, body: { status: 'no_data', used_min: null, left_pct: null, observed_min: 0, burn_rate_1h: null } });
    store.window = { good: 99_800, total: 100_000, observedMin: 40_000 };
    store.burn = [{ good: 90, total: 100 }, { good: 600, total: 600 }];
    const answer = await call(base, path, { user: VIEWER });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual(sloBudget(99_500, 30, store.window, [{ good: 90, total: 100 }, { good: 600, total: 600 }]));
    expect(answer.body['observed_min']).toBe(40_000);
    expect(store.lastWindows).toEqual([HOUR_MS, 6 * HOUR_MS]);
    expect(store.lastEdges).toEqual(budgetEdges(budgetWindows(now.getTime(), 30)));
    expect(store.lastQuery).toEqual({ kind: 'availability', checkIds: [CHECK_A], envs: null, skipEnvIds: [], thresholdMs: null });
    expect(errorCode(await call(base, `/api/v1/slos/${id(997)}/budget`, { user: VIEWER }))).toBe('not_found');
  });

  it('budget of a limited member counts only their environments', async () => {
    const created = await create(ENGINEER, { ...body, service_ids: [SVC_A, SVC_B], sli: { kind: 'latency', check_ids: [CHECK_A, CHECK_B], threshold_ms: 300 } });
    store.window = { good: 9, total: 10, observedMin: 10 };
    const answer = await call(base, `/api/v1/slos/${String(created.body['id'])}/budget`, { user: LIMITED });
    expect(answer.status).toBe(200);
    expect(store.lastQuery).toEqual({
      kind: 'latency',
      checkIds: [CHECK_A, CHECK_B],
      thresholdMs: 300,
      envs: new Map([
        [CHECK_A, [ENV_DEV]],
        [CHECK_B, [ENV_DEV]],
      ]),
      skipEnvIds: [],
    });
  });

  it('archived environments count for nobody (T-177): skipped for an unlimited member, gone from the scope of a limited one', async () => {
    const created = await create(ENGINEER, { ...body, service_ids: [SVC_A, SVC_B], sli: { kind: 'availability', check_ids: [CHECK_A, CHECK_B] } });
    const path = `/api/v1/slos/${String(created.body['id'])}/budget`;
    store.archived = [ENV_PROD];
    try {
      expect((await call(base, path, { user: VIEWER })).status).toBe(200);
      expect(store.lastQuery).toMatchObject({ envs: null, skipEnvIds: [ENV_PROD] });
      expect((await call(base, path, { user: LIMITED })).status).toBe(200);
      expect(store.lastQuery).toMatchObject({ envs: new Map([[CHECK_A, [ENV_DEV]], [CHECK_B, [ENV_DEV]]]), skipEnvIds: [ENV_PROD] });
      // The only environment of the limited member archived: it grants nothing, also on the list and the series.
      store.archived = [ENV_DEV];
      expect(errorCode(await call(base, path, { user: LIMITED }))).toBe('env_scope_denied');
      expect(errorCode(await call(base, `/api/v1/slos/${String(created.body['id'])}/series`, { user: LIMITED }))).toBe('env_scope_denied');
      expect(errorCode(await call(base, '/api/v1/slos', { user: LIMITED }))).toBe('env_scope_denied');
      expect((await call(base, path, { user: VIEWER })).status).toBe(200);
      expect(store.lastQuery).toMatchObject({ envs: null, skipEnvIds: [ENV_DEV] });
    } finally {
      store.archived = [];
    }
  });

  it('series: buckets and the 1 h / 6 h / 3 d windows of the contract, for a limited member from their environments only', async () => {
    const created = await create(ENGINEER, { ...body, window_days: 7 });
    const path = `/api/v1/slos/${String(created.body['id'])}/series`;
    store.window = { good: 990, total: 1000, observedMin: 50 };
    store.burn = [{ good: 9, total: 10 }, { good: 0, total: 0 }, { good: 50, total: 50 }];
    const answer = await call(base, path, { user: LIMITED });
    expect(answer.status).toBe(200);
    const series = SloSeries.parse(answer.body);
    expect(series.now).toBe('2026-12-04T12:00:00.000Z');
    expect(series.buckets).toHaveLength(7 * 24);
    expect(series.buckets[0]).toMatchObject({ start: '2026-11-27T12:00:00.000Z', observed_ms: 50 * MINUTE_MS, down_ms: 50 * MINUTE_MS * 0.01 });
    expect(series.windows.map((w) => [w.window_ms, w.burn_rate])).toEqual([[HOUR_MS, 20], [6 * HOUR_MS, null], [72 * HOUR_MS, 0]]);
    expect(store.lastQuery?.envs).toEqual(new Map([[CHECK_A, [ENV_DEV]]]));
    expect(errorCode(await call(base, `/api/v1/slos/${id(996)}/series`, { user: VIEWER }))).toBe('not_found');
    expect(errorCode(await call(base, path, { user: GONE }))).toBe('env_scope_denied');
  });

  it('a latency threshold above 10 000 ms is refused by the contract; a stored one gives no number (409), never a wrong one', async () => {
    const latency = (threshold: number) => ({ ...body, sli: { kind: 'latency', check_ids: [CHECK_A], threshold_ms: threshold } });
    const made = await create(ENGINEER, latency(10_000));
    expect(made.status).toBe(201);
    expect(await create(ENGINEER, latency(10_001))).toMatchObject({ status: 400, body: { error: { field: 'body.sli.threshold_ms' } } });
    const patch = (sli: unknown) => call(base, `/api/v1/slos/${String(made.body['id'])}`, { method: 'PATCH', user: ENGINEER, body: { sli } });
    expect(await patch(latency(10_001).sli)).toMatchObject({ status: 400, body: { error: { field: 'body.sli.threshold_ms' } } });
    expect((await patch(latency(9_000).sli)).status).toBe(200);
    const legacy: StoredSlo = { id: id(5), name: 'legacy', serviceIds: [SVC_A], sli: { kind: 'latency', check_ids: [CHECK_A], threshold_ms: 20_000 }, target: '99.000', windowDays: 30, createdAt: new Date(0) };
    store.slos.push(legacy);
    expect(errorCode(await call(base, `/api/v1/slos/${legacy.id}/budget`, { user: VIEWER }))).toBe('invalid_state');
    expect(errorCode(await call(base, `/api/v1/slos/${legacy.id}/series`, { user: VIEWER }))).toBe('invalid_state');
    // it still reads in the list, so it can be changed
    const listed = await call(base, '/api/v1/slos?limit=100', { user: VIEWER });
    expect((listed.body['items'] as { id: string }[]).some((s) => s.id === legacy.id)).toBe(true);
  });

  it('an API token is not let in (the contract allows sessions only)', async () => {
    const token = { kind: 'token', tokenId: id(50), orgId: ORG, scopes: ['metrics:read'], envScope: null };
    expect((await call(base, '/api/v1/slos', { token: token as never })).status).toBe(401);
    expect((await call(base, `/api/v1/slos/${id(5)}/series`, { token: token as never })).status).toBe(401);
  });
});
