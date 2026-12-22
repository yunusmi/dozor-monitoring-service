// POST /api/v1/deploys through Nest and Express with the in-memory stand-in (testing.ts); the real database: deploys.integration.ts.
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Principal } from '../../app/index.ts';
import { DEPLOY_LINK_WINDOW_MS, linkIncidentsTo } from './link.ts';
import { DbError } from '@dozor/database/client';
import { FIRST_INCIDENTS_SQL } from './list.ts';
import { deployModels } from './models.ts';
import { apiModule } from './module.ts';
import { call, MemoryDb, published, startApi } from './testing.ts';

const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const OTHER = '0190a5b0-0000-7000-8000-0000000000cc';
const PROD = '0190a5b0-0000-7000-8000-0000000000e1';
const STAGE = '0190a5b0-0000-7000-8000-0000000000e2';
const FOREIGN_ENV = '0190a5b0-0000-7000-8000-0000000000e9';
const ARCHIVED = '0190a5b0-0000-7000-8000-0000000000e3';
const GATEWAY = '0190a5b0-0000-7000-8000-0000000000b1';
const DB = '0190a5b0-0000-7000-8000-0000000000b2';
const LONELY = '0190a5b0-0000-7000-8000-0000000000b3';
const ENGINEER = '0190a5b0-0000-7000-8000-000000000001';
const LIMITED = '0190a5b0-0000-7000-8000-000000000002';
const VIEWER = '0190a5b0-0000-7000-8000-000000000003';
const NAMELESS = '0190a5b0-0000-7000-8000-000000000004';
const MIXED = '0190a5b0-0000-7000-8000-000000000005';
const IN_ARCHIVED = '0190a5b0-0000-7000-8000-000000000006';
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
  // Archived a day ago (Q-65): it grants nothing until it is restored. No service is in it unless a test says so.
  db.insert('Environment', { orgId: ORG, id: ARCHIVED, key: 'old', name: 'Old', archivedAt: new Date(db.now.getTime() - 24 * 3_600_000) });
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
  member(MIXED, 'engineer', [ARCHIVED, STAGE], 'Mixed');
  member(IN_ARCHIVED, 'engineer', [ARCHIVED], 'Archived only');
}

const incident = (id: string, envId: string, rootServiceId: string | null, startsAfterMs: number) =>
  db.insert('Incident', { orgId: ORG, id, envId, rootServiceId, startedAt: new Date(db.now.getTime() + startsAfterMs) });

beforeAll(async () => {
  db = new MemoryDb(['Deploy', 'Incident', 'IncidentEvent', 'OrgSettings']);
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
    const bare = new MemoryDb(['OrgSettings']);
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

const LIST = (service: string, query = '') => `/api/v1/services/${service}/deploys${query}`;
const deploy = (id: string, envId: string, serviceId: string, agoMs: number, version = id.slice(-2)) =>
  db.insert('Deploy', { orgId: ORG, id, envId, serviceId, version, deployedBy: 'CI', source: 'ci', at: new Date(db.now.getTime() - agoMs) });
const D1 = '0190a5b0-0000-7000-8000-0000000000d1';
const D2 = '0190a5b0-0000-7000-8000-0000000000d2';
const D3 = '0190a5b0-0000-7000-8000-0000000000d3';
const D4 = '0190a5b0-0000-7000-8000-0000000000d4';
const H = 3_600_000;

/** What FIRST_INCIDENTS_SQL answers (the real statement runs in deploys.integration.ts). */
function lateral(sql: string, values: readonly unknown[]): Record<string, unknown>[] {
  if (sql !== FIRST_INCIDENTS_SQL) return [];
  const ids = values[1] as string[];
  return db.rows('Deploy').filter((d) => ids.includes(d['id'] as string)).map((d) => {
    const at = (d['at'] as Date).getTime();
    const hit = db.rows('Incident')
      .filter((i) => i['rootServiceId'] === d['serviceId'] && i['envId'] === d['envId'] && (i['startedAt'] as Date).getTime() >= at && (i['startedAt'] as Date).getTime() <= at + 86_400_000)
      .sort((a, b) => (a['startedAt'] as Date).getTime() - (b['startedAt'] as Date).getTime())[0];
    return { deploy_id: d['id'], deploy_at: d['at'], number: hit?.['number'] ?? null, title: hit?.['title'] ?? null, started_at: hit?.['startedAt'] ?? null };
  });
}

describe('GET /services/{id}/deploys', () => {
  beforeEach(() => {
    db.onQuery = lateral;
    deploy(D1, PROD, GATEWAY, 30 * H);
    deploy(D2, PROD, GATEWAY, 10 * H);
    deploy(D3, STAGE, GATEWAY, 5 * H);
    deploy(D4, PROD, DB, 2 * H);
    db.insert('Incident', { orgId: ORG, id: '0190a5b0-0000-7000-8000-00000000c101', envId: PROD, rootServiceId: GATEWAY, startedAt: new Date(db.now.getTime() - 10 * H + 120_000), number: 147, title: 'gateway\n/health -> 503' });
    db.insert('Incident', { orgId: ORG, id: '0190a5b0-0000-7000-8000-00000000c102', envId: PROD, rootServiceId: GATEWAY, startedAt: new Date(db.now.getTime() - 10 * H + 600_000), number: 148, title: 'later' });
    // wrong env: a production deploy is not followed by a staging-only incident of the same time; other service: not this service's
    db.insert('Incident', { orgId: ORG, id: '0190a5b0-0000-7000-8000-00000000c103', envId: STAGE, rootServiceId: GATEWAY, startedAt: new Date(db.now.getTime() - 5 * H), number: 149, title: 'staging incident' });
    db.insert('Incident', { orgId: ORG, id: '0190a5b0-0000-7000-8000-00000000c104', envId: PROD, rootServiceId: DB, startedAt: new Date(db.now.getTime() - 30 * H + 60_000), number: 150, title: 'other service' });
  });

  it('the deploys of the service newest first, in the shape of the contract, with the first incident after each and no message yet', async () => {
    const res = await call(base, LIST(GATEWAY), { user: VIEWER, org: ORG });
    expect(res.status).toBe(200);
    const items = (res.body as { items: Record<string, unknown>[]; next_cursor: unknown }).items;
    expect(items.map((d) => d['id'])).toEqual([D3, D2, D1]);
    expect(items[1]).toMatchObject({ id: D2, env_id: PROD, service_id: GATEWAY, source: 'ci', message: null, first_incident: { title: 'INC-147 · gateway /health -> 503', after_s: 120 } });
    expect(items[0]).toMatchObject({ id: D3, first_incident: { title: 'INC-149 · staging incident', after_s: 0 } });
    expect(items[2]).toMatchObject({ id: D1, first_incident: { title: 'INC-147 · gateway /health -> 503', after_s: 72_120 } });
    // D1 is 20 hours before that incident (inside 24 h); the incident of another service a minute after it is not the service's
  });

  it('?env= narrows to an environment, a page follows the cursor', async () => {
    expect(((await call(base, LIST(GATEWAY, `?env=${STAGE}`), { user: VIEWER, org: ORG })).body as { items: unknown[] }).items).toHaveLength(1);
    const first = await call(base, LIST(GATEWAY, '?limit=2'), { user: VIEWER, org: ORG });
    const cursor = (first.body as { next_cursor: string }).next_cursor;
    expect(typeof cursor).toBe('string');
    const next = await call(base, LIST(GATEWAY, `?limit=2&cursor=${encodeURIComponent(cursor)}`), { user: VIEWER, org: ORG });
    expect((next.body as { items: { id: string }[]; next_cursor: unknown }).items.map((d) => d.id)).toEqual([D1]);
    expect((next.body as { next_cursor: unknown }).next_cursor).toBeNull();
  });

  it('the first incidents of a page are read in one statement, however many deploys it has', async () => {
    db.queries.length = 0;
    await call(base, LIST(GATEWAY), { user: VIEWER, org: ORG });
    expect(db.queries.filter((q) => q.startsWith('query '))).toHaveLength(1);
    expect(db.queries).not.toContain('Incident.findAll');
  });

  it('a member limited to staging sees the staging deploys only; production, a service outside the scope and an unknown id are 404', async () => {
    const as = { user: LIMITED, org: ORG };
    const res = await call(base, LIST(GATEWAY), as);
    expect((res.body as { items: { id: string }[] }).items.map((d) => d.id)).toEqual([D3]);
    expect(await call(base, LIST(GATEWAY, `?env=${PROD}`), as)).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } });
    expect(await call(base, LIST(DB), as)).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } });
    expect(await call(base, LIST('0190a5b0-0000-7000-8000-0000000000ff'), as)).toMatchObject({ status: 404 });
    expect((await call(base, LIST(GATEWAY, '?env=nope'), as)).status).toBe(400);
  });

  it('is for people: a token is refused, a stranger company sees nothing', async () => {
    expect((await call(base, LIST(GATEWAY), { token: token(['deploys:write']) })).status).toBe(401);
    expect((await call(base, LIST(GATEWAY), { user: VIEWER, org: OTHER })).status).toBeGreaterThanOrEqual(403);
  });
});

describe('GET /services/{id}/metrics', () => {
  const METRICS = (service: string, query = '') => `/api/v1/services/${service}/metrics${query}`;

  it('answers in the shape of the contract; a limited member gets only their environments, a service outside them is 404', async () => {
    const res = await call(base, METRICS(GATEWAY, '?range=7d'), { user: VIEWER, org: ORG });
    expect(res.status).toBe(200);
    // the stand-in has no checks for the service: no source to read from
    expect(res.body).toMatchObject({ source: null, points: [], routes: [], summary: { sql_p95_ms: null } });
    const as = { user: LIMITED, org: ORG };
    expect((await call(base, METRICS(GATEWAY, `?env=${STAGE}`), as)).status).toBe(200);
    expect(await call(base, METRICS(GATEWAY, `?env=${PROD}`), as)).toMatchObject({ status: 404, body: { error: { code: 'not_found', field: 'query.env' } } });
    expect(await call(base, METRICS(DB), as)).toMatchObject({ status: 404 });
    expect((await call(base, METRICS(GATEWAY, '?range=2y'), as)).status).toBe(400);
  });
});

describe('deployed_by', () => {
  it('a person may leave it out: the server stamps them', async () => {
    const without: Record<string, unknown> = body();
    delete without['deployed_by'];
    const res = await call(base, PATH, { user: ENGINEER, org: ORG }, { method: 'POST', body: without });
    expect(res).toMatchObject({ status: 201, body: { deployed_by: 'Аня К.', source: 'manual' } });
  });

  it('a CI token must say it', async () => {
    const without: Record<string, unknown> = body();
    delete without['deployed_by'];
    const res = await call(base, PATH, { token: token(['deploys:write']) }, { method: 'POST', body: without });
    expect(res).toMatchObject({ status: 400, body: { error: { code: 'validation_failed', field: 'body.deployed_by' } } });
    expect(db.rows('Deploy')).toHaveLength(0);
  });
});

describe('a later deploy supersedes the note of an older one', () => {
  const INC = '0190a5b0-0000-7000-8000-00000000c201';
  const notes = () => db.rows('IncidentEvent').map((e) => e['data']);

  it('recording a later deploy over HTTP: the incident gets the note of the new one, which says what it supersedes', async () => {
    // D1 ten minutes ago was linked by the engine; the incident starts 5 minutes after the deploy about to be recorded
    deploy(D1, PROD, GATEWAY, 10 * 60_000, '1.0');
    incident(INC, PROD, GATEWAY, 5 * 60_000);
    db.insert('IncidentEvent', { orgId: ORG, incidentId: INC, type: 'note', actorId: null, at: db.now, data: { kind: 'possible_deploy', deployId: D1, version: '1.0' } });
    const res = await call(base, PATH, { token: token(['deploys:write']) }, { method: 'POST', body: body({ version: '2.0' }) });
    const id = (res.body as { id: string }).id;
    expect(notes()).toEqual([
      { kind: 'possible_deploy', deployId: D1, version: '1.0' },
      { kind: 'possible_deploy', deployId: id, version: '2.0', supersedes: D1 },
    ]);
  });

  it('one note per deploy: the note is added once with `supersedes`, a repeated pass adds nothing', async () => {
    deploy(D1, PROD, GATEWAY, 20 * 60_000, '1.0');
    const newer = deploy(D2, PROD, GATEWAY, 10 * 60_000, '2.0');
    incident(INC, PROD, GATEWAY, -5 * 60_000);
    db.insert('IncidentEvent', { orgId: ORG, incidentId: INC, type: 'note', actorId: null, at: db.now, data: { kind: 'possible_deploy', deployId: D1, version: '1.0' } });
    const run = () => db.database().tenant(ORG, {}, (scope) => linkIncidentsTo(scope, deployModels(scope), newer as never));
    // the incident (5 minutes ago) is within 30 minutes after D2 only when D2 is before it: D2 is 10 minutes ago
    expect(await run()).toHaveLength(1);
    expect(notes()).toEqual([
      { kind: 'possible_deploy', deployId: D1, version: '1.0' },
      { kind: 'possible_deploy', deployId: D2, version: '2.0', supersedes: D1 },
    ]);
    expect(await run()).toHaveLength(0);
    expect(notes()).toHaveLength(2);
  });

  it('a deploy that an even later one has replaced adds no note, and many incidents cost a fixed number of queries', async () => {
    const older = deploy(D1, PROD, GATEWAY, 20 * 60_000, '1.0');
    deploy(D2, PROD, GATEWAY, 10 * 60_000, '2.0');
    for (let i = 0; i < 6; i += 1) {
      const id = `0190a5b0-0000-7000-8000-00000000c3${String(i).padStart(2, '0')}`;
      incident(id, PROD, GATEWAY, -5 * 60_000);
      db.insert('IncidentEvent', { orgId: ORG, incidentId: id, type: 'note', actorId: null, at: db.now, data: { kind: 'possible_deploy', deployId: D2, version: '2.0' } });
    }
    db.queries.length = 0;
    // incidents start 5 minutes ago: D1 (20 min ago) is not the best link any more, so none is linked, with the same few reads
    await db.database().tenant(ORG, {}, (scope) => linkIncidentsTo(scope, deployModels(scope), older as never));
    expect(db.rows('IncidentEvent')).toHaveLength(6);
    expect(db.queries.length).toBeLessThanOrEqual(3);
  });
});

describe('two transactions at once (the unique index)', () => {
  const INC = '0190a5b0-0000-7000-8000-00000000c401';
  const raced = async (constraint: string) => {
    deploy(D2, PROD, GATEWAY, 10 * 60_000, '2.0');
    const row = db.rows('Deploy')[0] as never;
    incident(INC, PROD, GATEWAY, -5 * 60_000);
    const failing = (scope: Parameters<typeof deployModels>[0]) => ({ ...scope, savepoint: () => Promise.reject(new DbError('unique_violation', { constraint })) });
    return db.database().tenant(ORG, {}, (scope) => linkIncidentsTo(failing(scope), deployModels(scope), row));
  };

  it('the loser of the race on the deploy note index skips the note: nothing linked, nothing thrown', async () => {
    expect(await raced('incident_events_deploy_note_key')).toEqual([]);
  });

  it('any other unique violation is not swallowed', async () => {
    await expect(raced('incident_events_pkey')).rejects.toBeInstanceOf(DbError);
  });
});

describe('archived environments grant nothing (T-296)', () => {
  const D5 = '0190a5b0-0000-7000-8000-0000000000d5';
  const METRICS = (service: string, query = '') => `/api/v1/services/${service}/metrics${query}`;
  const ids = (res: { body: unknown }): string[] => (res.body as { items: { id: string }[] }).items.map((d) => d.id);
  beforeEach(() => {
    db.onQuery = lateral;
    db.insert('ServiceEnv', { orgId: ORG, serviceId: GATEWAY, envId: ARCHIVED });
    db.insert('ServiceEnv', { orgId: ORG, serviceId: DB, envId: ARCHIVED });
    db.insert('ServiceEnv', { orgId: ORG, serviceId: LONELY, envId: ARCHIVED });
    deploy(D3, STAGE, GATEWAY, 5 * H);
    deploy(D5, ARCHIVED, GATEWAY, 3 * H);
  });

  it('POST: an archived environment is answered like a missing one, by key and by id, for a caller of every environment too', async () => {
    const as = { user: ENGINEER, org: ORG };
    const missing = await call(base, PATH, as, { method: 'POST', body: body({ env: 'nowhere' }) });
    expect(missing).toMatchObject({ status: 404, body: { error: { code: 'not_found', field: 'body.env' } } });
    expect(await call(base, PATH, as, { method: 'POST', body: body({ env: 'old' }) })).toEqual(missing);
    expect(await call(base, PATH, as, { method: 'POST', body: body({ env: ARCHIVED }) })).toEqual(missing);
    expect(await call(base, PATH, { token: token(['deploys:write']) }, { method: 'POST', body: body({ env: 'old' }) })).toMatchObject({ status: 404 });
    expect(db.rows('Deploy').map((d) => d['id'])).toEqual([D3, D5]);
    expect(db.audits).toHaveLength(0);
  });

  it('POST: a scope of staging + archived is a scope of staging; a service seen only through the archived one does not exist', async () => {
    const as = { user: MIXED, org: ORG };
    expect((await call(base, PATH, as, { method: 'POST', body: body({ env: 'staging' }) })).status).toBe(201);
    // postgresql is in production and the archived environment: for this member it is like a service that does not exist.
    const hidden = await call(base, PATH, as, { method: 'POST', body: body({ service: 'postgresql', env: 'staging' }) });
    expect(hidden).toEqual(await call(base, PATH, as, { method: 'POST', body: body({ service: 'nothing', env: 'staging' }) }));
    expect(hidden).toMatchObject({ status: 404, body: { error: { code: 'not_found', field: 'body.service' } } });
    // The archived environment of the scope is outside it, like one that does not exist.
    expect(await call(base, PATH, as, { method: 'POST', body: body({ env: 'old' }) })).toMatchObject({ status: 403, body: { error: { code: 'env_scope_denied', field: 'body.env' } } });
    // A scope of archived environments only: nothing is seen, never everything (no service exists for it).
    expect(await call(base, PATH, { user: IN_ARCHIVED, org: ORG }, { method: 'POST', body: body({ env: 'old' }) })).toMatchObject({ status: 404, body: { error: { code: 'not_found', field: 'body.service' } } });
    expect(db.rows('Deploy')).toHaveLength(3);
  });

  it('POST: a token of staging + archived is held to staging; one of the archived environment only gets nothing', async () => {
    const mixed = await call(base, PATH, { token: token(['deploys:write'], [ARCHIVED, STAGE]) }, { method: 'POST', body: body({ env: 'old' }) });
    expect(mixed).toMatchObject({ status: 403, body: { error: { code: 'env_scope_denied' } } });
    db.tables['ApiToken'] = [];
    const only = await call(base, PATH, { token: token(['deploys:write'], [ARCHIVED]) }, { method: 'POST', body: body({ env: 'old' }) });
    expect(only).toMatchObject({ status: 404, body: { error: { code: 'not_found', field: 'body.service' } } });
    expect(db.rows('Deploy')).toHaveLength(2);
  });

  it('GET deploys: those of an archived environment are shown to nobody; ?env= of it is empty, or 404 for a limited member', async () => {
    expect(ids(await call(base, LIST(GATEWAY), { user: VIEWER, org: ORG }))).toEqual([D3]);
    const asked = await call(base, LIST(GATEWAY, `?env=${ARCHIVED}`), { user: VIEWER, org: ORG });
    expect(asked).toMatchObject({ status: 200, body: { items: [], next_cursor: null } });
    expect(ids(await call(base, LIST(GATEWAY), { user: MIXED, org: ORG }))).toEqual([D3]);
    expect(await call(base, LIST(GATEWAY, `?env=${ARCHIVED}`), { user: MIXED, org: ORG })).toMatchObject({ status: 404, body: { error: { code: 'not_found', field: 'query.env' } } });
    // lonely is in the archived environment only: a limited member does not see it, an unlimited one sees an empty list.
    expect(await call(base, LIST(LONELY), { user: MIXED, org: ORG })).toMatchObject({ status: 404 });
    expect(await call(base, LIST(LONELY), { user: VIEWER, org: ORG })).toMatchObject({ status: 200, body: { items: [] } });
    expect((await call(base, LIST(GATEWAY), { user: IN_ARCHIVED, org: ORG })).status).toBe(403);
  });

  it('GET metrics: an archived environment of the service cannot be read, by anyone', async () => {
    expect(await call(base, METRICS(GATEWAY, `?env=${ARCHIVED}`), { user: VIEWER, org: ORG })).toMatchObject({ status: 404, body: { error: { code: 'not_found', field: 'query.env' } } });
    expect(await call(base, METRICS(GATEWAY, `?env=${ARCHIVED}`), { user: MIXED, org: ORG })).toMatchObject({ status: 404 });
    expect((await call(base, METRICS(GATEWAY, `?env=${STAGE}`), { user: MIXED, org: ORG })).status).toBe(200);
    expect(await call(base, METRICS(LONELY), { user: MIXED, org: ORG })).toMatchObject({ status: 404 });
  });
});
