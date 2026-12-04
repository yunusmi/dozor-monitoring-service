// POST /api/v1/deploys and GET/POST /api/v1/maintenance on the real database of a slot (RLS, grants, triggers, SQL of the filters).
// Run: see vitest.integration.config.ts here. Needs the ops tables and models of T-023.
import type { INestApplication } from '@nestjs/common';
import { createAppDatabase, parseDatabaseUrl, uuidv7 } from '@dozor/database/client';
import { defineCoreModels } from '@dozor/database/models/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { url } from '../../../test/slots.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { apiModule as maintenanceModule } from '../maintenance/module.ts';
import { apiModule as deploysModule } from './module.ts';
import { call, startApi } from './testing.ts';

type Models = Record<string, { create(values: object, options: object): Promise<unknown>; findAll(options: object): Promise<Record<string, unknown>[]> }>;

/** Core plus the ops models of T-023, named by a variable so that the typecheck passes before T-023 is merged. */
async function database(): Promise<ApiDatabase> {
  const opsPath = '@dozor/database/models/ops';
  const ops = (await import(opsPath)) as { defineOpsModels: (sequelize: unknown) => Record<string, unknown> };
  return createAppDatabase(
    { ...parseDatabaseUrl(url('dozor_app')), tls: false, poolMax: 4, acquireTimeoutMs: 15_000, connectTimeoutMs: 15_000, scopeTimeoutMs: 30_000, applicationName: 'dozor-api-it-t080' },
    (sequelize) => ({ ...defineCoreModels(sequelize), ...ops.defineOpsModels(sequelize) }),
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
const H = 3_600_000;

async function inOrg<T>(userId: string, fn: (models: Models, transaction: unknown) => Promise<T>): Promise<T> {
  return db.tenant(ORG, { userId }, ({ models, transaction }) => fn(models as unknown as Models, transaction));
}

beforeAll(async () => {
  db = await database();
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
