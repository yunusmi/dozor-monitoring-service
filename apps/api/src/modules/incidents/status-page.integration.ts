// POST /incidents/{id}/status-page and POST /incidents/{id}/snooze (T-268) over HTTP against the real database of a slot: the update
// on the pages that show the service with its subscriber mail row and the incident event in one transaction, the public feed showing
// it, tenant and environment scope; the snooze upsert per person (incident_snoozes of T-310), also through a push action principal.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import type { SubscriptionMailer } from '../public/mail.ts';
import { publicModule } from '../public/module.ts';
import { apiModule as services } from '../services/module.ts';
import { statusModule } from '../status/module.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { apiModule as ws } from '../ws/module.ts';
import { readStatusMessage } from '../../../../worker/src/notifier/status/payload.ts';
import { apiModule as incidents } from './module.ts';

const USER_HEADER = 'x-test-user';
const ACTION_HEADER = 'x-test-action-user';
let actionOrg = '';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers[USER_HEADER];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

/** The principal the push authenticator (push/authenticator.ts, `dz_ack_`) produces: this person in this company. */
@Injectable()
class ActionAuthenticator implements Authenticator {
  readonly kind = 'action_token' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers[ACTION_HEADER];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'action_token', orgId: actionOrg, userId: user });
  }
}

@Module({ providers: [HeaderAuthenticator, ActionAuthenticator], exports: [HeaderAuthenticator, ActionAuthenticator] })
class AuthModule {}

const noMail: SubscriptionMailer = { send: () => undefined };

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string } };
}

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;
let engineer: Person;
let viewer: Person;
let limited: Person;
let a: Company;
let other: Company;
let devEnv: string;
let shown: string;
let hidden: string;
let slugShown: string;

async function call(path: string, o: { method?: string; body?: unknown; user?: Person; company?: Company; token?: string; action?: Person } = {}): Promise<Answer> {
  const method = o.method ?? 'GET';
  const headers: Record<string, string> =
    o.action !== undefined
      ? { [ACTION_HEADER]: o.action.userId }
      : o.token !== undefined
        ? { authorization: `Bearer ${o.token}` }
        : { 'x-dozor-org': (o.company ?? a).slug, [USER_HEADER]: (o.user ?? owner).userId };
  if (method !== 'GET') headers['idempotency-key'] = randomUUID();
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

const q = (c: Company, sql: string, values: unknown[] = []) => db.tenant(c.orgId, async ({ query }) => query(sql, values));

const COPY = { policyId: 'p-it', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 5, targets: [{ type: 'user', userId: uuidv7() }] }] };

async function newIncident(c: Company, o: { env?: string; service?: string | null; status?: string } = {}): Promise<string> {
  const id = uuidv7();
  await q(
    c,
    `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at, opened_round_at,
       resolved_at, escalate_at, last_step_at, last_notified_at, escalation_level, escalation_policy_snapshot)
     VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', $6, 'gateway', now(), now(),
       $7, $8, now(), now(), 0, $9::jsonb)`,
    [
      c.orgId,
      id,
      o.env ?? c.envId,
      uuidv7(),
      o.service === undefined ? shown : o.service,
      o.status ?? 'triggered',
      o.status === 'resolved' ? new Date() : null,
      o.status === 'resolved' ? null : new Date(Date.now() + 5 * 60_000),
      JSON.stringify(COPY),
    ],
  );
  return id;
}

async function createService(name: string, envs: readonly string[]): Promise<string> {
  const answer = await call('/api/v1/services', { method: 'POST', body: { name, type: 'http', envs: envs.map((env_id) => ({ env_id, base_url: 'https://shop.example.com', enabled: true })) } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return String(answer.body['id']);
}

const publish = (id: string, body: unknown = { state: 'investigating', message: 'Мы расследуем сбой оплаты.' }, o: Parameters<typeof call>[1] = {}) =>
  call(`/api/v1/incidents/${id}/status-page`, { method: 'POST', body, ...o });

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  engineer = await createPerson(db);
  viewer = await createPerson(db);
  limited = await createPerson(db);
  a = await createCompany(db, owner);
  other = await createCompany(db, owner);
  actionOrg = a.orgId;
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction })).id);
  await addMember(db, a, engineer, 'engineer');
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, limited, 'engineer', [a.envId]);
  const settings = { linkKeys: [randomBytes(32)], publicUrl: 'https://status.example.test', smtp: { host: '127.0.0.1', port: 1025, tlsMode: 'plain-loopback' as const, user: null, password: null, from: 'x@example.test' } };
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [
      services,
      ws,
      tokens,
      incidents,
      { name: 'status', module: statusModule({ verify: () => Promise.resolve('not_found') }) },
      { name: 'public', module: publicModule({ settings, mailer: noMail, limits: { address: { limit: 1000, windowMs: 60_000 }, email: { limit: 2, windowMs: 3_600_000 } } }) },
      { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator, ActionAuthenticator] },
    ],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  shown = await createService('shop', [a.envId, devEnv]);
  hidden = await createService('billing', [a.envId]);
  slugShown = `shop-${randomUUID().slice(0, 6)}`;
  const page = await call('/api/v1/status-pages', { method: 'POST', body: { name: 'Shop', slug: slugShown, components: [{ name: 'Checkout', service_ids: [shown] }] } });
  expect(page.status, JSON.stringify(page.body)).toBe(201);
  // a second page that does not show the service gets nothing
  const second = await call('/api/v1/status-pages', { method: 'POST', body: { name: 'Billing', slug: `bill-${randomUUID().slice(0, 6)}`, components: [{ name: 'Invoices', service_ids: [hidden] }] } });
  expect(second.status, JSON.stringify(second.body)).toBe(201);
});

afterAll(async () => {
  await app?.close();
  await db.close();
});

describe('POST /incidents/{id}/status-page', () => {
  it('writes the update of the page that shows the service, its subscriber mail row and one incident event; the public feed shows it', async () => {
    const id = await newIncident(a);
    const answer = await publish(id, undefined, { user: engineer });
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    expect(answer.body).toMatchObject({ type: 'status_page', actor_id: engineer.userId, data: { state: 'investigating', message: 'Мы расследуем сбой оплаты.', auto: false } });
    const updates = await q(a, 'SELECT id, page_id, state, message FROM status_updates WHERE incident_id = $1', [id]);
    expect(updates).toHaveLength(1);
    const [page] = await q(a, 'SELECT id FROM status_pages WHERE slug = $1', [slugShown]);
    expect(updates[0]).toMatchObject({ page_id: page?.['id'], state: 'investigating' });
    // the mail row of the update, readable by the worker (the same schema)
    const mail = await q(a, "SELECT payload FROM outbox WHERE kind = 'status_email' AND payload->>'updateId' = $1", [updates[0]?.['id']]);
    expect(mail).toHaveLength(1);
    expect(readStatusMessage(mail[0]?.['payload'])).toEqual({ kind: 'status_update', payload: { v: 1, source: 'status_update', pageId: page?.['id'], updateId: updates[0]?.['id'] } });
    const events = await q(a, "SELECT id FROM incident_events WHERE incident_id = $1 AND type = 'status_page'", [id]);
    expect(events.map((e) => e['id'])).toEqual([answer.body['id']]);
    // the detail of the incident shows the event (the web timeline of T-057)
    const detail = await call(`/api/v1/incidents/${id}`);
    expect((detail.body['events'] as { type: string }[]).map((e) => e.type)).toContain('status_page');
    // the public feed (evicted after the commit in this process) shows the update
    const feed = await call(`/public/v1/${slugShown}/incidents`);
    expect(feed.status, JSON.stringify(feed.body)).toBe(200);
    const items = feed.body as unknown as { updates: { message: string; state: string }[] }[];
    expect(items.flatMap((i) => i.updates.map((u) => u.message))).toContain('Мы расследуем сбой оплаты.');
    // audited with the length of the text only
    const [entry] = await q(a, "SELECT diff FROM audit_log WHERE action = 'incidents.statusPage' AND object_id = $1", [id]);
    expect(entry).toBeDefined();
    expect(JSON.stringify(entry?.['diff'])).not.toContain('Мы расследуем');
  });

  it('the next update edits what the page says (a resolved incident too)', async () => {
    const id = await newIncident(a, { status: 'resolved' });
    expect((await publish(id)).status).toBe(201);
    expect((await publish(id, { state: 'resolved', message: 'Исправлено.' })).status).toBe(201);
    const states = await q(a, 'SELECT state FROM status_updates WHERE incident_id = $1 ORDER BY at, id', [id]);
    expect(states.map((s) => s['state'])).toEqual(['investigating', 'resolved']);
  });

  it('refusals write nothing: no page shows the service, a staging incident, no service (409); a viewer and a limited member (403)', async () => {
    const lonely = await createService('lonely', [a.envId]);
    for (const id of [await newIncident(a, { service: lonely }), await newIncident(a, { env: devEnv }), await newIncident(a, { service: null })]) {
      const answer = await publish(id);
      expect(answer.status, JSON.stringify(answer.body)).toBe(409);
      expect(answer.body.error?.code).toBe('invalid_state');
      expect(await q(a, 'SELECT 1 FROM status_updates WHERE incident_id = $1', [id])).toHaveLength(0);
      expect(await q(a, 'SELECT 1 FROM incident_events WHERE incident_id = $1', [id])).toHaveLength(0);
    }
    const id = await newIncident(a);
    expect((await publish(id, undefined, { user: viewer })).status).toBe(403);
    // status pages are company objects: a member limited to some environments may not publish (core reach `company`)
    expect((await publish(id, undefined, { user: limited })).body.error?.code).toBe('env_scope_denied');
    expect(await q(a, 'SELECT 1 FROM status_updates WHERE incident_id = $1', [id])).toHaveLength(0);
  });

  it('a blank or whitespace-only message is refused on body.message; nothing is published or mailed', async () => {
    const id = await newIncident(a);
    for (const message of ['', '   ', '\n\t ']) {
      const answer = await publish(id, { state: 'investigating', message });
      expect([answer.status, answer.body.error?.code, answer.body.error?.field]).toEqual([400, 'validation_failed', 'body.message']);
    }
    expect(await q(a, 'SELECT 1 FROM status_updates WHERE incident_id = $1', [id])).toHaveLength(0);
    expect(await q(a, 'SELECT 1 FROM incident_events WHERE incident_id = $1', [id])).toHaveLength(0);
  });

  it('an API token publishes for its creator; a creator demoted to viewer, a revoked token: refused, nothing written', async () => {
    const creator = await createPerson(db);
    await addMember(db, a, creator, 'admin');
    const made = await call(`/api/v1/orgs/${a.orgId}/api-tokens`, { method: 'POST', user: creator, body: { name: 'CI', scopes: ['incidents:read', 'incidents:write'], env_scope: null, expires_at: null } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const token = String(made.body['token']);
    const tokenId = String(made.body['id']);
    const ok = await publish(await newIncident(a), undefined, { token });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body['actor_id']).toBe(tokenId);
    await q(a, 'UPDATE memberships SET role = $3 WHERE org_id = $1 AND user_id = $2', [a.orgId, creator.userId, 'viewer']);
    const demoted = await newIncident(a);
    const refused = await publish(demoted, undefined, { token });
    expect([refused.status, refused.body.error?.code]).toEqual([403, expect.stringMatching(/^(forbidden|insufficient_scope)$/)]);
    expect(await q(a, 'SELECT 1 FROM status_updates WHERE incident_id = $1', [demoted])).toHaveLength(0);
    expect(await q(a, 'SELECT 1 FROM incident_events WHERE incident_id = $1', [demoted])).toHaveLength(0);
    // revoked (deleted by an admin of the company): the token no longer authenticates
    await q(a, 'UPDATE memberships SET role = $3 WHERE org_id = $1 AND user_id = $2', [a.orgId, creator.userId, 'admin']);
    expect((await call(`/api/v1/orgs/${a.orgId}/api-tokens/${tokenId}`, { method: 'DELETE', user: owner })).status).toBe(204);
    const revoked = await newIncident(a);
    expect((await publish(revoked, undefined, { token })).status).toBe(401);
    expect(await q(a, 'SELECT 1 FROM status_updates WHERE incident_id = $1', [revoked])).toHaveLength(0);
  });

  it('tenant scope: an incident of another company is a 404; a body outside the contract is a 400', async () => {
    const foreign = await newIncident(other, { service: null });
    expect((await publish(foreign)).status).toBe(404);
    const id = await newIncident(a);
    expect((await publish(id, { state: 'broken', message: 'x' })).status).toBe(400);
    expect((await publish(id, { state: 'investigating', message: 'x'.repeat(4001) })).status).toBe(400);
  });
});

describe('POST /incidents/{id}/snooze', () => {
  const snooze = (id: string, minutes: unknown, o: Parameters<typeof call>[1] = {}) => call(`/api/v1/incidents/${id}/snooze`, { method: 'POST', body: { minutes }, ...o });
  const untilOf = async (id: string, user: Person) =>
    (await q(a, 'SELECT until, until - now() AS left FROM incident_snoozes WHERE incident_id = $1 AND user_id = $2', [id, user.userId]))[0];

  it('one row per person with the end now + minutes; a new snooze replaces the end; the incident and its escalation are unchanged', async () => {
    const id = await newIncident(a);
    const [before] = await q(a, 'SELECT status, escalate_at, escalation_level FROM incidents WHERE id = $1', [id]);
    const first = await snooze(id, 30, { user: engineer });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ id, status: 'triggered' });
    const row = await untilOf(id, engineer);
    const until = row?.['until'];
    expect(until instanceof Date && Math.abs(until.getTime() - Date.now() - 30 * 60_000) < 120_000).toBe(true);
    expect((await snooze(id, 5, { user: engineer })).status).toBe(200);
    const shorter = (await untilOf(id, engineer))?.['until'];
    expect(shorter instanceof Date && until instanceof Date && shorter.getTime() < until.getTime()).toBe(true);
    // per person: the owner's snooze is a row of its own
    expect((await snooze(id, 60)).status).toBe(200);
    expect(await q(a, 'SELECT user_id FROM incident_snoozes WHERE incident_id = $1 ORDER BY user_id', [id])).toHaveLength(2);
    const [after] = await q(a, 'SELECT status, escalate_at, escalation_level FROM incidents WHERE id = $1', [id]);
    expect(after).toEqual(before);
    const [entry] = await q(a, "SELECT diff FROM audit_log WHERE action = 'incidents.snooze' AND object_id = $1 ORDER BY at LIMIT 1", [id]);
    expect(JSON.stringify(entry?.['diff'])).toContain(engineer.userId);
  });

  it('the person of a push action (iOS SNOOZE, `dz_ack_` principal) snoozes for themselves', async () => {
    const id = await newIncident(a);
    expect((await snooze(id, 15, { action: engineer })).status).toBe(200);
    expect(await untilOf(id, engineer)).toBeDefined();
  });

  it('refusals write nothing: resolved (409), outside the bounds (400), a viewer (403), another company (404)', async () => {
    const resolved = await newIncident(a, { status: 'resolved' });
    expect((await snooze(resolved, 10)).body.error?.code).toBe('invalid_state');
    const id = await newIncident(a);
    for (const bad of [0, 1441, 1.5, '10', null]) expect((await snooze(id, bad)).status).toBe(400);
    expect((await snooze(id, 1440)).status).toBe(200);
    expect((await snooze(id, 10, { user: viewer })).status).toBe(403);
    expect((await snooze(await newIncident(other, { service: null }), 10)).status).toBe(404);
    expect(await q(a, 'SELECT user_id FROM incident_snoozes WHERE incident_id = $1', [resolved])).toHaveLength(0);
  });
});
