// The on-call module against the real database of a slot (tables of T-023): schedules, the resolved timeline, overrides, vacations
// and the rotation order, with RLS between companies, the roles of the contract, a member limited to some environments, audit rows and
// the ignored_entries warning of core (logged and answered).
import 'reflect-metadata';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule } from './module.ts';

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
const logs: string[] = [];
/** A Monday at 00:00 UTC at least a week ahead: every shift of the tests is in the future. */
let monday = 0;
let scheduleId = '';

async function call(path: string, user: Person, init: { method?: string; body?: unknown; org?: string } = {}): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { 'x-test-user': user.userId, 'x-dozor-org': init.org ?? a.orgId };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method: init.method ?? 'GET', headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as unknown) };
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
  b = await createCompany(db, await createPerson(db));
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
    expect(body).toMatchObject({ handoff_time: '00:00', layers: [{ members: [e1.userId, e2.userId, leaver.userId], restrictions: null }] });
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
    const t = (await call(`/api/v1/schedules/${scheduleId}/timeline?from=${iso(week(0))}&to=${iso(week(1))}`, viewer)).body as TimelineBody;
    expect(t.warnings).toEqual([{ code: 'ignored_entries', schedule_id: scheduleId, paths: ['layers[0].restrictions[1]'] }]);
    const line = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l['event'] === 'oncall.ignored_entries');
    expect(line).toMatchObject({ level: 'warn', fields: { orgId: a.orgId, scheduleId, paths: ['layers[0].restrictions[1]'] } });
    const listed = (await call('/api/v1/schedules', viewer)).body as { layers: { restrictions: unknown }[] }[];
    expect(listed[0]?.layers[0]?.restrictions).toEqual({ type: 'critical_only', from: '22:00', to: '08:00' });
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
