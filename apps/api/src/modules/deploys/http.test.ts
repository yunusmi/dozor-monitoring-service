// POST /api/v1/deploys through Nest and Express with the in-memory stand-in (testing.ts); the real database: deploys.integration.ts.
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Principal } from '../../app/index.ts';
import { DEPLOY_LINK_WINDOW_MS } from './link.ts';
import { apiModule } from './module.ts';
import { call, MemoryDb, published, startApi } from './testing.ts';

const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const OTHER = '0190a5b0-0000-7000-8000-0000000000cc';
const PROD = '0190a5b0-0000-7000-8000-0000000000e1';
const STAGE = '0190a5b0-0000-7000-8000-0000000000e2';
const FOREIGN_ENV = '0190a5b0-0000-7000-8000-0000000000e9';
const GATEWAY = '0190a5b0-0000-7000-8000-0000000000b1';
const DB = '0190a5b0-0000-7000-8000-0000000000b2';
const LONELY = '0190a5b0-0000-7000-8000-0000000000b3';
const ENGINEER = '0190a5b0-0000-7000-8000-000000000001';
const LIMITED = '0190a5b0-0000-7000-8000-000000000002';
const VIEWER = '0190a5b0-0000-7000-8000-000000000003';
const NAMELESS = '0190a5b0-0000-7000-8000-000000000004';
const PATH = '/api/v1/deploys';

const TOKEN = '0190a5b0-0000-7000-8000-00000000a0a0';
/** The principal of the guard and the stored token the handler reads again (created by the unlimited admin NAMELESS). */
function token(scopes: string[], envScope: string[] | null = null, stored: { scopes?: string[]; envScope?: string[] | null } = {}): Principal {
  const kept = stored.envScope === undefined ? envScope : stored.envScope;
  db.insert('ApiToken', { orgId: ORG, id: TOKEN, scopes: stored.scopes ?? scopes, scopeKind: kept === null ? 'all' : 'list', envScope: kept ?? [], createdBy: NAMELESS, expiresAt: null, lastUsedAt: null });
  return { kind: 'token', tokenId: TOKEN, orgId: ORG, scopes, envScope } as Principal;
}
const body = (over: Record<string, unknown> = {}) => ({ service: 'gateway', env: 'production', version: '1.4.3', deployed_by: 'typed by the client', ...over });

let db: MemoryDb;
let app: INestApplication;
let base = '';

function seed(): void {
  db.tables = {};
  db.audits.length = 0;
  published.length = 0;
  db.insert('Environment', { orgId: ORG, id: PROD, key: 'production', name: 'Production' });
  db.insert('Environment', { orgId: ORG, id: STAGE, key: 'staging', name: 'Staging' });
  db.insert('Environment', { orgId: OTHER, id: FOREIGN_ENV, key: 'abroad', name: 'Abroad' });
  db.insert('Service', { orgId: ORG, id: GATEWAY, name: 'gateway' });
  db.insert('Service', { orgId: ORG, id: DB, name: 'postgresql' });
  db.insert('Service', { orgId: ORG, id: LONELY, name: 'lonely' });
  db.insert('ServiceEnv', { orgId: ORG, serviceId: GATEWAY, envId: PROD });
  db.insert('ServiceEnv', { orgId: ORG, serviceId: GATEWAY, envId: STAGE });
  db.insert('ServiceEnv', { orgId: ORG, serviceId: DB, envId: PROD });
  db.insert('ServiceDep', { orgId: ORG, serviceId: GATEWAY, dependsOnId: DB });
  const member = (userId: string, role: string, envScope: string[] | null, name: string | null) => {
    db.insert('Membership', { orgId: ORG, userId, role, scopeKind: envScope === null ? 'all' : 'list', envScope: envScope ?? [], teams: [] });
    db.insert('User', { id: userId, email: `${userId.slice(-4)}@example.invalid`, name });
  };
  member(ENGINEER, 'engineer', null, 'Аня К.');
  member(LIMITED, 'engineer', [STAGE], 'Limited');
  member(VIEWER, 'viewer', null, 'Viewer');
  member(NAMELESS, 'admin', null, null);
}

const incident = (id: string, envId: string, rootServiceId: string | null, startsAfterMs: number) =>
  db.insert('Incident', { orgId: ORG, id, envId, rootServiceId, startedAt: new Date(db.now.getTime() + startsAfterMs) });

beforeAll(async () => {
  db = new MemoryDb(['Deploy', 'Incident', 'IncidentEvent']);
  ({ app, base } = await startApi(db.database(), [apiModule]));
});
afterAll(async () => {
  await app.close();
});
beforeEach(seed);

describe('who records a deploy', () => {
  it('a person: deployed_by is stamped by the server, the typed value is ignored; source manual; audited without the name', async () => {
    const res = await call(base, PATH, { user: ENGINEER, org: ORG }, { method: 'POST', body: body() });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ env_id: PROD, service_id: GATEWAY, version: '1.4.3', deployed_by: 'Аня К.', source: 'manual', at: db.now.toISOString() });
    expect(db.rows('Deploy')).toHaveLength(1);
    expect(db.audits).toHaveLength(1);
    expect(JSON.stringify(db.audits[0])).not.toContain('Аня');
    expect(db.audits[0]).toMatchObject({ orgId: ORG, objectType: 'deploy', envId: PROD });
  });

  it('a person without a display name is stamped with the address', async () => {
    const res = await call(base, PATH, { user: NAMELESS, org: ORG }, { method: 'POST', body: body({ service: GATEWAY, env: PROD }) });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ deployed_by: `${NAMELESS.slice(-4)}@example.invalid` });
  });

  it('CI with deploys:write: deployed_by is what CI says, source ci', async () => {
    const res = await call(base, PATH, { token: token(['deploys:write']) }, { method: 'POST', body: body({ deployed_by: 'GitLab CI' }) });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ deployed_by: 'GitLab CI', source: 'ci' });
    expect(db.audits[0]).toMatchObject({ actorType: 'token' });
    expect(JSON.stringify(db.audits[0])).toContain('GitLab CI');
  });

  it('a token without deploys:write, a viewer, nobody: refused and nothing stored', async () => {
    expect((await call(base, PATH, { token: token(['checks:write']) }, { method: 'POST', body: body() })).body).toMatchObject({ error: { code: 'insufficient_scope' } });
    expect((await call(base, PATH, { user: VIEWER, org: ORG }, { method: 'POST', body: body() })).body).toMatchObject({ error: { code: 'forbidden' } });
    expect((await call(base, PATH, {}, { method: 'POST', body: body() })).status).toBe(401);
    expect(db.rows('Deploy')).toHaveLength(0);
    expect(db.audits).toHaveLength(0);
  });
});

describe('environments and services', () => {
  it('a member limited to staging deploys there only, and learns nothing outside it', async () => {
    const as = { user: LIMITED, org: ORG };
    expect((await call(base, PATH, as, { method: 'POST', body: body({ env: 'staging' }) })).status).toBe(201);
    const prod = await call(base, PATH, as, { method: 'POST', body: body() });
    expect(prod).toMatchObject({ status: 403, body: { error: { code: 'env_scope_denied', field: 'body.env' } } });
    // postgresql lives in production only: for this member it does not exist, like a service that really does not.
    const hidden = await call(base, PATH, as, { method: 'POST', body: body({ service: 'postgresql', env: 'staging' }) });
    const missing = await call(base, PATH, as, { method: 'POST', body: body({ service: 'nothing', env: 'staging' }) });
    expect(hidden).toEqual(missing);
    expect(hidden).toMatchObject({ status: 404, body: { error: { code: 'not_found', field: 'body.service' } } });
    // An environment that does not exist and one outside the scope get the same answer.
    const unknownEnv = await call(base, PATH, as, { method: 'POST', body: body({ env: 'nowhere' }) });
    expect(unknownEnv).toEqual(prod);
    expect(db.rows('Deploy')).toHaveLength(1);
  });

  it('a token is read again in the transaction: a right revoked or narrowed since the authentication counts', async () => {
    const narrowed = await call(base, PATH, { token: token(['deploys:write'], null, { envScope: [STAGE] }) }, { method: 'POST', body: body() });
    expect(narrowed).toMatchObject({ status: 403, body: { error: { code: 'env_scope_denied' } } });
    db.tables['ApiToken'] = [];
    const revoked = await call(base, PATH, { token: { kind: 'token', tokenId: TOKEN, orgId: ORG, scopes: ['deploys:write'], envScope: null } }, { method: 'POST', body: body() });
    expect(revoked).toMatchObject({ status: 401, body: { error: { code: 'token_invalid' } } });
    expect(db.rows('Deploy')).toHaveLength(0);
    expect(published).toEqual([]);
  });

  it('a token limited to staging is held to it like a person', async () => {
    const res = await call(base, PATH, { token: token(['deploys:write'], [STAGE]) }, { method: 'POST', body: body() });
    expect(res).toMatchObject({ status: 403, body: { error: { code: 'env_scope_denied' } } });
    db.tables['ApiToken'] = [];
    expect((await call(base, PATH, { token: token(['deploys:write'], []) }, { method: 'POST', body: body({ env: 'staging' }) })).status).toBe(404);
  });

  it('unknown service or environment, a service outside the environment, an environment of another company', async () => {
    const as = { user: ENGINEER, org: ORG };
    expect((await call(base, PATH, as, { method: 'POST', body: body({ service: 'nothing' }) })).body).toMatchObject({ error: { code: 'not_found', field: 'body.service' } });
    expect((await call(base, PATH, as, { method: 'POST', body: body({ env: 'nowhere' }) })).body).toMatchObject({ error: { code: 'not_found', field: 'body.env' } });
    expect((await call(base, PATH, as, { method: 'POST', body: body({ env: FOREIGN_ENV }) })).body).toMatchObject({ error: { code: 'not_found', field: 'body.env' } });
    expect((await call(base, PATH, as, { method: 'POST', body: body({ service: 'lonely' }) })).body).toMatchObject({ error: { code: 'validation_failed', field: 'body.env' } });
    expect((await call(base, PATH, as, { method: 'POST', body: body({ service: 'postgresql', env: 'staging' }) })).body).toMatchObject({ error: { code: 'validation_failed' } });
    expect(db.rows('Deploy')).toHaveLength(0);
  });

  it('the contract refuses what it does not know: source, at, an empty deployed_by', async () => {
    const as = { user: ENGINEER, org: ORG };
    expect((await call(base, PATH, as, { method: 'POST', body: body({ source: 'ci' }) })).status).toBe(400);
    expect((await call(base, PATH, as, { method: 'POST', body: body({ at: '2026-01-01T00:00:00Z' }) })).status).toBe(400);
    expect((await call(base, PATH, as, { method: 'POST', body: body({ deployed_by: '' }) })).status).toBe(400);
  });
});

describe('link to incidents (core findDeployLink, 30 minutes)', () => {
  it('links an incident of the service or of a dependent service that started within the window after the deploy, once', async () => {
    incident('0190a5b0-0000-7000-8000-00000000c001', PROD, GATEWAY, 5 * 60_000);
    incident('0190a5b0-0000-7000-8000-00000000c002', PROD, GATEWAY, DEPLOY_LINK_WINDOW_MS + 60_000);
    incident('0190a5b0-0000-7000-8000-00000000c003', STAGE, GATEWAY, 60_000);
    incident('0190a5b0-0000-7000-8000-00000000c004', PROD, null, 60_000);
    incident('0190a5b0-0000-7000-8000-00000000c005', PROD, GATEWAY, -60_000);
    const res = await call(base, PATH, { token: token(['deploys:write']) }, { method: 'POST', body: body({ service: 'postgresql' }) });
    expect(res.status).toBe(201);
    const id = (res.body as { id: string }).id;
    expect(db.rows('IncidentEvent')).toEqual([
      expect.objectContaining({ orgId: ORG, incidentId: '0190a5b0-0000-7000-8000-00000000c001', type: 'note', actorId: null, data: { kind: 'possible_deploy', deployId: id, version: '1.4.3' } }),
    ]);
    expect(JSON.stringify(db.audits[0]?.['diff'])).toContain('"linked_incidents"');
    const eventId = db.rows('IncidentEvent')[0]?.['id'];
    expect(published).toEqual([
      { type: 'incident.event', org_id: ORG, env_id: PROD, at: db.now.toISOString(), data: { incident_id: '0190a5b0-0000-7000-8000-00000000c001', event_id: eventId, event_type: 'note' } },
    ]);
    expect(JSON.stringify(db.audits[0]?.['diff'])).toContain('0190a5b0-0000-7000-8000-00000000c001');
  });

  it('a deploy of a service the incident does not depend on is no link', async () => {
    incident('0190a5b0-0000-7000-8000-00000000c006', PROD, DB, 60_000);
    await call(base, PATH, { token: token(['deploys:write']) }, { method: 'POST', body: body() });
    expect(db.rows('IncidentEvent')).toHaveLength(0);
  });
});

describe('fail closed', () => {
  it('without the ops models (T-023) the answer is 500 and nothing is written', async () => {
    const bare = new MemoryDb([]);
    bare.tables = structuredClone(db.tables);
    const started = await startApi(bare.database(), [apiModule]);
    try {
      const res = await call(started.base, PATH, { user: ENGINEER, org: ORG }, { method: 'POST', body: body() });
      expect(res).toMatchObject({ status: 500, body: { error: { code: 'internal' } } });
      expect(bare.audits).toHaveLength(0);
    } finally {
      await started.app.close();
    }
  });
});
