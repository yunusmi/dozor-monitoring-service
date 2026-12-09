// POST /api/v1/deploys and GET/POST /api/v1/maintenance on the real database of a slot (RLS, grants, triggers, SQL of the filters).
// Run with the shared config: pnpm --filter @dozor/api exec vitest run --config test/vitest.integration.config.ts
import type { INestApplication } from '@nestjs/common';
import { createAppDatabase, DbError, parseDatabaseUrl, uuidv7 } from '@dozor/database/client';
import { defineCoreModels } from '@dozor/database/models/core';
import { defineOpsModels, insertResults } from '@dozor/database/models/ops';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { url } from '../../../test/slots.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { apiModule as maintenanceModule } from '../maintenance/module.ts';
import { apiModule as deploysModule } from './module.ts';
import { call, startApi } from './testing.ts';

type Models = Record<string, { create(values: object, options: object): Promise<unknown>; findAll(options: object): Promise<Record<string, unknown>[]>; update(values: object, options: object): Promise<unknown> }>;

/** Core plus the ops models (deploys, incidents, maintenance windows): the foundation still defines core only (app/tokens.ts). */
function database(): ApiDatabase {
  return createAppDatabase(
    { ...parseDatabaseUrl(url('dozor_app')), tls: false, poolMax: 4, acquireTimeoutMs: 15_000, connectTimeoutMs: 15_000, scopeTimeoutMs: 30_000, applicationName: 'dozor-api-it-t080' },
    (sequelize) => ({ ...defineCoreModels(sequelize), ...defineOpsModels(sequelize) }),
  );
}

let db: ApiDatabase;
let app: INestApplication;
let base = '';
const ORG = uuidv7();
const PROD = uuidv7();
const STAGE = uuidv7();
const GATEWAY = uuidv7();
const PG = uuidv7();
const ENGINEER = uuidv7();
const LIMITED = uuidv7();
const INCIDENT = uuidv7();
const CHECK = uuidv7();
const H = 3_600_000;

async function inOrg<T>(userId: string, fn: (models: Models, transaction: unknown) => Promise<T>): Promise<T> {
  return db.tenant(ORG, { userId }, ({ models, transaction }) => fn(models as unknown as Models, transaction));
}

beforeAll(async () => {
  db = database();
  for (const [id, name] of [[ENGINEER, 'Аня К.'], [LIMITED, 'Limited']] as const) {
    await db.user(id, ({ models, transaction }) => models.User.create({ id, email: `${id.slice(-8)}@example.invalid`, locale: 'ru', timezone: 'Europe/Moscow', name }, { transaction }));
  }
  await inOrg(ENGINEER, async (models, transaction) => {
    const t = { transaction };
    await models.Org!.create({ id: ORG, name: 'T-080', slug: `t080-${ORG.slice(-8)}`, region: 'eu', timezone: 'Europe/Berlin' }, t);
    await models.Environment!.create({ orgId: ORG, id: PROD, name: 'Production', key: 'production', oncallEnabled: true }, t);
    await models.Environment!.create({ orgId: ORG, id: STAGE, name: 'Staging', key: 'staging', oncallEnabled: false }, t);
    await models.Membership!.create({ orgId: ORG, userId: ENGINEER, role: 'owner', scopeKind: 'all', envScope: [] }, t);
    await models.Service!.create({ orgId: ORG, id: GATEWAY, name: 'gateway', type: 'http' }, t);
    await models.Service!.create({ orgId: ORG, id: PG, name: 'postgresql', type: 'postgres' }, t);
    await models.ServiceEnv!.create({ orgId: ORG, serviceId: GATEWAY, envId: PROD }, t);
    await models.ServiceEnv!.create({ orgId: ORG, serviceId: GATEWAY, envId: STAGE }, t);
    await models.ServiceEnv!.create({ orgId: ORG, serviceId: PG, envId: PROD }, t);
    await models.ServiceDep!.create({ orgId: ORG, serviceId: GATEWAY, dependsOnId: PG, source: 'traffic' }, t);
    await models.Check!.create({ orgId: ORG, id: CHECK, serviceId: GATEWAY, kind: 'tcp', config: { host: 'gateway.internal', port: 443 }, runFrom: ['fra'] }, t);
    // An incident of gateway that the incident engine opened a few minutes "after" the deploy below (clocks of two hosts).
    await models.Incident!.create(
      { orgId: ORG, id: INCIDENT, number: 1, kind: 'check', envId: PROD, rootServiceId: GATEWAY, severity: 'critical', title: 'gateway down', startedAt: new Date(Date.now() + 5 * 60_000), escalationPolicySnapshot: {} },
      t,
    );
  });
  // A membership is written in a scope of its own person (as test/support.ts addMember does).
  await inOrg(LIMITED, (models, transaction) => models.Membership!.create({ orgId: ORG, userId: LIMITED, role: 'engineer', scopeKind: 'list', envScope: [STAGE] }, { transaction }));
  ({ app, base } = await startApi(db, [deploysModule, maintenanceModule]));
});

afterAll(async () => {
  await app?.close();
  await db?.close();
});

describe('POST /deploys', () => {
  it('a person: stamped, stored with the time of the database, linked to the incident, audited; a replayed key changes nothing', async () => {
    const send = () => call(base, '/api/v1/deploys', { user: ENGINEER, org: ORG }, { method: 'POST', key: 'k-deploy-1', body: { service: 'postgresql', env: 'production', version: '2.0.0', deployed_by: 'someone else' } });
    const first = await send();
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ service_id: PG, env_id: PROD, deployed_by: 'Аня К.', source: 'manual' });
    const again = await send();
    expect(again).toEqual(first);
    const id = (first.body as { id: string }).id;
    const rows = await inOrg(ENGINEER, async (models, transaction) => ({
      deploys: await models.Deploy!.findAll({ where: { id }, transaction }),
      events: await models.IncidentEvent!.findAll({ where: { incidentId: INCIDENT }, transaction }),
      audit: await models.AuditLog!.findAll({ where: { objectId: id }, transaction }),
    }));
    expect(rows.deploys).toHaveLength(1);
    expect(rows.events.map((e) => e['data'])).toEqual([{ kind: 'possible_deploy', deployId: id, version: '2.0.0' }]);
    expect(rows.audit).toHaveLength(1);
    expect(rows.audit[0]).toMatchObject({ actorType: 'user', actorId: ENGINEER, action: 'deploys.create', objectType: 'deploy', envId: PROD });
  });

  it('a member limited to staging: production refused, a service only in production does not exist, staging works', async () => {
    const as = { user: LIMITED, org: ORG };
    const send = (body: object) => call(base, '/api/v1/deploys', as, { method: 'POST', body: { version: '1', deployed_by: 'x', ...body } });
    expect((await send({ service: 'gateway', env: 'production' })).body).toMatchObject({ error: { code: 'env_scope_denied' } });
    expect((await send({ service: PG, env: 'staging' })).body).toMatchObject({ error: { code: 'not_found', field: 'body.service' } });
    expect(await send({ service: 'gateway', env: STAGE })).toMatchObject({ status: 201, body: { deployed_by: 'Limited', env_id: STAGE } });
  });
});

describe('maintenance', () => {
  it('create, then list: repeating windows always, a limited member sees only their services, pages follow the cursor', async () => {
    const as = { user: ENGINEER, org: ORG };
    const now = Date.now();
    const plan = (title: string, startsAt: number, serviceIds: string[], repeat: string | null) =>
      call(base, '/api/v1/maintenance', as, {
        method: 'POST',
        body: { title, starts_at: new Date(startsAt).toISOString(), ends_at: new Date(startsAt + H).toISOString(), service_ids: serviceIds, message: '', suppress_alerts: true, repeat },
      });
    expect((await plan('ahead', now + 10 * H, [GATEWAY, PG], null)).status).toBe(201);
    expect((await plan('pg only', now - 50 * H, [PG], null)).status).toBe(201);
    expect((await plan('weekly, first long ago', now - 60 * 24 * H, [GATEWAY], 'weekly')).status).toBe(201);
    expect((await plan('unknown service', now, [uuidv7()], null)).body).toMatchObject({ error: { code: 'validation_failed' } });
    expect((await call(base, '/api/v1/maintenance', { user: LIMITED, org: ORG }, { method: 'POST', body: { title: 'x', starts_at: new Date(now).toISOString(), ends_at: new Date(now + H).toISOString(), service_ids: [GATEWAY], message: '', suppress_alerts: true } })).body).toMatchObject({ error: { code: 'env_scope_denied' } });

    const titles = (body: unknown) => (body as { items: { title: string }[] }).items.map((w) => w.title);
    const from = encodeURIComponent(new Date(now - 24 * H).toISOString());
    expect(titles((await call(base, `/api/v1/maintenance?from=${from}`, as)).body)).toEqual(['ahead', 'weekly, first long ago']);
    const limited = await call(base, '/api/v1/maintenance', { user: LIMITED, org: ORG });
    expect(titles(limited.body)).toEqual(['ahead', 'weekly, first long ago']);
    expect((limited.body as { items: { service_ids: string[] }[] }).items[0]?.service_ids).toEqual([GATEWAY]);
    const first = await call(base, '/api/v1/maintenance?limit=2', as);
    expect(titles(first.body)).toEqual(['ahead', 'pg only']);
    const next = (first.body as { next_cursor: string }).next_cursor;
    expect(titles((await call(base, `/api/v1/maintenance?limit=2&cursor=${next}`, as)).body)).toEqual(['weekly, first long ago']);
    const audits = await inOrg(ENGINEER, (models, transaction) => models.AuditLog!.findAll({ where: { objectType: 'maintenance_window' }, transaction }));
    expect(audits).toHaveLength(3);
  });
});

describe('GET /services/{id}/deploys and /metrics', () => {
  const as = () => ({ user: ENGINEER, org: ORG });

  it('the list: newest first with the first incident of the service after each deploy; a limited member sees their environment only', async () => {
    const stage = await call(base, '/api/v1/deploys', as(), { method: 'POST', body: { service: 'gateway', env: 'staging', version: '3.0.0' } });
    expect(stage.status).toBe(201);
    const all = await call(base, `/api/v1/services/${GATEWAY}/deploys`, as());
    expect(all.status).toBe(200);
    const items = (all.body as { items: { env_id: string; version: string; message: null; first_incident: { title: string; after_s: number } | null }[] }).items;
    expect(items.map((d) => d.version)).toContain('3.0.0');
    expect(items.every((d) => d.message === null)).toBe(true);
    // gateway's incident started 5 minutes after "now": the first incident after a deploy of production made now (one lateral statement)
    const prodDeploy = await call(base, '/api/v1/deploys', as(), { method: 'POST', body: { service: 'gateway', env: 'production', version: '3.1.0' } });
    expect(prodDeploy.status).toBe(201);
    const afterProd = await call(base, `/api/v1/services/${GATEWAY}/deploys?env=${PROD}&limit=1`, as());
    const top = (afterProd.body as { items: { version: string; first_incident: { title: string; after_s: number } | null }[] }).items[0];
    expect(top?.version).toBe('3.1.0');
    expect(top?.first_incident?.title).toBe('INC-1 · gateway down');
    expect(top?.first_incident?.after_s).toBeGreaterThan(200);
    expect(top?.first_incident?.after_s).toBeLessThanOrEqual(300);
    const prod = await call(base, `/api/v1/services/${PG}/deploys?env=${PROD}`, as());
    expect((prod.body as { items: { version: string; first_incident: unknown }[] }).items.map((d) => d.version)).toEqual(['2.0.0']);
    const limited = await call(base, `/api/v1/services/${GATEWAY}/deploys`, { user: LIMITED, org: ORG });
    expect((limited.body as { items: { env_id: string }[] }).items.every((d) => d.env_id === STAGE)).toBe(true);
    expect(await call(base, `/api/v1/services/${GATEWAY}/deploys?env=${PROD}`, { user: LIMITED, org: ORG })).toMatchObject({ status: 404 });
    expect(await call(base, `/api/v1/services/${PG}/deploys`, { user: LIMITED, org: ORG })).toMatchObject({ status: 404 });
  });

  it('the metrics are read from the results of the checks: points, summary, routes; an environment outside the scope is 404', async () => {
    const t = Date.now();
    const rows = Array.from({ length: 20 }, (_, i) => ({
      time: new Date(t - (i + 1) * 60_000 * 1.5),
      checkId: CHECK,
      envId: PROD,
      location: 'fra',
      roundAt: null,
      outcome: i % 10 === 0 ? ('fail' as const) : ('ok' as const),
      latencyMs: i % 10 === 0 ? null : 100 + i * 10,
      status: null,
      error: null,
      payload: null,
    }));
    await db.tenant(ORG, { userId: ENGINEER }, ({ query }) => insertResults(query, ORG, rows));
    const res = await call(base, `/api/v1/services/${GATEWAY}/metrics?env=${PROD}&range=1h`, as());
    expect(res.status).toBe(200);
    const body = res.body as { source: { kind: string }; points: { p50_ms: number; p95_ms: number; p99_ms: number; err_pct: number }[]; summary: { rps: number; p95_ms: number; err_pct: number; err_pct_after_deploy: number | null; sql_p95_ms: null }; routes: { route: string; err_pct: number }[] };
    expect(body.source.kind).toBe('checks');
    expect(body.points.length).toBeGreaterThan(0);
    for (const p of body.points) expect(p.p50_ms <= p.p95_ms && p.p95_ms <= p.p99_ms && p.err_pct >= 0 && p.err_pct <= 100).toBe(true);
    // 2 failures of 20 probes
    expect(body.summary.err_pct).toBe(10);
    expect(body.summary.p95_ms).toBeGreaterThan(100);
    expect(body.summary.sql_p95_ms).toBeNull();
    expect(body.routes).toHaveLength(1);
    expect(body.routes[0]?.route).toBe('tcp gateway.internal:443');
    expect(body.routes[0]?.err_pct).toBe(10);
    // 24h and 7d come from the hourly aggregate (no raw scan): same counts, approximate percentiles from the histogram
    for (const range of ['24h', '7d']) {
      const aggregated = await call(base, `/api/v1/services/${GATEWAY}/metrics?env=${PROD}&range=${range}`, as());
      expect(aggregated.status, range).toBe(200);
      const a = aggregated.body as typeof body;
      expect(a.summary.err_pct, range).toBe(10);
      expect(a.summary.p95_ms, range).toBeGreaterThanOrEqual(100);
      expect(a.summary.p95_ms, range).toBeLessThanOrEqual(400);
      expect(a.points.length, range).toBeGreaterThan(0);
      for (const p of a.points) expect(p.p50_ms <= p.p95_ms && p.p95_ms <= p.p99_ms, range).toBe(true);
      expect(a.routes[0]?.route, range).toBe('tcp gateway.internal:443');
    }
    // a limited member: their environment has no results, production is not theirs
    const limited = { user: LIMITED, org: ORG };
    expect(await call(base, `/api/v1/services/${GATEWAY}/metrics?env=${PROD}`, limited)).toMatchObject({ status: 404 });
    expect(await call(base, `/api/v1/services/${GATEWAY}/metrics`, limited)).toMatchObject({ status: 200, body: { points: [], routes: [] } });
    expect(await call(base, `/api/v1/services/${PG}/metrics`, limited)).toMatchObject({ status: 404 });
  });
});

describe('one note per incident and deploy (incident_events_deploy_note_key)', () => {
  it('the database refuses a second note of the same deploy, and lets notes without a deploy repeat', async () => {
    const deployId = uuidv7();
    const note = (data: object) => inOrg(ENGINEER, (models, transaction) => models.IncidentEvent!.create({ orgId: ORG, incidentId: INCIDENT, type: 'note', actorId: null, data }, { transaction }));
    await note({ kind: 'possible_deploy', deployId, version: '9' });
    await expect(note({ kind: 'possible_deploy', deployId, version: '9' })).rejects.toSatisfy((error: unknown) => error instanceof DbError && error.code === 'unique_violation');
    await note({ text: 'a person wrote this' });
    await note({ text: 'a person wrote this' });
  });

  it('two deploys recorded at once never leave two notes for one deploy on the incident', async () => {
    const send = (version: string, key: string) => call(base, '/api/v1/deploys', as(), { method: 'POST', key, body: { service: 'gateway', env: 'production', version } });
    const [a, b] = await Promise.all([send('4.0.0', 'k-race-1'), send('4.0.1', 'k-race-2')]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const notes = await inOrg(ENGINEER, (models, transaction) => models.IncidentEvent!.findAll({ where: { incidentId: INCIDENT, type: 'note' }, transaction }));
    const ids = notes.map((n) => (n['data'] as { deployId?: string }).deployId).filter((id): id is string => id !== undefined);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

function as() {
  return { user: ENGINEER, org: ORG };
}

describe('an archived environment grants nothing (T-296)', () => {
  const OLD = uuidv7();
  const MIXED = uuidv7();

  it('deploys, metrics and maintenance read only live environments, through the SQL of the filters', async () => {
    await db.user(MIXED, ({ models, transaction }) => models.User.create({ id: MIXED, email: `${MIXED.slice(-8)}@example.invalid`, locale: 'ru', timezone: 'Europe/Moscow', name: 'Mixed' }, { transaction }));
    await inOrg(ENGINEER, async (models, transaction) => {
      await models.Environment!.create({ orgId: ORG, id: OLD, name: 'Old', key: 'old', oncallEnabled: false }, { transaction });
      await models.ServiceEnv!.create({ orgId: ORG, serviceId: PG, envId: OLD }, { transaction });
    });
    await inOrg(MIXED, (models, transaction) => models.Membership!.create({ orgId: ORG, userId: MIXED, role: 'engineer', scopeKind: 'list', envScope: [OLD, STAGE] }, { transaction }));
    const old = await call(base, '/api/v1/deploys', as(), { method: 'POST', body: { service: 'postgresql', env: 'old', version: 'old-1' } });
    expect(old.status).toBe(201);
    const deploysOf = async (query = '') => ((await call(base, `/api/v1/services/${PG}/deploys${query}`, as())).body as { items: { version: string }[] }).items.map((d) => d.version);
    expect(await deploysOf()).toContain('old-1');
    const before = await call(base, '/api/v1/maintenance', { user: MIXED, org: ORG });
    expect((before.body as { items: { service_ids: string[] }[] }).items.some((w) => w.service_ids.includes(PG))).toBe(true);

    await inOrg(ENGINEER, (models, transaction) => models.Environment!.update({ archivedAt: new Date() }, { where: { id: OLD }, transaction }));

    expect(await call(base, '/api/v1/deploys', as(), { method: 'POST', body: { service: 'postgresql', env: 'old', version: 'old-2' } })).toMatchObject({ status: 404, body: { error: { code: 'not_found', field: 'body.env' } } });
    expect(await call(base, '/api/v1/deploys', as(), { method: 'POST', body: { service: 'postgresql', env: OLD, version: 'old-2' } })).toMatchObject({ status: 404 });
    expect(await deploysOf()).not.toContain('old-1');
    expect(await deploysOf(`?env=${OLD}`)).toEqual([]);
    expect(await call(base, `/api/v1/services/${PG}/metrics?env=${OLD}`, as())).toMatchObject({ status: 404, body: { error: { code: 'not_found', field: 'query.env' } } });
    // Scope old + staging: postgresql is seen only through the archived environment, so it does not exist for this member.
    expect(await call(base, `/api/v1/services/${PG}/deploys`, { user: MIXED, org: ORG })).toMatchObject({ status: 404 });
    const after = await call(base, '/api/v1/maintenance', { user: MIXED, org: ORG });
    expect(after.status).toBe(200);
    expect((after.body as { items: { service_ids: string[] }[] }).items.every((w) => !w.service_ids.includes(PG))).toBe(true);
    expect(after.body).toEqual((await call(base, '/api/v1/maintenance', { user: LIMITED, org: ORG })).body);
    const inDb = await inOrg(ENGINEER, (models, transaction) => models.Deploy!.findAll({ where: { envId: OLD }, transaction }));
    expect(inDb.map((d) => d['version'])).toEqual(['old-1']);
  });
});
