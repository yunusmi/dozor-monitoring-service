// GET/POST /api/v1/maintenance through Nest and Express with the in-memory stand-in of the deploys module (testing.ts).
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { call, MemoryDb, startApi } from '../deploys/testing.ts';
import { apiModule } from './module.ts';
import { listWhere, serviceIdsOf, visibleServices } from './rules.ts';

const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const OTHER = '0190a5b0-0000-7000-8000-0000000000cc';
const PROD = '0190a5b0-0000-7000-8000-0000000000e1';
const STAGE = '0190a5b0-0000-7000-8000-0000000000e2';
const GATEWAY = '0190a5b0-0000-7000-8000-0000000000b1';
const DB = '0190a5b0-0000-7000-8000-0000000000b2';
const CACHE = '0190a5b0-0000-7000-8000-0000000000b3';
const ARCHIVED = '0190a5b0-0000-7000-8000-0000000000e3';
const FOREIGN_SERVICE = '0190a5b0-0000-7000-8000-0000000000b9';
const ENGINEER = '0190a5b0-0000-7000-8000-000000000001';
const LIMITED = '0190a5b0-0000-7000-8000-000000000002';
const VIEWER = '0190a5b0-0000-7000-8000-000000000003';
const IN_ARCHIVED = '0190a5b0-0000-7000-8000-000000000004';
const MIXED = '0190a5b0-0000-7000-8000-000000000005';
const PATH = '/api/v1/maintenance';
const H = 3_600_000;

let db: MemoryDb;
let app: INestApplication;
let base = '';

const iso = (ms: number): string => new Date(ms).toISOString();
const NOW = Date.parse('2026-12-04T12:00:00.000Z');

function seed(): void {
  db.tables = {};
  db.audits.length = 0;
  db.insert('Environment', { orgId: ORG, id: PROD, key: 'production', archivedAt: null });
  db.insert('Environment', { orgId: ORG, id: STAGE, key: 'staging', archivedAt: null });
  db.insert('Environment', { orgId: ORG, id: ARCHIVED, key: 'old', archivedAt: new Date(NOW - 24 * H) });
  db.insert('Service', { orgId: ORG, id: GATEWAY, name: 'gateway' });
  db.insert('Service', { orgId: ORG, id: DB, name: 'postgresql' });
  db.insert('Service', { orgId: ORG, id: CACHE, name: 'redis' });
  db.insert('Service', { orgId: OTHER, id: FOREIGN_SERVICE, name: 'abroad' });
  db.insert('ServiceEnv', { orgId: ORG, serviceId: GATEWAY, envId: PROD });
  db.insert('ServiceEnv', { orgId: ORG, serviceId: GATEWAY, envId: STAGE });
  db.insert('ServiceEnv', { orgId: ORG, serviceId: DB, envId: PROD });
  db.insert('ServiceEnv', { orgId: ORG, serviceId: DB, envId: ARCHIVED });
  db.insert('ServiceEnv', { orgId: ORG, serviceId: CACHE, envId: ARCHIVED });
  for (const [userId, role, envScope] of [[ENGINEER, 'engineer', null], [LIMITED, 'engineer', [STAGE]], [VIEWER, 'viewer', null], [IN_ARCHIVED, 'engineer', [ARCHIVED]], [MIXED, 'engineer', [ARCHIVED, STAGE]]] as const) {
    db.insert('Membership', { orgId: ORG, userId, role, scopeKind: envScope === null ? 'all' : 'list', envScope: envScope ?? [], teams: [] });
  }
}

function stored(id: string, startsAt: number, endsAt: number, serviceIds: string[], repeat: string | null = null): void {
  db.insert('MaintenanceWindow', { orgId: ORG, id, title: `w ${id.slice(-2)}`, startsAt: new Date(startsAt), endsAt: new Date(endsAt), serviceIds, message: '', suppressAlerts: true, repeat });
}

const create = (over: Record<string, unknown> = {}) => ({
  title: 'Обновление API-шлюза',
  starts_at: iso(NOW + 11 * H),
  ends_at: iso(NOW + 11.5 * H),
  service_ids: [GATEWAY, DB],
  message: 'Возможны кратковременные ошибки.',
  suppress_alerts: true,
  repeat: null,
  ...over,
});

beforeAll(async () => {
  db = new MemoryDb(['MaintenanceWindow', 'OrgSettings']);
  ({ app, base } = await startApi(db.database(), [apiModule]));
});
afterAll(async () => {
  await app.close();
});
beforeEach(seed);

describe('POST /maintenance', () => {
  it('an engineer plans a window: the answer of the contract, audited', async () => {
    const res = await call(base, PATH, { user: ENGINEER, org: ORG }, { method: 'POST', body: create() });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ title: 'Обновление API-шлюза', service_ids: [GATEWAY, DB], suppress_alerts: true, repeat: null, starts_at: iso(NOW + 11 * H) });
    expect(db.rows('MaintenanceWindow')).toHaveLength(1);
    expect(db.audits).toEqual([expect.objectContaining({ orgId: ORG, objectType: 'maintenance_window', actorType: 'user', actorId: ENGINEER })]);
  });

  it('repeat weekly is kept as sent; a missing repeat is null', async () => {
    expect((await call(base, PATH, { user: ENGINEER, org: ORG }, { method: 'POST', body: create({ repeat: 'weekly' }) })).body).toMatchObject({ repeat: 'weekly' });
    const withoutRepeat: Record<string, unknown> = create();
    delete withoutRepeat['repeat'];
    expect((await call(base, PATH, { user: ENGINEER, org: ORG }, { method: 'POST', body: withoutRepeat })).body).toMatchObject({ repeat: null });
  });

  it('a viewer and a member limited to some environments may not plan (company-wide in core)', async () => {
    expect((await call(base, PATH, { user: VIEWER, org: ORG }, { method: 'POST', body: create() })).body).toMatchObject({ error: { code: 'forbidden' } });
    expect((await call(base, PATH, { user: LIMITED, org: ORG }, { method: 'POST', body: create({ service_ids: [GATEWAY] }) })).body).toMatchObject({ error: { code: 'env_scope_denied' } });
    expect(db.rows('MaintenanceWindow')).toHaveLength(0);
    expect(db.audits).toHaveLength(0);
  });

  it('unknown, foreign and repeated services, a window that ends before it starts: refused, nothing stored', async () => {
    const as = { user: ENGINEER, org: ORG };
    expect((await call(base, PATH, as, { method: 'POST', body: create({ service_ids: [FOREIGN_SERVICE] }) })).body).toMatchObject({ error: { code: 'validation_failed', field: 'body.service_ids' } });
    expect((await call(base, PATH, as, { method: 'POST', body: create({ service_ids: [GATEWAY, GATEWAY.toUpperCase()] }) })).body).toMatchObject({ error: { code: 'validation_failed', field: 'body.service_ids' } });
    expect((await call(base, PATH, as, { method: 'POST', body: create({ service_ids: [] }) })).status).toBe(400);
    expect((await call(base, PATH, as, { method: 'POST', body: create({ ends_at: iso(NOW + 10 * H) }) })).status).toBe(400);
    expect(db.rows('MaintenanceWindow')).toHaveLength(0);
  });
});

describe('GET /maintenance', () => {
  beforeEach(() => {
    stored('0190a5b0-0000-7000-8000-00000000f001', NOW + 11 * H, NOW + 11.5 * H, [GATEWAY, DB]); // ahead
    stored('0190a5b0-0000-7000-8000-00000000f002', NOW - H, NOW + H, [DB]); // running, production only
    stored('0190a5b0-0000-7000-8000-00000000f003', NOW - 72 * H, NOW - 71 * H, [GATEWAY]); // past
    stored('0190a5b0-0000-7000-8000-00000000f004', NOW - 60 * 24 * H, NOW - 60 * 24 * H + 2 * H, [GATEWAY], 'weekly'); // stored 60 days ago, repeats
  });
  const ids = (body: unknown): string[] => (body as { items: { id: string }[] }).items.map((w) => w.id.slice(-4));

  it('every window, newest start first, for a viewer', async () => {
    const res = await call(base, PATH, { user: VIEWER, org: ORG });
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(['f001', 'f002', 'f003', 'f004']);
    expect(res.body).toMatchObject({ next_cursor: null });
  });

  it('from: windows that end at or after it, and every repeating window whatever its stored dates (T-135)', async () => {
    const res = await call(base, `${PATH}?from=${encodeURIComponent(iso(NOW - 30 * 24 * H))}`, { user: VIEWER, org: ORG });
    expect(ids(res.body)).toEqual(['f001', 'f002', 'f003', 'f004']);
    const recent = await call(base, `${PATH}?from=${encodeURIComponent(iso(NOW))}`, { user: VIEWER, org: ORG });
    expect(ids(recent.body)).toEqual(['f001', 'f002', 'f004']);
  });

  it('to: windows that start at or before it; to before from is refused', async () => {
    const res = await call(base, `${PATH}?to=${encodeURIComponent(iso(NOW))}`, { user: VIEWER, org: ORG });
    expect(ids(res.body)).toEqual(['f002', 'f003', 'f004']);
    const bad = await call(base, `${PATH}?from=${encodeURIComponent(iso(NOW))}&to=${encodeURIComponent(iso(NOW - H))}`, { user: VIEWER, org: ORG });
    expect(bad).toMatchObject({ status: 400, body: { error: { code: 'validation_failed', field: 'query.to' } } });
  });

  it('pages are bounded and follow the cursor', async () => {
    const first = await call(base, `${PATH}?limit=3`, { user: VIEWER, org: ORG });
    expect(ids(first.body)).toEqual(['f001', 'f002', 'f003']);
    const cursor = (first.body as { next_cursor: string }).next_cursor;
    expect(cursor).toEqual(expect.any(String));
    const second = await call(base, `${PATH}?limit=3&cursor=${cursor}`, { user: VIEWER, org: ORG });
    expect(ids(second.body)).toEqual(['f004']);
    expect(second.body).toMatchObject({ next_cursor: null });
    expect((await call(base, `${PATH}?limit=201`, { user: VIEWER, org: ORG })).status).toBe(400);
  });

  it('a member limited to staging sees only windows of services they see, with only those services', async () => {
    const res = await call(base, PATH, { user: LIMITED, org: ORG });
    expect(ids(res.body)).toEqual(['f001', 'f003', 'f004']);
    expect((res.body as { items: { service_ids: string[] }[] }).items[0]?.service_ids).toEqual([GATEWAY]);
  });

  it('an archived environment of the scope grants nothing (T-296): only the live part of the scope counts', async () => {
    stored('0190a5b0-0000-7000-8000-00000000f005', NOW + 12 * H, NOW + 13 * H, [CACHE]); // a service only in the archived environment
    stored('0190a5b0-0000-7000-8000-00000000f006', NOW + 13 * H, NOW + 14 * H, [DB, CACHE]); // production and the archived one
    // Scope staging + archived: exactly what a member of staging alone sees, with only the services seen through staging.
    const mixed = await call(base, PATH, { user: MIXED, org: ORG });
    expect(mixed.status).toBe(200);
    expect(ids(mixed.body)).toEqual(['f001', 'f003', 'f004']);
    expect((mixed.body as { items: { service_ids: string[] }[] }).items.map((w) => w.service_ids)).toEqual([[GATEWAY], [GATEWAY], [GATEWAY]]);
    expect(mixed.body).toEqual((await call(base, PATH, { user: LIMITED, org: ORG })).body);
  });

  it('a scope of archived environments only is refused like one whose environments are gone, never every window (T-296)', async () => {
    const res = await call(base, PATH, { user: IN_ARCHIVED, org: ORG });
    expect(res).toMatchObject({ status: 403, body: { error: { code: 'env_scope_denied' } } });
  });

  it('a window is company-wide: a member of every environment still sees those that name a service of an archived environment', async () => {
    stored('0190a5b0-0000-7000-8000-00000000f005', NOW + 12 * H, NOW + 13 * H, [CACHE]);
    const res = await call(base, PATH, { user: VIEWER, org: ORG });
    expect(ids(res.body)).toEqual(['f005', 'f001', 'f002', 'f003', 'f004']);
    expect((res.body as { items: { service_ids: string[] }[] }).items[0]?.service_ids).toEqual([CACHE]);
  });

  it('another company sees nothing of these', async () => {
    db.insert('Membership', { orgId: OTHER, userId: ENGINEER, role: 'owner', scopeKind: 'all', envScope: [], teams: [] });
    expect(ids((await call(base, PATH, { user: ENGINEER, org: OTHER })).body)).toEqual([]);
    expect((await call(base, PATH, { user: VIEWER, org: OTHER })).status).toBe(404);
  });
});

describe('rules', () => {
  it('visibleServices: null without a limit; by core objectView with one', () => {
    const rows = [{ serviceId: GATEWAY, envId: STAGE }];
    expect(visibleServices({ role: 'viewer', envScope: null }, rows, [PROD, STAGE])).toBeNull();
    expect([...(visibleServices({ role: 'viewer', envScope: [STAGE] }, rows, [PROD, STAGE]) ?? [])]).toEqual([GATEWAY]);
    // An environment of the scope that no longer exists in the company shows nothing.
    expect([...(visibleServices({ role: 'viewer', envScope: [STAGE] }, rows, [PROD]) ?? [])]).toEqual([]);
    expect([...(visibleServices({ role: 'owner', envScope: [STAGE] }, rows, [PROD, STAGE]) ?? [])]).toEqual([]);
  });

  it('listWhere has no filter when nothing is asked; serviceIdsOf lowers and refuses repetition', () => {
    expect(Object.getOwnPropertySymbols(listWhere({}, null)).map(String)).toEqual(['Symbol(and)']);
    expect(serviceIdsOf([GATEWAY.toUpperCase()])).toEqual([GATEWAY]);
    expect(() => serviceIdsOf([DB, DB])).toThrow();
  });
});
