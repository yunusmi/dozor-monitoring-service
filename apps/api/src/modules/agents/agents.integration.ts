// Agents on the real database of a slot (test/vitest.integration.config.ts): the REST endpoints, the gateway over a real WebSocket
// (the client is the `ws` package of apps/agent, the library the agent itself connects with), isolation between agents and companies,
// results with de-duplication and the engine in their transaction, and the offline incident.
import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { CreatedAgent } from '@dozor/contracts/agents';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { AGENT_COMMANDS, type AgentCommands } from './commands.ts';
import { markOffline } from './incidents.ts';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import { defineAgentsModule } from './module.ts';
import { INTERIM_AGENT_PARAMS } from './params.ts';
import { roundOf } from './results.ts';
import { AgentStore, type ResultEngine } from './store.ts';
import { ApiError } from '../../app/errors.ts';
import { insertAgent } from './agents.controller.ts';

// The WebSocket client of the agent (apps/agent depends on ws; the API does not need it outside this test).
interface WsClient {
  readonly readyState: number;
  on(event: 'open' | 'close' | 'error' | 'message' | 'pong' | 'unexpected-response', listener: (...args: unknown[]) => void): void;
  send(data: string): void;
  ping(data: Buffer): void;
  close(): void;
  terminate(): void;
}
type WsConstructor = new (url: string, options: { headers: Record<string, string> }) => WsClient;
const agentRequire = createRequire(new URL('../../../../agent/package.json', import.meta.url));
const WebSocketClient = agentRequire('ws') as WsConstructor;

const USER_HEADER = 'x-test-user';
@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers[USER_HEADER];
    return Promise.resolve(typeof user === 'string' ? { kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' } : null);
  }
}
@Module({ providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class TestAuthModule {}

/** The engine stand-in: records each call and what its transaction sees of the result it was called for. */
class RecordingEngine implements ResultEngine {
  readonly calls: { checkId: string; envId: string; roundAt: number; visible: number }[] = [];
  fail = false;
  async afterResult(scope: Parameters<ResultEngine['afterResult']>[0], result: Parameters<ResultEngine['afterResult']>[1]): Promise<void> {
    const rows = await scope.query('SELECT count(*)::int AS n FROM check_results_of_org WHERE check_id = $1 AND env_id = $2 AND round_at = $3', [result.checkId, result.envId, new Date(result.roundAt)]);
    this.calls.push({ ...result, visible: Number(rows[0]?.['n']) });
    if (this.fail) throw new Error('engine failed');
  }
}

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;
let viewer: Person;
let a: Company;
let b: Company;
let secondEnv: string;

interface PgClient {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: { n: number }[] }>;
  end(): Promise<void>;
}
const engine = new RecordingEngine();

async function call(path: string, options: { method?: string; user?: string; org?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'idempotency-key': randomUUID() };
  if (options.user !== undefined) headers[USER_HEADER] = options.user;
  if (options.org !== undefined) headers['x-dozor-org'] = options.org;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method: options.method ?? 'GET', headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown> };
}

async function register(company: Company, envIds: string[], name = 'dc-1') {
  const answer = await call('/api/v1/agents', { method: 'POST', user: owner.userId, org: company.orgId, body: { name, env_ids: envIds } });
  expect(answer.status).toBe(201);
  return CreatedAgent.parse(answer.body);
}

async function agentCheck(company: Company, agentIds: string[], envId: string, name: string, numeric = false): Promise<string> {
  return db.tenant(company.orgId, async ({ models, transaction, orgId }) => {
    const service = await models.Service.create({ orgId, name, type: 'postgres' }, { transaction });
    await models.ServiceEnv.create({ orgId, serviceId: service.id, envId, baseUrl: null, addressVia: 'agent' }, { transaction });
    const check = await models.Check.create(
      { orgId, serviceId: service.id, kind: numeric ? 'http' : 'tcp', config: numeric ? { method: 'GET', path: '/', expect: { status: 200, json_path: '$.n', gte: 0 } } : { host: 'db.internal', port: 5432 }, runFrom: agentIds.map((id) => `agent:${id}`), intervalS: 30, timeoutMs: 5000 },
      { transaction },
    );
    return check.id;
  });
}

function connect(token: string | null): Promise<{ socket: WsClient; messages: unknown[]; status: number | null; closed: Promise<number> }> {
  return new Promise((resolve) => {
    const socket = new WebSocketClient(`${base.replace(/^http/, 'ws')}/agent`, { headers: token === null ? {} : { Authorization: `Bearer ${token}` } });
    const messages: unknown[] = [];
    let closedResolve: (code: number) => void = () => undefined;
    const closed = new Promise<number>((r) => (closedResolve = r));
    socket.on('message', (data) => messages.push(JSON.parse(String(data))));
    socket.on('close', (code) => closedResolve(Number(code)));
    socket.on('open', () => resolve({ socket, messages, status: null, closed }));
    socket.on('unexpected-response', (_request, response) => {
      const status = (response as { statusCode?: number }).statusCode ?? 0;
      socket.terminate();
      resolve({ socket, messages, status, closed });
    });
    socket.on('error', () => undefined);
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const resultMessage = (checkId: string, envId: string, at: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'result', check_id: checkId, env_id: envId, ok: false, latency_ms: 5, error: 'refused', payload: { v: 1, at, outcome: 'fail', judges_target: true, ...extra } });

async function results(company: Company, checkId: string) {
  return db.tenant(company.orgId, ({ query }) =>
    query('SELECT time, location, round_at, outcome, error, payload FROM check_results_of_org WHERE check_id = $1 ORDER BY time', [checkId]),
  );
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  viewer = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, owner);
  await addMember(db, a, viewer, 'viewer');
  secondEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Stage', key: 'stage', oncallEnabled: false }, { transaction })).id);
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [
      { name: 'agents', module: defineAgentsModule({ engine, results: null }) },
      { name: 'test-auth', module: TestAuthModule, authenticators: [HeaderAuthenticator] },
    ],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('localhost', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('REST: register, list, remove', () => {
  it('the token is answered once, only its SHA-256 is stored, the audit has no token; install commands carry no token', async () => {
    const created = await register(a, [a.envId]);
    expect(created.token).toMatch(/^dz_agent_[0-9A-Za-z]{49}$/);
    expect(created.agent).toMatchObject({ name: 'dc-1', env_ids: [a.envId], status: 'offline', last_seen_at: null });
    for (const text of Object.values(created.install)) expect(text).not.toContain(created.token);
    const stored = await db.tenant(a.orgId, ({ models, transaction }) => models.Agent.findOne({ where: { id: created.agent.id }, transaction }));
    expect(stored?.tokenHash.equals(createHash('sha256').update(created.token).digest())).toBe(true);
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { objectId: created.agent.id }, transaction }));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]?.diff)).not.toContain(created.token);
    const list = await call('/api/v1/agents', { user: viewer.userId, org: a.orgId });
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain('dz_agent_');
  });

  it('a viewer cannot register; an environment of another company is refused; remove is audited', async () => {
    expect((await call('/api/v1/agents', { method: 'POST', user: viewer.userId, org: a.orgId, body: { name: 'x', env_ids: [a.envId] } })).status).toBe(403);
    const foreign = await call('/api/v1/agents', { method: 'POST', user: owner.userId, org: a.orgId, body: { name: 'x', env_ids: [b.envId] } });
    expect(foreign.status).toBe(400);
    expect(foreign.body).toMatchObject({ error: { code: 'validation_failed', field: 'env_ids' } });
    const created = await register(a, [a.envId], 'to-remove');
    expect((await call(`/api/v1/agents/${created.agent.id}`, { method: 'DELETE', user: owner.userId, org: a.orgId })).status).toBe(204);
    expect((await call(`/api/v1/agents/${created.agent.id}`, { method: 'DELETE', user: owner.userId, org: b.orgId })).status).toBe(404);
  });
});

describe('the gateway', () => {
  it('refuses a missing, malformed, unknown or removed token before the upgrade (401)', async () => {
    expect((await connect(null)).status).toBe(401);
    expect((await connect('dz_agent_nonsense')).status).toBe(401);
    const created = await register(a, [a.envId], 'removed');
    await call(`/api/v1/agents/${created.agent.id}`, { method: 'DELETE', user: owner.userId, org: a.orgId });
    expect((await connect(created.token)).status).toBe(401);
  });

  it('an agent receives only its checks: not those of another agent of the company, nor of another company', async () => {
    const mine = await register(a, [a.envId, secondEnv], 'mine');
    const other = await register(a, [a.envId], 'other');
    const foreign = await register(b, [b.envId], 'foreign');
    const own = await agentCheck(a, [mine.agent.id], a.envId, `own-${randomUUID().slice(0, 6)}`);
    const shared = await agentCheck(a, [mine.agent.id, other.agent.id], a.envId, `shared-${randomUUID().slice(0, 6)}`);
    const othersOnly = await agentCheck(a, [other.agent.id], a.envId, `others-${randomUUID().slice(0, 6)}`);
    const foreignCheck = await agentCheck(b, [foreign.agent.id], b.envId, `foreign-${randomUUID().slice(0, 6)}`);
    const client = await connect(mine.token);
    await waitFor(() => client.messages.length > 0);
    const sync = client.messages[0] as { type: string; checks: { id: string }[] };
    expect(sync.type).toBe('config.sync');
    const ids = sync.checks.map((c) => c.id).sort();
    expect(ids).toEqual([own, shared].sort());
    expect(ids).not.toContain(othersOnly);
    expect(ids).not.toContain(foreignCheck);
    const row = await db.tenant(a.orgId, ({ models, transaction }) => models.Agent.findOne({ where: { id: mine.agent.id }, transaction }));
    expect(row?.status).toBe('online');
    client.socket.close();
  });

  it('withholds bounds until hello, reports no_data on legacy agents and rejects buffered success', async () => {
    const created = await register(a, [a.envId], 'bounds');
    const id = await agentCheck(a, [created.agent.id], a.envId, `bounds-${randomUUID().slice(0, 6)}`, true);
    for (const capable of [false, true]) {
      const client = await connect(created.token);
      try {
        await waitFor(() => client.messages.length > 0);
        expect(client.messages[0]).toMatchObject({ type: 'config.sync', checks: [] });
        const hello = { type: 'hello', version: capable ? '0.1.1' : '0.1.0', hostname: 'h', networks: [] };
        client.socket.send(JSON.stringify(hello));
        if (capable) {
          await waitFor(() => client.messages.length > 1);
          expect(client.messages[1]).toMatchObject({ checks: [{ id, config: { expect: { gte: 0 } } }] });
        }
        const pongs: unknown[] = [];
        client.socket.on('pong', (data) => pongs.push(data));
        client.socket.send(JSON.stringify({ type: 'result', check_id: id, env_id: a.envId, ok: true, latency_ms: 5, error: null,
          payload: { outcome: 'ok', details_dropped: true, ...(capable ? {} : { bounds_supported: true }), at: new Date(Date.now() - (capable ? 1000 : 35_000)).toISOString() } }));
        client.socket.ping(Buffer.from([0, 0, 0, 7]));
        await waitFor(() => pongs.length === 1);
        const stored = await results(a, id);
        if (capable) {
          expect(stored.filter((row) => row['outcome'] === 'ok')).toHaveLength(1);
        } else {
          expect(stored).toHaveLength(2);
          for (const row of stored) expect(row).toMatchObject({
            outcome: 'no_data', error: 'agent_update_required', payload: { subject: 'agent', code: 'agent_update_required', judges_target: false },
          });
        }
      } finally {
        client.socket.close();
        await client.closed;
      }
    }
  });

  it('a result is stored once (de-duplicated on check, environment, agent and at) with the engine in its transaction; the pong follows the storage', async () => {
    const created = await register(a, [a.envId], 'results');
    const checkId = await agentCheck(a, [created.agent.id], a.envId, `res-${randomUUID().slice(0, 6)}`);
    const client = await connect(created.token);
    await waitFor(() => client.messages.length > 0);
    const at = new Date(Date.now() - 1000).toISOString();
    const pongs: string[] = [];
    client.socket.on('pong', (data) => pongs.push(Buffer.from(data as Buffer).toString('hex')));
    client.socket.send(resultMessage(checkId, a.envId, at));
    client.socket.send(resultMessage(checkId, a.envId, at));
    client.socket.ping(Buffer.from([0, 0, 0, 7]));
    await waitFor(() => pongs.length === 1);
    // when the pong arrived, the result was already committed
    const stored = await results(a, checkId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ location: `agent:${created.agent.id}`, outcome: 'fail', error: 'refused' });
    const call0 = engine.calls.find((c) => c.checkId === checkId);
    expect(call0).toMatchObject({ envId: a.envId, visible: 1 });
    expect(engine.calls.filter((c) => c.checkId === checkId)).toHaveLength(1);
    client.socket.close();
  });

  it('an agent or configuration problem is stored as no_data; a check of another agent is dropped; a failing engine stores nothing and gives no pong', async () => {
    const created = await register(a, [a.envId], 'nodata');
    const other = await register(a, [a.envId], 'nodata-other');
    const checkId = await agentCheck(a, [created.agent.id], a.envId, `nd-${randomUUID().slice(0, 6)}`);
    const notMine = await agentCheck(a, [other.agent.id], a.envId, `nm-${randomUUID().slice(0, 6)}`);
    const client = await connect(created.token);
    await waitFor(() => client.messages.length > 0);
    const pongs: string[] = [];
    client.socket.on('pong', (data) => pongs.push(Buffer.from(data as Buffer).toString('hex')));
    client.socket.send(resultMessage(checkId, a.envId, new Date(Date.now() - 2000).toISOString(), { outcome: 'no_data', judges_target: false, code: 'secret_missing' }));
    client.socket.send(resultMessage(notMine, a.envId, new Date(Date.now() - 2000).toISOString()));
    client.socket.ping(Buffer.from([0, 0, 0, 1]));
    await waitFor(() => pongs.length === 1);
    expect((await results(a, checkId)).map((r) => r['outcome'])).toEqual(['no_data']);
    expect(await results(a, notMine)).toHaveLength(0);
    engine.fail = true;
    try {
      // another round than the first result (the interval is 30 s): the engine is asked, and fails
      client.socket.send(resultMessage(checkId, a.envId, new Date(Date.now() - 65_000).toISOString()));
      client.socket.ping(Buffer.from([0, 0, 0, 2]));
      expect(await client.closed).toBe(1011);
      expect(pongs).toEqual(['00000001']);
      expect(await results(a, checkId)).toHaveLength(1);
    } finally {
      engine.fail = false;
    }
  });
});

/** The agent was last seen `ms` ago by the clock of the database (the only clock last_seen_at has). */
async function silentFor(agent: { agentId: string; orgId: string }, ms: number): Promise<void> {
  await db.tenant(agent.orgId, ({ query }) =>
    query('UPDATE agents SET last_seen_at = statement_timestamp() - make_interval(secs => $3::double precision / 1000) WHERE org_id = $1 AND id = $2', [agent.orgId, agent.agentId, ms]),
  );
}

/** last_seen_at as stored (epoch ms). */
async function lastSeenOf(agent: { agentId: string; orgId: string }): Promise<number> {
  const [row] = await db.tenant(agent.orgId, ({ query }) => query('SELECT last_seen_at FROM agents WHERE org_id = $1 AND id = $2', [agent.orgId, agent.agentId]));
  const at = row?.['last_seen_at'];
  if (!(at instanceof Date)) throw new RangeError('last_seen_at is not set');
  return at.getTime();
}

/** How far the stored last_seen_at is from the database clock now (ms). */
async function databaseSkew(agent: { agentId: string; orgId: string }): Promise<number> {
  const [row] = await db.tenant(agent.orgId, ({ query }) =>
    query('SELECT (extract(epoch FROM statement_timestamp() - last_seen_at) * 1000)::float8 AS skew FROM agents WHERE org_id = $1 AND id = $2', [agent.orgId, agent.agentId]),
  );
  return Number(row?.['skew']);
}

describe('agent unavailable', () => {
  it.each([
    ['an hour behind', -3_600_000],
    ['an hour ahead', 3_600_000],
  ])('the API clock %s: a full offline -> online cycle stores database time, resolves the incident after it started, and never judges a live agent offline (T-246)', async (_name, skew) => {
    const created = await register(a, [a.envId], `skewed-${skew > 0 ? 'ahead' : 'behind'}`);
    const store = new AgentStore(db, INTERIM_AGENT_PARAMS, null);
    const agent = { agentId: created.agent.id, orgId: a.orgId };
    // Only the process clock is skewed: the store may not take a time from it.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + skew });
    try {
      const connected = await store.connected(agent, null);
      expect(Math.abs(await databaseSkew(agent))).toBeLessThan(5_000);
      expect(connected?.lastSeenAt).toBe(await lastSeenOf(agent));
      expect((await store.seen(agent, 'v1')).outcome).toBe('seen');
      expect(Math.abs(await databaseSkew(agent))).toBeLessThan(5_000);
      expect(await store.markOffline(agent)).toMatchObject({ opened: 0, skipped: true });
      await silentFor(agent, 61_000);
      expect(await store.markOffline(agent)).toMatchObject({ opened: 1, skipped: false });
      const [opened] = await db.tenant(a.orgId, ({ query }) => query('SELECT started_at FROM incidents WHERE agent_id = $1', [created.agent.id]));
      expect(await store.connected(agent, null)).toMatchObject({ wasOffline: true, closed: 1 });
      const [closed] = await db.tenant(a.orgId, ({ query }) => query('SELECT status, started_at, resolved_at FROM incidents WHERE agent_id = $1', [created.agent.id]));
      expect(closed?.['status']).toBe('resolved');
      const startedAt = opened?.['started_at'];
      const resolvedAt = closed?.['resolved_at'];
      if (!(startedAt instanceof Date) || !(resolvedAt instanceof Date)) throw new RangeError('incident times missing');
      expect(resolvedAt.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
      expect(resolvedAt.getTime() - startedAt.getTime()).toBeLessThan(60_000);
      // the same by a late heartbeat
      await silentFor(agent, 61_000);
      expect((await store.markOffline(agent)).opened).toBe(1);
      expect((await store.seen(agent)).outcome).toBe('back_online');
      const rows = await db.tenant(a.orgId, ({ query }) => query('SELECT status, started_at, resolved_at FROM incidents WHERE agent_id = $1', [created.agent.id]));
      expect(rows.map((r) => r['status'])).toEqual(['resolved', 'resolved']);
      for (const row of rows) expect((row['resolved_at'] as Date).getTime()).toBeGreaterThanOrEqual((row['started_at'] as Date).getTime());
    } finally {
      vi.useRealTimers();
    }
  });

  it('the threshold is 60 s of the database clock: 59 s is skipped with the time that is left, 60.1 s is offline', async () => {
    const created = await register(a, [a.envId], 'boundary');
    const store = new AgentStore(db, INTERIM_AGENT_PARAMS, null);
    const agent = { agentId: created.agent.id, orgId: a.orgId };
    await store.connected(agent, null);
    await silentFor(agent, 59_000);
    const skipped = await store.markOffline(agent);
    expect(skipped).toMatchObject({ opened: 0, skipped: true });
    expect(skipped.retryInMs).toBeGreaterThan(0);
    expect(skipped.retryInMs).toBeLessThanOrEqual(1_000);
    await silentFor(agent, 60_100);
    expect(await store.markOffline(agent)).toMatchObject({ opened: 1, skipped: false, retryInMs: null });
  });

  it('a connection that waits for the row lock of a judgement in flight stores the time after it, not the time it arrived (m5)', async () => {
    const created = await register(a, [a.envId], 'lock-wait');
    const store = new AgentStore(db, INTERIM_AGENT_PARAMS, null);
    const agent = { agentId: created.agent.id, orgId: a.orgId };
    await store.connected(agent, null);
    let release = 0;
    let lockTaken: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => {
      lockTaken = resolve;
    });
    const holder = db.tenant(a.orgId, async ({ query }) => {
      await query('SELECT 1 FROM agents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [agent.orgId, agent.agentId]);
      lockTaken();
      await new Promise((resolve) => setTimeout(resolve, 400));
      const [clock] = await query('SELECT clock_timestamp() AS at');
      release = (clock?.['at'] as Date).getTime();
    });
    // connected() starts only after the holder's lock is taken (a latch, not a guess of how long that takes)
    await locked;
    const waiting = await store.connected(agent, null);
    await holder;
    expect(release).toBeGreaterThan(0);
    expect(waiting?.lastSeenAt).toBeGreaterThanOrEqual(release);
  });

  it('silent longer than 60 s: offline, one incident per environment with the number lock, no_data for its checks; once only; back online closes it', async () => {
    const created = await register(a, [a.envId, secondEnv], 'offline');
    const checkId = await agentCheck(a, [created.agent.id], a.envId, `off-${randomUUID().slice(0, 6)}`);
    const store = new AgentStore(db, INTERIM_AGENT_PARAMS, null);
    const agent = { agentId: created.agent.id, orgId: a.orgId };
    await store.connected(agent, '10.0.0.1');
    expect(await store.markOffline(agent)).toMatchObject({ opened: 0, noData: 0, skipped: true });
    await silentFor(agent, 60_100);
    const stored = await lastSeenOf(agent);
    const report = await store.markOffline(agent);
    expect(report).toEqual({ opened: 2, noData: 1, skipped: false, lastSeenAt: stored, retryInMs: null, judgedAt: expect.any(Number) as unknown });
    expect((await store.markOffline(agent)).skipped).toBe(true);
    const incidents = await db.tenant(a.orgId, ({ query }) =>
      query("SELECT id, number, env_id, status, severity, started_at FROM incidents WHERE agent_id = $1 AND kind = 'agent_offline' ORDER BY env_id", [created.agent.id]),
    );
    expect(incidents).toHaveLength(2);
    // T-287: the judgement time the session sends in agent.status offline is the time stored in the incidents
    expect(incidents.map((i) => (i['started_at'] instanceof Date ? i['started_at'].getTime() : null))).toEqual([report.judgedAt, report.judgedAt]);
    expect(new Set(incidents.map((i) => i['number'])).size).toBe(2);
    expect(incidents.every((i) => i['status'] === 'triggered')).toBe(true);
    const outbox = await db.tenant(a.orgId, ({ query }) => query("SELECT payload FROM outbox WHERE kind = 'notify' AND payload->>'incidentId' = ANY ($1::text[])", [incidents.map((i) => String(i['id']))]));
    expect(outbox).toHaveLength(2);
    const noData = await results(a, checkId);
    expect(noData.map((r) => [r['outcome'], r['round_at'], r['error'], r['payload']])).toEqual([
      ['no_data', null, 'agent_offline', { v: 1, outcome: 'no_data', judges_target: false, subject: 'agent', code: 'agent_offline' }],
    ]);
    const state = await store.connected(agent, '10.0.0.1');
    expect(state).toMatchObject({ wasOffline: true, closed: 2 });
    const after = await db.tenant(a.orgId, ({ query }) => query("SELECT status FROM incidents WHERE agent_id = $1", [created.agent.id]));
    expect(after.map((r) => r['status'])).toEqual(['resolved', 'resolved']);
  });

  it('T-238: an archived environment gets no offline incident (the live one does); an agent of archived environments only goes offline quietly', async () => {
    const archivedEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) =>
      (await models.Environment.create({ orgId, name: 'Old', key: `old-${randomUUID().slice(0, 6)}`, oncallEnabled: false }, { transaction })).id,
    );
    const both = await register(a, [a.envId, archivedEnv], 'half-archived');
    const only = await register(a, [archivedEnv], 'all-archived');
    await db.tenant(a.orgId, ({ models, transaction }) => models.Environment.update({ archivedAt: new Date() }, { where: { id: archivedEnv }, transaction }));
    const store = new AgentStore(db, INTERIM_AGENT_PARAMS, null);
    for (const created of [both, only]) {
      const agent = { agentId: created.agent.id, orgId: a.orgId };
      await store.connected(agent, null);
      await silentFor(agent, 61_000);
    }
    expect(await store.markOffline({ agentId: both.agent.id, orgId: a.orgId })).toMatchObject({ opened: 1, skipped: false });
    expect(await store.markOffline({ agentId: only.agent.id, orgId: a.orgId })).toMatchObject({ opened: 0, skipped: false });
    const rows = await db.tenant(a.orgId, ({ query }) =>
      query('SELECT agent_id, env_id FROM incidents WHERE agent_id = ANY ($1::uuid[])', [[both.agent.id, only.agent.id]]),
    );
    expect(rows).toEqual([{ agent_id: both.agent.id, env_id: a.envId }]);
    const statuses = await db.tenant(a.orgId, ({ query }) => query('SELECT status FROM agents WHERE id = ANY ($1::uuid[])', [[both.agent.id, only.agent.id]]));
    expect(statuses.map((r) => r['status'])).toEqual(['offline', 'offline']);
    // Registering with the archived environment is refused like an unknown one (400 on env_ids), never the 409 of the trigger.
    const refused = await call('/api/v1/agents', { method: 'POST', user: owner.userId, org: a.orgId, body: { name: 'late', env_ids: [a.envId, archivedEnv] } });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: 'validation_failed', field: 'env_ids' } });
  });

  it('T-238: a judgement that waited for the company row of an archive opens nothing in the environment archived meanwhile, and says so', async () => {
    const created = await register(a, [a.envId, secondEnv], 'raced-offline');
    const store = new AgentStore(db, INTERIM_AGENT_PARAMS, null);
    const agent = { agentId: created.agent.id, orgId: a.orgId };
    await store.connected(agent, null);
    await silentFor(agent, 61_000);
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = (): void => undefined;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    // pg_stat_activity is not a statement of a scope (the guard refuses it): a plain client of the app role on the slot database.
    const { Client } = createRequire(join(DATABASE_PACKAGE, 'package.json'))('pg') as { Client: new (options: { connectionString: string }) => PgClient };
    const watcher = new Client({ connectionString: url('dozor_app') });
    await watcher.connect();
    try {
      // The archive as the environments module does it: the company row first, then the environment; committed only when released.
      const side = db.tenant(a.orgId, async ({ query }) => {
        await query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [a.orgId]);
        await query('UPDATE environments SET archived_at = now() WHERE org_id = $1 AND id = $2', [a.orgId, secondEnv]);
        held();
        await released;
      });
      await holding;
      const refused: unknown[] = [];
      const judged = db.tenant(a.orgId, ({ query }) =>
        markOffline(query, a.orgId, created.agent.id, INTERIM_AGENT_PARAMS, { info: (event, fields) => refused.push([event, fields?.['envId']]) }),
      );
      try {
        // The judgement read both environments as live and now waits for the company row (its first opening).
        const until = Date.now() + 15_000;
        for (;;) {
          const { rows } = await watcher.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = 'dozor-api-it' AND datname = current_database()",
          );
          if ((rows[0]?.n ?? 0) > 0) break;
          if (Date.now() > until) throw new Error('the judgement never waited for the company row');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      } finally {
        release();
        await side;
      }
      expect(await judged).toMatchObject({ opened: 1, skipped: false });
      expect(refused).toEqual([['incident.open_refused', secondEnv]]);
      const rows = await db.tenant(a.orgId, ({ query }) => query('SELECT env_id FROM incidents WHERE agent_id = $1', [created.agent.id]));
      expect(rows).toEqual([{ env_id: a.envId }]);
    } finally {
      await watcher.end();
      // secondEnv is shared by the other tests of the file.
      await db.tenant(a.orgId, ({ query }) => query('UPDATE environments SET archived_at = NULL WHERE org_id = $1 AND id = $2', [a.orgId, secondEnv]));
    }
  });

  it('T-238: the 23503 of the trigger (agents_env_refs) on the insert of an agent with an archived environment is the 400 of the API', async () => {
    const archivedEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
      const env = await models.Environment.create({ orgId, name: 'Gone', key: `gone-${randomUUID().slice(0, 6)}`, oncallEnabled: false }, { transaction });
      await models.Environment.update({ archivedAt: new Date() }, { where: { id: env.id }, transaction });
      return env.id;
    });
    // The insert of the controller (insertAgent, in a savepoint) without the check before it, as a race with an archive would reach it:
    // the trigger refuses inside the request's scope, and the answer is the 400 of the check, never the generic 409.
    const name = `raced-${randomUUID().slice(0, 6)}`;
    const answer = await db
      .tenant(a.orgId, async (scope) => {
        await insertAgent(scope, { orgId: a.orgId, name, tokenHash: randomBytes(32), envIds: [a.envId, archivedEnv] });
        return null;
      })
      .then(
        () => null,
        (reason: unknown) => reason,
      );
    expect(answer).toBeInstanceOf(ApiError);
    expect(answer).toMatchObject({ code: 'validation_failed', status: 400, field: 'env_ids' });
    // A live environment goes through the same form.
    const made = await db.tenant(a.orgId, async (scope) => (await insertAgent(scope, { orgId: a.orgId, name, tokenHash: randomBytes(32), envIds: [a.envId] })).id);
    expect(typeof made).toBe('string');
  });

  it('a late heartbeat of a connection that another process judged offline brings the agent back and closes its incidents', async () => {
    const created = await register(a, [a.envId], 'late-heartbeat');
    const store = new AgentStore(db, INTERIM_AGENT_PARAMS, null);
    const agent = { agentId: created.agent.id, orgId: a.orgId };
    await store.connected(agent, null);
    await silentFor(agent, 61_000);
    expect((await store.markOffline(agent)).opened).toBe(1);
    expect((await store.seen(agent)).outcome).toBe('back_online');
    const rows = await db.tenant(a.orgId, ({ query }) => query('SELECT status FROM incidents WHERE agent_id = $1', [created.agent.id]));
    expect(rows.map((r) => r['status'])).toEqual(['resolved']);
    const row = await db.tenant(a.orgId, ({ models, transaction }) => models.Agent.findOne({ where: { id: created.agent.id }, transaction }));
    expect(row?.status).toBe('online');
    expect((await store.seen(agent)).outcome).toBe('seen');
    await call(`/api/v1/agents/${created.agent.id}`, { method: 'DELETE', user: owner.userId, org: a.orgId });
    expect((await store.seen(agent)).outcome).toBe('gone');
  });

  it('removing an agent closes its open offline incidents through core (resolved, reason orphaned, by the person), with no recovery message', async () => {
    const created = await register(a, [a.envId, secondEnv], 'removed-offline');
    const keeper = await register(a, [a.envId], 'keeper');
    const store = new AgentStore(db, INTERIM_AGENT_PARAMS, null);
    for (const id of [created.agent.id, keeper.agent.id]) {
      const agent = { agentId: id, orgId: a.orgId };
      await store.connected(agent, null);
      await silentFor(agent, 61_000);
      await store.markOffline(agent);
    }
    const open = await db.tenant(a.orgId, ({ query }) => query("SELECT id FROM incidents WHERE agent_id = $1 AND status <> 'resolved'", [created.agent.id]));
    expect(open).toHaveLength(2);
    // one of them acknowledged by a person: it closes too
    await db.tenant(a.orgId, ({ query }) => query("UPDATE incidents SET status = 'acknowledged', acked_at = now(), acked_by = $2 WHERE id = $1", [open[0]?.['id'], owner.userId]));
    expect((await call(`/api/v1/agents/${created.agent.id}`, { method: 'DELETE', user: owner.userId, org: a.orgId })).status).toBe(204);
    const ids = open.map((row) => String(row['id']));
    const rows = await db.tenant(a.orgId, ({ query }) => query('SELECT status, resolved_at, escalate_at FROM incidents WHERE id = ANY ($1::uuid[])', [ids]));
    expect(rows.map((r) => [r['status'], r['resolved_at'] instanceof Date, r['escalate_at']])).toEqual([
      ['resolved', true, null],
      ['resolved', true, null],
    ]);
    const events = await db.tenant(a.orgId, ({ query }) =>
      query("SELECT incident_id, actor_id, data FROM incident_events WHERE incident_id = ANY ($1::uuid[]) AND type = 'resolved'", [ids]),
    );
    expect(events).toHaveLength(2);
    for (const event of events) expect(event).toMatchObject({ actor_id: owner.userId, data: { reason: 'orphaned' } });
    const recovery = await db.tenant(a.orgId, ({ query }) => query("SELECT 1 FROM outbox WHERE kind = 'notify' AND payload->>'reason' = 'recovery' AND payload->>'incidentId' = ANY ($1::text[])", [ids]));
    expect(recovery).toHaveLength(0);
    // the incident of another agent stays open
    const others = await db.tenant(a.orgId, ({ query }) => query("SELECT status FROM incidents WHERE agent_id = $1", [keeper.agent.id]));
    expect(others.map((r) => r['status'])).toEqual(['triggered']);
  });
});

describe('T-218 follow-ups over a real WebSocket', () => {
  it('DELETE closes the live socket of the agent with 4401 after the commit', async () => {
    const created = await register(a, [a.envId], 'live-removed');
    const client = await connect(created.token);
    await waitFor(() => client.messages.length > 0);
    expect((await call(`/api/v1/agents/${created.agent.id}`, { method: 'DELETE', user: owner.userId, org: a.orgId })).status).toBe(204);
    expect(await client.closed).toBe(4401);
  });

  it("the adapter of Nest never JSON.parses an agent frame: the frame reaches only the bounded parser", async () => {
    const created = await register(a, [a.envId], 'no-json-parse');
    const client = await connect(created.token);
    await waitFor(() => client.messages.length > 0);
    const marker = `marker-${randomUUID()}`;
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const pongs: number[] = [];
      client.socket.on('pong', () => pongs.push(1));
      // a frame valid for JSON.parse, refused by the bounded parser (a digits-only key): the connection ends with 1008
      client.socket.send(`{"type":"heartbeat","${marker}":1,"1":2}`);
      expect(await client.closed).toBe(1008);
      expect(parse.mock.calls.some((args) => typeof args[0] === 'string' && args[0].includes(marker))).toBe(false);
    } finally {
      parse.mockRestore();
    }
  });

  it('the same results sent over two connections at once (two processes) are stored once; another run of the round is kept outside it', async () => {
    const created = await register(a, [a.envId], 'two-connections');
    const checkId = await agentCheck(a, [created.agent.id], a.envId, `two-${randomUUID().slice(0, 6)}`);
    const first = new AgentStore(db, INTERIM_AGENT_PARAMS, engine);
    const second = new AgentStore(db, INTERIM_AGENT_PARAMS, engine);
    const agent = { agentId: created.agent.id, orgId: a.orgId };
    const now = Date.now();
    // a run, and a second run of the same round of the check's grid
    const atMs = now - 120_000;
    const round = roundOf(checkId, 30, atMs);
    const at = new Date(atMs).toISOString();
    const later = new Date(atMs === round ? round + 1 : round).toISOString();
    const message = (when: string) => ({ type: 'result' as const, check_id: checkId, env_id: a.envId, ok: false, latency_ms: 5, error: 'refused', payload: { v: 1, at: when, outcome: 'fail', judges_target: true } });
    const outcomes = await Promise.all([
      first.writeResult(agent, message(at), now, 0),
      second.writeResult(agent, message(at), now, 0),
      first.writeResult(agent, message(at), now, 0),
      second.writeResult(agent, message(at), now, 0),
    ]);
    expect(outcomes.filter((o) => o === 'written')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'duplicate')).toHaveLength(3);
    const extra = await Promise.all([first.writeResult(agent, message(later), now, 0), second.writeResult(agent, message(later), now, 0)]);
    expect(extra.sort()).toEqual(['duplicate', 'extra_run']);
    const stored = await results(a, checkId);
    expect(stored).toHaveLength(2);
    expect(stored.filter((r) => r['round_at'] === null)).toHaveLength(1);
    expect(engine.calls.filter((c) => c.checkId === checkId)).toHaveLength(1);
  });

  it('check.run_now reaches only the agent the check belongs to, after a sync that contains it', async () => {
    const mine = await register(a, [a.envId], 'run-now');
    const other = await register(a, [a.envId], 'run-now-other');
    const client = await connect(mine.token);
    await waitFor(() => client.messages.length > 0);
    const own = await agentCheck(a, [mine.agent.id], a.envId, `rn-${randomUUID().slice(0, 6)}`);
    const othersOnly = await agentCheck(a, [other.agent.id], a.envId, `rno-${randomUUID().slice(0, 6)}`);
    // (a check of another company cannot even name this agent: checks_agent_refs refuses it)
    const foreignAgent = await register(b, [b.envId], 'run-now-foreign');
    const foreign = await agentCheck(b, [foreignAgent.agent.id], b.envId, `rnf-${randomUUID().slice(0, 6)}`);
    const commands = app.get<AgentCommands>(AGENT_COMMANDS);
    expect(await commands.runNow(a.orgId, mine.agent.id, othersOnly)).toBe('not_assigned');
    expect(await commands.runNow(a.orgId, mine.agent.id, foreign)).toBe('not_assigned');
    expect(await commands.runNow(b.orgId, mine.agent.id, own)).toBe('not_connected');
    expect(await commands.runNow(a.orgId, mine.agent.id, own)).toBe('sent');
    await waitFor(() => client.messages.some((m) => (m as { type: string }).type === 'check.run_now'));
    const types = client.messages.map((m) => (m as { type: string }).type);
    // the new check came in a config.sync before the request to run it
    const syncWithOwn = client.messages.findIndex((m) => (m as { type: string; checks?: { id: string }[] }).checks?.some((c) => c.id === own) === true);
    expect(syncWithOwn).toBeGreaterThan(-1);
    expect(syncWithOwn).toBeLessThan(types.indexOf('check.run_now'));
    expect(client.messages.filter((m) => (m as { type: string }).type === 'check.run_now')).toEqual([{ type: 'check.run_now', check_id: own }]);
    client.socket.close();
  });
});

describe('discovered services (T-252)', () => {
  type Listed = { agent_id: string; discovered_at: string | null; items: { kind: string; host: string; port: number }[] };
  const discoveries = async (agentId: string, user = viewer.userId, org = a.orgId) => call(`/api/v1/agents/${agentId}/discoveries`, { user, org });
  const listed = async (agentId: string): Promise<Listed> => {
    const answer = await discoveries(agentId);
    expect(answer.status).toBe(200);
    return answer.body as unknown as Listed;
  };
  const rowsOf = (company: Company, agentId: string) =>
    db.tenant(company.orgId, ({ query }) => query('SELECT kind, host, port, seen_at FROM agent_discoveries WHERE agent_id = $1 ORDER BY host, port', [agentId]));
  const many = (n: number, prefix = 'h') => Array.from({ length: n }, (_, i) => ({ kind: 'http' as const, host: `${prefix}${String(i).padStart(4, '0')}`, port: 80 }));

  it('a discover.result over the socket is stored before its pong and a viewer reads it; a second list on the connection or after a quick reconnect is acknowledged, not stored', async () => {
    const created = await register(a, [a.envId], 'discovering');
    expect(await listed(created.agent.id)).toEqual({ agent_id: created.agent.id, discovered_at: null, items: [] });
    const client = await connect(created.token);
    await waitFor(() => client.messages.length > 0);
    const pongs: string[] = [];
    client.socket.on('pong', (data) => pongs.push(Buffer.from(data as Buffer).toString('hex')));
    const send = async (items: unknown[], n: number) => {
      client.socket.send(JSON.stringify({ type: 'discover.result', items }));
      client.socket.ping(Buffer.from([0, 0, 0, n]));
      await waitFor(() => pongs.length === n);
    };
    await send(
      [
        { kind: 'postgres', host: 'DB.internal', port: 5432 },
        { kind: 'mysql', host: 'db.internal', port: 3306 },
        { kind: 'redis', host: '10.0.0.9', port: 6379 },
      ],
      1,
    );
    // when the pong arrived the list was committed
    const first = await listed(created.agent.id);
    expect(first.items).toEqual([
      { kind: 'redis', host: '10.0.0.9', port: 6379 },
      { kind: 'postgres', host: 'db.internal', port: 5432 },
    ]);
    expect(first.discovered_at).not.toBeNull();
    const stored = await rowsOf(a, created.agent.id);
    expect(stored.map((row) => (row['seen_at'] as Date).toISOString())).toEqual([first.discovered_at, first.discovered_at]);
    // T-252 review: one list per connection, and per agent at most one write per discoveryMinIntervalMs (also across a reconnect)
    await send([{ kind: 'kafka', host: 'kafka-1', port: 9092 }], 2);
    expect(await listed(created.agent.id)).toEqual(first);
    expect(client.socket.readyState).toBe(1);
    client.socket.close();
    await client.closed;
    const again = await connect(created.token);
    await waitFor(() => again.messages.length > 0);
    const againPongs: number[] = [];
    again.socket.on('pong', () => againPongs.push(1));
    again.socket.send(JSON.stringify({ type: 'discover.result', items: [] }));
    again.socket.ping(Buffer.from([0, 0, 0, 9]));
    await waitFor(() => againPongs.length === 1);
    expect(await listed(created.agent.id)).toEqual(first);
    again.socket.close();
  });

  it('the store replaces a list, keeps an equal one (only its time moves) and stores an empty one with its time', async () => {
    const created = await register(a, [a.envId], 'discover-replace');
    const agent = { agentId: created.agent.id, orgId: a.orgId };
    const store = new AgentStore(db, INTERIM_AGENT_PARAMS, engine);
    const at = (await store.connected(agent, null))?.lastSeenAt ?? 0;
    const pg = { kind: 'postgres' as const, host: 'db', port: 5432 };
    const kafka = { kind: 'kafka' as const, host: 'kafka-1', port: 9092 };
    expect(await store.writeDiscoveries(agent, [pg, kafka], at)).toBe('written');
    const first = await listed(created.agent.id);
    const seenAt = (await rowsOf(a, created.agent.id)).map((row) => (row['seen_at'] as Date).toISOString());
    await new Promise((r) => setTimeout(r, 5));
    expect(await store.writeDiscoveries(agent, [kafka, pg], at)).toBe('unchanged');
    const same = await listed(created.agent.id);
    expect(same.items).toEqual(first.items);
    expect(Date.parse(same.discovered_at ?? '')).toBeGreaterThan(Date.parse(first.discovered_at ?? ''));
    expect((await rowsOf(a, created.agent.id)).map((row) => (row['seen_at'] as Date).toISOString())).toEqual(seenAt);
    expect(await store.writeDiscoveries(agent, [kafka], at)).toBe('written');
    expect((await listed(created.agent.id)).items).toEqual([kafka]);
    expect(await store.writeDiscoveries(agent, [], at)).toBe('written');
    const empty = await listed(created.agent.id);
    expect(empty.items).toEqual([]);
    expect(empty.discovered_at).not.toBeNull();
    expect(await store.writeDiscoveries(agent, [], at)).toBe('unchanged');
  });

  it('a list of an older connection never replaces one of a newer connection; a later list of the same connection does', async () => {
    const created = await register(a, [a.envId], 'discover-order');
    const agent = { agentId: created.agent.id, orgId: a.orgId };
    const store = new AgentStore(db, INTERIM_AGENT_PARAMS, engine);
    const older = await store.connected(agent, null);
    await new Promise((r) => setTimeout(r, 5));
    const newer = await store.connected(agent, null);
    expect(older).not.toBeNull();
    expect(newer).not.toBeNull();
    const olderAt = older?.lastSeenAt ?? 0;
    const newerAt = newer?.lastSeenAt ?? 0;
    expect(newerAt).toBeGreaterThan(olderAt);
    expect(await store.writeDiscoveries(agent, [{ kind: 'http', host: 'new', port: 80 }], newerAt)).toBe('written');
    expect(await store.writeDiscoveries(agent, [{ kind: 'http', host: 'old', port: 80 }], olderAt)).toBe('stale');
    expect((await listed(created.agent.id)).items).toEqual([{ kind: 'http', host: 'new', port: 80 }]);
    expect(await store.writeDiscoveries(agent, [{ kind: 'http', host: 'newer', port: 80 }], newerAt)).toBe('written');
    expect((await listed(created.agent.id)).items).toEqual([{ kind: 'http', host: 'newer', port: 80 }]);
    expect(await store.writeDiscoveries({ agentId: randomUUID(), orgId: a.orgId }, [], newerAt)).toBe('gone');
  });

  it('two writers of one agent at once: the stored list is one of the two whole, never a mix; 1000 at most, and they go with the agent', async () => {
    const created = await register(a, [a.envId], 'discover-race');
    const agent = { agentId: created.agent.id, orgId: a.orgId };
    const store = new AgentStore(db, INTERIM_AGENT_PARAMS, engine);
    const at = (await store.connected(agent, null))?.lastSeenAt ?? 0;
    const left = many(1000, 'l');
    const right = many(700, 'r');
    expect(await Promise.all([store.writeDiscoveries(agent, left, at), store.writeDiscoveries(agent, right, at)])).toEqual(['written', 'written']);
    const hosts = (await rowsOf(a, created.agent.id)).map((row) => String(row['host']));
    expect([1000, 700]).toContain(hosts.length);
    expect(hosts.every((host) => host.startsWith(hosts.length === 1000 ? 'l' : 'r'))).toBe(true);
    // the table refuses a 1001st row whoever writes it
    await expect(store.writeDiscoveries(agent, many(1001), at)).rejects.toThrow();
    expect((await rowsOf(a, created.agent.id)).length).toBe(hosts.length);
    expect((await listed(created.agent.id)).items).toHaveLength(hosts.length);
    expect((await call(`/api/v1/agents/${created.agent.id}`, { method: 'DELETE', user: owner.userId, org: a.orgId })).status).toBe(204);
    expect(await rowsOf(a, created.agent.id)).toEqual([]);
  });

  it('who: a viewer of the company reads; a member limited to environments is refused; another company, a non-member and unknown ids are 404', async () => {
    const created = await register(a, [a.envId], 'discover-access');
    const limited = await createPerson(db);
    await addMember(db, a, limited, 'admin', [a.envId]);
    const refused = await discoveries(created.agent.id, limited.userId);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: { code: 'env_scope_denied' } });
    expect((await discoveries(created.agent.id, owner.userId, b.orgId)).status).toBe(404);
    expect((await discoveries(randomUUID())).status).toBe(404);
    expect((await discoveries('not-a-uuid')).status).toBe(400);
    const stranger = await createPerson(db);
    // not a member: the pipeline does not reveal the company (404)
    expect((await discoveries(created.agent.id, stranger.userId)).status).toBe(404);
    expect((await discoveries(created.agent.id, viewer.userId)).status).toBe(200);
  });
});
