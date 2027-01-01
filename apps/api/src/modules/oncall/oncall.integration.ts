// The on-call module against the real database of a slot (tables of T-023): schedules, the resolved timeline, overrides, vacations
// and the rotation order, with RLS between companies, the roles of the contract, a member limited to some environments, audit rows and
// the ignored_entries warning of core (logged and answered).
import 'reflect-metadata';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { companyEnvIdsOf } from '../../app/pipeline.ts';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { toClient } from '@dozor/contracts/common';
import { ScheduleView, SwapRequest, TimelineView, meSwapRequests } from '@dozor/contracts/oncall';
import { Policy, SimulateResponse, SimulateView } from '@dozor/contracts/policies';
import { z } from 'zod';
import { apiModule } from './module.ts';
import { sqlOnCallStore } from './store.ts';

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

const DAY = 86_400_000;
let db: ApiDatabase;
let app: INestApplication;
let base = '';
let owner: Person;
let e1: Person;
let e2: Person;
let leaver: Person;
let viewer: Person;
let limited: Person;
let a: Company;
let b: Company;
let bOwner: Person;
const logs: string[] = [];
/** A Monday at 00:00 UTC at least a week ahead: every shift of the tests is in the future. */
let monday = 0;
let scheduleId = '';

async function call(path: string, user: Person, init: { method?: string; body?: unknown; org?: string; key?: string } = {}): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { 'x-test-user': user.userId, 'x-dozor-org': init.org ?? a.orgId };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.key !== undefined) headers['idempotency-key'] = init.key;
  const response = await fetch(`${base}${path}`, { method: init.method ?? 'GET', headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as unknown) };
}
/**
 * A change the app role may not make (created_at of schedule_overrides is the database's). The owner lifts FORCE row level security
 * inside its own transaction, as a migration does (migration.cjs withoutForce).
 */
async function asOwner(work: (client: PgClient) => Promise<void>): Promise<void> {
  const { Client } = createRequire(`${DATABASE_PACKAGE}package.json`)('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: url('dozor_owner') });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE public.schedule_overrides NO FORCE ROW LEVEL SECURITY');
    await work(client);
    await client.query('ALTER TABLE public.schedule_overrides FORCE ROW LEVEL SECURITY');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}
interface PgClient {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}
const iso = (ms: number): string => new Date(ms).toISOString();
const errorOf = (answer: { body: unknown }): Record<string, unknown> => (answer.body as { error: Record<string, unknown> }).error;
type Seg = { user_id: string | null; starts_at: string; ends_at: string; source: string; nobody?: string };
type TimelineBody = { layers: { kind: string; segments: Seg[] }[]; warnings: { code: string; paths: string[] }[] };

function scheduleBody(members: string[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Backend',
    team: null,
    timezone: 'UTC',
    anchor_date: iso(monday).slice(0, 10),
    handoff_dow: 1,
    handoff_time: '00:00',
    layers: [{ kind: 'primary', rotation_days: 7, members, offset_days: 0, restrictions: null }],
    ...extra,
  };
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  [e1, e2, leaver, viewer, limited] = await Promise.all([createPerson(db), createPerson(db), createPerson(db), createPerson(db), createPerson(db)]);
  a = await createCompany(db, owner);
  bOwner = await createPerson(db);
  b = await createCompany(db, bOwner);
  await addMember(db, a, e1, 'engineer');
  await addMember(db, a, e2, 'engineer');
  await addMember(db, a, leaver, 'engineer');
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, limited, 'engineer', [a.envId]);
  const now = Date.now();
  const day = Math.floor(now / DAY) + 7;
  monday = (day + ((4 - (day % 7) + 7) % 7)) * DAY; // 1970-01-01 was a Thursday: day % 7 === 4 is a Monday
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger((_level, line) => logs.push(line)),
    modules: [{ name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }, apiModule],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('schedules', () => {
  it('an engineer creates one: rows, audit entry, the answer of the contract; another company sees nothing', async () => {
    expect(new Date(monday).getUTCDay()).toBe(1);
    const created = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([e1.userId, e2.userId, leaver.userId]) });
    expect(created.status).toBe(201);
    const body = created.body as { id: string; handoff_time: string; layers: { members: string[]; restrictions: unknown }[] };
    scheduleId = body.id;
    expect(body).toMatchObject({ handoff_time: '00:00', layers: [{ members: [e1.userId, e2.userId, leaver.userId], restrictions: null, restriction_list: [] }] });
    expect(ScheduleView.safeParse(created.body).success).toBe(true);
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectId: scheduleId }, transaction }));
    expect(audit).toBe(1);
    expect(await db.tenant(b.orgId, (s) => s.query('SELECT id FROM schedules'))).toEqual([]);
    const fromB = await call(`/api/v1/schedules/${scheduleId}/timeline?from=${iso(monday)}&to=${iso(monday + DAY)}`, owner, { org: b.orgId });
    // the owner of A is no member of B: the schedule of A does not exist there
    expect(fromB.status).toBe(404);
  });

  it('roles: a viewer and a limited engineer may not create; both may read (Q-51)', async () => {
    const byViewer = await call('/api/v1/schedules', viewer, { method: 'POST', body: scheduleBody([e1.userId]) });
    expect(byViewer.status).toBe(403);
    const byLimited = await call('/api/v1/schedules', limited, { method: 'POST', body: scheduleBody([e1.userId]) });
    expect(errorOf(byLimited)['code']).toBe('env_scope_denied');
    for (const person of [viewer, limited]) {
      const listed = await call('/api/v1/schedules', person);
      expect(listed.status).toBe(200);
      expect((listed.body as { id: string }[]).map((s) => s.id)).toEqual([scheduleId]);
    }
  });

  it('core validation: the anchor on another weekday, a person who is no member, two primary layers', async () => {
    const tuesday = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([e1.userId], { anchor_date: iso(monday + DAY).slice(0, 10) }) });
    expect(tuesday.status).toBe(400);
    expect(errorOf(tuesday)['field']).toBe('body.anchor_date');
    const stranger = await createPerson(db);
    const outsider = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([e1.userId, stranger.userId]) });
    expect(errorOf(outsider)).toMatchObject({ code: 'validation_failed', field: 'body.layers[0].members[1]' });
    const layer = { kind: 'primary', rotation_days: 7, members: [e1.userId], offset_days: 0, restrictions: null };
    const twice = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([], { layers: [layer, layer] }) });
    expect(errorOf(twice)).toMatchObject({ code: 'validation_failed', field: 'body.layers[1].kind' });
    const badRestriction = await call('/api/v1/schedules', e1, {
      method: 'POST',
      body: scheduleBody([], { layers: [{ ...layer, restrictions: { type: 'critical_only', from: '22:00', to: '22:00' } }] }),
    });
    expect(errorOf(badRestriction)).toMatchObject({ code: 'validation_failed', field: 'body.layers[0].restrictions' });
    const otherShape = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([], { layers: [{ ...layer, restrictions: { weekend: true } }] }) });
    expect(errorOf(otherShape)).toMatchObject({ code: 'validation_failed', field: 'body.layers[0].restrictions' });
    expect(await db.tenant(a.orgId, (s) => s.query('SELECT count(*)::int AS n FROM schedules'))).toEqual([{ n: 1 }]);
  });

  it('Q-40: a schedule that puts one person on both layers at once is refused', async () => {
    const layers = [
      { kind: 'primary', rotation_days: 7, members: [e1.userId, e2.userId], offset_days: 0, restrictions: null },
      { kind: 'secondary', rotation_days: 7, members: [e1.userId, e2.userId], offset_days: 0, restrictions: null },
    ];
    const same = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([], { layers }) });
    expect(errorOf(same)).toMatchObject({ code: 'invalid_state', field: 'body.layers' });
  });
});

describe('timeline, overrides, vacations', () => {
  const week = (n: number): number => monday + n * 7 * DAY;

  it('the rotation of core; a member who left is on vacation and the next one covers, the rotation does not shift', async () => {
    const t = await call(`/api/v1/schedules/${scheduleId}/timeline?from=${iso(week(0))}&to=${iso(week(3))}`, viewer);
    expect(t.status).toBe(200);
    const body = t.body as TimelineBody;
    expect(TimelineView.safeParse(t.body).success).toBe(true);
    expect(body.warnings).toEqual([]);
    expect(body.layers[0]?.segments.map((s) => [s.user_id, s.starts_at, s.source])).toEqual([
      [e1.userId, iso(week(0)), 'layer'],
      [e2.userId, iso(week(1)), 'layer'],
      [leaver.userId, iso(week(2)), 'layer'],
    ]);
    await db.tenant(a.orgId, (s) => s.query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [a.orgId, leaver.userId]));
    const after = (await call(`/api/v1/schedules/${scheduleId}/timeline?from=${iso(week(0))}&to=${iso(week(4))}`, viewer)).body as TimelineBody;
    expect(after.layers[0]?.segments.map((s) => [s.user_id, s.starts_at])).toEqual([
      [e1.userId, iso(week(0))],
      [e2.userId, iso(week(1))],
      [e1.userId, iso(week(2))],
    ]);
    const vacations = await call(`/api/v1/schedules/${scheduleId}/vacations?from=${iso(week(0))}&to=${iso(week(4))}`, limited);
    expect(vacations).toEqual({ status: 200, body: [{ user_id: leaver.userId, starts_at: iso(week(0)), ends_at: iso(week(4)), reason: 'left_company' }] });
  });

  it('company vacations are authorised, isolated and clipped only in schedule views, with the original rotation restored at the end', async () => {
    const path = '/api/v1/vacations';
    const body = { user_id: e1.userId, starts_at: iso(monday), ends_at: iso(monday + DAY) };
    const request = { method: 'POST', body };
    expect((await call(path, viewer, request)).status).toBe(403);
    expect(errorOf(await call(path, limited, request))['code']).toBe('env_scope_denied');
    expect(errorOf(await call(path, e1, { ...request, body: { ...body, user_id: bOwner.userId } }))['code']).toBe('validation_failed');
    const attempts = await Promise.all([call(path, e1, request), call(path, e2, request)]);
    expect(attempts.map((r) => r.status).sort()).toEqual([201, 409]);
    // A deadlock is a 409 conflict as well: the loser must be refused by the overlap rule, which names body.starts_at.
    const loser = attempts.find((r) => r.status === 409);
    expect(loser === undefined ? null : [errorOf(loser)['code'], errorOf(loser)['field']]).toEqual(['conflict', 'body.starts_at']);
    const created = attempts.find((r) => r.status === 201)?.body as { id: string };
    const item = path + '/' + created.id;
    const range = '?from=' + iso(monday + 1) + '&to=' + iso(monday + 2 * DAY);
    expect((await call(path + range, viewer)).body).toEqual([{ id: created.id, ...body }]);
    expect((await call(path + range, bOwner, { org: b.orgId })).body).toEqual([]);
    expect((await call(item, bOwner, { method: 'DELETE', org: b.orgId })).status).toBe(404);
    const schedule = '/api/v1/schedules/' + scheduleId;
    expect((await call(schedule + '/vacations' + range, limited)).body).toContainEqual({ ...body, starts_at: iso(monday + 1), reason: 'vacation' });
    const answer = (await call(schedule + '/timeline' + range, viewer)).body as TimelineBody;
    expect(answer.layers[0]?.segments.map((s) => [s.user_id, s.starts_at])).toEqual([[e2.userId, iso(monday + 1)], [e1.userId, body.ends_at]]);
    const next = { ...body, starts_at: body.ends_at, ends_at: iso(monday + 2 * DAY) };
    const adjacent = await call(path, e1, { method: 'POST', body: next });
    expect(adjacent.status).toBe(201);
    const overlap = await call(item, e1, { method: 'PATCH', body: next });
    expect([overlap.status, errorOf(overlap)['code'], errorOf(overlap)['field']]).toEqual([409, 'conflict', 'body.starts_at']);
    expect((await call(item, e1, { method: 'PATCH', body: { ...body, user_id: e2.userId } })).status).toBe(200);
    expect((await call(item, e1, { method: 'DELETE' })).status).toBe(204);
    expect((await call(path + '/' + (adjacent.body as { id: string }).id, e1, { method: 'DELETE' })).status).toBe(204);
    expect((await call(path + range, viewer)).body).toEqual([]);
    expect(await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectId: created.id }, transaction }))).toBe(3);
  });

  it('T-263: an override for a member away is refused; a member who leaves takes their vacations along; an unknown id is 404', async () => {
    const temp = await createPerson(db);
    await addMember(db, a, temp, 'engineer');
    const away = { user_id: temp.userId, starts_at: iso(week(6)), ends_at: iso(week(6) + DAY) };
    const made = await call('/api/v1/vacations', e1, { method: 'POST', body: away });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const over = await call(`/api/v1/schedules/${scheduleId}/overrides`, e1, { method: 'POST', body: { ...away, starts_at: iso(week(6) + DAY - 1) } });
    expect([over.status, errorOf(over)['code']]).toEqual([409, 'conflict']);
    // Adjacent to the end (exclusive) is free.
    const after = await call(`/api/v1/schedules/${scheduleId}/overrides`, e1, { method: 'POST', body: { ...away, starts_at: away.ends_at, ends_at: iso(week(6) + 2 * DAY) } });
    expect(after.status, JSON.stringify(after.body)).toBe(201);
    await call(`/api/v1/schedules/${scheduleId}/overrides/${(after.body as { id: string }).id}`, e1, { method: 'DELETE' });
    const unknown = randomUUID();
    expect((await call(`/api/v1/vacations/${unknown}`, e1, { method: 'PATCH', body: away })).status).toBe(404);
    expect((await call(`/api/v1/vacations/${unknown}`, e1, { method: 'DELETE' })).status).toBe(404);
    await db.tenant(a.orgId, ({ models, transaction }) => models.Membership.destroy({ where: { userId: temp.userId }, transaction }));
    const range = `?from=${iso(week(6))}&to=${iso(week(7))}`;
    expect((await call(`/api/v1/vacations${range}`, viewer)).body).toEqual([]);
  });

  it('an override replaces the primary, newer wins (Q-44), is listed, audited, and is not for viewers or limited members', async () => {
    const range = { user_id: e2.userId, starts_at: iso(week(0) + DAY), ends_at: iso(week(0) + 2 * DAY) };
    expect((await call(`/api/v1/schedules/${scheduleId}/overrides`, viewer, { method: 'POST', body: range })).status).toBe(403);
    expect(errorOf(await call(`/api/v1/schedules/${scheduleId}/overrides`, limited, { method: 'POST', body: range }))['code']).toBe('env_scope_denied');
    const made = await call(`/api/v1/schedules/${scheduleId}/overrides`, e1, { method: 'POST', body: range });
    expect(made.status).toBe(201);
    const override = made.body as { id: string };
    expect(made.body).toMatchObject({ schedule_id: scheduleId, ...range, created_by: e1.userId });
    const newer = await call(`/api/v1/schedules/${scheduleId}/overrides`, e2, { method: 'POST', body: { user_id: owner.userId, starts_at: iso(week(0) + DAY + 3_600_000), ends_at: range.ends_at } });
    expect(newer.status).toBe(201);
    const t = (await call(`/api/v1/schedules/${scheduleId}/timeline?from=${iso(week(0))}&to=${iso(week(1))}`, limited)).body as TimelineBody;
    expect(t.layers[0]?.segments.map((s) => [s.user_id, s.starts_at, s.source])).toEqual([
      [e1.userId, iso(week(0)), 'layer'],
      [e2.userId, range.starts_at, 'override'],
      [owner.userId, iso(week(0) + DAY + 3_600_000), 'override'],
      [e1.userId, range.ends_at, 'layer'],
    ]);
    const listed = await call(`/api/v1/schedules/${scheduleId}/overrides?from=${iso(week(0))}&to=${iso(week(1))}`, viewer);
    expect((listed.body as { id: string; kind: string }[]).map((o) => o.kind)).toEqual(['manual', 'manual']);
    expect((listed.body as { id: string }[])[1]?.id).toBe(override.id);
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectId: override.id }, transaction }));
    expect(audit).toBe(1);
  });

  it('refusals: an override that changes nothing, one that has ended, a person who is no member, another company’s schedule', async () => {
    const noEffect = await call(`/api/v1/schedules/${scheduleId}/overrides`, e1, { method: 'POST', body: { user_id: e1.userId, starts_at: iso(week(0)), ends_at: iso(week(0) + DAY) } });
    expect(errorOf(noEffect)).toMatchObject({ code: 'invalid_state', field: 'body.user_id' });
    const ended = await call(`/api/v1/schedules/${scheduleId}/overrides`, e1, { method: 'POST', body: { user_id: e2.userId, starts_at: iso(Date.now() - 2 * DAY), ends_at: iso(Date.now() - DAY) } });
    expect(errorOf(ended)).toMatchObject({ code: 'validation_failed', field: 'body.ends_at' });
    const gone = await call(`/api/v1/schedules/${scheduleId}/overrides`, e1, { method: 'POST', body: { user_id: leaver.userId, starts_at: iso(week(1)), ends_at: iso(week(1) + DAY) } });
    expect(errorOf(gone)).toMatchObject({ code: 'validation_failed', field: 'body.user_id' });
    const foreign = uuidv7();
    await db.tenant(b.orgId, (s) =>
      s.query("INSERT INTO schedules (org_id, id, name, timezone, handoff_dow, handoff_time, anchor_date) VALUES ($1, $2, 'B', 'UTC', 1, '00:00', $3::date)", [b.orgId, foreign, iso(monday).slice(0, 10)]),
    );
    for (const path of [`/api/v1/schedules/${foreign}/timeline?from=${iso(week(0))}&to=${iso(week(1))}`, `/api/v1/schedules/${foreign}/overrides?from=${iso(week(0))}&to=${iso(week(1))}`]) {
      expect((await call(path, owner)).status).toBe(404);
    }
    expect((await call(`/api/v1/schedules/${foreign}/overrides`, owner, { method: 'POST', body: { user_id: e2.userId, starts_at: iso(week(1)), ends_at: iso(week(1) + DAY) } })).status).toBe(404);
  });

  it('a stored restriction core cannot use is skipped, logged with its path and answered as ignored_entries', async () => {
    await db.tenant(a.orgId, (s) =>
      s.query(`UPDATE schedule_layers SET restrictions = '[{"type":"critical_only","from":"22:00","to":"08:00"},{"type":"quiet"}]'::jsonb WHERE org_id = $1 AND schedule_id = $2`, [
        a.orgId,
        scheduleId,
      ]),
    );
    logs.length = 0;
    const answer = await call(`/api/v1/schedules/${scheduleId}/timeline?from=${iso(week(0))}&to=${iso(week(1))}`, viewer);
    expect(TimelineView.safeParse(answer.body).success).toBe(true);
    const t = answer.body as TimelineBody;
    expect(t.warnings).toEqual([{ code: 'ignored_entries', schedule_id: scheduleId, paths: ['layers[0].restrictions[1]'] }]);
    const line = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l['event'] === 'oncall.ignored_entries');
    expect(line).toMatchObject({ level: 'warn', fields: { orgId: a.orgId, scheduleId, paths: ['layers[0].restrictions[1]'] } });
    const listed = (await call('/api/v1/schedules', viewer)).body as { layers: { restrictions: unknown; restriction_list: unknown }[] }[];
    expect(listed[0]?.layers[0]?.restrictions).toEqual({ type: 'critical_only', from: '22:00', to: '08:00' });
    expect(listed[0]?.layers[0]?.restriction_list).toEqual([{ type: 'critical_only', from: '22:00', to: '08:00' }]);
  });

  it('T-261: restrictions as a list: stored in order, answered in restriction_list; a refused element is named by its index', async () => {
    const layer = (restrictions: unknown): Record<string, unknown> => ({ kind: 'primary', rotation_days: 7, members: [e1.userId], offset_days: 0, restrictions });
    const night = { type: 'critical_only', from: '22:00', to: '08:00' };
    const noon = { type: 'critical_only', from: '12:00', to: '13:30' };
    const made = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([], { name: 'Restricted', layers: [layer([night, noon])] }) });
    expect(made.status).toBe(201);
    expect(ScheduleView.safeParse(made.body).success).toBe(true);
    const id = (made.body as { id: string }).id;
    expect(made.body).toMatchObject({ layers: [{ restrictions: night, restriction_list: [night, noon] }] });
    const [row] = await db.tenant(a.orgId, (s) => s.query('SELECT restrictions FROM schedule_layers WHERE org_id = $1 AND schedule_id = $2', [a.orgId, id]));
    expect(row).toEqual({ restrictions: [night, noon] });
    const none = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([], { name: 'Empty list', layers: [layer([])] }) });
    expect(none.status).toBe(201);
    expect(none.body).toMatchObject({ layers: [{ restrictions: null, restriction_list: [] }] });
    const [emptyRow] = await db.tenant(a.orgId, (s) => s.query('SELECT restrictions FROM schedule_layers WHERE org_id = $1 AND schedule_id = $2', [a.orgId, (none.body as { id: string }).id]));
    expect(emptyRow).toEqual({ restrictions: null });
    const same = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([], { layers: [layer([night, { ...noon, to: '12:00' }])] }) });
    expect(errorOf(same)).toMatchObject({ code: 'validation_failed', field: 'body.layers[0].restrictions[1]' });
    const tooMany = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([], { layers: [layer(Array.from({ length: 11 }, () => night))] }) });
    expect(errorOf(tooMany)['code']).toBe('validation_failed');
    const extraKey = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([], { layers: [layer([{ ...night, note: 'x' }])] }) });
    expect(errorOf(extraKey)['code']).toBe('validation_failed');
  });

  it('the rotation order of a layer: changed, audited, a stranger refused', async () => {
    const order = [e2.userId, e1.userId, leaver.userId];
    const changed = await call(`/api/v1/schedules/${scheduleId}/layers/primary`, e1, { method: 'PATCH', body: { members: order } });
    expect(changed.status).toBe(200);
    expect((changed.body as { layers: { members: string[] }[] }).layers[0]?.members).toEqual(order);
    const stranger = await createPerson(db);
    const refused = await call(`/api/v1/schedules/${scheduleId}/layers/primary`, e1, { method: 'PATCH', body: { members: [e1.userId, stranger.userId] } });
    expect(errorOf(refused)).toMatchObject({ code: 'validation_failed', field: 'body.members[1]' });
    expect((await call(`/api/v1/schedules/${scheduleId}/layers/secondary`, e1, { method: 'PATCH', body: { members: [e1.userId] } })).status).toBe(404);
    expect((await call(`/api/v1/schedules/${scheduleId}/layers/primary`, viewer, { method: 'PATCH', body: { members: order } })).status).toBe(403);
  });
});

describe('T-367: deleting an override, the version of a rotation order', () => {
  const week = (n: number): number => monday + n * 7 * DAY;
  let schedule = '';
  const auditsOf = (objectId: string): Promise<{ action: string; objectType: string; actorId: string | null }[]> =>
    db.tenant(a.orgId, ({ models, transaction }) =>
      models.AuditLog.findAll({ where: { objectId }, transaction }).then((rows) => rows.map((r) => ({ action: r.action, objectType: r.objectType, actorId: r.actorId }))),
    );
  const overrideRows = (id: string): Promise<unknown[]> => db.tenant(a.orgId, (s) => s.query('SELECT id FROM schedule_overrides WHERE org_id = $1 AND id = $2', [a.orgId, id]));
  const makeOverride = async (from: number): Promise<string> => {
    const made = await call(`/api/v1/schedules/${schedule}/overrides`, e1, { method: 'POST', body: { user_id: e2.userId, starts_at: iso(from), ends_at: iso(from + DAY) } });
    expect(made.status).toBe(201);
    return (made.body as { id: string }).id;
  };

  beforeAll(async () => {
    const made = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([e1.userId, e2.userId], { name: 'T-367' }) });
    expect(made.status).toBe(201);
    schedule = (made.body as { id: string }).id;
  });

  it('an engineer deletes an override: the row goes, one audit entry, the timeline is the rotation again; viewers and limited members may not', async () => {
    const overrideId = await makeOverride(week(0) + DAY);
    const path = `/api/v1/schedules/${schedule}/overrides/${overrideId}`;
    expect((await call(path, viewer, { method: 'DELETE' })).status).toBe(403);
    expect(errorOf(await call(path, limited, { method: 'DELETE' }))['code']).toBe('env_scope_denied');
    expect(await overrideRows(overrideId)).toHaveLength(1);
    const deleted = await call(path, e2, { method: 'DELETE' });
    expect(deleted).toEqual({ status: 204, body: {} });
    expect(await overrideRows(overrideId)).toEqual([]);
    const audits = await auditsOf(overrideId);
    expect(audits).toHaveLength(2);
    expect(audits).toEqual(
      expect.arrayContaining([
        { action: 'schedules.overrides.create', objectType: 'schedule_override', actorId: e1.userId },
        { action: 'schedules.overrides.delete', objectType: 'schedule_override', actorId: e2.userId },
      ]),
    );
    const t = (await call(`/api/v1/schedules/${schedule}/timeline?from=${iso(week(0))}&to=${iso(week(1))}`, viewer)).body as TimelineBody;
    expect(t.layers[0]?.segments.map((s) => [s.user_id, s.source])).toEqual([[e1.userId, 'layer']]);
    // the second delete of the same override, and one of another company, find nothing
    expect((await call(path, e2, { method: 'DELETE' })).status).toBe(404);
    expect((await call(path, bOwner, { method: 'DELETE', org: b.orgId })).status).toBe(404);
  });

  it('an override that has ended stays (409 invalid_state); the row and the history are kept', async () => {
    const past = uuidv7();
    await db.tenant(a.orgId, (s) =>
      s.query("INSERT INTO schedule_overrides (org_id, id, schedule_id, kind, user_id, starts_at, ends_at, created_by) VALUES ($1, $2, $3, 'manual', $4, $5, $6, $4)", [
        a.orgId,
        past,
        schedule,
        e2.userId,
        new Date(Date.now() - 3 * DAY),
        new Date(Date.now() - 2 * DAY),
      ]),
    );
    const refused = await call(`/api/v1/schedules/${schedule}/overrides/${past}`, e1, { method: 'DELETE' });
    expect(refused.status).toBe(409);
    expect(errorOf(refused)).toMatchObject({ code: 'invalid_state', field: 'params.override_id' });
    expect(await overrideRows(past)).toHaveLength(1);
    expect(await auditsOf(past)).toEqual([]);
  });

  it('two deletes of one override at once: exactly one deletes (204), the other finds nothing (404); one audit entry', async () => {
    const overrideId = await makeOverride(week(2) + DAY);
    const answers = await Promise.all([1, 2].map(() => call(`/api/v1/schedules/${schedule}/overrides/${overrideId}`, e1, { method: 'DELETE' })));
    expect(answers.map((x) => x.status).sort()).toEqual([204, 404]);
    // the row lock alone gives 204 + 404 here; the schedule lock guards delete against create/accept (Q-40), see docs/MINORS.md
    const loser = answers.find((x) => x.status === 404);
    expect(loser === undefined ? null : errorOf(loser)).toMatchObject({ code: 'not_found' });
    expect((await auditsOf(overrideId)).filter((x) => x.action === 'schedules.overrides.delete')).toHaveLength(1);
  });

  it('a rotation order saved with the version read is stored; a stale version is 409 conflict and writes nothing', async () => {
    const path = `/api/v1/schedules/${schedule}/layers/primary`;
    const saved = await call(path, e1, { method: 'PATCH', body: { members: [e2.userId, e1.userId], expected_members: [e1.userId, e2.userId] } });
    expect(saved.status).toBe(200);
    expect((saved.body as { layers: { members: string[] }[] }).layers[0]?.members).toEqual([e2.userId, e1.userId]);
    const stale = await call(path, e2, { method: 'PATCH', body: { members: [e1.userId], expected_members: [e1.userId, e2.userId] } });
    expect(stale.status).toBe(409);
    expect(errorOf(stale)).toMatchObject({ code: 'conflict', field: 'body.expected_members' });
    const [row] = await db.tenant(a.orgId, (s) => s.query("SELECT members FROM schedule_layers WHERE org_id = $1 AND schedule_id = $2 AND kind = 'primary'", [a.orgId, schedule]));
    expect(row).toEqual({ members: [e2.userId, e1.userId] });
  });

  it('two saves of one version at once: exactly one is stored (200), the other is 409 conflict; one audit entry', async () => {
    const path = `/api/v1/schedules/${schedule}/layers/primary`;
    const read = [e2.userId, e1.userId];
    const orders = [[e1.userId, e2.userId], [e1.userId, e2.userId, owner.userId]];
    const before = (await auditsOf(schedule)).length;
    const answers = await Promise.all(orders.map((members, i) => call(path, i === 0 ? e1 : e2, { method: 'PATCH', body: { members, expected_members: read } })));
    expect(answers.map((x) => x.status).sort()).toEqual([200, 409]);
    const loser = answers.find((x) => x.status === 409);
    expect(loser === undefined ? null : errorOf(loser)).toMatchObject({ code: 'conflict', field: 'body.expected_members' });
    const winner = orders[answers.findIndex((x) => x.status === 200)];
    const [row] = await db.tenant(a.orgId, (s) => s.query("SELECT members FROM schedule_layers WHERE org_id = $1 AND schedule_id = $2 AND kind = 'primary'", [a.orgId, schedule]));
    expect(row).toEqual({ members: winner });
    expect((await auditsOf(schedule)).length).toBe(before + 1);
  });
});

describe('T-387: the settings of a layer', () => {
  const week = (n: number): number => monday + n * 7 * DAY;
  const night = { type: 'critical_only', from: '22:00', to: '08:00' };
  let schedule = '';
  const path = (kind = 'primary'): string => `/api/v1/schedules/${schedule}/layers/${kind}/settings`;
  const stored = async (): Promise<unknown> => {
    const [row] = await db.tenant(a.orgId, (s) =>
      s.query("SELECT rotation_days, offset_days, restrictions FROM schedule_layers WHERE org_id = $1 AND schedule_id = $2 AND kind = 'primary'", [a.orgId, schedule]),
    );
    return row;
  };
  const settingsAudits = (): Promise<{ actorId: string | null; diff: unknown }[]> =>
    db.tenant(a.orgId, ({ models, transaction }) =>
      models.AuditLog.findAll({ where: { objectId: schedule, action: 'schedules.layers.settings' }, transaction }).then((rows) => rows.map((r) => ({ actorId: r.actorId, diff: r.diff }))),
    );

  beforeAll(async () => {
    const made = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([e1.userId, e2.userId], { name: 'T-387' }) });
    expect(made.status).toBe(201);
    schedule = (made.body as { id: string }).id;
  });

  it('an engineer changes them: the row, one audit entry, the answer of the contract, and the timeline follows; others may not', async () => {
    const body = { rotation_days: 1, offset_days: 0, restrictions: [night], expected: { rotation_days: 7, offset_days: 0, restrictions: [] } };
    expect((await call(path(), viewer, { method: 'PUT', body })).status).toBe(403);
    expect(errorOf(await call(path(), limited, { method: 'PUT', body }))['code']).toBe('env_scope_denied');
    expect((await call(path(), bOwner, { method: 'PUT', body, org: b.orgId })).status).toBe(404);
    expect(await stored()).toEqual({ rotation_days: 7, offset_days: 0, restrictions: null });
    const saved = await call(path(), e2, { method: 'PUT', body });
    expect(saved.status).toBe(200);
    expect(ScheduleView.safeParse(saved.body).success).toBe(true);
    expect(saved.body).toMatchObject({ id: schedule, layers: [{ kind: 'primary', rotation_days: 1, offset_days: 0, restrictions: night, restriction_list: [night] }] });
    expect(await stored()).toEqual({ rotation_days: 1, offset_days: 0, restrictions: [night] });
    expect(await settingsAudits()).toEqual([
      { actorId: e2.userId, diff: { before: { primary: { rotation_days: 7, offset_days: 0, restrictions: null } }, after: { primary: { rotation_days: 1, offset_days: 0, restrictions: [night] } } } },
    ]);
    // daily shifts now: e1, e2, e1 ... from the anchor
    const t = (await call(`/api/v1/schedules/${schedule}/timeline?from=${iso(week(0))}&to=${iso(week(0) + 3 * DAY)}`, viewer)).body as TimelineBody;
    expect(t.layers[0]?.segments.map((s) => [s.user_id, s.starts_at])).toEqual([
      [e1.userId, iso(week(0))],
      [e2.userId, iso(week(0) + DAY)],
      [e1.userId, iso(week(0) + 2 * DAY)],
    ]);
    const listed = (await call('/api/v1/schedules', limited)).body as { id: string; layers: unknown[] }[];
    expect(listed.find((s) => s.id === schedule)?.layers[0]).toMatchObject({ rotation_days: 1, restriction_list: [night] });
  });

  it('a stale version is 409 conflict at body.expected and writes nothing; none is stored as null', async () => {
    const read = { rotation_days: 1, offset_days: 0, restrictions: [night] };
    const stale = await call(path(), e1, { method: 'PUT', body: { rotation_days: 7, offset_days: 0, restrictions: null, expected: { ...read, restrictions: [] } } });
    expect(stale.status).toBe(409);
    expect(errorOf(stale)).toMatchObject({ code: 'conflict', field: 'body.expected' });
    expect(await stored()).toEqual({ rotation_days: 1, offset_days: 0, restrictions: [night] });
    const cleared = await call(path(), e1, { method: 'PUT', body: { rotation_days: 7, offset_days: 0, restrictions: [], expected: read } });
    expect(cleared.status).toBe(200);
    expect(await stored()).toEqual({ rotation_days: 7, offset_days: 0, restrictions: null });
    expect(errorOf(await call(path('secondary'), e1, { method: 'PUT', body: { rotation_days: 7, offset_days: 0, restrictions: null, expected: read } }))).toMatchObject({ code: 'not_found', field: 'params.kind' });
  });

  it('two saves of one version at once: exactly one is stored (200), the other is 409 conflict; one audit entry', async () => {
    const read = { rotation_days: 7, offset_days: 0, restrictions: [] };
    const before = (await settingsAudits()).length;
    const bodies = [{ rotation_days: 3, offset_days: 0, restrictions: null, expected: read }, { rotation_days: 5, offset_days: 0, restrictions: [night], expected: read }];
    const answers = await Promise.all(bodies.map((body, i) => call(path(), i === 0 ? e1 : e2, { method: 'PUT', body })));
    expect(answers.map((x) => x.status).sort()).toEqual([200, 409]);
    const loser = answers.find((x) => x.status === 409);
    expect(loser === undefined ? null : errorOf(loser)).toMatchObject({ code: 'conflict', field: 'body.expected' });
    const winner = bodies[answers.findIndex((x) => x.status === 200)];
    expect(await stored()).toEqual({ rotation_days: winner?.rotation_days, offset_days: 0, restrictions: winner?.restrictions ?? null });
    expect((await settingsAudits()).length).toBe(before + 1);
  });

  it('the settings and the rotation order are separate versions: a change of each at once, both go and both are kept', async () => {
    const [layer] = await db.tenant(a.orgId, (s) => s.query("SELECT rotation_days, restrictions, members FROM schedule_layers WHERE org_id = $1 AND schedule_id = $2 AND kind = 'primary'", [a.orgId, schedule]));
    const now = layer as { rotation_days: number; restrictions: unknown; members: string[] };
    const read = { rotation_days: now.rotation_days, offset_days: 0, restrictions: Array.isArray(now.restrictions) ? now.restrictions : [] };
    const [settings, order] = await Promise.all([
      call(path(), e1, { method: 'PUT', body: { rotation_days: 2, offset_days: 0, restrictions: null, expected: read } }),
      call(`/api/v1/schedules/${schedule}/layers/primary`, e2, { method: 'PATCH', body: { members: [...now.members].reverse(), expected_members: now.members } }),
    ]);
    expect([settings.status, order.status]).toEqual([200, 200]);
    const [after] = await db.tenant(a.orgId, (s) => s.query("SELECT rotation_days, members FROM schedule_layers WHERE org_id = $1 AND schedule_id = $2 AND kind = 'primary'", [a.orgId, schedule]));
    expect(after).toEqual({ rotation_days: 2, members: [...now.members].reverse() });
  });
});

describe('T-429: the handover of a schedule', () => {
  let schedule = '';
  const path = (): string => `/api/v1/schedules/${schedule}`;
  const stored = async (id = schedule): Promise<unknown> => {
    const [row] = await db.tenant(a.orgId, (s) =>
      s.query('SELECT handoff_dow, handoff_time::text AS handoff_time, extract(isodow FROM anchor_date)::int AS anchor_dow FROM schedules WHERE org_id = $1 AND id = $2', [a.orgId, id]),
    );
    return row;
  };
  const members = async (): Promise<string[]> => {
    const [row] = await db.tenant(a.orgId, (s) => s.query("SELECT members FROM schedule_layers WHERE org_id = $1 AND schedule_id = $2 AND kind = 'primary'", [a.orgId, schedule]));
    return (row as { members: string[] }).members;
  };
  const handoffAudits = (id = schedule): Promise<{ actorId: string | null; diff: unknown }[]> =>
    db.tenant(a.orgId, ({ models, transaction }) =>
      models.AuditLog.findAll({ where: { objectId: id, action: 'schedules.update' }, transaction }).then((rows) => rows.map((r) => ({ actorId: r.actorId, diff: r.diff }))),
    );
  /** Who the timeline puts on call over the next two weeks: the first stretch (now) and where it ends. */
  const ahead = async (): Promise<Seg[]> => {
    const from = Date.now();
    const t = (await call(`/api/v1/schedules/${schedule}/timeline?from=${iso(from)}&to=${iso(from + 14 * DAY)}`, viewer)).body as TimelineBody;
    return t.layers[0]?.segments ?? [];
  };
  const isTurnOf = (turned: readonly string[], list: readonly string[]): boolean =>
    turned.length === list.length && list.some((_, k) => list.every((_m, j) => turned[j] === list[(j + k) % list.length]));

  beforeAll(async () => {
    // three people weekly from a Monday 00:00 UTC (that lies ahead: the rotation counts back from it)
    const made = await call('/api/v1/schedules', e1, { method: 'POST', body: scheduleBody([e1.userId, e2.userId, owner.userId], { name: 'T-429' }) });
    expect(made.status).toBe(201);
    schedule = (made.body as { id: string }).id;
  });

  it('an engineer moves it: the day, the time and an anchor on the new weekday are stored; the person on call now stays; audited; others may not', async () => {
    const body = { handoff_dow: 5, handoff_time: '10:00', expected: { handoff_dow: 1, handoff_time: '00:00' } };
    expect((await call(path(), viewer, { method: 'PATCH', body })).status).toBe(403);
    expect(errorOf(await call(path(), limited, { method: 'PATCH', body }))['code']).toBe('env_scope_denied');
    expect((await call(path(), bOwner, { method: 'PATCH', body, org: b.orgId })).status).toBe(404);
    const list = await members();
    const [now] = await ahead();
    const saved = await call(path(), e2, { method: 'PATCH', body });
    expect(saved.status).toBe(200);
    expect(ScheduleView.safeParse(saved.body).success).toBe(true);
    expect(saved.body).toMatchObject({ id: schedule, handoff_dow: 5, handoff_time: '10:00' });
    expect(await stored()).toEqual({ handoff_dow: 5, handoff_time: '10:00:00', anchor_dow: 5 });
    const turned = await members();
    expect(isTurnOf(turned, list)).toBe(true);
    expect((saved.body as { layers: { members: string[] }[] }).layers[0]?.members).toEqual(turned);
    // the same person is on call now; the stretch ends at the first Friday 10:00 UTC after now, and the next one is the following person
    const [current, following] = await ahead();
    expect(current?.user_id).toBe(now?.user_id);
    const end = Date.parse(current?.ends_at ?? '');
    expect([new Date(end).getUTCDay(), new Date(end).getUTCHours(), end - Date.now() <= 7 * DAY]).toEqual([5, 10, true]);
    expect(following?.user_id).toBe(list[(list.indexOf(current?.user_id ?? '') + 1) % list.length]);
    const audits = await handoffAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: e2.userId, diff: { before: { handoff_dow: 1, handoff_time: '00:00' }, after: { handoff_dow: 5, handoff_time: '10:00' } } });
  });

  it('a stale version is 409 conflict at body.expected and writes nothing', async () => {
    const before = await stored();
    const list = await members();
    const stale = await call(path(), e1, { method: 'PATCH', body: { handoff_dow: 3, handoff_time: '09:00', expected: { handoff_dow: 1, handoff_time: '00:00' } } });
    expect(stale.status).toBe(409);
    expect(errorOf(stale)).toMatchObject({ code: 'conflict', field: 'body.expected' });
    expect([await stored(), await members()]).toEqual([before, list]);
  });

  it('two changes of one version at once: exactly one is stored (200), the other is 409 conflict; one audit entry', async () => {
    const read = { handoff_dow: 5, handoff_time: '10:00' };
    const before = (await handoffAudits()).length;
    const bodies = [{ handoff_dow: 3, handoff_time: '09:00', expected: read }, { handoff_dow: 7, handoff_time: '18:30', expected: read }];
    const answers = await Promise.all(bodies.map((body, i) => call(path(), i === 0 ? e1 : e2, { method: 'PATCH', body })));
    // without the schedule lock both would read the same version and both would write (200, 200)
    expect(answers.map((x) => x.status).sort()).toEqual([200, 409]);
    const loser = answers.find((x) => x.status === 409);
    expect(loser === undefined ? null : errorOf(loser)).toMatchObject({ code: 'conflict', field: 'body.expected' });
    const winner = bodies[answers.findIndex((x) => x.status === 200)];
    expect(await stored()).toEqual({ handoff_dow: winner?.handoff_dow, handoff_time: `${winner?.handoff_time ?? ''}:00`, anchor_dow: winner?.handoff_dow });
    expect((await handoffAudits()).length).toBe(before + 1);
  });

  it('a handover and a rotation order at once: the turned list is a turn of the order that won, never a lost order', async () => {
    const list = await members();
    const [row] = await db.tenant(a.orgId, (s) => s.query('SELECT handoff_dow, handoff_time::text AS handoff_time FROM schedules WHERE org_id = $1 AND id = $2', [a.orgId, schedule]));
    const read = row as { handoff_dow: number; handoff_time: string };
    const reversed = [...list].reverse();
    const [moved, order] = await Promise.all([
      call(path(), e1, { method: 'PATCH', body: { handoff_dow: 2, handoff_time: '06:00', expected: { handoff_dow: read.handoff_dow, handoff_time: read.handoff_time.slice(0, 5) } } }),
      call(`/api/v1/schedules/${schedule}/layers/primary`, e2, { method: 'PATCH', body: { members: reversed, expected_members: list } }),
    ]);
    expect(moved.status).toBe(200);
    const after = await members();
    if (order.status === 200) {
      // the order came first (the handover turned it), or the handover turned nothing and the order came second
      expect(isTurnOf(after, reversed)).toBe(true);
    } else {
      // the handover came first and turned the list: the order was edited on a version that is gone
      expect(errorOf(order)).toMatchObject({ code: 'conflict', field: 'body.expected_members' });
      expect(isTurnOf(after, list)).toBe(true);
    }
  });

  it('Q-40 on the moved schedule: a stored schedule without overlap whose move puts one person on both layers is 409 invalid_state; nothing written', async () => {
    // the review scenario shifted onto the real clock by whole minutes (UTC): anchor Fri 4 Jan 2030 10:00, now Wed 16 Jan 12:00, new Tue 10:00;
    // primary A, B, C weekly, reserve C, A, B three days behind; the move keeps B primary until Tue and hands the reserve to B on Fri
    const shift = Math.floor((Date.now() - Date.UTC(2030, 0, 16, 12)) / 60_000) * 60_000;
    const anchor = new Date(Date.UTC(2030, 0, 4, 10) + shift);
    const moved = new Date(Date.UTC(2030, 0, 8, 10) + shift);
    const clock = (d: Date): string => d.toISOString().slice(11, 16);
    const read = { handoff_dow: anchor.getUTCDay() || 7, handoff_time: clock(anchor) };
    const [pa, pb, pc] = [e1.userId, e2.userId, owner.userId];
    const made = await call('/api/v1/schedules', e1, {
      method: 'POST',
      body: scheduleBody([pa, pb, pc], {
        name: 'T-429 Q-40',
        anchor_date: anchor.toISOString().slice(0, 10),
        ...read,
        layers: [
          { kind: 'primary', rotation_days: 7, members: [pa, pb, pc], offset_days: 0, restrictions: null },
          { kind: 'secondary', rotation_days: 7, members: [pc, pa, pb], offset_days: 3, restrictions: null },
        ],
      }),
    });
    // the stored schedule passes Q-40 on creation (the same 120 days)
    expect(made.status).toBe(201);
    const id = (made.body as { id: string }).id;
    const layers = (): Promise<unknown> =>
      db.tenant(a.orgId, (s) => s.query('SELECT s.anchor_date::text AS anchor_date, l.kind, l.members FROM schedules s JOIN schedule_layers l ON l.org_id = s.org_id AND l.schedule_id = s.id WHERE s.org_id = $1 AND s.id = $2 ORDER BY l.kind', [a.orgId, id]));
    const [row, rows] = [await stored(id), await layers()];
    const refused = await call(`/api/v1/schedules/${id}`, e2, { method: 'PATCH', body: { handoff_dow: moved.getUTCDay() || 7, handoff_time: clock(moved), expected: read } });
    expect(refused.status).toBe(409);
    expect(errorOf(refused)).toMatchObject({ code: 'invalid_state', field: 'body.handoff_dow' });
    expect(String(errorOf(refused)['message'])).toContain('Q-40');
    expect([await stored(id), await layers(), await handoffAudits(id)]).toEqual([row, rows, []]);
    expect(row).toEqual({ ...read, handoff_time: `${read.handoff_time}:00`, anchor_dow: read.handoff_dow });
  });
});

describe('swap requests', () => {
  const week = (n: number): number => monday + n * 7 * DAY;
  let swapSchedule = '';
  let requestId = '';
  const range = (): { starts_at: string; ends_at: string } => ({ starts_at: iso(week(0) + DAY), ends_at: iso(week(0) + 2 * DAY) });
  const outboxOf = (id: string): Promise<Record<string, unknown>[]> =>
    db.tenant(a.orgId, async (s) => (await s.query("SELECT payload FROM outbox WHERE org_id = $1 AND payload->>'requestId' = $2 ORDER BY id", [a.orgId, id])).map((r) => r['payload'] as Record<string, unknown>));

  beforeAll(async () => {
    const made = await call('/api/v1/schedules', e1, { method: 'POST', body: { ...scheduleBody([e1.userId, e2.userId]), name: 'Swaps' } });
    expect(made.status).toBe(201);
    swapSchedule = (made.body as { id: string }).id;
  });

  it('a request: pending, audited, one outbox row for the recipient; a limited member may not ask', async () => {
    expect(errorOf(await call(`/api/v1/schedules/${swapSchedule}/swap-requests`, limited, { method: 'POST', body: { to_user_id: e2.userId, ...range() } }))['code']).toBe('env_scope_denied');
    const made = await call(`/api/v1/schedules/${swapSchedule}/swap-requests`, e1, { method: 'POST', body: { to_user_id: e2.userId, ...range() } });
    expect(made.status).toBe(201);
    requestId = (made.body as { id: string }).id;
    expect(made.body).toEqual({ id: requestId, schedule_id: swapSchedule, from_user_id: e1.userId, to_user_id: e2.userId, ...range(), status: 'pending', created_at: (made.body as { created_at: string }).created_at, decided_at: null });
    expect(Number.isFinite(Date.parse((made.body as { created_at: string }).created_at))).toBe(true);
    expect(SwapRequest.safeParse(made.body).success).toBe(true);
    expect(await outboxOf(requestId)).toEqual([
      { v: 1, source: 'oncall_swap', event: 'oncall.swap.requested', userId: e2.userId, requestId, scheduleId: swapSchedule, fromUserId: e1.userId, toUserId: e2.userId, startsAt: week(0) + DAY, endsAt: week(0) + 2 * DAY },
    ]);
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectId: requestId }, transaction }));
    expect(audit).toBe(1);
  });

  it('refusals of the request: an overlapping pending one, a shift that is not yours, a range that has started', async () => {
    const overlap = await call(`/api/v1/schedules/${swapSchedule}/swap-requests`, e1, {
      method: 'POST',
      body: { to_user_id: e2.userId, starts_at: iso(week(0) + DAY + 3_600_000), ends_at: iso(week(0) + DAY + 7_200_000) },
    });
    expect(errorOf(overlap)['code']).toBe('conflict');
    expect(String(errorOf(overlap)['message'])).toMatch(/^oncall\.swap\.overlaps_pending/);
    const notMine = await call(`/api/v1/schedules/${swapSchedule}/swap-requests`, e2, { method: 'POST', body: { to_user_id: e1.userId, ...range() } });
    expect(String(errorOf(notMine)['message'])).toMatch(/^oncall\.swap\.not_your_shift/);
    const started = await call(`/api/v1/schedules/${swapSchedule}/swap-requests`, e1, { method: 'POST', body: { to_user_id: e2.userId, starts_at: iso(Date.now() - DAY), ends_at: iso(week(0)) } });
    expect(errorOf(started)).toMatchObject({ code: 'validation_failed', field: 'body.starts_at' });
  });

  it('only the person asked accepts; a refused accept leaves no override and no more outbox rows; another company gets 404', async () => {
    const byRequester = await call(`/api/v1/swap-requests/${requestId}/accept`, e1, { method: 'POST' });
    expect(errorOf(byRequester)['code']).toBe('forbidden');
    expect((await call(`/api/v1/swap-requests/${requestId}/accept`, limited, { method: 'POST' })).status).toBe(403);
    expect((await call(`/api/v1/swap-requests/${requestId}/accept`, bOwner, { method: 'POST', org: b.orgId })).status).toBe(404);
    expect(await outboxOf(requestId)).toHaveLength(1);
    const overrides = await call(`/api/v1/schedules/${swapSchedule}/overrides?from=${iso(week(0))}&to=${iso(week(1))}`, viewer);
    expect(overrides.body).toEqual([]);
  });

  it('the accept: status, an override of kind swap, rows for both people, audited, the timeline changes; a second accept is refused', async () => {
    const accepted = await call(`/api/v1/swap-requests/${requestId}/accept`, e2, { method: 'POST' });
    expect(accepted).toMatchObject({ status: 200, body: { id: requestId, status: 'accepted' } });
    const [row] = await db.tenant(a.orgId, (s) => s.query('SELECT status, decided_at IS NOT NULL AS decided FROM swap_requests WHERE id = $1', [requestId]));
    expect(row).toEqual({ status: 'accepted', decided: true });
    const overrides = (await call(`/api/v1/schedules/${swapSchedule}/overrides?from=${iso(week(0))}&to=${iso(week(1))}`, viewer)).body as Record<string, unknown>[];
    expect(overrides).toHaveLength(1);
    expect(overrides[0]).toMatchObject({ kind: 'swap', swap_request_id: requestId, user_id: e2.userId, created_by: e2.userId, ...range() });
    expect((await outboxOf(requestId)).map((p) => [p['event'], p['userId']])).toEqual([
      ['oncall.swap.requested', e2.userId],
      ['oncall.swap.accepted', e1.userId],
      ['oncall.swap.accepted', e2.userId],
    ]);
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectId: requestId }, transaction }));
    expect(audit).toBe(2);
    const t = (await call(`/api/v1/schedules/${swapSchedule}/timeline?from=${iso(week(0))}&to=${iso(week(1))}`, viewer)).body as TimelineBody;
    expect(t.layers[0]?.segments.map((x) => [x.user_id, x.source])).toEqual([
      [e1.userId, 'layer'],
      [e2.userId, 'override'],
      [e1.userId, 'layer'],
    ]);
    const again = await call(`/api/v1/swap-requests/${requestId}/accept`, e2, { method: 'POST' });
    expect(errorOf(again)['code']).toBe('invalid_state');
    expect(String(errorOf(again)['message'])).toMatch(/^oncall\.swap\.already_handled/);
    expect(await outboxOf(requestId)).toHaveLength(3);
  });

  it('a pending request whose shift has started is expired, never accepted', async () => {
    const old = uuidv7();
    await db.tenant(a.orgId, (s) =>
      s.query('INSERT INTO swap_requests (org_id, id, schedule_id, from_user_id, to_user_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
        a.orgId,
        old,
        swapSchedule,
        e1.userId,
        e2.userId,
        new Date(Date.now() - 3_600_000),
        new Date(Date.now() + 3_600_000),
      ]),
    );
    const expired = await call(`/api/v1/swap-requests/${old}/accept`, e2, { method: 'POST' });
    expect(errorOf(expired)['code']).toBe('invalid_state');
    expect(String(errorOf(expired)['message'])).toMatch(/^oncall\.swap\.expired/);
    // neither declined nor cancelled once its shift started: the worker's sweep expires it
    for (const [verb, who] of [['decline', e2], ['cancel', e1]] as const) {
      const late = await call(`/api/v1/swap-requests/${old}/${verb}`, who, { method: 'POST' });
      expect(String(errorOf(late)['message']), verb).toMatch(/^oncall\.swap\.expired/);
    }
    const [row] = await db.tenant(a.orgId, (s) => s.query('SELECT status FROM swap_requests WHERE id = $1', [old]));
    expect(row).toEqual({ status: 'pending' });
    expect(await outboxOf(old)).toEqual([]);
  });

  describe('decline and cancel (T-261)', () => {
    /** A request of e1 (on call in week 2) to e2 for one day of that week. */
    const ask = async (day: number): Promise<string> => {
      const made = await call(`/api/v1/schedules/${swapSchedule}/swap-requests`, e1, { method: 'POST', body: { to_user_id: e2.userId, starts_at: iso(week(2) + day * DAY), ends_at: iso(week(2) + (day + 1) * DAY) } });
      expect(made.status).toBe(201);
      return (made.body as { id: string }).id;
    };
    const statusOf = async (id: string): Promise<unknown> => (await db.tenant(a.orgId, (s) => s.query('SELECT status, decided_at IS NOT NULL AS decided FROM swap_requests WHERE id = $1', [id])))[0];
    const auditsOf = (id: string): Promise<number> => db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectId: id }, transaction }));

    it('decline: only the person asked; declined and decided, the person who asked is told, audited; then nothing more can happen to it', async () => {
      const id = await ask(1);
      const byRequester = await call(`/api/v1/swap-requests/${id}/decline`, e1, { method: 'POST' });
      expect([byRequester.status, String(errorOf(byRequester)['message'])]).toEqual([403, expect.stringMatching(/^oncall\.swap\.not_recipient/)]);
      // the owner of the company is no party to it either (the narrowest rule, owner question)
      expect((await call(`/api/v1/swap-requests/${id}/decline`, owner, { method: 'POST' })).status).toBe(403);
      expect((await call(`/api/v1/swap-requests/${id}/decline`, viewer, { method: 'POST' })).status).toBe(403);
      expect(errorOf(await call(`/api/v1/swap-requests/${id}/decline`, limited, { method: 'POST' }))['code']).toBe('env_scope_denied');
      expect((await call(`/api/v1/swap-requests/${id}/decline`, bOwner, { method: 'POST', org: b.orgId })).status).toBe(404);
      expect((await call(`/api/v1/swap-requests/${uuidv7()}/decline`, e2, { method: 'POST' })).status).toBe(404);
      expect(await statusOf(id)).toEqual({ status: 'pending', decided: false });

      const declined = await call(`/api/v1/swap-requests/${id}/decline`, e2, { method: 'POST' });
      expect(declined.status).toBe(200);
      expect(SwapRequest.safeParse(declined.body).success).toBe(true);
      expect(declined.body).toMatchObject({ id, status: 'declined', from_user_id: e1.userId, to_user_id: e2.userId });
      expect(Number.isFinite(Date.parse(String((declined.body as { decided_at: unknown }).decided_at)))).toBe(true);
      expect(await statusOf(id)).toEqual({ status: 'declined', decided: true });
      expect((await outboxOf(id)).map((p) => [p['event'], p['userId']])).toEqual([
        ['oncall.swap.requested', e2.userId],
        ['oncall.swap.declined', e1.userId],
      ]);
      expect(await auditsOf(id)).toBe(2);
      for (const [verb, who] of [['decline', e2], ['cancel', e1], ['accept', e2]] as const) {
        const again = await call(`/api/v1/swap-requests/${id}/${verb}`, who, { method: 'POST' });
        expect([again.status, String(errorOf(again)['message'])], verb).toEqual([409, expect.stringMatching(/^oncall\.swap\.already_handled/)]);
      }
      expect(await outboxOf(id)).toHaveLength(2);
      expect(await auditsOf(id)).toBe(2);
      // no override came of it
      const overrides = (await call(`/api/v1/schedules/${swapSchedule}/overrides?from=${iso(week(2))}&to=${iso(week(3))}`, viewer)).body as unknown[];
      expect(overrides).toEqual([]);
    });

    it('cancel: only the person who asked; the person asked is told; the range is free for a new request', async () => {
      const id = await ask(3);
      const byRecipient = await call(`/api/v1/swap-requests/${id}/cancel`, e2, { method: 'POST' });
      expect([byRecipient.status, String(errorOf(byRecipient)['message'])]).toEqual([403, expect.stringMatching(/^oncall\.swap\.not_requester/)]);
      const overlapping = await call(`/api/v1/schedules/${swapSchedule}/swap-requests`, e1, { method: 'POST', body: { to_user_id: e2.userId, starts_at: iso(week(2) + 3 * DAY), ends_at: iso(week(2) + 4 * DAY) } });
      expect(errorOf(overlapping)['code']).toBe('conflict');
      const cancelled = await call(`/api/v1/swap-requests/${id}/cancel`, e1, { method: 'POST' });
      expect(cancelled).toMatchObject({ status: 200, body: { id, status: 'cancelled' } });
      expect(await statusOf(id)).toEqual({ status: 'cancelled', decided: true });
      expect((await outboxOf(id)).map((p) => [p['event'], p['userId']])).toEqual([
        ['oncall.swap.requested', e2.userId],
        ['oncall.swap.cancelled', e2.userId],
      ]);
      expect(await auditsOf(id)).toBe(2);
      // a cancelled request blocks nothing
      expect((await call(`/api/v1/schedules/${swapSchedule}/swap-requests`, e1, { method: 'POST', body: { to_user_id: e2.userId, starts_at: iso(week(2) + 3 * DAY), ends_at: iso(week(2) + 4 * DAY) } })).status).toBe(201);
    });

    it('a repeated decline with the same Idempotency-Key gets the stored answer: one change, one outbox row, one audit entry', async () => {
      const id = await ask(5);
      const key = randomUUID();
      const first = await call(`/api/v1/swap-requests/${id}/decline`, e2, { method: 'POST', key });
      const second = await call(`/api/v1/swap-requests/${id}/decline`, e2, { method: 'POST', key });
      expect(first.status).toBe(200);
      expect(second).toEqual(first);
      expect(await outboxOf(id)).toHaveLength(2);
      expect(await auditsOf(id)).toBe(2);
      // a new key is a new request: refused as handled
      expect((await call(`/api/v1/swap-requests/${id}/decline`, e2, { method: 'POST', key: randomUUID() })).status).toBe(409);
    });

    it('a decline and an accept at once: exactly one wins; declined means no override', async () => {
      const id = await ask(6);
      const answers = await Promise.all([
        call(`/api/v1/swap-requests/${id}/decline`, e2, { method: 'POST' }),
        call(`/api/v1/swap-requests/${id}/accept`, e2, { method: 'POST' }),
      ]);
      expect(answers.map((x) => x.status).sort()).toEqual([200, 409]);
      const [row] = await db.tenant(a.orgId, (s) => s.query('SELECT status FROM swap_requests WHERE id = $1', [id]));
      const overrides = await db.tenant(a.orgId, (s) => s.query('SELECT id FROM schedule_overrides WHERE org_id = $1 AND swap_id = $2', [a.orgId, id]));
      expect(overrides).toHaveLength((row as { status: string }).status === 'accepted' ? 1 : 0);
      expect(['accepted', 'declined']).toContain((row as { status: string }).status);
    });
  });

  describe('the person asked limited to some environments (Q-58, T-469)', () => {
    // A schedule where the limited engineer is in the rotation (e1 on call in week 0); e1 asks them for single days of week 0.
    let limitedSchedule = '';
    let otherLimited: Person;
    const day = (n: number): { starts_at: string; ends_at: string } => ({ starts_at: iso(week(0) + n * DAY), ends_at: iso(week(0) + (n + 1) * DAY) });
    const ask = async (n: number): Promise<string> => {
      const made = await call(`/api/v1/schedules/${limitedSchedule}/swap-requests`, e1, { method: 'POST', body: { to_user_id: limited.userId, ...day(n) } });
      expect(made.status).toBe(201);
      return (made.body as { id: string }).id;
    };
    const rowOf = async (id: string): Promise<unknown> => (await db.tenant(a.orgId, (s) => s.query('SELECT status, decided_at IS NOT NULL AS decided FROM swap_requests WHERE id = $1', [id])))[0];
    const overridesOf = (id: string): Promise<Record<string, unknown>[]> =>
      db.tenant(a.orgId, (s) => s.query('SELECT user_id, created_by, kind FROM schedule_overrides WHERE org_id = $1 AND swap_id = $2', [a.orgId, id]));
    const auditsOf = (id: string): Promise<number> => db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectId: id }, transaction }));

    beforeAll(async () => {
      otherLimited = await createPerson(db);
      await addMember(db, a, otherLimited, 'engineer', [a.envId]);
      const made = await call('/api/v1/schedules', e1, { method: 'POST', body: { ...scheduleBody([e1.userId, limited.userId, otherLimited.userId]), name: 'Swaps of a limited member' } });
      expect(made.status).toBe(201);
      limitedSchedule = (made.body as { id: string }).id;
    });

    it('others are refused before anything happens: a limited member 403 env_scope_denied (also for no such request), an unlimited one not_recipient', async () => {
      const id = await ask(1);
      const missing = uuidv7();
      for (const verb of ['accept', 'decline'] as const) {
        const other = await call(`/api/v1/swap-requests/${id}/${verb}`, otherLimited, { method: 'POST' });
        const none = await call(`/api/v1/swap-requests/${missing}/${verb}`, otherLimited, { method: 'POST' });
        expect([other.status, errorOf(other)['code']], verb).toEqual([403, 'env_scope_denied']);
        // no oracle: a request addressed to another and none at all look the same
        expect(none, verb).toEqual(other);
        // the limited person asked of another request learns nothing about a missing one either
        expect(errorOf(await call(`/api/v1/swap-requests/${missing}/${verb}`, limited, { method: 'POST' }))['code'], verb).toBe('env_scope_denied');
        const unlimited = await call(`/api/v1/swap-requests/${id}/${verb}`, e2, { method: 'POST' });
        expect([unlimited.status, String(errorOf(unlimited)['message'])], verb).toEqual([403, expect.stringMatching(/^oncall\.swap\.not_recipient/)]);
        expect((await call(`/api/v1/swap-requests/${missing}/${verb}`, e2, { method: 'POST' })).status, verb).toBe(404);
      }
      // the person asked may not cancel, a limited member may not ask (both stay schedules.manage)
      expect(errorOf(await call(`/api/v1/swap-requests/${id}/cancel`, limited, { method: 'POST' }))['code']).toBe('env_scope_denied');
      expect(errorOf(await call(`/api/v1/schedules/${limitedSchedule}/swap-requests`, limited, { method: 'POST', body: { to_user_id: e1.userId, ...day(9) } }))['code']).toBe('env_scope_denied');
      expect(await rowOf(id)).toEqual({ status: 'pending', decided: false });
      expect(await overridesOf(id)).toEqual([]);
      expect((await outboxOf(id)).map((p) => p['event'])).toEqual(['oncall.swap.requested']);
      expect(await auditsOf(id)).toBe(1);
    });

    it('the limited person asked accepts: accepted, an override of kind swap is theirs, both are told, audited; then it is final (409)', async () => {
      const id = await ask(2);
      const accepted = await call(`/api/v1/swap-requests/${id}/accept`, limited, { method: 'POST' });
      expect(accepted).toMatchObject({ status: 200, body: { id, status: 'accepted', from_user_id: e1.userId, to_user_id: limited.userId } });
      expect(SwapRequest.safeParse(accepted.body).success).toBe(true);
      expect(await rowOf(id)).toEqual({ status: 'accepted', decided: true });
      expect(await overridesOf(id)).toEqual([{ user_id: limited.userId, created_by: limited.userId, kind: 'swap' }]);
      expect((await outboxOf(id)).map((p) => [p['event'], p['userId']])).toEqual([
        ['oncall.swap.requested', limited.userId],
        ['oncall.swap.accepted', e1.userId],
        ['oncall.swap.accepted', limited.userId],
      ]);
      expect(await auditsOf(id)).toBe(2);
      const t = (await call(`/api/v1/schedules/${limitedSchedule}/timeline?from=${iso(week(0) + 2 * DAY)}&to=${iso(week(0) + 3 * DAY)}`, limited)).body as TimelineBody;
      expect(t.layers[0]?.segments.map((x) => [x.user_id, x.source])).toEqual([[limited.userId, 'override']]);
      for (const verb of ['accept', 'decline'] as const) {
        const again = await call(`/api/v1/swap-requests/${id}/${verb}`, limited, { method: 'POST' });
        expect([again.status, errorOf(again)['code'], String(errorOf(again)['message'])], verb).toEqual([409, 'invalid_state', expect.stringMatching(/^oncall\.swap\.already_handled/)]);
      }
      expect(await outboxOf(id)).toHaveLength(3);
      expect(await auditsOf(id)).toBe(2);
    });

    it('the limited person asked declines: declined, no override, the timeline unchanged, the person who asked is told; then it is final (409)', async () => {
      const id = await ask(4);
      const declined = await call(`/api/v1/swap-requests/${id}/decline`, limited, { method: 'POST' });
      expect(declined).toMatchObject({ status: 200, body: { id, status: 'declined', to_user_id: limited.userId } });
      expect(await rowOf(id)).toEqual({ status: 'declined', decided: true });
      expect(await overridesOf(id)).toEqual([]);
      const t = (await call(`/api/v1/schedules/${limitedSchedule}/timeline?from=${iso(week(0) + 4 * DAY)}&to=${iso(week(0) + 5 * DAY)}`, limited)).body as TimelineBody;
      expect(t.layers[0]?.segments.map((x) => [x.user_id, x.source])).toEqual([[e1.userId, 'layer']]);
      expect((await outboxOf(id)).map((p) => [p['event'], p['userId']])).toEqual([
        ['oncall.swap.requested', limited.userId],
        ['oncall.swap.declined', e1.userId],
      ]);
      expect(await auditsOf(id)).toBe(2);
      for (const verb of ['accept', 'decline'] as const) {
        const again = await call(`/api/v1/swap-requests/${id}/${verb}`, limited, { method: 'POST' });
        expect([again.status, errorOf(again)['code']], verb).toEqual([409, 'invalid_state']);
      }
      expect(await overridesOf(id)).toEqual([]);
      expect(await auditsOf(id)).toBe(2);
    });
  });
});

describe('GET /me/swap-requests (T-261)', () => {
  let c: Company;
  let cOwner: Person;
  let p1: Person;
  let p2: Person;
  let lim: Person;
  let schedule = '';
  /** In creation order; rows of one transaction share created_at, so their order is by id alone. */
  const rows: { id: string; from: string; to: string }[] = [];
  type PageBody = { items: { id: string; status: string; from_user_id: string; to_user_id: string; created_at: string }[]; next_cursor: string | null };
  const list = async (who: Person, query = '', org?: string): Promise<{ status: number; body: unknown }> => call(`/api/v1/me/swap-requests${query}`, who, { org: org ?? c.orgId });

  /** Every page of the list, following the cursor. */
  const all = async (who: Person, query: string): Promise<string[]> => {
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const sep = query === '' ? '?' : '&';
      const answer = await list(who, `${query}${cursor === null ? '' : `${sep}cursor=${encodeURIComponent(cursor)}`}`);
      expect(answer.status).toBe(200);
      expect(z.safeParse(meSwapRequests.response, answer.body).success).toBe(true);
      const body = answer.body as PageBody;
      ids.push(...body.items.map((i) => i.id));
      cursor = body.next_cursor;
      if (cursor === null) return ids;
    }
    throw new Error('the list never ended');
  };

  const insert = (list: readonly (readonly [Person, Person])[]): Promise<unknown> =>
    db.tenant(c.orgId, async (s) => {
      for (const [from, to] of list) {
        const id = uuidv7();
        rows.push({ id, from: from.userId, to: to.userId });
        await s.query('INSERT INTO swap_requests (org_id, id, schedule_id, from_user_id, to_user_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
          c.orgId,
          id,
          schedule,
          from.userId,
          to.userId,
          new Date(monday + 7 * DAY),
          new Date(monday + 8 * DAY),
        ]);
      }
    });

  /** Newest first: the later transaction first, of one transaction the greater id first. */
  const expected = (keep: (r: { from: string; to: string }) => boolean, batches: readonly number[]): string[] => {
    const out: string[] = [];
    let start = 0;
    const groups = batches.map((n) => {
      const g = rows.slice(start, start + n);
      start += n;
      return g;
    });
    for (const g of groups.reverse()) out.push(...g.filter(keep).map((r) => r.id).sort().reverse());
    return out;
  };
  const BATCHES = [3, 4, 2];

  beforeAll(async () => {
    cOwner = await createPerson(db);
    c = await createCompany(db, cOwner);
    [p1, p2, lim] = await Promise.all([createPerson(db), createPerson(db), createPerson(db)]);
    await addMember(db, c, p1, 'engineer');
    await addMember(db, c, p2, 'viewer');
    await addMember(db, c, lim, 'viewer', [c.envId]);
    const made = await call('/api/v1/schedules', cOwner, { method: 'POST', org: c.orgId, body: scheduleBody([p1.userId, p2.userId, lim.userId]) });
    expect(made.status).toBe(201);
    schedule = (made.body as { id: string }).id;
    // three transactions: three distinct created_at, ties inside each
    await insert([[p1, p2], [p2, p1], [p1, lim]]);
    await insert([[lim, p1], [p1, p2], [cOwner, p2], [p2, p1]]);
    await insert([[p1, p2], [p2, lim]]);
    // statuses as the API and the worker leave them
    await db.tenant(c.orgId, (s) => s.query("UPDATE swap_requests SET status = 'declined', decided_at = now() WHERE id = ANY ($1::uuid[])", [[rows[0]?.id, rows[4]?.id]]));
    await db.tenant(c.orgId, (s) => s.query("UPDATE swap_requests SET status = 'expired', decided_at = now() WHERE id = $1", [rows[8]?.id]));
  });

  it('the person’s own requests, asked and asking, newest first, every one once across pages of every size', async () => {
    const mine = (r: { from: string; to: string }): boolean => r.from === p1.userId || r.to === p1.userId;
    const want = expected(mine, BATCHES);
    expect(want).toHaveLength(7);
    for (const limit of [1, 2, 3, 7, 200]) expect(await all(p1, `?limit=${String(limit)}`), `limit ${String(limit)}`).toEqual(want);
    const first = (await list(p1, '?limit=7')).body as PageBody;
    expect(first.next_cursor).toBeNull();
    const short = (await list(p1, '?limit=6')).body as PageBody;
    expect(short.items).toHaveLength(6);
    expect(short.next_cursor).not.toBeNull();
    // the default page is 50
    expect(((await list(p1)).body as PageBody).items).toHaveLength(7);
    expect(((await list(p1)).body as PageBody).items[0]).toMatchObject({ id: want[0], status: 'pending', decided_at: null, from_user_id: p1.userId, to_user_id: p2.userId });
  });

  it('direction and status narrow the list; the filters and the page condition combine', async () => {
    expect(await all(p1, '?direction=incoming&limit=1')).toEqual(expected((r) => r.to === p1.userId, BATCHES));
    expect(await all(p1, '?direction=outgoing&limit=2')).toEqual(expected((r) => r.from === p1.userId, BATCHES));
    const declined = await all(p1, '?status=declined&limit=1');
    expect(declined).toEqual([rows[4]?.id, rows[0]?.id]);
    expect(await all(p1, '?status=declined&direction=incoming')).toEqual([]);
    expect(await all(p1, '?status=expired')).toEqual([]);
    expect(await all(p2, '?status=expired')).toEqual([rows[8]?.id]);
    expect(await all(p1, '?status=accepted')).toEqual([]);
  });

  it('a viewer, a member limited to some environments and the owner each see their own only', async () => {
    expect(await all(p2, '')).toEqual(expected((r) => r.from === p2.userId || r.to === p2.userId, BATCHES));
    expect(await all(lim, '')).toEqual(expected((r) => r.from === lim.userId || r.to === lim.userId, BATCHES));
    expect(await all(cOwner, '')).toEqual([rows[5]?.id]);
  });

  it('another company: a stranger is refused; the same person in another company sees none of these', async () => {
    expect((await list(bOwner)).status).toBe(404);
    await addMember(db, b, p1, 'engineer');
    const there = await list(p1, '', b.orgId);
    expect(there).toEqual({ status: 200, body: { items: [], next_cursor: null } });
  });

  it('a cursor that is not one the server made is refused at its field; so are an unknown filter and a bad limit', async () => {
    for (const query of ['?cursor=not-a-cursor', `?cursor=${Buffer.from('2030-01-01T00:00:00.000Z|x').toString('base64url')}`, '?status=open', '?limit=0', '?limit=201', '?user_id=x']) {
      const refused = await list(p1, query);
      expect(refused.status, query).toBe(400);
      expect(errorOf(refused)['code'], query).toBe('validation_failed');
    }
    expect(errorOf(await list(p1, '?cursor=not-a-cursor'))['field']).toBe('query.cursor');
  });
});

describe('escalation policies and simulate', () => {
  const week = (n: number): number => monday + n * 7 * DAY;
  let devEnv = '';
  let prodService = '';
  let devService = '';
  let schedule = '';
  let emptySchedule = '';
  let leaver2: Person;
  let limitedAdmin: Person;
  let policyId = '';
  type PolicyBody = { id: string; version: number; steps: { position: number; delay_min: number; targets: unknown[] }[]; bindings: { service_id: string | null }[] };

  const policyBody = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    name: 'Default',
    repeat_times: 1,
    repeat_pause_min: 10,
    steps: [
      { delay_min: 5, targets: [{ type: 'schedule', id: schedule, layer: 'primary' }] },
      { delay_min: 0, targets: [{ type: 'user', id: owner.userId }] },
    ],
    bindings: [
      { service_id: prodService, check_kind: null, severity: 'critical' },
      { service_id: devService, check_kind: null, severity: null },
      { service_id: null, check_kind: 'http', severity: null },
    ],
    ...extra,
  });

  beforeAll(async () => {
    devEnv = uuidv7();
    prodService = uuidv7();
    devService = uuidv7();
    await db.tenant(a.orgId, async ({ models, transaction }) => {
      await models.Environment.create({ orgId: a.orgId, id: devEnv, name: 'Development', key: 'development', oncallEnabled: false }, { transaction });
      await models.Service.create({ orgId: a.orgId, id: prodService, name: 'api', type: 'server' }, { transaction });
      await models.Service.create({ orgId: a.orgId, id: devService, name: 'sandbox', type: 'server' }, { transaction });
      await models.ServiceEnv.create({ orgId: a.orgId, serviceId: prodService, envId: a.envId }, { transaction });
      await models.ServiceEnv.create({ orgId: a.orgId, serviceId: devService, envId: devEnv }, { transaction });
    });
    leaver2 = await createPerson(db);
    limitedAdmin = await createPerson(db);
    await addMember(db, a, leaver2, 'engineer');
    await addMember(db, a, limitedAdmin, 'admin', [a.envId]);
    const s1 = await call('/api/v1/schedules', e1, { method: 'POST', body: { ...scheduleBody([e1.userId, e2.userId]), name: 'Policies' } });
    const s2 = await call('/api/v1/schedules', e1, { method: 'POST', body: { ...scheduleBody([leaver2.userId]), name: 'Empty soon' } });
    expect([s1.status, s2.status]).toEqual([201, 201]);
    schedule = (s1.body as { id: string }).id;
    emptySchedule = (s2.body as { id: string }).id;
  });

  it('create: version 1, the answer of the contract (also as the web reads it), audited; viewers and limited members may not', async () => {
    expect((await call('/api/v1/escalation-policies', viewer, { method: 'POST', body: policyBody() })).status).toBe(403);
    expect(errorOf(await call('/api/v1/escalation-policies', limited, { method: 'POST', body: policyBody() }))['code']).toBe('env_scope_denied');
    const made = await call('/api/v1/escalation-policies', e1, { method: 'POST', body: policyBody() });
    expect(made.status).toBe(201);
    const p = made.body as PolicyBody;
    policyId = p.id;
    expect(p).toMatchObject({ version: 1, repeat_times: 1, repeat_pause_min: 10, steps: [{ position: 0, delay_min: 5 }, { position: 1, delay_min: 0 }] });
    expect(p.bindings).toHaveLength(3);
    expect(toClient(Policy).safeParse(made.body).success).toBe(true);
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectId: policyId }, transaction }));
    expect(audit).toBe(1);
  });

  it('refusals: a duplicate binding, an unknown service, a person who is no member, a last-but-one level without delay', async () => {
    const twice = { service_id: prodService, check_kind: null, severity: 'critical' };
    expect(errorOf(await call('/api/v1/escalation-policies', e1, { method: 'POST', body: policyBody({ bindings: [twice, twice] }) }))).toMatchObject({
      code: 'validation_failed',
      field: 'body.bindings[1]',
    });
    const foreign = await call('/api/v1/escalation-policies', e1, { method: 'POST', body: policyBody({ bindings: [{ service_id: uuidv7(), check_kind: null, severity: null }] }) });
    expect(errorOf(foreign)).toMatchObject({ code: 'validation_failed', field: 'body.bindings[0].service_id' });
    const stranger = await createPerson(db);
    const steps = [{ delay_min: 0, targets: [{ type: 'user', id: stranger.userId }] }, { delay_min: 0, targets: [{ type: 'user', id: owner.userId }] }];
    const refused = await call('/api/v1/escalation-policies', e1, { method: 'POST', body: policyBody({ steps }) });
    expect(errorOf(refused)).toMatchObject({ code: 'validation_failed', field: 'body.steps[0].delay_min' });
    const unknown = await call('/api/v1/escalation-policies', e1, { method: 'POST', body: policyBody({ steps: [{ delay_min: 0, targets: [{ type: 'user', id: stranger.userId }] }] }) });
    expect(errorOf(unknown)).toMatchObject({ code: 'validation_failed', field: 'body.steps[0].targets[0].id' });
    expect(await db.tenant(a.orgId, (s) => s.query('SELECT count(*)::int AS n FROM escalation_policies'))).toEqual([{ n: 1 }]);
  });

  it('list: everyone sees the policy; a limited member only the bindings of services they can see (Q-51)', async () => {
    const all = (await call('/api/v1/escalation-policies', viewer)).body as PolicyBody[];
    // bindings come in no particular order (the contract says none)
    const ids = (p: PolicyBody): (string | null)[] => p.bindings.map((x) => x.service_id).sort((x, y) => String(x).localeCompare(String(y)));
    const sorted = (list: (string | null)[]): (string | null)[] => [...list].sort((x, y) => String(x).localeCompare(String(y)));
    expect(all.map(ids)).toEqual([sorted([prodService, devService, null])]);
    const narrowed = (await call('/api/v1/escalation-policies', limited)).body as PolicyBody[];
    expect(narrowed.map(ids)).toEqual([sorted([prodService, null])]);
  });

  it('T-238: an archived environment grants nothing: its bindings are hidden, a scope of it alone is refused by the pipeline', async () => {
    const ids = (p: PolicyBody): (string | null)[] => p.bindings.map((x) => x.service_id).sort((x, y) => String(x).localeCompare(String(y)));
    const sorted = (list: (string | null)[]): (string | null)[] => [...list].sort((x, y) => String(x).localeCompare(String(y)));
    const mixed = await createPerson(db);
    const archivedOnly = await createPerson(db);
    await addMember(db, a, mixed, 'viewer', [a.envId, devEnv]);
    await addMember(db, a, archivedOnly, 'viewer', [devEnv]);
    // Before the archive the development environment shows its binding.
    expect(((await call('/api/v1/escalation-policies', mixed)).body as PolicyBody[]).map(ids)).toEqual([sorted([prodService, devService, null])]);
    const archive = (archivedAt: Date | null) => db.tenant(a.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt }, { where: { id: devEnv }, transaction }));
    await archive(new Date());
    try {
      // The pipeline reads the live environments only (companyEnvIdsOf), in SQL.
      expect(await db.tenant(a.orgId, (t) => companyEnvIdsOf(t))).not.toContain(devEnv);
      expect(await db.tenant(a.orgId, (t) => companyEnvIdsOf(t))).toContain(a.envId);
      for (const path of ['/api/v1/escalation-policies', '/api/v1/schedules']) {
        const refused = await call(path, archivedOnly);
        expect(refused.status, path).toBe(403);
        expect(errorOf(refused)['code']).toBe('env_scope_denied');
      }
      // A scope of an archived and a live environment is a scope of the live one: the binding of the archived one is hidden.
      expect(((await call('/api/v1/escalation-policies', mixed)).body as PolicyBody[]).map(ids)).toEqual([sorted([prodService, null])]);
    } finally {
      await archive(null);
    }
    expect((await call('/api/v1/escalation-policies', archivedOnly)).status).toBe(200);
  });

  it('PATCH: the version grows by one every time; steps and bindings are replaced only when given; another company gets 404', async () => {
    const renamed = await call(`/api/v1/escalation-policies/${policyId}`, e1, { method: 'PATCH', body: { name: 'Renamed' } });
    expect(renamed).toMatchObject({ status: 200, body: { name: 'Renamed', version: 2 } });
    expect((renamed.body as PolicyBody).steps).toHaveLength(2);
    expect((renamed.body as PolicyBody).bindings).toHaveLength(3);
    const replaced = await call(`/api/v1/escalation-policies/${policyId}`, e1, {
      method: 'PATCH',
      body: { steps: [{ delay_min: 0, targets: [{ type: 'user', id: e2.userId }] }], bindings: [] },
    });
    expect(replaced).toMatchObject({ status: 200, body: { version: 3, steps: [{ position: 0, delay_min: 0, targets: [{ type: 'user', id: e2.userId }] }], bindings: [] } });
    const rows = await db.tenant(a.orgId, async (s) => [
      (await s.query('SELECT count(*)::int AS n FROM policy_steps WHERE policy_id = $1', [policyId]))[0],
      (await s.query('SELECT count(*)::int AS n FROM policy_bindings WHERE policy_id = $1', [policyId]))[0],
    ]);
    expect(rows).toEqual([{ n: 1 }, { n: 0 }]);
    const empty = await call(`/api/v1/escalation-policies/${policyId}`, e1, { method: 'PATCH', body: {} });
    expect(empty).toMatchObject({ status: 200, body: { version: 4 } });
    expect((await call(`/api/v1/escalation-policies/${policyId}`, bOwner, { method: 'PATCH', body: { name: 'x' }, org: b.orgId })).status).toBe(404);
    expect(errorOf(await call(`/api/v1/escalation-policies/${policyId}`, limited, { method: 'PATCH', body: { name: 'x' } }))['code']).toBe('env_scope_denied');
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectId: policyId }, transaction }));
    expect(audit).toBe(4);
    await call(`/api/v1/escalation-policies/${policyId}`, e1, { method: 'PATCH', body: { steps: policyBody()['steps'] } });
  });

  it('simulation substitutes a vacationing schedule member only for affected steps', async () => {
    const made = await call('/api/v1/vacations', e1, { method: 'POST', body: { user_id: e1.userId, starts_at: iso(monday), ends_at: iso(monday + 15 * 60_000) } });
    expect(made.status).toBe(201);
    const answer = await call('/api/v1/escalation-policies/' + policyId + '/simulate', viewer, { method: 'POST', body: { start_at: iso(monday) } });
    expect(answer.body).toMatchObject([
      { recipients: [{ user_id: e2.userId }] }, { recipients: [{ user_id: owner.userId }] },
      { recipients: [{ user_id: e1.userId }] }, { recipients: [{ user_id: owner.userId }] },
    ]);
    await call('/api/v1/vacations/' + (made.body as { id: string }).id, e1, { method: 'DELETE' });
  });

  it('simulate: when and who, the shape the web R2 reads, critical by default; a limited member may ask; another company gets 404', async () => {
    const answer = await call(`/api/v1/escalation-policies/${policyId}/simulate`, limited, { method: 'POST', body: { start_at: iso(week(0)) } });
    expect(answer.status).toBe(200);
    expect(toClient(SimulateResponse).safeParse(answer.body).success).toBe(true);
    expect(SimulateView.safeParse(answer.body).success).toBe(true);
    const steps = answer.body as { at: string; targets: unknown[]; cycle: number; level: number; offset_min: number; recipients: Record<string, unknown>[] }[];
    expect(steps.map((x) => [x.at, x.cycle, x.level, x.offset_min])).toEqual([
      [iso(week(0)), 0, 1, 0],
      [iso(week(0) + 5 * 60_000), 0, 2, 5],
      [iso(week(0) + 15 * 60_000), 1, 1, 15],
      [iso(week(0) + 20 * 60_000), 1, 2, 20],
    ]);
    expect(steps[0]?.targets).toEqual([{ type: 'schedule', id: schedule, layer: 'primary' }]);
    expect(steps[0]?.recipients).toEqual([{ type: 'user', user_id: e1.userId, via: { schedule_id: schedule, layer: 'primary' }, muted: false }]);
    expect(steps[1]?.recipients).toEqual([{ type: 'user', user_id: owner.userId, via: null, muted: false }]);
    // a restriction critical_only all day: critical (the default) mutes nobody, a warning mutes the person on call
    await db.tenant(a.orgId, (s) => s.query(`UPDATE schedule_layers SET restrictions = '[{"type":"critical_only","from":"00:00","to":"24:00"}]'::jsonb WHERE schedule_id = $1`, [schedule]));
    const critical = (await call(`/api/v1/escalation-policies/${policyId}/simulate`, viewer, { method: 'POST', body: { start_at: iso(week(0)) } })).body as typeof steps;
    expect(critical[0]?.recipients[0]).toMatchObject({ user_id: e1.userId, muted: false });
    const warning = (await call(`/api/v1/escalation-policies/${policyId}/simulate`, viewer, { method: 'POST', body: { start_at: iso(week(0)), severity: 'warning' } })).body as typeof steps;
    expect(warning[0]?.recipients[0]).toMatchObject({ user_id: e1.userId, muted: true });
    expect((await call(`/api/v1/escalation-policies/${policyId}/simulate`, bOwner, { method: 'POST', body: {}, org: b.orgId })).status).toBe(404);
    // an instant before 1970 in UTC is no start: refused at its field, never echoed
    const early = await call(`/api/v1/escalation-policies/${policyId}/simulate`, viewer, { method: 'POST', body: { start_at: '1970-01-01T00:00:00+01:00' } });
    expect(errorOf(early)).toMatchObject({ code: 'validation_failed', field: 'body.start_at' });
    expect(JSON.stringify(early.body)).not.toContain('1969');
  });

  it('nobody on call pages the admins of every environment with the fallback marker, never a limited admin; so does a step whose people left', async () => {
    const made = await call('/api/v1/escalation-policies', e1, {
      method: 'POST',
      body: { name: 'Leavers', repeat_times: 0, steps: [{ delay_min: 5, targets: [{ type: 'schedule', id: emptySchedule }] }, { delay_min: 0, targets: [{ type: 'user', id: leaver2.userId }] }], bindings: [] },
    });
    expect(made.status).toBe(201);
    const id = (made.body as PolicyBody).id;
    await db.tenant(a.orgId, (s) => s.query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [a.orgId, leaver2.userId]));
    const answer = await call(`/api/v1/escalation-policies/${id}/simulate`, owner, { method: 'POST', body: { start_at: iso(week(0)) } });
    expect(answer.status).toBe(200);
    const steps = answer.body as { recipients: Record<string, unknown>[]; targets: unknown[] }[];
    expect(steps).toHaveLength(2);
    expect(steps[0]?.recipients).toEqual([{ type: 'user', user_id: owner.userId, via: { schedule_id: emptySchedule, layer: 'primary' }, muted: false, fallback: { to: 'admins', reason: 'all_on_vacation' } }]);
    expect(steps[1]?.recipients).toEqual([{ type: 'user', user_id: owner.userId, via: null, muted: false, fallback: { to: 'admins', reason: 'all_on_vacation' } }]);
    // the targets stay those of the stored policy, so that the web compares them with its own plan
    expect(steps[1]?.targets).toEqual([{ type: 'user', id: leaver2.userId }]);
    expect(JSON.stringify(answer.body)).not.toContain(limitedAdmin.userId);
    expect(toClient(SimulateResponse).safeParse(answer.body).success).toBe(true);
  });

  it('at most 200 policies per company', async () => {
    const ids = Array.from({ length: 199 }, () => uuidv7());
    await db.tenant(b.orgId, (s) => s.query("INSERT INTO escalation_policies (org_id, id, name) SELECT $1::uuid, unnest($2::uuid[]), 'filler'", [b.orgId, ids]));
    const body = { name: 'B', repeat_times: 0, steps: [{ delay_min: 0, targets: [{ type: 'user', id: bOwner.userId }] }], bindings: [] };
    expect((await call('/api/v1/escalation-policies', bOwner, { method: 'POST', body, org: b.orgId })).status).toBe(201);
    expect(errorOf(await call('/api/v1/escalation-policies', bOwner, { method: 'POST', body, org: b.orgId }))['code']).toBe('limit_reached');
    expect(await db.tenant(b.orgId, (s) => s.query('SELECT count(*)::int AS n FROM escalation_policies'))).toEqual([{ n: 200 }]);
  });
});

// Last: the policy and the crowded schedule made here must not change the counts of the tests above.
describe('races, refusals and limits', () => {
  const week = (n: number): number => monday + n * 7 * DAY;
  const store = sqlOnCallStore(() => uuidv7());
  let race = '';
  let q40 = '';
  let crowded = '';

  const make = async (name: string, body: Record<string, unknown>): Promise<string> => {
    const made = await call('/api/v1/schedules', e1, { method: 'POST', body: { ...body, name } });
    expect(made.status).toBe(201);
    return (made.body as { id: string }).id;
  };
  const ids = (count: number): string[] => Array.from({ length: count }, () => uuidv7());
  const instants = (count: number, from: number, step: number): Date[] => Array.from({ length: count }, (_, i) => new Date(from + i * step));
  /** `count` overrides starting a minute apart from `from`, all lasting until `from` + 3 days (so all of them cover one instant). */
  const insertOverrides = (schedule: string, count: number, from: number, userId: string): Promise<unknown> =>
    db.tenant(a.orgId, (s) =>
      s.query(
        `INSERT INTO schedule_overrides (org_id, id, schedule_id, kind, user_id, starts_at, ends_at, created_by)
         SELECT $1, unnest($2::uuid[]), $3, 'manual', $4, unnest($5::timestamptz[]), $6, $4`,
        [a.orgId, ids(count), schedule, userId, instants(count, from, 60_000), new Date(from + 3 * DAY)],
      ),
    );

  beforeAll(async () => {
    race = await make('Races', scheduleBody([e1.userId, e2.userId]));
    const secondary = { kind: 'secondary', rotation_days: 7, members: [e2.userId, e1.userId], offset_days: 0, restrictions: null };
    q40 = await make('Q-40 swaps', scheduleBody([e1.userId, e2.userId], { layers: [{ kind: 'primary', rotation_days: 7, members: [e1.userId, e2.userId], offset_days: 0, restrictions: null }, secondary] }));
    crowded = await make('Crowded', scheduleBody([e1.userId, e2.userId]));
  });

  it('two accepts of one request at once: exactly one wins, one override, the other is already handled', async () => {
    const made = await call(`/api/v1/schedules/${race}/swap-requests`, e1, { method: 'POST', body: { to_user_id: e2.userId, starts_at: iso(week(0) + DAY), ends_at: iso(week(0) + 2 * DAY) } });
    expect(made.status).toBe(201);
    const id = (made.body as { id: string }).id;
    const answers = await Promise.all([1, 2].map(() => call(`/api/v1/swap-requests/${id}/accept`, e2, { method: 'POST' })));
    expect(answers.map((x) => x.status).sort()).toEqual([200, 409]);
    const refused = answers.find((x) => x.status !== 200);
    expect(refused === undefined ? null : String(errorOf(refused)['message'])).toMatch(/^oncall\.swap\.already_handled/);
    const rows = await db.tenant(a.orgId, (s) => s.query('SELECT id FROM schedule_overrides WHERE org_id = $1 AND swap_id = $2', [a.orgId, id]));
    expect(rows).toHaveLength(1);
  });

  it('two overrides created at the same instant: the greater id wins (Q-44 as core and the worker), listed newest first then by id', async () => {
    const [low, high] = [uuidv7(), uuidv7()].sort();
    const from = week(2) + DAY;
    await db.tenant(a.orgId, async (s) => {
      for (const [id, user] of [[high, e2.userId], [low, owner.userId]] as const) {
        await s.query(
          'INSERT INTO schedule_overrides (org_id, id, schedule_id, kind, user_id, starts_at, ends_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [a.orgId, id, race, 'manual', user, new Date(from), new Date(from + DAY), owner.userId],
        );
      }
    });
    // The default is clock_timestamp() since T-275, so two inserts of one transaction differ; the app role may not write created_at.
    await asOwner(async (client) => {
      const tied = await client.query(
        'UPDATE public.schedule_overrides SET created_at = $1 WHERE org_id = $2 AND schedule_id = $3 AND id = ANY($4::uuid[]) RETURNING id',
        [new Date(from), a.orgId, race, [low, high]],
      );
      expect(tied.rows).toHaveLength(2);
    });
    const t = (await call(`/api/v1/schedules/${race}/timeline?from=${iso(from)}&to=${iso(from + DAY)}`, viewer)).body as TimelineBody;
    expect(t.layers[0]?.segments.map((x) => [x.user_id, x.source])).toEqual([[e2.userId, 'override']]);
    const listed = await db.tenant(a.orgId, (s) => store.overridesIn(s, race, new Date(from), new Date(from + DAY), 10));
    expect(listed.map((o) => o.id)).toEqual([low, high]);
    expect(listed[0]?.createdAt.getTime()).toBe(listed[1]?.createdAt.getTime());
  });

  it('swap refusals: one person on both layers (Q-40), a recipient who left the company', async () => {
    const both = await call(`/api/v1/schedules/${q40}/swap-requests`, e1, { method: 'POST', body: { to_user_id: e2.userId, starts_at: iso(week(0) + DAY), ends_at: iso(week(0) + 2 * DAY) } });
    expect(String(errorOf(both)['message'])).toMatch(/^oncall\.swap\.same_person_both_layers/);
    const gone = await createPerson(db);
    await addMember(db, a, gone, 'engineer');
    const schedule = await make('Gone', scheduleBody([e1.userId, gone.userId]));
    await db.tenant(a.orgId, (s) => s.query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [a.orgId, gone.userId]));
    const toGone = await call(`/api/v1/schedules/${schedule}/swap-requests`, e1, { method: 'POST', body: { to_user_id: gone.userId, starts_at: iso(week(0) + DAY), ends_at: iso(week(0) + 2 * DAY) } });
    expect(String(errorOf(toGone)['message'])).toMatch(/^oncall\.swap\.recipient_unavailable/);
  });

  it('at most 200 pending requests of a schedule whose shift has not started', async () => {
    await db.tenant(a.orgId, (s) =>
      s.query(
        `INSERT INTO swap_requests (org_id, id, schedule_id, from_user_id, to_user_id, starts_at, ends_at)
         SELECT $1, unnest($2::uuid[]), $3, $4, $5, unnest($6::timestamptz[]), unnest($7::timestamptz[])`,
        [a.orgId, ids(200), crowded, e1.userId, e2.userId, instants(200, week(4), 3_600_000), instants(200, week(4) + 1_800_000, 3_600_000)],
      ),
    );
    const over = await call(`/api/v1/schedules/${crowded}/swap-requests`, e1, { method: 'POST', body: { to_user_id: e2.userId, starts_at: iso(week(0) + DAY), ends_at: iso(week(0) + 2 * DAY) } });
    expect(errorOf(over)['code']).toBe('limit_reached');
  });

  it('more than 2000 overrides in the range: the newest 2000 of EACH schedule are read, the timeline and simulate say so', async () => {
    await insertOverrides(crowded, 2001, week(0) + 2 * DAY, e2.userId);
    await insertOverrides(race, 3, week(0) + 3 * DAY, e1.userId);
    const range = `from=${iso(week(0))}&to=${iso(week(1))}`;
    const t = (await call(`/api/v1/schedules/${crowded}/timeline?${range}`, viewer)).body as TimelineBody;
    expect(t.warnings).toEqual([{ code: 'overrides_truncated', schedule_id: crowded, limit: 2000 }]);
    expect(logs.some((line) => line.includes('oncall.overrides_truncated') && line.includes(crowded))).toBe(true);
    const calm = (await call(`/api/v1/schedules/${race}/timeline?${range}`, viewer)).body as TimelineBody;
    expect(calm.warnings).toEqual([]);
    const both = await db.tenant(a.orgId, (s) => store.overridesOfSchedules(s, [crowded, race], new Date(week(0)), new Date(week(1)), 2));
    expect(both.map((o) => o.scheduleId).sort()).toEqual([crowded, crowded, race, race].sort());
    const made = await call('/api/v1/escalation-policies', e1, {
      method: 'POST',
      body: {
        name: 'Crowded',
        repeat_times: 0,
        repeat_pause_min: 10,
        steps: [{ delay_min: 0, targets: [{ type: 'schedule', id: crowded, layer: 'primary' }, { type: 'schedule', id: race, layer: 'primary' }] }],
        bindings: [],
      },
    });
    expect(made.status).toBe(201);
    const steps = (await call(`/api/v1/escalation-policies/${(made.body as { id: string }).id}/simulate`, viewer, { method: 'POST', body: { start_at: iso(week(0) + 4 * DAY) } })).body as {
      warnings: Record<string, unknown>[];
    }[];
    expect(steps[0]?.warnings).toContainEqual({ code: 'overrides_truncated', schedule_id: crowded, limit: 2000 });
    expect(steps[0]?.warnings.filter((w) => w['code'] === 'overrides_truncated')).toHaveLength(1);
  });
});

describe('GET /me/shift (T-311)', () => {
  it('the caller alone: on call by the rotation, replaced by an override, a limited member covering; other companies see nothing', async () => {
    const cOwner = await createPerson(db);
    const c = await createCompany(db, cOwner);
    const [p1, p2, lim] = await Promise.all([createPerson(db), createPerson(db), createPerson(db)]);
    await addMember(db, c, p1, 'engineer');
    await addMember(db, c, p2, 'viewer');
    await addMember(db, c, lim, 'viewer', [c.envId]);
    const shift = async (who: Person, org = c.orgId): Promise<{ status: number; body: unknown }> => call('/api/v1/me/shift', who, { org });
    // no schedule yet: nobody is on call
    expect(await shift(p1)).toEqual({ status: 200, body: { on_shift: false, until: null } });
    const now = Date.now();
    const day = Math.floor(now / DAY);
    const lastMonday = (day - ((day - 4 + 7) % 7)) * DAY; // 1970-01-01 was a Thursday
    const created = await call('/api/v1/schedules', cOwner, { method: 'POST', org: c.orgId, body: scheduleBody([p1.userId], { anchor_date: iso(lastMonday).slice(0, 10) }) });
    expect(created.status).toBe(201);
    // one person in the rotation: one stretch past the horizon, its end unknown
    expect(await shift(p1)).toEqual({ status: 200, body: { on_shift: true, until: null } });
    expect((await shift(p2)).body).toEqual({ on_shift: false, until: null });
    // a limited member may ask (schedules are company-wide objects it may view, Q-51), and is off call
    expect(await shift(lim)).toEqual({ status: 200, body: { on_shift: false, until: null } });
    const ends = Math.ceil((now + 2 * 3_600_000) / 1000) * 1000;
    const override = await call(`/api/v1/schedules/${(created.body as { id: string }).id}/overrides`, cOwner, {
      method: 'POST',
      org: c.orgId,
      body: { user_id: lim.userId, starts_at: iso(now - 3_600_000), ends_at: iso(ends) },
    });
    expect(override.status).toBe(201);
    expect(await shift(lim)).toEqual({ status: 200, body: { on_shift: true, until: iso(ends) } });
    expect((await shift(p1)).body).toEqual({ on_shift: false, until: null });
    // a person of another company is no member of this one
    expect((await shift(bOwner)).status).toBe(404);
    expect((await shift(bOwner, b.orgId)).body).toEqual({ on_shift: false, until: null });
  });
});
