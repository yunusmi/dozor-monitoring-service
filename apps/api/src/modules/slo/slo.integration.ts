// The SLO and analytics modules against the real database of a slot (tables of T-023): SQL of the stores, RLS between companies,
// audit rows, and budget numbers equal to those core computes from the same counts.
import 'reflect-metadata';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as analyticsModule } from '../analytics/module.ts';
import { analyticsOf } from '../analytics/compute.ts';
import { AnalyticsRecords } from '@dozor/contracts/analytics';
import { SloSeries } from '@dozor/contracts/slo';
import { errorBudget } from '@dozor/core/slo';
import { budgetWindows, sloBudget } from './budget.ts';
import { apiModule as sloModule } from './module.ts';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    return Promise.resolve(typeof user === 'string' ? { kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' } : null);
  }
}
@Module({ providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class AuthModule {}

const MIN = 60_000;
let db: ApiDatabase;
let app: INestApplication;
let base = '';
let owner: Person;
let devOnly: Person;
let a: Company;
let b: Company;
/** The owner of company B (T-380: their pages are never part of the answers of A). */
let bOwner: Person;
let devEnv = '';
let serviceId = '';
let checkId = '';
let otherCheck = '';
/** A check of every 5 minutes (T-153 review: its observed time must not be a fifth of the hours it ran in). */
let slowCheck = '';
/** The time of every request: real time, so that the real-time aggregates see the rows written for it. */
let now = new Date();

async function call(path: string, user: Person, init: { method?: string; body?: unknown; org?: string } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'x-test-user': user.userId, 'x-dozor-org': init.org ?? a.orgId };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method: init.method ?? 'GET', headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

type Outcome = 'ok' | 'fail' | 'no_data';
/** Every result written, to count the minutes with an event the way the store must. */
const written: { check: string; env: string; ms: number; outcome: Outcome; latencyMs: number | null }[] = [];
const HOUR = 60 * MIN;
/**
 * Observed minutes at hour precision, as the store must count them: 60 per whole hour of the window with an event of the SLI, the
 * elapsed minutes of the hour in progress when it has one.
 */
function observedMinutes(checks: readonly string[], envs: readonly string[], kind: 'availability' | 'latency', windowDays = 30): number {
  const w = budgetWindows(now.getTime(), windowDays);
  const hours = new Set<number>();
  let live = false;
  for (const r of written) {
    const event = kind === 'availability' ? r.outcome !== 'no_data' : r.latencyMs !== null;
    if (!event || !checks.includes(r.check) || !envs.includes(r.env) || r.ms < w.fromMs || r.ms >= w.toMs) continue;
    if (r.ms >= w.hourlyToMs) live = true;
    else hours.add(Math.floor(r.ms / HOUR));
  }
  return hours.size * 60 + (live ? (w.toMs - w.hourlyToMs) / MIN : 0);
}

/** `n` results of a check, `agoMin` minutes before `now`, one per second. */
async function results(check: string, env: string, agoMin: number, n: number, outcome: Outcome, latencyMs: number | null = 100, everyMs = 1000): Promise<void> {
  await db.tenant(a.orgId, async (scope) => {
    const start = now.getTime() - agoMin * MIN;
    const times = Array.from({ length: n }, (_, i) => new Date(start + i * everyMs));
    for (const time of times) written.push({ check, env, ms: time.getTime(), outcome, latencyMs });
    await scope.query(
      `INSERT INTO check_results_of_org (time, org_id, check_id, env_id, location, outcome, latency_ms)
       SELECT t, $1, $2, $3, 'fra', $4, $5 FROM unnest($6::timestamptz[]) AS t`,
      [a.orgId, check, env, outcome, latencyMs, times],
    );
  });
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  devOnly = await createPerson(db);
  a = await createCompany(db, owner);
  bOwner = await createPerson(db);
  b = await createCompany(db, bOwner);
  devEnv = uuidv7();
  serviceId = uuidv7();
  checkId = uuidv7();
  otherCheck = uuidv7();
  slowCheck = uuidv7();
  await db.tenant(a.orgId, async ({ models, transaction }) => {
    await models.Environment.create({ orgId: a.orgId, id: devEnv, name: 'Development', key: 'development', oncallEnabled: false }, { transaction });
    await models.Service.create({ orgId: a.orgId, id: serviceId, name: 'api', type: 'server' }, { transaction });
    for (const env of [a.envId, devEnv]) await models.ServiceEnv.create({ orgId: a.orgId, serviceId, envId: env }, { transaction });
    for (const id of [checkId, otherCheck, slowCheck]) {
      await models.Check.create({ orgId: a.orgId, id, serviceId, kind: 'tcp', config: { host: 'db.internal', port: 5432 }, runFrom: ['fra'] }, { transaction });
    }
  });
  await addMember(db, a, devOnly, 'engineer', [devEnv]);
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => now,
    modules: [{ name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }, sloModule, analyticsModule],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  now = new Date();
  // Availability: 95 ok and 5 failed in production, 10 failed in development in the last hour; 100 ok three days ago; no_data is no event.
  await results(checkId, a.envId, 30, 95, 'ok');
  await results(checkId, a.envId, 20, 5, 'fail');
  await results(checkId, devEnv, 10, 10, 'fail');
  await results(checkId, a.envId, 3 * 24 * 60, 100, 'ok');
  await results(checkId, a.envId, 5, 7, 'no_data', null);
  // Latency of the other check: 50 at 100 ms (two days ago) and 10 at 500 ms (in the last hour).
  await results(otherCheck, a.envId, 2 * 24 * 60, 50, 'ok', 100);
  await results(otherCheck, a.envId, 15, 10, 'ok', 500);
  // The slow check: every 5 minutes for 3 hours (1 failed), and for 1 hour 29.5 days ago (whole hours only from the hourly aggregate).
  await results(slowCheck, a.envId, 180, 35, 'ok', 100, 5 * MIN);
  await results(slowCheck, a.envId, 7, 1, 'fail', 100);
  await results(slowCheck, a.envId, Math.round(29.5 * 24 * 60), 12, 'ok', 100, 5 * MIN);
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('SLOs in the database', () => {
  let sloId = '';

  it('create writes the row and its audit entry; another company sees nothing of it', async () => {
    const created = await call('/api/v1/slos', owner, {
      method: 'POST',
      body: { name: 'API availability', service_ids: [serviceId], sli: { kind: 'availability', check_ids: [checkId] }, target: 99.5 },
    });
    expect(created.status).toBe(201);
    sloId = created.body['id'] as string;
    expect(created.body).toMatchObject({ target: 99.5, window_days: 30, service_ids: [serviceId] });
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectId: sloId }, transaction }));
    expect(audit).toBe(1);
    const listed = await call('/api/v1/slos', owner);
    expect((listed.body['items'] as { id: string }[]).map((s) => s.id)).toContain(sloId);
    const inB = await db.tenant(b.orgId, (scope) => scope.query('SELECT id FROM slos'));
    expect(inB).toEqual([]);
  });

  it('a service of another company is refused', async () => {
    const other = uuidv7();
    await db.tenant(b.orgId, ({ models, transaction }) => models.Service.create({ orgId: b.orgId, id: other, name: 'b-api', type: 'server' }, { transaction }));
    const refused = await call('/api/v1/slos', owner, {
      method: 'POST',
      body: { name: 'x', service_ids: [other], sli: { kind: 'availability', check_ids: [checkId] }, target: 99 },
    });
    expect(refused).toMatchObject({ status: 400, body: { error: { field: 'body.service_ids' } } });
  });

  it('PATCH changes the row and audits before and after', async () => {
    const changed = await call(`/api/v1/slos/${sloId}`, owner, { method: 'PATCH', body: { target: 99.9 } });
    expect(changed).toMatchObject({ status: 200, body: { target: 99.9 } });
    const [row] = await db.tenant(a.orgId, (scope) => scope.query('SELECT target::text AS target FROM slos WHERE id = $1', [sloId]));
    expect(row).toEqual({ target: '99.900' });
    await call(`/api/v1/slos/${sloId}`, owner, { method: 'PATCH', body: { target: 99.5 } });
  });

  it('budget: counts from the aggregates, numbers of core', async () => {
    const answer = await call(`/api/v1/slos/${sloId}/budget`, owner);
    expect(answer.status).toBe(200);
    expect(budgetWindows(now.getTime(), 30).fromMs).toBeLessThan(now.getTime() - 3 * 24 * 60 * MIN);
    // the window: 195 good of 210 (no_data is no event); 1 h and 6 h: 95 of 110; minutes with an ok or a failed result
    const observedMin = observedMinutes([checkId], [a.envId, devEnv], 'availability');
    expect(observedMin).toBeGreaterThanOrEqual(5);
    expect(answer.body).toEqual(sloBudget(99_500, 30, { good: 195, total: 210, observedMin }, [{ good: 95, total: 110 }, { good: 95, total: 110 }]));
  });

  it('series: daily buckets of the window and the 1 h / 6 h / 3 d windows, the same counts as the budget', async () => {
    const answer = await call(`/api/v1/slos/${sloId}/series`, owner);
    expect(answer.status).toBe(200);
    const series = SloSeries.parse(answer.body);
    const w = budgetWindows(now.getTime(), 30);
    expect(series.now).toBe(new Date(w.toMs).toISOString());
    expect(Date.parse(series.buckets[0]?.start ?? '')).toBe(w.toMs - 30 * 24 * 60 * MIN);
    expect(series.buckets.at(-1)?.end).toBe(series.now);
    for (let i = 1; i < series.buckets.length; i++) expect(series.buckets[i]?.start).toBe(series.buckets[i - 1]?.end);
    const observed = series.buckets.reduce((sum, b) => sum + b.observed_ms, 0);
    expect(observed).toBe(observedMinutes([checkId], [a.envId, devEnv], 'availability') * MIN);
    for (const b of series.buckets) expect(b.down_ms).toBeLessThanOrEqual(b.observed_ms);
    // 1 h and 6 h: 15 bad of 110; 3 d (72 h) also takes the 100 ok of three days ago only when they are inside it
    expect(series.windows.slice(0, 2).map((x) => [x.bad, x.total])).toEqual([[15, 110], [15, 110]]);
    expect(series.windows[2]?.window_ms).toBe(72 * 60 * MIN);
    expect(series.windows[2]?.bad).toBe(15);
  });

  it('a member limited to development counts development only', async () => {
    const answer = await call(`/api/v1/slos/${sloId}/budget`, devOnly);
    expect(answer.status).toBe(200);
    const observedMin = observedMinutes([checkId], [devEnv], 'availability');
    expect(answer.body).toEqual(sloBudget(99_500, 30, { good: 0, total: 10, observedMin }, [{ good: 0, total: 10 }, { good: 0, total: 10 }]));
    const series = SloSeries.parse((await call(`/api/v1/slos/${sloId}/series`, devOnly)).body);
    expect(series.buckets.reduce((sum, b) => sum + b.observed_ms, 0)).toBe(observedMin * MIN);
  });

  it('latency: the hourly histogram for whole hours, raw results for the hour in progress', async () => {
    const created = await call('/api/v1/slos', owner, {
      method: 'POST',
      body: { name: 'API latency', service_ids: [serviceId], sli: { kind: 'latency', check_ids: [otherCheck], threshold_ms: 300 }, target: 90, window_days: 7 },
    });
    expect(created.status).toBe(201);
    const answer = await call(`/api/v1/slos/${String(created.body['id'])}/budget`, owner);
    const observedMin = observedMinutes([otherCheck], [a.envId, devEnv], 'latency');
    expect(answer.body).toEqual(sloBudget(90_000, 7, { good: 50, total: 60, observedMin }, [{ good: 0, total: 10 }, { good: 0, total: 10 }]));
    // a window of 7 days is drawn by hours
    const series = SloSeries.parse((await call(`/api/v1/slos/${String(created.body['id'])}/series`, owner)).body);
    expect(series.buckets.length).toBeGreaterThanOrEqual(7 * 24);
    expect(series.buckets.reduce((sum, b) => sum + b.observed_ms, 0)).toBe(observedMin * MIN);
    expect(series.windows[0]).toMatchObject({ bad: 10, total: 10 });
  });

  it('a check of every 5 minutes is observed by whole hours, also 29.5 days back (no seam), and list and detail give one verdict', async () => {
    const created = await call('/api/v1/slos', owner, {
      method: 'POST',
      body: { name: 'slow', service_ids: [serviceId], sli: { kind: 'availability', check_ids: [slowCheck] }, target: 99, window_days: 30 },
    });
    const id = String(created.body['id']);
    const budget = (await call(`/api/v1/slos/${id}/budget`, owner)).body;
    const observedMin = observedMinutes([slowCheck], [a.envId, devEnv], 'availability');
    // 3 h + the live part (or 4 whole hours) + 1 h of a month ago: never the ~1/5 that counting minutes would give
    expect(observedMin).toBeGreaterThanOrEqual(4 * 60);
    expect(budget['observed_min']).toBe(observedMin);
    const series = SloSeries.parse((await call(`/api/v1/slos/${id}/series`, owner)).body);
    expect(series.buckets.reduce((sum, b) => sum + b.observed_ms, 0)).toBe(observedMin * MIN);
    const oldBucket = series.buckets.find((b) => Date.parse(b.start) <= now.getTime() - 29.4 * 24 * HOUR && Date.parse(b.end) > now.getTime() - 29.5 * 24 * HOUR);
    expect(oldBucket?.observed_ms).toBeGreaterThanOrEqual(HOUR);
    // the verdict of the list (used_min of /budget is already on the observed time, T-185) and of the detail (sum of the buckets) through core:
    // one verdict; the spent time agrees approximately (equal when events are even), here within 5 minutes
    const used = Number(budget['used_min']);
    const list = errorBudget({ targetMilli: 99_000, windowDays: 30, usedMs: used * MIN, observedMs: observedMin * MIN });
    const detail = errorBudget({ targetMilli: 99_000, windowDays: 30, usedMs: series.buckets.reduce((sum, b) => sum + b.down_ms, 0), observedMs: observedMin * MIN });
    expect(list.status === 'ok' && detail.status === 'ok' ? [list.verdict, Math.abs(list.usedMs - detail.usedMs) < 5 * MIN] : null).toEqual([detail.status === 'ok' ? detail.verdict : null, true]);
  });

  it('an SLO without data in its window is status no_data with null numbers, never a full budget', async () => {
    const created = await call('/api/v1/slos', owner, {
      method: 'POST',
      body: { name: 'quiet', service_ids: [serviceId], sli: { kind: 'latency', check_ids: [checkId], threshold_ms: 300 }, target: 99, window_days: 1 },
    });
    await db.tenant(a.orgId, (scope) => scope.query('UPDATE slos SET sli = $2::jsonb WHERE id = $1', [created.body['id'], JSON.stringify({ kind: 'availability', check_ids: [uuidv7()] })]));
    const answer = await call(`/api/v1/slos/${String(created.body['id'])}/budget`, owner);
    expect(answer).toMatchObject({ status: 200, body: { status: 'no_data', used_min: null, left_pct: null, observed_min: 0, burn_rate_1h: null, burn_rate_6h: null } });
    const series = SloSeries.parse((await call(`/api/v1/slos/${String(created.body['id'])}/series`, owner)).body);
    expect(series.buckets.every((b) => b.observed_ms === 0 && b.down_ms === 0)).toBe(true);
    expect(series.windows.every((x) => x.total === 0 && x.burn_rate === null)).toBe(true);
  });
});

describe('analytics in the database', () => {
  it('incidents and grouped alerts of the period, through core', async () => {
    const at = (agoMin: number): Date => new Date(now.getTime() - agoMin * MIN);
    const ids: [string, string, string] = [uuidv7(), uuidv7(), uuidv7()];
    const devIncident = uuidv7();
    await db.tenant(a.orgId, async (scope) => {
      const insert = (id: string, number: number, started: Date, extra: { acked?: Date; resolved?: Date; grouped?: string; root?: string }) =>
        scope.query(
          `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, severity, status, title, started_at, acked_at, acked_by,
             resolved_at, grouped_into, escalation_policy_snapshot)
           VALUES ($1, $2, $3, 'check', $4, $5, 'critical', $6, 'down', $7, $8, $9, $10, $11, '{}'::jsonb)`,
          [a.orgId, id, number, a.envId, extra.root ?? checkId, extra.resolved ? 'resolved' : extra.acked ? 'acknowledged' : 'triggered', started,
            extra.acked ?? null, extra.acked ? owner.userId : null, extra.resolved ?? null, extra.grouped ?? null],
        );
      await insert(ids[0], 1, at(120), { acked: at(118), resolved: at(90) });
      await insert(ids[1], 2, at(60), { acked: at(56) });
      await insert(ids[2], 3, at(59), { grouped: ids[1], root: otherCheck });
      for (const [i, id] of ids.entries()) {
        await scope.query('INSERT INTO incident_alerts (org_id, incident_id, check_id, first_at, last_at) VALUES ($1, $2, $3, $4, $4)', [a.orgId, id, checkId, at(100 - i)]);
      }
      // One incident of development, with its alert of the other check.
      await scope.query(
        `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, severity, status, title, started_at, escalation_policy_snapshot)
         VALUES ($1, $2, 4, 'check', $3, $4, 'warning', 'triggered', 'slow', $5, '{}'::jsonb)`,
        [a.orgId, devIncident, devEnv, otherCheck, at(30)],
      );
      await scope.query('INSERT INTO incident_alerts (org_id, incident_id, check_id, first_at, last_at) VALUES ($1, $2, $3, $4, $4)', [a.orgId, devIncident, otherCheck, at(30)]);
      // Who was paged (T-380), as the notifier's fan-out records it: the owner about incident 1 twice (a first notice and a repeat) and
      // about incident 2 once; the member of development about its incident; one page a day and a half ago, before the period of 1d.
      const page = (messageId: number, userId: string, incidentId: string, when: Date) =>
        scope.query('INSERT INTO incident_pages (org_id, message_id, user_id, incident_id, at) VALUES ($1, $2, $3, $4, $5)', [a.orgId, messageId, userId, incidentId, when]);
      await page(1, owner.userId, ids[0], at(120));
      await page(2, owner.userId, ids[0], at(105));
      await page(3, owner.userId, ids[1], at(60));
      await page(4, devOnly.userId, devIncident, at(30));
      await page(5, devOnly.userId, ids[1], at(36 * 60));
    });
    // A page of company B, about an incident of B: never in the answers of A (RLS and org_id = $1).
    const bIncident = uuidv7();
    await db.tenant(b.orgId, async (scope) => {
      await scope.query(
        `INSERT INTO incidents (org_id, id, number, kind, env_id, severity, status, title, started_at, escalation_policy_snapshot)
         VALUES ($1, $2, 1, 'check', $3, 'critical', 'triggered', 'b down', $4, '{}'::jsonb)`,
        [b.orgId, bIncident, b.envId, at(20)],
      );
      await scope.query('INSERT INTO incident_pages (org_id, message_id, user_id, incident_id, at) VALUES ($1, 1, $2, $3, $4)', [b.orgId, bOwner.userId, bIncident, at(20)]);
    });
    const answer = await call('/api/v1/analytics?period=1d', owner);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      count: 3,
      mtta: 180,
      mttr: 1800,
      suppressed: 1,
      noisy_checks: [{ check_id: checkId, count: 3 }],
      // distinct incidents per person paged in the period: the repeat of incident 1 counts once, the page before the period not at all
      oncall_load: [
        { user_id: owner.userId, incidents: 2 },
        { user_id: devOnly.userId, incidents: 1 },
      ],
      acks_by_user: [{ user_id: owner.userId, acked: 2, mtta: 180 }],
    });
    expect(analyticsOf(now.getTime(), 1, [], [], []).count).toBe(0);
    // A member limited to development counts the incident of development only, with its alert.
    const devOnlyAnswer = await call('/api/v1/analytics?period=1d', devOnly);
    expect(devOnlyAnswer).toEqual({
      status: 200,
      body: { count: 1, mtta: null, mttr: null, suppressed: 0, noisy_checks: [], oncall_load: [{ user_id: devOnly.userId, incidents: 1 }], acks_by_user: [] },
    });
    // Company B reads its own page only.
    expect((await call('/api/v1/analytics?period=1d', bOwner, { org: b.orgId })).body).toMatchObject({ oncall_load: [{ user_id: bOwner.userId, incidents: 1 }] });

    const range = `from=${new Date(now.getTime() - 2 * 86_400_000).toISOString()}&to=${now.toISOString()}`;
    const records = await call(`/api/v1/analytics/records?${range}`, owner);
    expect(records.status).toBe(200);
    const all = AnalyticsRecords.parse(records.body);
    expect(all.incidents.map((i) => i.id).sort()).toEqual([ids[0], ids[1], devIncident].sort());
    expect(all.alerts).toHaveLength(4);
    // every page of the range as it is, oldest first: the repeat included, the page of B not
    expect(all.pages).toEqual([
      { user_id: devOnly.userId, at: at(36 * 60).toISOString() },
      { user_id: owner.userId, at: at(120).toISOString() },
      { user_id: owner.userId, at: at(105).toISOString() },
      { user_id: owner.userId, at: at(60).toISOString() },
      { user_id: devOnly.userId, at: at(30).toISOString() },
    ]);
    expect(all.previous_available).toBe(true);
    expect(all.names.checks).toEqual({ [checkId]: 'api · tcp', [otherCheck]: 'api · tcp' });
    // the paged member of development is mentioned by the pages
    expect(Object.keys(all.names.users).sort()).toEqual([owner.userId, devOnly.userId].sort());
    expect(all.names.users[owner.userId]).toBe('Hidden Name');
    const dev = AnalyticsRecords.parse((await call(`/api/v1/analytics/records?${range}`, devOnly)).body);
    expect(dev.incidents.map((i) => i.id)).toEqual([devIncident]);
    expect(dev.alerts).toEqual([{ check_id: otherCheck, at: at(30).toISOString(), suppressed: false }]);
    expect(dev.pages).toEqual([{ user_id: devOnly.userId, at: at(30).toISOString() }]);
    expect(dev.names).toEqual({ checks: { [otherCheck]: 'api · tcp' }, users: { [devOnly.userId]: all.names.users[devOnly.userId] } });
    // a range that starts before what is kept has no complete previous period
    const old = `from=${new Date(now.getTime() - 500 * 86_400_000).toISOString()}&to=${now.toISOString()}`;
    expect(AnalyticsRecords.parse((await call(`/api/v1/analytics/records?${old}`, owner)).body).previous_available).toBe(false);
  });
});

// Runs last: it archives development (Q-65, T-177) and restores it at the end.
describe('an archived environment counts for nobody', () => {
  const setArchived = (at: Date | null): Promise<unknown> =>
    db.tenant(a.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt: at }, { where: { id: devEnv }, transaction }));

  it('SLO budget and analytics leave it out, for an unlimited member too; a member limited to it is refused', async () => {
    const created = await call('/api/v1/slos', owner, {
      method: 'POST',
      body: { name: 'archived', service_ids: [serviceId], sli: { kind: 'availability', check_ids: [checkId] }, target: 99.5 },
    });
    expect(created.status).toBe(201);
    const budgetPath = `/api/v1/slos/${String(created.body['id'])}/budget`;
    const range = `from=${new Date(now.getTime() - 2 * 86_400_000).toISOString()}&to=${now.toISOString()}`;
    const live = await call(budgetPath, owner);
    // Development counts while it is live: its 10 failed results are in the numbers.
    expect(live.body).toMatchObject({ observed_min: observedMinutes([checkId], [a.envId, devEnv], 'availability') });
    const allRecords = AnalyticsRecords.parse((await call(`/api/v1/analytics/records?${range}`, owner)).body);
    expect(allRecords.incidents).toHaveLength(3);
    // T-380: the pages of the range, and the one about the incident of development (what the member limited to it sees)
    expect(allRecords.pages).toHaveLength(5);
    const devPages = AnalyticsRecords.parse((await call(`/api/v1/analytics/records?${range}`, devOnly)).body).pages;
    expect(devPages).toHaveLength(1);
    const withoutDev = (allRecords.pages ?? []).filter((p) => !(devPages ?? []).some((d) => d.user_id === p.user_id && d.at === p.at));

    await setArchived(new Date(now.getTime() - MIN));
    try {
      const budget = await call(budgetPath, owner);
      expect(budget.status).toBe(200);
      const observedMin = observedMinutes([checkId], [a.envId], 'availability');
      expect(budget.body).toEqual(sloBudget(99_500, 30, { good: 195, total: 200, observedMin }, [{ good: 95, total: 100 }, { good: 95, total: 100 }]));
      expect((await call(`/api/v1/slos/${String(created.body['id'])}/budget`, devOnly)).body).toMatchObject({ error: { code: 'env_scope_denied' } });

      const analytics = await call('/api/v1/analytics?period=1d', owner);
      expect(analytics).toMatchObject({ status: 200, body: { count: 2, noisy_checks: [{ check_id: checkId, count: 3 }] } });
      const records = AnalyticsRecords.parse((await call(`/api/v1/analytics/records?${range}`, owner)).body);
      expect(records.incidents).toHaveLength(2);
      expect(allRecords.incidents.map((i) => i.id)).toEqual(expect.arrayContaining(records.incidents.map((i) => i.id)));
      expect(records.alerts).toHaveLength(3);
      expect(records.alerts.some((alert) => alert.check_id === otherCheck)).toBe(false);
      // the page about the incident of development is left out with it (T-380)
      expect(withoutDev).toHaveLength(4);
      expect(records.pages).toEqual(withoutDev);
      expect(analytics.body).toMatchObject({ oncall_load: [{ user_id: owner.userId, incidents: 2 }] });
      expect((await call('/api/v1/analytics?period=1d', devOnly)).body).toMatchObject({ error: { code: 'env_scope_denied' } });
    } finally {
      await setArchived(null);
    }
    // Restored: everything is back.
    expect((await call(budgetPath, owner)).body).toEqual(live.body);
    expect((await call('/api/v1/analytics?period=1d', devOnly)).status).toBe(200);
  });
});
