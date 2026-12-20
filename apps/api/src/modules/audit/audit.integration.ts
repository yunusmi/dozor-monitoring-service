// Audit log, CSV, usage and export against the real database of a slot (config: test/vitest.integration.config.ts).
import { randomUUID } from 'node:crypto';
import { orgsAudit, UsageResponse } from '@dozor/contracts/orgs';
import type { JsonObject } from '@dozor/database/models/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, type Person } from '../../../test/support.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { call, startModulesApi, type TestApi } from '../tokens/integration-support.ts';
import { unzip } from './zip.ts';

let db: ApiDatabase;
let api: TestApi;
let owner: Person;
let admin: Person;
let viewer: Person;
let limitedAdmin: Person;
let stranger: Person;
let a: Company;
let b: Company;
let tokenValue = '';
const objectId = randomUUID();

const auditPath = (company: Company, query = ''): string => `/api/v1/orgs/${company.orgId}/audit${query}`;

async function writeAudit(company: Company, entries: { actorId: string; action: string; objectType: string; objectId?: string; envId?: string; diff?: JsonObject }[]): Promise<void> {
  await db.tenant(company.orgId, async ({ models, transaction, orgId }) => {
    for (const e of entries) {
      await models.AuditLog.create(
        { orgId, actorType: 'user', actorId: e.actorId, action: e.action, objectType: e.objectType, objectId: e.objectId ?? null, envId: e.envId ?? null, diff: e.diff ?? null, source: 'web' },
        { transaction },
      );
    }
  });
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  admin = await createPerson(db);
  viewer = await createPerson(db);
  limitedAdmin = await createPerson(db);
  stranger = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, stranger);
  await addMember(db, a, admin, 'admin');
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, limitedAdmin, 'admin', [a.envId]);
  await db.user(admin.userId, ({ models, transaction }) => models.User.update({ name: '=cmd|calc' }, { where: { id: admin.userId }, transaction }));
  await writeAudit(a, [
    { actorId: owner.userId, action: 'service.update', objectType: 'service', objectId, envId: a.envId, diff: { after: { name: '@SUM(A1)' } } },
    { actorId: admin.userId, action: 'check.create', objectType: 'check' },
    { actorId: admin.userId, action: 'check.update', objectType: 'check' },
  ]);
  await writeAudit(b, [{ actorId: stranger.userId, action: 'secret.create', objectType: 'secret_of_b' }]);
  api = await startModulesApi(db);
  const created = await call(api, `/api/v1/orgs/${a.orgId}/api-tokens`, {
    method: 'POST',
    user: owner.userId,
    key: randomUUID(),
    body: { name: 'Export me', scopes: ['deploys:write'], env_scope: null, expires_at: null },
  });
  tokenValue = String(created.body['token']);
  await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
    const service = await models.Service.create({ orgId, name: 'API', type: 'http' }, { transaction });
    await models.ServiceEnv.create({ orgId, serviceId: service.id, envId: a.envId, baseUrl: 'https://api.example.com' }, { transaction });
    await models.Secret.create({ orgId, name: 'db-password', type: 'password' }, { transaction });
    const soon = new Date(Date.now() + 86_400_000);
    await models.Invite.create({ orgId, email: 'pending@example.invalid', role: 'viewer', scopeKind: 'all', envScope: [], teams: ['SRE', 'Платформа'], invitedBy: owner.userId, tokenHash: Buffer.alloc(32, 1), expiresAt: soon }, { transaction });
    await models.Invite.create({ orgId, email: 'old@example.invalid', role: 'viewer', scopeKind: 'all', envScope: [], invitedBy: owner.userId, tokenHash: Buffer.alloc(32, 2), expiresAt: new Date(Date.now() - 1000) }, { transaction });
  });
  // Status pages: one of company a, two of company b (usage counts a company's own only).
  for (const [company, count] of [[a, 1], [b, 2]] as const) {
    await db.tenant(company.orgId, async ({ query, orgId }) => {
      for (let i = 0; i < count; i += 1) {
        await query(`INSERT INTO status_pages (org_id, id, name, slug, options) VALUES ($1, $2, 'Page', $3, '{}'::jsonb)`, [orgId, randomUUID(), `t152-${randomUUID().slice(0, 8)}`]);
      }
    });
  }
  // Audit sources of Q-62 answer 5 (T-152), in company b only so the filters of company a stay as they are.
  await db.tenant(b.orgId, async ({ models, transaction, orgId }) => {
    for (const source of ['telegram', 'push'] as const) {
      await models.AuditLog.create({ orgId, actorType: 'user', actorId: stranger.userId, action: 'incidents.ack', objectType: 'incident', source }, { transaction });
    }
    await models.AuditLog.create({ orgId, actorType: 'system', actorId: null, action: 'janitor.strip', objectType: 'membership', source: 'system' }, { transaction });
  });
});

afterAll(async () => {
  await api.app.close();
  await db.close();
});

describe('audit log', () => {
  it('admin and owner read the entries of their company only, newest first', async () => {
    for (const person of [admin, owner]) {
      const answer = await call(api, auditPath(a), { user: person.userId });
      expect(answer.status).toBe(200);
      const page = orgsAudit.response.parse(answer.body);
      const actions = page.items.map((i) => i.action);
      expect(actions).toContain('service.update');
      expect(actions).toContain('orgs.apiTokens.create');
      expect(actions).not.toContain('secret.create');
      const times = page.items.map((i) => i.at);
      expect([...times].sort().reverse()).toEqual(times);
    }
  });

  it('entries with the sources telegram, push and system (Q-62 answer 5) are stored and listed by the contract', async () => {
    const page = orgsAudit.response.parse((await call(api, auditPath(b), { user: stranger.userId })).body);
    expect(page.items.map((i) => i.source).sort()).toEqual(expect.arrayContaining(['push', 'system', 'telegram']));
    expect(page.items.find((i) => i.source === 'system')).toMatchObject({ actor_type: 'system', actor_id: null, action: 'janitor.strip' });
  });

  it('role matrix (Q-34): viewer forbidden, limited admin refused, stranger not found', async () => {
    expect((await call(api, auditPath(a), { user: viewer.userId })).body.error?.code).toBe('forbidden');
    expect((await call(api, auditPath(a), { user: limitedAdmin.userId })).body.error?.code).toBe('env_scope_denied');
    expect((await call(api, auditPath(a), { user: stranger.userId })).status).toBe(404);
    expect((await call(api, auditPath(a, '?format=csv'), { user: viewer.userId })).status).toBe(403);
  });

  it('filters by actor, object type or id, environment and period', async () => {
    const items = async (query: string): Promise<string[]> =>
      orgsAudit.response.parse((await call(api, auditPath(a, query), { user: admin.userId })).body).items.map((i) => i.action);
    expect((await items(`?actor=${admin.userId}`)).sort()).toEqual(['check.create', 'check.update']);
    expect((await items('?object=check')).sort()).toEqual(['check.create', 'check.update']);
    expect(await items(`?object=${objectId}`)).toEqual(['service.update']);
    expect(await items(`?object=${objectId.toUpperCase()}`)).toEqual(['service.update']);
    expect(await items(`?env=${a.envId}`)).toEqual(['service.update']);
    expect(await items('?object=secret_of_b')).toEqual([]);
    expect(await items(`?to=${encodeURIComponent('2000-01-01T00:00:00Z')}`)).toEqual([]);
    expect((await items(`?from=${encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString())}`)).length).toBeGreaterThanOrEqual(4);
    const bad = await call(api, auditPath(a, '?from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z'), { user: admin.userId });
    expect(bad.body.error).toMatchObject({ code: 'validation_failed', field: 'query.from' });
  });

  it('pages with a cursor without repeating or losing an entry', async () => {
    const all = orgsAudit.response.parse((await call(api, auditPath(a), { user: admin.userId })).body).items.map((i) => i.id);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = `?limit=1${cursor === null ? '' : `&cursor=${cursor}`}`;
      const page = orgsAudit.response.parse((await call(api, auditPath(a, query), { user: admin.userId })).body);
      seen.push(...page.items.map((i) => i.id));
      cursor = page.next_cursor;
    } while (cursor !== null);
    expect(seen).toEqual(all);
  });

  it('CSV: text/csv with a BOM and a header, formulas defused, names of members, nothing of another company', async () => {
    const answer = await call(api, auditPath(a, `?format=csv&actor=${admin.userId}`), { user: admin.userId });
    expect(answer.status).toBe(200);
    expect(answer.type).toMatch(/^text\/csv/);
    expect(answer.text.startsWith('﻿"at","actor_type","actor_id","actor_name"')).toBe(true);
    expect(answer.text).toContain(`"'=cmd|calc"`);
    expect(answer.text).toContain('check.create');
    expect(answer.text).not.toContain('service.update');
    const all = await call(api, auditPath(a, '?format=csv'), { user: owner.userId });
    // The diff cell starts with `{`: a formula inside JSON is text, not a formula.
    expect(all.text).toContain('""name"":""@SUM(A1)""');
    expect(all.text).not.toContain('secret_of_b');
    expect(all.text).not.toContain(tokenValue);
    expect((await call(api, auditPath(a, '?format=csv&cursor=abc'), { user: admin.userId })).status).toBe(400);
  });
});

describe('usage', () => {
  it('counts what the company has; pending invites only', async () => {
    const answer = await call(api, `/api/v1/orgs/${a.orgId}/usage`, { user: viewer.userId });
    expect(answer.status).toBe(200);
    expect(UsageResponse.parse(answer.body)).toEqual({ members: 4, pending_invites: 1, services: 1, checks: 0, environments: 1, status_pages: 1 });
    const ofB = await call(api, `/api/v1/orgs/${b.orgId}/usage`, { user: stranger.userId });
    expect(UsageResponse.parse(ofB.body)).toMatchObject({ members: 1, status_pages: 2 });
    expect((await call(api, `/api/v1/orgs/${a.orgId}/usage`, { user: limitedAdmin.userId })).status).toBe(403);
    expect((await call(api, `/api/v1/orgs/${a.orgId}/usage`, { user: stranger.userId })).status).toBe(404);
  });
});

describe('export', () => {
  it('one export at a time and a cooldown per company: of two at once one is refused with 429', async () => {
    api.advance(10 * 60_000);
    try {
      const path = `/api/v1/orgs/${a.orgId}/export`;
      const answers = await Promise.all([call(api, path, { user: owner.userId }), call(api, path, { user: owner.userId })]);
      expect(answers.map((x) => x.status).sort()).toEqual([200, 429]);
      const refused = answers.find((x) => x.status === 429);
      expect(refused?.body.error?.code).toBe('rate_limited');
      // Right after a finished export: the cooldown of the company.
      expect((await call(api, path, { user: owner.userId })).status).toBe(429);
      api.advance(6 * 60_000);
      expect((await call(api, path, { user: owner.userId })).status).toBe(200);
    } finally {
      api.advance(-16 * 60_000);
    }
  });

  it('owner only (Q-34): admin forbidden', async () => {
    expect((await call(api, `/api/v1/orgs/${a.orgId}/export`, { user: admin.userId })).body.error?.code).toBe('forbidden');
  });

  it('a zip of JSON files of this company, no token value or hash, audited', async () => {
    const answer = await call(api, `/api/v1/orgs/${a.orgId}/export`, { user: owner.userId });
    expect(answer.status).toBe(200);
    expect(answer.type).toBe('application/zip');
    const files = new Map(unzip(answer.bytes).map((e) => [e.name, e.data.toString('utf8')]));
    expect([...files.keys()]).toEqual(
      expect.arrayContaining(['org.json', 'members.json', 'api_tokens.json', 'services.json', 'secrets.json', 'audit_log.json', 'manifest.json']),
    );
    const everything = [...files.values()].join('\n');
    expect(everything).not.toContain(tokenValue);
    expect(everything).not.toMatch(/token_hash|value_enc|heartbeat_token/);
    expect(everything).not.toContain('secret_of_b');
    expect(JSON.parse(files.get('org.json') ?? '{}')).toMatchObject({ id: a.orgId, slug: a.slug });
    const exportedTokens = JSON.parse(files.get('api_tokens.json') ?? '[]') as Record<string, unknown>[];
    expect(exportedTokens).toEqual([expect.objectContaining({ name: 'Export me', scopes: ['deploys:write'] })]);
    expect(exportedTokens[0]).not.toHaveProperty('prefix');
    expect(files.get('api_tokens.json')).not.toContain('dz_');
    expect(JSON.parse(files.get('audit_log.json') ?? '[]')).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'service.update', object_id: objectId })]));
    expect(JSON.parse(files.get('secrets.json') ?? '[]')).toEqual([expect.objectContaining({ name: 'db-password', type: 'password' })]);
    expect(JSON.parse(files.get('members.json') ?? '[]')).toHaveLength(4);
    // T-249: the teams of an invite are exported with it; an invite without teams has an empty list
    const exportedInvites = JSON.parse(files.get('invites.json') ?? '[]') as Record<string, unknown>[];
    expect(exportedInvites.map((i) => [i['email'], i['teams']]).sort()).toEqual([
      ['old@example.invalid', []],
      ['pending@example.invalid', ['SRE', 'Платформа']],
    ]);
    expect(JSON.parse(files.get('manifest.json') ?? '{}')).toMatchObject({ format: 'dozor-export/1', org_id: a.orgId });
    const entry = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findOne({ where: { action: 'orgs.export' }, transaction }));
    expect(entry).toMatchObject({ actorType: 'user', actorId: owner.userId, objectType: 'org', objectId: a.orgId });
  });
});
