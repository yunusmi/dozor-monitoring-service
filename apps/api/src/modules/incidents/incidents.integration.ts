// The incidents module over HTTP against the real database of a slot (test/vitest.integration.config.ts collects it), and the ack
// against a step of the escalation timer written the way the worker writes it (SQL shape of apps/worker/src/escalation, not imported).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { issueToken } from '@dozor/crypto/tokens';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import { ApiError, type ApiDatabase, type AuthRequest, type Authenticator, type Principal, type RequestContext } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as push } from '../push/module.ts';
import { apiModule as services } from '../services/module.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { apiModule as ws } from '../ws/module.ts';
import { applyAck } from './actions.ts';
import { lockIncident, shareCompany } from './escalate.ts';
import { lockedForChange } from './lock.ts';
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

/** `token`: an API token or a push action token (`dz_ack_`, see actionToken), sent as the Bearer. */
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
// app role sees the wait events of its own backends) polls pg_stat_activity, as tokens.integration.ts does. Bounded by a deadline. Only
// a backend of THIS slot database (other agents run their slots on the same server) whose statement matches `statement` (a LIKE
// pattern; by default the incident or company row lock of this module) counts, so another wait never lets a test go on too early.
interface PgClient {
  connect(): Promise<void>;
  query(sql: string, values: readonly unknown[]): Promise<{ rows: { n: number }[] }>;
  end(): Promise<void>;
}

async function waitForLockWait(statement = '%FOR NO KEY UPDATE%'): Promise<void> {
  const { Client } = createRequire(`${DATABASE_PACKAGE}package.json`)('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: url('dozor_app') });
  await client.connect();
  try {
    const until = Date.now() + 15_000;
    for (;;) {
      const { rows } = await client.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query LIKE $1",
        [statement],
      );
      if ((rows[0]?.n ?? 0) > 0) return;
      if (Date.now() > until) throw new Error(`no statement like ${statement} ever waited for a lock`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await client.end();
  }
}

async function createToken(by: Person, scopes: string[], envScope: string[] | null = null): Promise<{ id: string; token: string }> {
  const answer = await call(`/orgs/${a.orgId}/api-tokens`, { method: 'POST', user: by, body: { name: 'CI', scopes, env_scope: envScope, expires_at: null } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return { id: String(answer.body['id']), token: String(answer.body['token']) };
}

/** A push action token row as the worker writes it (only the SHA-256), bound to `incidentId` and `person`; the `dz_ack_` secret. */
async function actionToken(incidentId: string, person: Person): Promise<string> {
  const issued = issueToken('ack');
  await q(
    `INSERT INTO ack_tokens (org_id, id, incident_id, user_id, token_hash, actions, expires_at)
     VALUES ($1, $2, $3, $4, $5, ARRAY['ACK', 'ESCALATE', 'SNOOZE'], now() + interval '30 minutes')`,
    [a.orgId, uuidv7(), incidentId, person.userId, issued.hash],
  );
  return issued.token.expose();
}

/** used_at of the token of `incidentId` and `person` (null: still good). */
const usedAt = async (incidentId: string, person: Person): Promise<unknown> =>
  (await q('SELECT used_at FROM ack_tokens WHERE incident_id = $1 AND user_id = $2', [incidentId, person.userId]))[0]?.['used_at'];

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
    modules: [services, ws, tokens, incidents, push, { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }],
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
    // T-299: stamped with the decision instant (the step's last_step_at, the database clock) and the plan base.
    const [stepped] = await q('SELECT last_step_at FROM incidents WHERE id = $1', [id]);
    const at = stepped?.['last_step_at'] instanceof Date ? stepped['last_step_at'].getTime() : null;
    expect(await outbox(id)).toEqual([{ v: 1, source: 'incident', incidentId: id, envId: devEnv, severity: 'critical', reason: 'escalation', audience: 'escalation', index: 1, at, planBase: 0 }]);
    expect(await eventTypes(id)).toEqual(['escalated', 'notified']);
  });

  it('escalate with expect_level (T-232): the level the person saw pages once; a stale level is 200 already_applied and sends nothing', async () => {
    const id = await newIncident({ env: devEnv });
    expect((await call(`/incidents/${id}`)).body).toMatchObject({ escalation_level: 0 });
    const first = await call(`/incidents/${id}/escalate`, { method: 'POST', body: { expect_level: 0 } });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ escalated: true, escalation_level: 1 });
    expect(await outbox(id)).toHaveLength(1);
    // Two clients saw level 0: the second press finds level 1 and pages nothing.
    const stale = await call(`/incidents/${id}/escalate`, { method: 'POST', body: { expect_level: 0 } });
    expect(stale.status, JSON.stringify(stale.body)).toBe(200);
    expect(stale.body).toMatchObject({ id, escalation_level: 1 });
    expect(await stateOf(id)).toMatchObject({ level: 1 });
    expect(await outbox(id)).toHaveLength(1);
    expect(await eventTypes(id)).toEqual(['escalated', 'notified']);
    // The same level again with the right number goes on; no body and {} keep the old behaviour (the next level).
    const next = await call(`/incidents/${id}/escalate`, { method: 'POST', body: { expect_level: 1 } });
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    const level = Number((await stateOf(id)).level);
    expect(level).toBeGreaterThan(1);
    expect(await call(`/incidents/${id}/escalate`, { method: 'POST', body: {} })).toMatchObject({ status: 200 });
    expect(Number((await stateOf(id)).level)).toBeGreaterThan(level);
  });

  it('escalate with a malformed expect_level is validation_failed and changes nothing', async () => {
    const id = await newIncident({ env: devEnv });
    for (const body of [{ expect_level: -1 }, { expect_level: 'x' }, { other: 1 }]) {
      const bad = await call(`/incidents/${id}/escalate`, { method: 'POST', body });
      expect([bad.status, bad.body.error?.code], JSON.stringify(body)).toEqual([400, 'validation_failed']);
    }
    expect(await stateOf(id)).toMatchObject({ level: 0, escalated: false });
    expect(await outbox(id)).toHaveLength(0);
  });

  it('Incident carries manual and has_postmortem on the list and on one incident (T-232)', async () => {
    const plain = await newIncident({ env: devEnv });
    const withPm = await newIncident({ env: devEnv });
    expect((await call(`/incidents/${withPm}/postmortem`, { method: 'PUT', body: { status: 'draft', body: {}, tasks: [] } })).status).toBe(200);
    const made = await create({});
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({ manual: true, has_postmortem: false, escalation_level: 0 });
    const one = async (id: string) => (await call(`/incidents/${id}`)).body;
    expect(await one(plain)).toMatchObject({ manual: false, has_postmortem: false });
    expect(await one(withPm)).toMatchObject({ manual: false, has_postmortem: true });
    expect(await one(String(made.body['id']))).toMatchObject({ manual: true, has_postmortem: false });
    const listed = (await call('/incidents?limit=200')).body['items'] as Array<Record<string, unknown>>;
    const flags = (id: string) => listed.find((i) => i['id'] === id);
    expect(flags(plain)).toMatchObject({ manual: false, has_postmortem: false });
    expect(flags(withPm)).toMatchObject({ manual: false, has_postmortem: true });
    expect(flags(String(made.body['id']))).toMatchObject({ manual: true, has_postmortem: false });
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

describe('a token change while its creator is removed (T-248, review of T-055)', () => {
  // The handler's own locks (lock.ts), without the pipeline: the pipeline reads the token again with a share lock before any handler
  // runs, but the order of the handler must be safe by itself. The removal of a member (orgs members.controller remove) locks the company
  // row FOR NO KEY UPDATE and the membership FOR UPDATE, then deletes it: ON DELETE SET NULL updates api_tokens.created_by and
  // incidents.acked_by. A change that held the incident row and then waited for the membership would deadlock with it (40P01).
  it('a repeat ack by a token whose creator is being removed waits for the membership holding no incident: no deadlock, then forbidden', async () => {
    const creator = await createPerson(db);
    await addMember(db, a, creator, 'admin');
    const { id: tokenId } = await createToken(creator, ['incidents:read', 'incidents:write']);
    const id = await newIncident({ escalateAt: null });
    // Acked already, as a first ack of the token leaves it (acked_by = the creator): the removal updates this very row.
    await q("UPDATE incidents SET status = 'acknowledged', acked_at = $2, acked_by = $3 WHERE org_id = $4 AND id = $1", [id, new Date(T + MIN), creator.userId, a.orgId]);
    const principal: Principal = { kind: 'token', tokenId, orgId: a.orgId, scopes: ['incidents:read', 'incidents:write'], envScope: null };
    const held = gate();
    const locked = gate();
    const outcome = (error: unknown): string => (error instanceof ApiError ? error.code : error instanceof Error ? `${error.name}: ${error.message}` : 'failed');
    const removing = db
      .tenant(a.orgId, async ({ models, transaction, query }) => {
        await query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [a.orgId]);
        await models.Membership.findOne({ where: { userId: creator.userId }, transaction, lock: transaction.LOCK.UPDATE });
        locked.open();
        await held.wait;
        await models.Membership.destroy({ where: { userId: creator.userId }, transaction });
        return 'removed';
      })
      .catch(outcome);
    await locked.wait;
    const acking = db
      .tenant(a.orgId, async (scope) => {
        const ctx = { principal, member: null, tenant: scope, now: new Date() } as unknown as RequestContext;
        await lockedForChange(ctx, scope, id, 'incidents.ack', null);
        return 'locked';
      })
      .catch(outcome);
    // The change waits for the membership (the share lock of the token's creator), then the removal deletes it.
    await waitForLockWait('%memberships%FOR SHARE%');
    held.open();
    expect(await removing).toBe('removed');
    expect(await acking).toBe('forbidden');
    expect((await stateOf(id)).ackedBy).toBeNull();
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

// ---- T-233 ------------------------------------------------------------------------------------------------------------------

const create = (body: Record<string, unknown>, options: { user?: Person; key?: string; token?: string } = {}) =>
  call('/incidents', { method: 'POST', body: { env_id: a.envId, service_id: serviceId, severity: 'critical', title: 'Checkout down', ...body }, ...options });

const rowOf = async (id: string) => {
  const [row] = await q(
    `SELECT number, kind, root_check_id, root_service_id, opened_round_at, policy_id, started_at, escalate_at, last_step_at, last_notified_at,
            last_alert_at, maintenance, grouped_into, escalation_waits, status, escalation_policy_snapshot FROM incidents WHERE id = $1`,
    [id],
  );
  if (row === undefined) throw new Error('no incident');
  return row;
};
const time = (value: unknown): number | null => (value instanceof Date ? value.getTime() : null);
const eventRows = async (id: string) => q('SELECT type, actor_id, data FROM incident_events WHERE incident_id = $1 ORDER BY at, type', [id]);
const auditOf = (id: string) =>
  db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { objectType: 'incident', objectId: id }, attributes: ['action', 'diff', 'actorId'], transaction }));

describe('POST /incidents: a manual opening is an opening of the engine (T-233)', () => {
  it('number max + 1, the admins copy, opened and notified, one step-0 message, audited without the title; replayed by its key', async () => {
    const [before] = await q('SELECT coalesce(max(number), 0) AS n FROM incidents WHERE org_id = $1', [a.orgId]);
    const key = randomUUID();
    const made = await create({}, { key });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = String(made.body['id']);
    expect(made.body).toMatchObject({ number: Number(before?.['n']) + 1, env_id: a.envId, root_service_id: serviceId, root_check_id: null, severity: 'critical', status: 'triggered', title: 'Checkout down', escalated: false, policy_id: null, acked_by: null });
    const row = await rowOf(id);
    expect(row).toMatchObject({ kind: 'check', root_check_id: null, opened_round_at: null, maintenance: false, grouped_into: null, escalation_waits: null });
    // No policy bound: the admins copy (one level, delay 0): nothing further to escalate, as the engine.
    expect(row['escalation_policy_snapshot']).toMatchObject({ policyId: 'admins', version: 1, levels: [{ delayMin: 0, targets: [{ type: 'user', userId: owner.userId }] }] });
    expect(row['escalate_at']).toBeNull();
    expect(time(row['last_step_at'])).toBe(time(row['started_at']));
    expect(time(row['last_notified_at'])).toBe(time(row['started_at']));
    const events = await eventRows(id);
    expect(events.map((e) => e['type'])).toEqual(['notified', 'opened']);
    expect(events.find((e) => e['type'] === 'opened')).toMatchObject({ actor_id: owner.userId, data: { manual: true, serviceId, severity: 'critical', maintenance: false } });
    expect(events.find((e) => e['type'] === 'notified')).toMatchObject({ actor_id: null, data: { reason: 'opened' } });
    // T-299: stamped with the decision instant (started_at, the database clock) and the plan base of the new incident.
    expect(await outbox(id)).toEqual([{ v: 1, source: 'incident', incidentId: id, envId: a.envId, severity: 'critical', reason: 'opened', audience: 'step0', at: time(row['started_at']), planBase: 0 }]);
    const audit = await auditOf(id);
    expect(audit.map((r) => r.action)).toEqual(['incidents.create']);
    expect(JSON.stringify(audit.map((r) => r.diff))).not.toContain('Checkout down');
    const replay = await create({}, { key });
    expect(replay).toEqual(made);
    expect(await q('SELECT id FROM incidents WHERE title = $1 AND number = $2', ['Checkout down', made.body['number']])).toHaveLength(1);
    expect(await outbox(id)).toHaveLength(1);
    // It is listed and shown like every incident.
    const detail = await call(`/incidents/${id}`);
    expect(detail.status).toBe(200);
    expect((detail.body['events'] as unknown[]).length).toBe(2);
  });

  it('copies the bound policy (Q-56) and arms the timer with the wait after step 0; a binding by check kind never binds it', async () => {
    const policyId = uuidv7();
    const kindPolicy = uuidv7();
    await q('INSERT INTO escalation_policies (org_id, id, name, repeat_times, repeat_pause_min, version) VALUES ($1, $2, $3, 0, 15, 1), ($1, $4, $5, 0, 15, 1)', [a.orgId, policyId, 'Shop', kindPolicy, 'HTTP']);
    await q('INSERT INTO policy_steps (org_id, id, policy_id, position, delay_min, targets) VALUES ($1, $2, $3, 0, 5, $4), ($1, $5, $3, 1, 0, $6)', [
      a.orgId,
      uuidv7(),
      policyId,
      JSON.stringify([{ type: 'user', id: owner.userId }]),
      uuidv7(),
      JSON.stringify([{ type: 'user', id: devOnly.userId }]),
    ]);
    const bindings = [uuidv7(), uuidv7()];
    await q("INSERT INTO policy_bindings (org_id, id, policy_id, service_id) VALUES ($1, $2, $3, $4)", [a.orgId, bindings[0], policyId, serviceId]);
    await q("INSERT INTO policy_bindings (org_id, id, policy_id, service_id, check_kind) VALUES ($1, $2, $3, $4, 'http')", [a.orgId, bindings[1], kindPolicy, serviceId]);
    try {
      const made = await create({});
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      expect(made.body['policy_id']).toBe(policyId);
      const row = await rowOf(String(made.body['id']));
      expect(row['escalation_policy_snapshot']).toMatchObject({ policyId, version: 1, repeatPauseMin: 15 });
      expect(time(row['escalate_at'])).toBe((time(row['started_at']) ?? 0) + 5 * MIN);
      expect(made.body['escalate_at']).toBe(new Date((time(row['started_at']) ?? 0) + 5 * MIN).toISOString());
      // Without a service no binding by service applies: the admins copy.
      const alone = await create({ service_id: null });
      expect(alone.status, JSON.stringify(alone.body)).toBe(201);
      expect(alone.body).toMatchObject({ root_service_id: null, policy_id: null, escalate_at: null });
    } finally {
      await q('DELETE FROM policy_bindings WHERE org_id = $1 AND id = ANY ($2::uuid[])', [a.orgId, bindings]);
    }
  });

  it('openings at once take distinct consecutive numbers (company row lock), also with an engine-style insert between them', async () => {
    const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => create({ title: `parallel ${i}` })));
    for (const answer of answers) expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    const numbers = answers.map((x) => Number(x.body['number'])).sort((x, y) => x - y);
    const first = numbers[0] ?? 0;
    expect(numbers).toEqual(Array.from({ length: 6 }, (_, i) => first + i));
    const engine = await newIncident();
    const next = await create({});
    expect(Number(next.body['number'])).toBe(Number((await rowOf(engine))['number']) + 1);
  });

  it('an environment archived while the opening waits for the company lock: 409 invalid_state, nothing written (review of T-233)', async () => {
    const envId = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Race', key: `race-${Date.now()}`, oncallEnabled: false }, { transaction })).id);
    const held = gate();
    const locked = gate();
    // The archive of an environment (environments.controller remove): the company row FOR NO KEY UPDATE first; archived_at is set
    // only after the opening is already waiting for that row, then committed.
    const archiving = db
      .tenant(a.orgId, async ({ query }) => {
        await query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [a.orgId]);
        locked.open();
        await held.wait;
        await query('UPDATE environments SET archived_at = now() WHERE org_id = $1 AND id = $2', [a.orgId, envId]);
        return 'archived';
      })
      .catch((error: unknown) => (error instanceof Error ? error.name : 'failed'));
    await locked.wait;
    const opening = create({ env_id: envId, service_id: null });
    await waitForLockWait();
    held.open();
    // The archive must win: an opening that waits for the company row holds nothing the archive needs.
    expect(await archiving).toBe('archived');
    const answer = await opening;
    expect([answer.status, answer.body.error?.code]).toEqual([409, 'invalid_state']);
    expect(await q('SELECT id FROM incidents WHERE org_id = $1 AND env_id = $2', [a.orgId, envId])).toEqual([]);
    expect((await q("SELECT payload FROM outbox WHERE kind = 'notify'")).filter((r) => (r['payload'] as Record<string, unknown>)['envId'] === envId)).toEqual([]);
  });

  it('isolation: only an environment the caller may change, of the service, live; refusals write nothing', async () => {
    const count = async () => Number((await q('SELECT count(*)::int AS n FROM incidents WHERE org_id = $1', [a.orgId]))[0]?.['n']);
    const before = await count();
    const scoped = await create({}, { user: devOnly });
    expect([scoped.status, scoped.body.error?.code, scoped.body.error?.field]).toEqual([403, 'env_scope_denied', 'body.env_id']);
    const viewerTry = await create({}, { user: viewer });
    expect([viewerTry.status, viewerTry.body.error?.code]).toEqual([403, 'forbidden']);
    expect((await create({}, { user: orphan })).body.error?.code).toBe('env_scope_denied');
    const missing = await create({ service_id: uuidv7() });
    expect([missing.status, missing.body.error?.code, missing.body.error?.field]).toEqual([404, 'not_found', 'body.service_id']);
    const noEnv = await create({ env_id: uuidv7() });
    expect([noEnv.status, noEnv.body.error?.code]).toEqual([400, 'validation_failed']);
    const other = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Stage', key: `stage-${Date.now()}`, oncallEnabled: false }, { transaction })).id);
    const outside = await create({ env_id: other });
    expect([outside.status, outside.body.error?.code, outside.body.error?.field]).toEqual([400, 'validation_failed', 'body.env_id']);
    const [archived] = await q("SELECT id FROM environments WHERE org_id = $1 AND key = 'gone'", [a.orgId]);
    const gone = await create({ env_id: archived?.['id'], service_id: null });
    expect([gone.status, gone.body.error?.code]).toEqual([409, 'invalid_state']);
    expect(await count()).toBe(before);
    // A limited member opens one in its environment, also without a service.
    const dev = await create({ env_id: devEnv }, { user: devOnly });
    expect(dev.status, JSON.stringify(dev.body)).toBe(201);
    expect((await create({ env_id: devEnv, service_id: null }, { user: devOnly })).status).toBe(201);
    // A service that lives only outside the caller's environments is answered as one that does not exist, never env_scope_denied.
    const prodOnly = await call('/services', { method: 'POST', body: { name: `prod-only-${Date.now()}`, type: 'http', envs: [{ env_id: a.envId, base_url: 'https://p.example.com', enabled: true }] } });
    expect(prodOnly.status, JSON.stringify(prodOnly.body)).toBe(201);
    const hidden = await create({ env_id: devEnv, service_id: prodOnly.body['id'] }, { user: devOnly });
    expect([hidden.status, hidden.body.error?.code, hidden.body.error?.field]).toEqual([404, 'not_found', 'body.service_id']);
    expect((await eventRows(String(dev.body['id']))).find((e) => e['type'] === 'opened')?.['actor_id']).toBe(devOnly.userId);
  });
});

describe('API tokens and action tokens on the incident routes (T-233)', () => {
  it('a write token opens, resolves, escalates and writes notes; the events name the token (Q-100); a read token only reads', async () => {
    const creator = await createPerson(db);
    await addMember(db, a, creator, 'admin');
    const write = await createToken(creator, ['incidents:read', 'incidents:write']);
    const read = await createToken(creator, ['incidents:read']);
    const made = await create({}, { token: write.token });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = String(made.body['id']);
    expect((await eventRows(id)).find((e) => e['type'] === 'opened')?.['actor_id']).toBe(write.id);
    expect((await auditOf(id)).map((r) => r.actorId)).toEqual([write.id]);
    const note = await call(`/incidents/${id}/notes`, { method: 'POST', body: { text: 'from CI' }, token: write.token });
    expect([note.status, note.body['actor_id']]).toEqual([201, write.id]);
    const esc = await call(`/incidents/${await newIncident()}/escalate`, { method: 'POST', token: write.token });
    expect(esc.status, JSON.stringify(esc.body)).toBe(200);
    const resolved = await call(`/incidents/${id}/resolve`, { method: 'POST', token: write.token });
    expect([resolved.status, resolved.body['status']]).toEqual([200, 'resolved']);
    expect((await eventRows(id)).find((e) => e['type'] === 'resolved')?.['actor_id']).toBe(write.id);
    // A read token reads, and every change is refused by its scope.
    expect((await call('/incidents', { token: read.token })).status).toBe(200);
    expect((await call(`/incidents/${id}`, { token: read.token })).status).toBe(200);
    const target = await newIncident();
    for (const [path, body] of [[`/incidents/${target}/ack`, { source: 'web' }], [`/incidents/${target}/resolve`, undefined], [`/incidents/${target}/escalate`, undefined], [`/incidents/${target}/notes`, { text: 'x' }], ['/incidents', { env_id: a.envId, service_id: null, severity: 'warning', title: 'x' }]] as const) {
      const refused = await call(path, { method: 'POST', token: read.token, ...(body === undefined ? {} : { body }) });
      expect([path, refused.status, refused.body.error?.code]).toEqual([path, 403, 'insufficient_scope']);
    }
    expect(await stateOf(target)).toMatchObject({ status: 'triggered', level: 0 });
  });

  it('a token limited to an environment sees and changes only it, and opens incidents only there', async () => {
    const creator = await createPerson(db);
    await addMember(db, a, creator, 'admin');
    const limited = await createToken(creator, ['incidents:read', 'incidents:write'], [devEnv]);
    const prod = await newIncident();
    const dev = await newIncident({ env: devEnv });
    expect((await call(`/incidents/${prod}/ack`, { method: 'POST', body: { source: 'web' }, token: limited.token })).status).toBe(404);
    expect((await call(`/incidents/${prod}`, { token: limited.token })).status).toBe(404);
    const acked = await call(`/incidents/${dev}/ack`, { method: 'POST', body: { source: 'web' }, token: limited.token });
    expect([acked.status, acked.body['acked_by']]).toEqual([200, creator.userId]);
    const listed = await call('/incidents?limit=200', { token: limited.token });
    expect((listed.body['items'] as { env_id: string }[]).every((i) => i.env_id === devEnv)).toBe(true);
    expect((await create({}, { token: limited.token })).body.error?.code).toBe('env_scope_denied');
    expect((await create({ env_id: devEnv }, { token: limited.token })).status).toBe(201);
  });

  it('an action token (the person of a push or Telegram action) acks and escalates as that person, within its environments; nothing else', async () => {
    const dev = await newIncident({ env: devEnv });
    const acked = await call(`/incidents/${dev}/ack`, { method: 'POST', body: { source: 'ios' }, token: await actionToken(dev, devOnly) });
    expect(acked.status, JSON.stringify(acked.body)).toBe(200);
    expect(acked.body).toMatchObject({ status: 'acknowledged', acked_by: devOnly.userId });
    const other = await newIncident({ env: devEnv });
    const esc = await call(`/incidents/${other}/escalate`, { method: 'POST', token: await actionToken(other, devOnly) });
    expect(esc.status, JSON.stringify(esc.body)).toBe(200);
    expect((await eventRows(other)).find((e) => e['type'] === 'escalated')?.['actor_id']).toBe(devOnly.userId);
    // Outside its environments: as if it did not exist. A viewer's action token changes nothing. Neither uses its token up.
    const prod = await newIncident();
    expect((await call(`/incidents/${prod}/ack`, { method: 'POST', body: { source: 'ios' }, token: await actionToken(prod, devOnly) })).status).toBe(404);
    expect(await usedAt(prod, devOnly)).toBeNull();
    const seen = await newIncident();
    expect((await call(`/incidents/${seen}/ack`, { method: 'POST', body: { source: 'ios' }, token: await actionToken(seen, viewer) })).body.error?.code).toBe('forbidden');
    expect(await usedAt(seen, viewer)).toBeNull();
    // Routes without the action way refuse it as unauthenticated: resolve, notes, create, reading.
    const third = await newIncident({ env: devEnv });
    const bearer = await actionToken(third, devOnly);
    for (const answer of [
      await call(`/incidents/${third}/resolve`, { method: 'POST', token: bearer }),
      await call(`/incidents/${third}/notes`, { method: 'POST', body: { text: 'x' }, token: bearer }),
      await create({ env_id: devEnv }, { token: bearer }),
      await call(`/incidents/${third}`, { token: bearer }),
    ]) {
      expect(answer.status).toBe(401);
    }
    expect(await stateOf(third)).toMatchObject({ status: 'triggered' });
    expect(await usedAt(third, devOnly)).toBeNull();
  });
});

describe('an action token acts on its own incident only and is used up with its action alone (T-239)', () => {
  /** Every route whose contract accepts the action way (authenticator.test.ts pins the list). */
  const ROUTES = [
    { name: 'ack', body: { source: 'ios' } },
    { name: 'escalate', body: undefined },
    { name: 'snooze', body: { minutes: 15 } },
  ] as const;
  const act = (route: (typeof ROUTES)[number], id: string, bearer: string) =>
    call(`/incidents/${id}/${route.name}`, { method: 'POST', token: bearer, ...(route.body === undefined ? {} : { body: route.body }) });
  const snoozes = async (id: string) => (await q('SELECT user_id FROM incident_snoozes WHERE incident_id = $1', [id])).length;

  for (const route of ROUTES) {
    it(`${route.name}: the id of another incident is 404 and changes nothing; the token stays good for its own incident, once`, async () => {
      const own = await newIncident();
      const foreign = await newIncident();
      const bearer = await actionToken(own, owner);
      const before = await stateOf(foreign);
      const wrong = await act(route, foreign, bearer);
      expect([wrong.status, wrong.body.error?.code]).toEqual([404, 'not_found']);
      expect(await stateOf(foreign)).toEqual(before);
      expect(await eventTypes(foreign)).toEqual([]);
      expect(await auditOf(foreign)).toEqual([]);
      expect(await snoozes(foreign)).toBe(0);
      expect(await usedAt(own, owner)).toBeNull();
      // Its own incident, the id in upper case: acts, and the token is used.
      const right = await act(route, own.toUpperCase(), bearer);
      expect(right.status, JSON.stringify(right.body)).toBe(200);
      expect(await usedAt(own, owner)).toBeInstanceOf(Date);
      const again = await act(route, own, bearer);
      expect([again.status, again.body.error?.code]).toEqual([401, 'token_invalid']);
    });

    it(`${route.name}: a refused action (403 role, 409 resolved) leaves the token unused`, async () => {
      const open = await newIncident();
      expect((await act(route, open, await actionToken(open, viewer))).body.error?.code).toBe('forbidden');
      expect(await usedAt(open, viewer)).toBeNull();
      const resolved = await newIncident({ status: 'resolved' });
      const refused = await act(route, resolved, await actionToken(resolved, owner));
      expect([refused.status, refused.body.error?.code], JSON.stringify(refused.body)).toEqual([409, 'invalid_state']);
      // Used up inside the request transaction: the refusal rolled the use back with the action.
      expect(await usedAt(resolved, owner)).toBeNull();
      expect(await snoozes(resolved)).toBe(0);
    });

    it(`${route.name}: two requests at once with the same token: exactly one acts, the other is token_invalid`, async () => {
      const id = await newIncident();
      const bearer = await actionToken(id, owner);
      const answers = await Promise.all([act(route, id, bearer), act(route, id, bearer)]);
      expect(answers.map((x) => x.status).sort()).toEqual([200, 401]);
      expect(answers.find((x) => x.status === 401)?.body.error?.code).toBe('token_invalid');
    });
  }
});

describe('resolving a root incident: its absorbed incidents are released, not resolved (T-233)', () => {
  /** An incident absorbed into `root` (Q-31 absorb_own), as the engine leaves it. */
  async function absorbed(root: string, o: { told?: boolean; maintenance?: boolean; status?: string; env?: string } = {}): Promise<string> {
    const id = uuidv7();
    const told = o.told ?? true;
    await q(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
         escalate_at, last_step_at, last_notified_at, escalation_waits, maintenance, grouped_into, escalation_policy_snapshot, opened_round_at, resolved_at)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', $6, 'child', $7,
         $8, $9, $9, $10, $11, $12, $13::jsonb, $7, $14)`,
      [
        a.orgId,
        id,
        o.env ?? a.envId,
        uuidv7(),
        serviceId,
        o.status ?? 'triggered',
        new Date(T),
        o.maintenance === true ? null : new Date(T + MIN),
        told ? new Date(T) : null,
        o.maintenance === true ? null : 'grouped',
        o.maintenance === true,
        root,
        JSON.stringify(COPY),
        o.status === 'resolved' ? new Date(T + MIN) : null,
      ],
    );
    return id;
  }

  it('told ones speak again, one never told gets its step 0 now, a labelled or resolved one is left; children are not resolved', async () => {
    const root = await newIncident();
    const told = await absorbed(root);
    const never = await absorbed(root, { told: false });
    const labelled = await absorbed(root, { told: false, maintenance: true });
    const closed = await absorbed(root, { status: 'resolved' });
    // A row the engine never writes: absorbed across environments. It must stay untouched.
    const elsewhere = await absorbed(root, { env: devEnv });
    const resolved = await call(`/incidents/${root}/resolve`, { method: 'POST' });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body['status']).toBe('resolved');
    expect(await rowOf(told)).toMatchObject({ status: 'triggered', grouped_into: null, escalation_waits: null });
    expect(time((await rowOf(told))['escalate_at'])).toBe(T + MIN);
    expect((await eventRows(told)).map((e) => [e['type'], e['data']])).toEqual([['note', { kind: 'released', rootIncidentId: root }]]);
    expect(await outbox(told)).toEqual([]);
    const freed = await rowOf(never);
    expect(freed).toMatchObject({ status: 'triggered', grouped_into: null, escalation_waits: null });
    const at = time(freed['last_step_at']) ?? 0;
    expect(time(freed['last_notified_at'])).toBe(at);
    // The wait after step 0 of its own copy (5 min).
    expect(time(freed['escalate_at'])).toBe(at + 5 * MIN);
    // A release writes no stamp (T-299 leaves release.ts out): the fan-out reads the row's created_at and the stored plan base.
    expect(await outbox(never)).toEqual([{ v: 1, source: 'incident', incidentId: never, envId: a.envId, severity: 'critical', reason: 'first_notice', audience: 'step0' }]);
    expect(await rowOf(labelled)).toMatchObject({ grouped_into: root, maintenance: true });
    expect(await rowOf(closed)).toMatchObject({ grouped_into: root, status: 'resolved' });
    expect(await rowOf(elsewhere)).toMatchObject({ grouped_into: root, status: 'triggered', escalation_waits: 'grouped' });
    expect(await eventRows(elsewhere)).toEqual([]);
    expect(await auditOf(elsewhere)).toEqual([]);
    expect((await auditOf(told)).map((r) => r.action)).toEqual(['incidents.resolve']);
    // A repeat resolves nothing and releases nothing more.
    expect((await call(`/incidents/${root}/resolve`, { method: 'POST' })).status).toBe(200);
    expect(await eventRows(told)).toHaveLength(1);
  });

  it('one muted by a maintenance window over its service stays absorbed on a root resolve (core: a muted incident is not released)', async () => {
    const root = await newIncident();
    const child = await absorbed(root);
    const windowId = uuidv7();
    await q(
      `INSERT INTO maintenance_windows (org_id, id, title, starts_at, ends_at, service_ids, message, suppress_alerts)
       VALUES ($1, $2, 'Upgrade', now() - interval '1 minute', now() + interval '1 hour', $3, '', true)`,
      [a.orgId, windowId, [serviceId]],
    );
    try {
      const answer = await call(`/incidents/${root}/resolve`, { method: 'POST' });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(await rowOf(root)).toMatchObject({ status: 'resolved' });
      expect(await rowOf(child)).toMatchObject({ grouped_into: root, status: 'triggered', escalation_waits: 'grouped' });
      expect(await eventRows(child)).toEqual([]);
      expect(await outbox(child)).toEqual([]);
    } finally {
      await q('DELETE FROM maintenance_windows WHERE org_id = $1 AND id = $2', [a.orgId, windowId]);
    }
  });

  it('lock order: the root, then its absorbed incidents; a held child makes the resolve wait, it then commits both', async () => {
    const root = await newIncident();
    const child = await absorbed(root);
    const held = gate();
    const locked = gate();
    const holding = db.tenant(a.orgId, async ({ query }) => {
      await query('SELECT id FROM incidents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [a.orgId, child]);
      locked.open();
      await held.wait;
    });
    await locked.wait;
    const resolving = call(`/incidents/${root}/resolve`, { method: 'POST' });
    await waitForLockWait();
    expect((await rowOf(root))['status']).toBe('triggered');
    held.open();
    await holding;
    const answer = await resolving;
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(await rowOf(root)).toMatchObject({ status: 'resolved' });
    expect(await rowOf(child)).toMatchObject({ grouped_into: null, status: 'triggered' });
  });
});

// ---- T-299 ------------------------------------------------------------------------------------------------------------------

describe('the API writers stamp the decision instant on the database clock and the plan base (T-299, DECISIONS T-212)', () => {
  /** The database clock, read in its own statement (the decision reads it the same way inside the request's transaction). */
  const dbClock = async (): Promise<number> => {
    const [row] = await q("SELECT date_trunc('milliseconds', statement_timestamp()) AS now_at");
    const at = time(row?.['now_at']);
    if (at === null) throw new Error('no database clock');
    return at;
  };
  /** The notify rows of one incident with created_at: now() of the transaction that wrote them, i.e. its start on the database clock. */
  const written = async (id: string) =>
    (await q("SELECT payload, created_at FROM outbox WHERE kind = 'notify' AND payload ->> 'incidentId' = $1 ORDER BY id", [id])).map((r) => ({
      payload: r['payload'] as Record<string, unknown>,
      createdAt: time(r['created_at']),
    }));
  const plan = async (id: string) => {
    const [row] = await q('SELECT last_step_at, escalate_at, escalation_level, escalation_plan_base FROM incidents WHERE id = $1', [id]);
    return { lastStepAt: time(row?.['last_step_at']), escalateAt: time(row?.['escalate_at']), level: Number(row?.['escalation_level']), planBase: Number(row?.['escalation_plan_base']) };
  };

  it('escalate: at is the database time of the decision transaction (its last_step_at and timer); planBase follows a restart of the plan', async () => {
    const id = await newIncident();
    const seen: { index: unknown; planBase: unknown; at: number }[] = [];
    for (const [i, expected] of [[1, 0], [2, 0], [3, 3]] as const) {
      const before = await dbClock();
      const esc = await call(`/incidents/${id}/escalate`, { method: 'POST' });
      expect(esc.status, JSON.stringify(esc.body)).toBe(200);
      const after = await dbClock();
      const rows = await written(id);
      expect(rows).toHaveLength(i);
      const last = rows[i - 1];
      const at = last?.payload['at'];
      if (typeof at !== 'number') throw new Error(`no at in ${JSON.stringify(last?.payload)}`);
      // Within the window of the request on the database clock, not before its transaction began (created_at), and the very instant
      // the decision wrote into the row (last_step_at): one clock for the row, its timer and its message.
      expect(before).toBeLessThanOrEqual(last?.createdAt ?? Number.POSITIVE_INFINITY);
      expect(last?.createdAt ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(at);
      expect(at).toBeLessThanOrEqual(after);
      const state = await plan(id);
      expect(state).toMatchObject({ lastStepAt: at, level: i, planBase: expected });
      expect(last?.payload).toMatchObject({ audience: 'escalation', index: i, planBase: expected });
      seen.push({ index: last?.payload['index'], planBase: last?.payload['planBase'], at });
    }
    // Index 3 is past the copy's last level: the plan restarts there and the message carries the new base, as the stored row does.
    expect(seen.map((m) => [m.index, m.planBase])).toEqual([[1, 0], [2, 0], [3, 3]]);
    expect(seen[0]?.at ?? 0).toBeLessThanOrEqual(seen[1]?.at ?? 0);
  });

  it('escalate: the first timer is armed from the same database instant as the stamp', async () => {
    const id = await newIncident();
    const esc = await call(`/incidents/${id}/escalate`, { method: 'POST' });
    expect(esc.status, JSON.stringify(esc.body)).toBe(200);
    const [message] = await written(id);
    const at = message?.payload['at'];
    expect(typeof at).toBe('number');
    expect(await plan(id)).toMatchObject({ lastStepAt: at, escalateAt: Number(at) + 5 * MIN });
  });

  it('POST /incidents: at is the database time of the opening (started_at, last_step_at, the timer); planBase 0 on its step-0 message', async () => {
    const before = await dbClock();
    const made = await create({});
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const after = await dbClock();
    const id = String(made.body['id']);
    const row = await rowOf(id);
    const rows = await written(id);
    expect(rows.map((r) => r.payload)).toEqual([
      { v: 1, source: 'incident', incidentId: id, envId: a.envId, severity: 'critical', reason: 'opened', audience: 'step0', at: time(row['started_at']), planBase: 0 },
    ]);
    const at = Number(rows[0]?.payload['at']);
    expect(before).toBeLessThanOrEqual(rows[0]?.createdAt ?? Number.POSITIVE_INFINITY);
    expect(rows[0]?.createdAt ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(at);
    expect(at).toBeLessThanOrEqual(after);
    expect([time(row['last_step_at']), time(row['last_notified_at']), time(row['last_alert_at'])]).toEqual([at, at, at]);
    // The answer shows the instant the row holds.
    expect(made.body['started_at']).toBe(new Date(at).toISOString());
  });
});

describe('the person paged about an incident sees and acknowledges it outside their environments (T-471, Q-58)', () => {
  let devToo: Person;
  let devViewer: Person;

  beforeAll(async () => {
    devToo = await createPerson(db);
    devViewer = await createPerson(db);
    await addMember(db, a, devToo, 'engineer', [devEnv]);
    await addMember(db, a, devViewer, 'viewer', [devEnv]);
  });

  /**
   * A page as the notifier's fan-out records it (apps/worker notifier/core pages.ts recordPages): the outbox row of the message, then
   * one incident_pages row of the person, `at` when their phone rings (default: a minute ago).
   */
  async function page(incidentId: string, person: Person, atMs: number = Date.now() - MIN): Promise<void> {
    const [message] = await q("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb) RETURNING id", [
      a.orgId,
      JSON.stringify({ v: 1, source: 'incident', incidentId, reason: 'escalation', audience: 'escalation', index: 1 }),
    ]);
    await q('INSERT INTO incident_pages (org_id, message_id, user_id, incident_id, at) VALUES ($1, $2, $3, $4, $5)', [a.orgId, message?.['id'], person.userId, incidentId, new Date(atMs)]);
  }

  const listed = async (person: Person, filter = ''): Promise<string[]> => {
    const answer = await call(`/incidents?limit=200${filter}`, { user: person });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return (answer.body['items'] as { id: string }[]).map((i) => i.id);
  };

  it('a dev-only engineer paged about a production incident reads it whole, finds it in the list and acknowledges it', async () => {
    const prod = await newIncident({ startedAt: T + 30 * MIN });
    await q("INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, 'note', NULL, $4::jsonb)", [a.orgId, uuidv7(), prod, JSON.stringify({ text: 'looking' })]);
    await q('INSERT INTO incident_alerts (org_id, incident_id, check_id, first_at, last_at, count) VALUES ($1, $2, $3, $4, $4, 1)', [a.orgId, prod, uuidv7(), new Date(T)]);
    expect((await call(`/incidents/${prod}`, { user: devOnly })).status).toBe(404);
    await page(prod, devOnly);
    const one = await call(`/incidents/${prod}`, { user: devOnly });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body).toMatchObject({ id: prod, env_id: a.envId, status: 'triggered' });
    expect((one.body['events'] as { data: unknown }[]).map((e) => e.data)).toEqual([{ text: 'looking' }]);
    expect(one.body['alerts']).toHaveLength(1);
    expect(await listed(devOnly)).toContain(prod);
    expect(await listed(devOnly, `&env=${a.envId}`)).toContain(prod);
    const acked = await call(`/incidents/${prod}/ack`, { method: 'POST', body: { source: 'web' }, user: devOnly });
    expect(acked.status, JSON.stringify(acked.body)).toBe(200);
    expect(acked.body).toMatchObject({ id: prod, status: 'acknowledged', acked_by: devOnly.userId, escalate_at: null });
    expect(await stateOf(prod)).toMatchObject({ status: 'acknowledged', ackedBy: devOnly.userId, escalateAt: null });
    expect((await auditOf(prod)).map((r) => [r.action, r.actorId])).toEqual([['incidents.ack', devOnly.userId]]);
    // A repeat is the usual no-change.
    expect((await call(`/incidents/${prod}/ack`, { method: 'POST', body: { source: 'web' }, user: devOnly })).status).toBe(200);
  });

  it('the page opens the ack (and the snooze) only: resolve, escalate, notes and the postmortem stay env_scope_denied; nothing is written', async () => {
    const prod = await newIncident();
    await page(prod, devOnly);
    for (const [path, method, body] of [
      [`/incidents/${prod}/resolve`, 'POST', undefined],
      [`/incidents/${prod}/escalate`, 'POST', undefined],
      [`/incidents/${prod}/notes`, 'POST', { text: 'x' }],
      [`/incidents/${prod}/postmortem`, 'PUT', { status: 'draft', body: {}, tasks: [] }],
    ] as const) {
      const refused = await call(path, { method, user: devOnly, ...(body === undefined ? {} : { body }) });
      expect([path, refused.status, refused.body.error?.code]).toEqual([path, 403, 'env_scope_denied']);
    }
    expect(await stateOf(prod)).toMatchObject({ status: 'triggered', level: 0, escalated: false });
    expect(await eventTypes(prod)).toEqual([]);
    expect(await outbox(prod)).toHaveLength(1);
    expect(await q('SELECT id FROM postmortems WHERE incident_id = $1', [prod])).toEqual([]);
    expect(await auditOf(prod)).toEqual([]);
    const snoozed = await call(`/incidents/${prod}/snooze`, { method: 'POST', body: { minutes: 15 }, user: devOnly });
    expect(snoozed.status, JSON.stringify(snoozed.body)).toBe(200);
    expect(await q('SELECT user_id FROM incident_snoozes WHERE incident_id = $1', [prod])).toEqual([{ user_id: devOnly.userId }]);
    // The postmortem an unlimited member wrote is part of what the paged person reads.
    expect((await call(`/incidents/${prod}/postmortem`, { method: 'PUT', body: { status: 'draft', body: {}, tasks: [] } })).status).toBe(200);
    expect((await call(`/incidents/${prod}/postmortem`, { user: devOnly })).status).toBe(200);
  });

  it('another member limited to the same environments, never paged, still sees and changes nothing of it', async () => {
    const prod = await newIncident({ startedAt: T + 31 * MIN });
    await page(prod, devOnly);
    expect((await call(`/incidents/${prod}`, { user: devToo })).status).toBe(404);
    expect((await call(`/incidents/${prod}/postmortem`, { user: devToo })).status).toBe(404);
    expect(await listed(devToo)).not.toContain(prod);
    const ack = await call(`/incidents/${prod}/ack`, { method: 'POST', body: { source: 'web' }, user: devToo });
    expect([ack.status, ack.body.error?.code]).toEqual([404, 'not_found']);
    expect(await stateOf(prod)).toMatchObject({ status: 'triggered' });
  });

  it('T-017 reading 1: an incident whose service left the paged person\'s environment is read and acknowledged by them, not by the others', async () => {
    const dev = await newIncident({ env: devEnv, startedAt: T + 32 * MIN });
    await page(dev, devOnly);
    await q('DELETE FROM service_envs WHERE org_id = $1 AND service_id = $2 AND env_id = $3', [a.orgId, serviceId, devEnv]);
    try {
      expect((await call(`/incidents/${dev}`, { user: devToo })).status).toBe(404);
      expect(await listed(devToo)).not.toContain(dev);
      expect((await call(`/incidents/${dev}`, { user: devOnly })).status).toBe(200);
      expect(await listed(devOnly)).toContain(dev);
      expect((await call(`/incidents/${dev}/ack`, { method: 'POST', body: { source: 'web' }, user: devToo })).status).toBe(404);
      const acked = await call(`/incidents/${dev}/ack`, { method: 'POST', body: { source: 'web' }, user: devOnly });
      expect(acked.status, JSON.stringify(acked.body)).toBe(200);
      expect(acked.body).toMatchObject({ status: 'acknowledged', acked_by: devOnly.userId });
      // An unlimited member is unchanged.
      expect((await call(`/incidents/${dev}`)).status).toBe(200);
    } finally {
      await q("INSERT INTO service_envs (org_id, service_id, env_id, base_url, enabled) VALUES ($1, $2, $3, 'https://dev.example.com', true)", [a.orgId, serviceId, devEnv]);
    }
  });

  it('a page whose time has not come (quiet hours) opens nothing yet (ALERTED_ACCESS_PARAMS rung)', async () => {
    const prod = await newIncident({ startedAt: T + 33 * MIN });
    await page(prod, devOnly, Date.now() + 60 * MIN);
    expect((await call(`/incidents/${prod}`, { user: devOnly })).status).toBe(404);
    expect(await listed(devOnly)).not.toContain(prod);
    expect((await call(`/incidents/${prod}/ack`, { method: 'POST', body: { source: 'web' }, user: devOnly })).status).toBe(404);
    expect(await stateOf(prod)).toMatchObject({ status: 'triggered' });
  });

  it('a paged viewer reads it and is refused the ack by role; a page about another incident opens nothing', async () => {
    const prod = await newIncident({ startedAt: T + 34 * MIN });
    const other = await newIncident({ startedAt: T + 35 * MIN });
    await page(prod, devViewer);
    expect((await call(`/incidents/${prod}`, { user: devViewer })).status).toBe(200);
    const ack = await call(`/incidents/${prod}/ack`, { method: 'POST', body: { source: 'web' }, user: devViewer });
    expect([ack.status, ack.body.error?.code]).toEqual([403, 'forbidden']);
    expect((await call(`/incidents/${other}`, { user: devViewer })).status).toBe(404);
    expect(await listed(devViewer)).toEqual(expect.not.arrayContaining([other]));
    expect(await stateOf(prod)).toMatchObject({ status: 'triggered' });
  });

  it('the push action token of the paged person acks the incident as them; a page of another company member does not count', async () => {
    const prod = await newIncident();
    await page(prod, devToo);
    const refused = await call(`/incidents/${prod}/ack`, { method: 'POST', body: { source: 'ios' }, token: await actionToken(prod, devOnly) });
    expect(refused.status).toBe(404);
    expect(await usedAt(prod, devOnly)).toBeNull();
    await page(prod, devOnly);
    const acked = await call(`/incidents/${prod}/ack`, { method: 'POST', body: { source: 'ios' }, token: await actionToken(prod, devOnly) });
    expect(acked.status, JSON.stringify(acked.body)).toBe(200);
    expect(acked.body).toMatchObject({ status: 'acknowledged', acked_by: devOnly.userId });
  });
});
