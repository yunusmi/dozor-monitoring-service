// The incidents module over HTTP against the real database of a slot (test/vitest.integration.config.ts collects it), and the ack
// against a step of the escalation timer written the way the worker writes it (SQL shape of apps/worker/src/escalation, not imported).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as services } from '../services/module.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { apiModule as ws } from '../ws/module.ts';
import { applyAck } from './actions.ts';
import { lockIncident, shareCompany } from './escalate.ts';
import { apiModule as incidents } from './module.ts';

const USER_HEADER = 'x-test-user';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers[USER_HEADER];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

@Module({ providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class AuthModule {}

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string } };
}

const MIN = 60_000;
const T = Math.floor(Date.now() / MIN) * MIN - 60 * MIN;
const COPY = {
  policyId: 'p-it',
  version: 1,
  repeatTimes: 0,
  repeatPauseMin: 15,
  levels: [
    { delayMin: 5, targets: [{ type: 'user', userId: uuidv7() }] },
    { delayMin: 5, targets: [{ type: 'user', userId: uuidv7() }] },
    { delayMin: 0, targets: [{ type: 'user', userId: uuidv7() }] },
  ],
};

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;
let devOnly: Person;
let viewer: Person;
let orphan: Person;
let a: Company;
let devEnv: string;
let serviceId: string;

async function call(path: string, options: { method?: string; body?: unknown; user?: Person; key?: string; token?: string } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> =
    options.token === undefined ? { 'x-dozor-org': a.slug, [USER_HEADER]: (options.user ?? owner).userId } : { authorization: `Bearer ${options.token}` };
  if (method !== 'GET') headers['idempotency-key'] = options.key ?? randomUUID();
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

const q = (sql: string, values: unknown[] = []) => db.tenant(a.orgId, async ({ query }) => query(sql, values));

/** An incident told at T (step 0 sent), its timer at T + 5 min, as the engine leaves it after an opening. */
async function newIncident(o: { env?: string; status?: string; startedAt?: number; escalateAt?: number | null } = {}): Promise<string> {
  const id = uuidv7();
  const escalateAt = o.escalateAt === undefined ? T + 5 * MIN : o.escalateAt;
  await q(
    `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
       escalate_at, last_step_at, last_notified_at, escalation_level, escalation_policy_snapshot, opened_round_at, resolved_at)
     VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', $6, 'gateway',
       $7, $8, $9, $9, 0, $10::jsonb, $7, $11)`,
    [
      a.orgId,
      id,
      o.env ?? a.envId,
      uuidv7(),
      serviceId,
      o.status ?? 'triggered',
      new Date(o.startedAt ?? T),
      escalateAt === null ? null : new Date(escalateAt),
      new Date(T),
      JSON.stringify(COPY),
      o.status === 'resolved' ? new Date(T + MIN) : null,
    ],
  );
  return id;
}

const stateOf = async (id: string) => {
  const [row] = await q('SELECT status, escalated, escalation_level, escalate_at, acked_by FROM incidents WHERE id = $1', [id]);
  const at = row?.['escalate_at'];
  return { status: row?.['status'], escalated: row?.['escalated'], level: row?.['escalation_level'], escalateAt: at instanceof Date ? at.getTime() : null, ackedBy: row?.['acked_by'] };
};
const outbox = async (id: string) =>
  (await q("SELECT payload FROM outbox WHERE kind = 'notify' ORDER BY id")).map((r) => r['payload'] as Record<string, unknown>).filter((p) => p['incidentId'] === id);
/** The events of one decision share their instant and their ids are not ordered within one millisecond: by instant, then type. */
const eventTypes = async (id: string) => (await q('SELECT type FROM incident_events WHERE incident_id = $1 ORDER BY at, type', [id])).map((r) => r['type']);

/**
 * One step of the escalation timer as the worker writes it (apps/worker/src/escalation/escalator.ts fire + store.ts lockIncident):
 * the due row under FOR NO KEY UPDATE SKIP LOCKED, then ONE conditional UPDATE of escalated, level, timer. `hold` keeps the
 * transaction open after the UPDATE. Answers 'skipped' when another transaction holds the row, 'sent' or 'unchanged'.
 */
async function timerStep(id: string, now: number, signals: { hold?: Promise<void>; afterUpdate?: () => void } = {}): Promise<string> {
  return db.tenant(a.orgId, async ({ query }) => {
    await query('SELECT 1 AS found FROM orgs WHERE id = $1 FOR KEY SHARE', [a.orgId]);
    const [row] = await query('SELECT status, escalate_at, escalation_level FROM incidents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE SKIP LOCKED', [a.orgId, id]);
    if (row === undefined) return 'skipped';
    const due = row['escalate_at'];
    if (row['status'] !== 'triggered' || !(due instanceof Date) || due.getTime() > now) return 'unchanged';
    const level = Number(row['escalation_level']) + 1;
    const updated = await query(
      `UPDATE incidents SET escalated = $3, escalation_level = $4, escalate_at = $5, last_step_at = $6
        WHERE org_id = $1 AND id = $2 AND status IS NOT DISTINCT FROM $7 AND escalate_at IS NOT DISTINCT FROM $8 RETURNING id`,
      [a.orgId, id, true, level, level < 3 ? new Date(now + 5 * MIN) : null, new Date(now), 'triggered', due],
    );
    if (updated.length === 0) throw new Error('conflict');
    await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", [a.orgId, JSON.stringify({ v: 1, source: 'incident', incidentId: id, reason: 'escalation', audience: 'escalation', index: level })]);
    signals.afterUpdate?.();
    if (signals.hold !== undefined) await signals.hold;
    return 'sent';
  });
}

// The sql guard of the database client refuses pg_* relations, so a plain connection of the same role (pg of the database package; the
// app role sees the wait events of its own backends) polls pg_stat_activity, as tokens.integration.ts does. Bounded by a deadline.
interface PgClient {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: { n: number }[] }>;
  end(): Promise<void>;
}

async function waitForLockWait(): Promise<void> {
  const { Client } = createRequire(`${DATABASE_PACKAGE}package.json`)('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: url('dozor_app') });
  await client.connect();
  try {
    const until = Date.now() + 15_000;
    for (;;) {
      const { rows } = await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'");
      if ((rows[0]?.n ?? 0) > 0) return;
      if (Date.now() > until) throw new Error('the ack never waited for a lock');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await client.end();
  }
}

async function createToken(by: Person, scopes: string[]): Promise<{ id: string; token: string }> {
  const answer = await call(`/orgs/${a.orgId}/api-tokens`, { method: 'POST', user: by, body: { name: 'CI', scopes, env_scope: null, expires_at: null } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return { id: String(answer.body['id']), token: String(answer.body['token']) };
}

function gate(): { readonly open: () => void; readonly wait: Promise<void> } {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  devOnly = await createPerson(db);
  viewer = await createPerson(db);
  orphan = await createPerson(db);
  a = await createCompany(db, owner);
  const gone = uuidv7();
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
    await models.Environment.create({ orgId, id: gone, name: 'Gone', key: 'gone', oncallEnabled: false }, { transaction });
    return (await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction })).id;
  });
  await addMember(db, a, devOnly, 'engineer', [devEnv]);
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, orphan, 'engineer', [gone]);
  // The only environment of `orphan` is archived (Q-65): it no longer exists for seeing.
  await q('UPDATE environments SET archived_at = now() WHERE org_id = $1 AND id = $2', [a.orgId, gone]);
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [services, ws, tokens, incidents, { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const svc = await call('/services', {
    method: 'POST',
    body: { name: 'shop', type: 'http', envs: [{ env_id: a.envId, base_url: 'https://shop.example.com', enabled: true }, { env_id: devEnv, base_url: 'https://dev.example.com', enabled: true }] },
  });
  expect(svc.status, JSON.stringify(svc.body)).toBe(201);
  serviceId = String(svc.body['id']);
});

afterAll(async () => {
  await app?.close();
  await db.close();
});

describe('reading (Q-51)', () => {
  it('a limited member sees only its environments: in the list, and one incident outside them is a 404', async () => {
    const prod = await newIncident({ startedAt: T + 1 });
    const dev = await newIncident({ env: devEnv, startedAt: T + 2 });
    const all = await call('/incidents?limit=200');
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    const ids = (all.body['items'] as { id: string }[]).map((i) => i.id);
    expect(ids).toEqual(expect.arrayContaining([prod, dev]));
    const limited = await call('/incidents?limit=200', { user: devOnly });
    expect(limited.status).toBe(200);
    const seen = (limited.body['items'] as { id: string; env_id: string }[]);
    expect(seen.map((i) => i.id)).toContain(dev);
    expect(seen.every((i) => i.env_id === devEnv)).toBe(true);
    expect((await call(`/incidents/${prod}`, { user: devOnly })).status).toBe(404);
    expect((await call(`/incidents/${prod}/postmortem`, { user: devOnly })).status).toBe(404);
    const one = await call(`/incidents/${dev}`, { user: devOnly });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body).toMatchObject({ id: dev, env_id: devEnv, status: 'triggered', events: [], alerts: [], events_next_cursor: null });
    // A limited member cannot change what it does not see (404, not 403), nor act through a list filter outside its scope.
    expect((await call(`/incidents/${prod}/ack`, { method: 'POST', body: { source: 'web' }, user: devOnly })).status).toBe(404);
    const filtered = await call(`/incidents?env=${a.envId}`, { user: devOnly });
    expect(filtered.body['items']).toEqual([]);
  });

  it('a member whose environments were all deleted gets env_scope_denied, on the list and on one incident', async () => {
    const id = await newIncident();
    const list = await call('/incidents', { user: orphan });
    expect(list.status).toBe(403);
    expect(list.body.error?.code).toBe('env_scope_denied');
    expect((await call(`/incidents/${id}`, { user: orphan })).body.error?.code).toBe('env_scope_denied');
  });

  it('filters and keyset pages: status, env, newest first, no row lost or repeated between pages', async () => {
    const started = T + 10 * MIN;
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await newIncident({ env: devEnv, startedAt: started + i, status: 'resolved', escalateAt: null }));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const path: string = `/incidents?status=resolved&env=${devEnv}&from=${new Date(started).toISOString()}&limit=2${cursor === null ? '' : `&cursor=${cursor}`}`;
      const page = await call(path);
      expect(page.status, JSON.stringify(page.body)).toBe(200);
      seen.push(...(page.body['items'] as { id: string }[]).map((i) => i.id));
      cursor = page.body['next_cursor'] as string | null;
    } while (cursor !== null);
    expect(seen).toEqual([...ids].reverse());
    expect((await call('/incidents?cursor=bad!')).body.error?.code).toBe('validation_failed');
  });

  it('the timeline shows only the newest possible_deploy note (append only, supersedes), oldest first, paged', async () => {
    const id = await newIncident();
    const older = uuidv7();
    const newer = uuidv7();
    const insert = (data: Record<string, unknown>) =>
      q("INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, 'note', NULL, $4::jsonb)", [a.orgId, uuidv7(), id, JSON.stringify(data)]);
    await insert({ kind: 'possible_deploy', deployId: older, version: '1.0' });
    await insert({ text: 'looking' });
    await insert({ kind: 'possible_deploy', deployId: newer, version: '2.0', supersedes: older });
    const detail = await call(`/incidents/${id}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    const events = detail.body['events'] as { data: Record<string, unknown> }[];
    expect(events.map((e) => e.data)).toEqual([{ text: 'looking' }, { kind: 'possible_deploy', deployId: newer, version: '2.0', supersedes: older }]);
    const first = await call(`/incidents/${id}?events_limit=1`);
    expect((first.body['events'] as unknown[]).length).toBe(1);
    const cursor = String(first.body['events_next_cursor']);
    const second = await call(`/incidents/${id}?events_limit=1&events_cursor=${cursor}`);
    expect((second.body['events'] as { data: Record<string, unknown> }[]).map((e) => e.data['deployId'])).toEqual([newer]);
    expect(second.body['events_next_cursor']).toBeNull();
  });
});

describe('changing', () => {
  it('ack: one conditional UPDATE clears the timer with the status; a repeat changes nothing; replayed by its key; audited', async () => {
    const id = await newIncident();
    const key = randomUUID();
    const acked = await call(`/incidents/${id}/ack`, { method: 'POST', body: { source: 'web' }, key });
    expect(acked.status, JSON.stringify(acked.body)).toBe(200);
    expect(acked.body).toMatchObject({ id, status: 'acknowledged', escalate_at: null, acked_by: owner.userId });
    expect(await stateOf(id)).toMatchObject({ status: 'acknowledged', escalateAt: null, ackedBy: owner.userId });
    const replay = await call(`/incidents/${id}/ack`, { method: 'POST', body: { source: 'web' }, key });
    expect(replay).toEqual(acked);
    const again = await call(`/incidents/${id}/ack`, { method: 'POST', body: { source: 'web' } });
    expect(again.status).toBe(200);
    expect(await eventTypes(id)).toEqual(['acked']);
    expect(await outbox(id)).toEqual([]);
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { objectType: 'incident', objectId: id }, attributes: ['action'], transaction }));
    expect(audit.map((r) => r.action)).toEqual(['incidents.ack', 'incidents.ack']);
  });

  it('roles and states: a viewer is refused, a resolved incident cannot be acked or escalated (409), resolve is idempotent', async () => {
    const id = await newIncident();
    expect((await call(`/incidents/${id}/ack`, { method: 'POST', body: { source: 'web' }, user: viewer })).body.error?.code).toBe('forbidden');
    const resolved = await call(`/incidents/${id}/resolve`, { method: 'POST' });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body).toMatchObject({ status: 'resolved', escalate_at: null, acked_at: null });
    expect((await call(`/incidents/${id}/resolve`, { method: 'POST' })).status).toBe(200);
    expect(await eventTypes(id)).toEqual(['resolved']);
    const ack = await call(`/incidents/${id}/ack`, { method: 'POST', body: { source: 'web' } });
    expect([ack.status, ack.body.error?.code]).toEqual([409, 'invalid_state']);
    const esc = await call(`/incidents/${id}/escalate`, { method: 'POST' });
    expect([esc.status, esc.body.error?.code]).toEqual([409, 'invalid_state']);
    expect((await call(`/incidents/${uuidv7()}/ack`, { method: 'POST', body: { source: 'web' } })).status).toBe(404);
  });

  it('a limited member changes an incident of its environment; escalate pages the next level with its outbox row', async () => {
    const id = await newIncident({ env: devEnv });
    const esc = await call(`/incidents/${id}/escalate`, { method: 'POST', user: devOnly });
    expect(esc.status, JSON.stringify(esc.body)).toBe(200);
    expect(esc.body).toMatchObject({ escalated: true });
    expect(await stateOf(id)).toMatchObject({ level: 1, escalated: true });
    expect(await outbox(id)).toEqual([{ v: 1, source: 'incident', incidentId: id, envId: devEnv, severity: 'critical', reason: 'escalation', audience: 'escalation', index: 1 }]);
    expect(await eventTypes(id)).toEqual(['escalated', 'notified']);
  });

  it('notes and the postmortem: created, shown, saved twice as one row, audited without the note text', async () => {
    const id = await newIncident({ env: devEnv });
    const note = await call(`/incidents/${id}/notes`, { method: 'POST', body: { text: 'rolled back' }, user: devOnly });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect(note.body).toMatchObject({ type: 'note', actor_id: devOnly.userId, data: { text: 'rolled back' } });
    expect((await call(`/incidents/${id}/postmortem`)).status).toBe(404);
    const body = { status: 'draft', body: { summary: 'db' }, tasks: [{ title: 'add index' }] };
    expect((await call(`/incidents/${id}/postmortem`, { method: 'PUT', body })).status).toBe(200);
    const saved = await call(`/incidents/${id}/postmortem`, { method: 'PUT', body: { ...body, status: 'review' } });
    expect(saved.body).toMatchObject({ incident_id: id, status: 'review', body: { summary: 'db' }, tasks: [{ title: 'add index' }] });
    expect((await call(`/incidents/${id}/postmortem`, { user: viewer })).body).toEqual(saved.body);
    expect(await q('SELECT id FROM postmortems WHERE incident_id = $1', [id])).toHaveLength(1);
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { objectId: id }, attributes: ['diff'], transaction }));
    expect(JSON.stringify(audit.map((r) => r.diff))).not.toContain('rolled back');
    // The postmortem audit keeps the status and the sizes, never the texts.
    const pm = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { objectType: 'postmortem' }, attributes: ['diff'], transaction }));
    expect(pm.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(pm.map((r) => r.diff))).not.toMatch(/add index|"db"/);
    expect(JSON.stringify(pm.map((r) => r.diff))).toContain('section_lengths');
  });
});

describe('review round 1', () => {
  it('an API token acks: acked_by is its creator, the event actor is the token; a creator demoted to viewer is forbidden, not 409', async () => {
    const creator = await createPerson(db);
    await addMember(db, a, creator, 'admin');
    const { id: tokenId, token } = await createToken(creator, ['incidents:read', 'incidents:write']);
    const id = await newIncident();
    const acked = await call(`/incidents/${id}/ack`, { method: 'POST', body: { source: 'web' }, token });
    expect(acked.status, JSON.stringify(acked.body)).toBe(200);
    expect(acked.body).toMatchObject({ status: 'acknowledged', acked_by: creator.userId, escalate_at: null });
    const [event] = await q("SELECT actor_id FROM incident_events WHERE incident_id = $1 AND type = 'acked'", [id]);
    expect(event?.['actor_id']).toBe(tokenId);
    await q('UPDATE memberships SET role = $3 WHERE org_id = $1 AND user_id = $2', [a.orgId, creator.userId, 'viewer']);
    const refused = await call(`/incidents/${await newIncident()}/ack`, { method: 'POST', body: { source: 'web' }, token });
    expect([refused.status, refused.body.error?.code]).toEqual([403, expect.stringMatching(/^(forbidden|insufficient_scope)$/)]);
  });

  it('a member whose environments were all deleted gets env_scope_denied on a POST, not 404', async () => {
    const id = await newIncident();
    const ack = await call(`/incidents/${id}/ack`, { method: 'POST', body: { source: 'web' }, user: orphan });
    expect([ack.status, ack.body.error?.code]).toEqual([403, 'env_scope_denied']);
  });

  it('a limited member writes no note and no postmortem on an incident outside its scope (404), and nothing is stored', async () => {
    const prod = await newIncident();
    expect((await call(`/incidents/${prod}/notes`, { method: 'POST', body: { text: 'x' }, user: devOnly })).status).toBe(404);
    const pm = await call(`/incidents/${prod}/postmortem`, { method: 'PUT', body: { status: 'draft', body: {}, tasks: [] }, user: devOnly });
    expect(pm.status).toBe(404);
    expect(await eventTypes(prod)).toEqual([]);
    expect(await q('SELECT id FROM postmortems WHERE incident_id = $1', [prod])).toEqual([]);
  });

  it('the list agrees with objectView: an incident whose environment is no longer one of its service is not listed to a limited member', async () => {
    const id = await newIncident({ env: devEnv, startedAt: T + 20 * MIN });
    expect((await call(`/incidents/${id}`, { user: devOnly })).status).toBe(200);
    await q('DELETE FROM service_envs WHERE org_id = $1 AND service_id = $2 AND env_id = $3', [a.orgId, serviceId, devEnv]);
    try {
      expect((await call(`/incidents/${id}`, { user: devOnly })).status).toBe(404);
      const listed = await call('/incidents?limit=200', { user: devOnly });
      expect((listed.body['items'] as { id: string }[]).map((i) => i.id)).not.toContain(id);
      // An unlimited member still sees it.
      expect((await call(`/incidents/${id}`)).status).toBe(200);
    } finally {
      await q("INSERT INTO service_envs (org_id, service_id, env_id, base_url, enabled) VALUES ($1, $2, $3, 'https://dev.example.com', true)", [a.orgId, serviceId, devEnv]);
    }
  });
});

describe('ack against the escalation timer (T-051 "Timers are rows")', () => {
  it('an ack holding the row: the timer skips it, the ack commits status and escalate_at = NULL together, nothing is sent', async () => {
    const id = await newIncident();
    const held = gate();
    const updated = gate();
    const acking = db.tenant(a.orgId, async ({ query }) => {
      await shareCompany(query, a.orgId);
      const locked = await lockIncident(query, a.orgId, id);
      if (locked === null) throw new Error('no incident');
      const outcome = await applyAck(query, a.orgId, locked.incident, owner.userId, T + 5 * MIN, uuidv7);
      updated.open();
      await held.wait;
      return outcome.kind;
    });
    await updated.wait;
    expect(await timerStep(id, T + 5 * MIN)).toBe('skipped');
    held.open();
    expect(await acking).toBe('changed');
    expect(await stateOf(id)).toMatchObject({ status: 'acknowledged', escalateAt: null, escalated: false });
    expect(await timerStep(id, T + 60 * MIN)).toBe('unchanged');
    expect(await outbox(id)).toEqual([]);
  });

  it('an ack over HTTP waiting for a step in progress commits after it: the step is sent once and no timer is left', async () => {
    const id = await newIncident();
    const held = gate();
    const stepped = gate();
    const stepping = timerStep(id, T + 5 * MIN, { hold: held.wait, afterUpdate: stepped.open });
    await stepped.wait;
    const acking = call(`/incidents/${id}/ack`, { method: 'POST', body: { source: 'web' } });
    // The ack waits for the row lock the step holds (seen in pg_stat_activity), then the step commits.
    await waitForLockWait();
    expect(await stateOf(id)).toMatchObject({ status: 'triggered', level: 0 });
    held.open();
    expect(await stepping).toBe('sent');
    const acked = await acking;
    expect(acked.status, JSON.stringify(acked.body)).toBe(200);
    expect(await stateOf(id)).toMatchObject({ status: 'acknowledged', escalated: true, level: 1, escalateAt: null });
    expect(await timerStep(id, T + 60 * MIN)).toBe('unchanged');
    expect(await outbox(id)).toHaveLength(1);
  });

  it('acks and timer steps at once: never an acknowledged incident with a timer, never a step twice', async () => {
    const ids = [];
    for (let i = 0; i < 8; i++) ids.push(await newIncident());
    const now = T + 5 * MIN;
    await Promise.all([
      ...ids.map((id) => timerStep(id, now)),
      ...ids.map((id) => call(`/incidents/${id}/ack`, { method: 'POST', body: { source: 'web' } })),
      ...ids.map((id) => timerStep(id, now)),
    ]);
    for (const id of ids) {
      expect(await stateOf(id)).toMatchObject({ status: 'acknowledged', escalateAt: null });
      expect((await outbox(id)).length).toBeLessThanOrEqual(1);
    }
  });
});
