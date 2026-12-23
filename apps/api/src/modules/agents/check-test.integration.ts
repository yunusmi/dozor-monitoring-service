// POST /checks/test through an agent (T-410) on the stand: TWO API processes over the database and the RabbitMQ vhost of the slot (as
// checks/run-now.integration.ts). The agent (the `ws` client of apps/agent, answering by hand) connects to process B; tests are asked
// of process A, so `check.test` goes through the relay to B and the answer comes back. Also: an agent judged offline, no answer
// (timeout), a late answer, an answer of another company's agent, secrets by name only, rights and the audit entry.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Injectable, type INestApplication, Module, type Type } from '@nestjs/common';
import { CreatedAgent } from '@dozor/contracts/agents';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { MAIN } from '../../../test/slots.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { checksModule } from '../checks/module.ts';
import { cloudProbeTools } from '../checks/probe.ts';
import { COUNT_SCAN } from '../checks/unverified.ts';
import { apiModule as secrets } from '../secrets/module.ts';
import { AGENT_TEST_WAIT_GRACE_MS } from './check-test.ts';
import { defineAgentsModule } from './module.ts';

const SLOT = MAIN.replace(/^dozor_/, '');
/** Development password of the slot user (infra/dev/db.sh): it exists on the local stand only. */
const AMQP_URL = `amqp://slot_${SLOT}:dev-only-rabbit-${SLOT}@127.0.0.1:56729/slot_${SLOT}`;

interface WsClient {
  readonly readyState: number;
  on(event: 'open' | 'close' | 'error' | 'message' | 'unexpected-response', listener: (...args: unknown[]) => void): void;
  send(data: string): void;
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

interface Api {
  readonly app: INestApplication;
  readonly base: string;
}

interface Agent {
  readonly socket: WsClient;
  readonly messages: Record<string, unknown>[];
  readonly closed: Promise<number>;
}

let db: ApiDatabase;
let owner: Person;
let viewer: Person;
let a: Company;
let b: Company;
let devEnv: string;
let processA: Api;
let processB: Api;

const SECRET_VALUE = 'agent-test-secret-value-7f3a';

async function startApi(): Promise<Api> {
  const agents: Type<unknown> = defineAgentsModule({ engine: null, results: null, commands: { url: AMQP_URL, replyTimeoutMs: 3_000, backoff: { initialMs: 50, maxMs: 500, factor: 2 } } });
  const app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [
      { name: 'agents', module: agents },
      secrets,
      { name: 'checks', module: checksModule(cloudProbeTools({}), undefined, COUNT_SCAN) },
      { name: 'test-auth', module: TestAuthModule, authenticators: [HeaderAuthenticator] },
    ],
  });
  await app.listen(0, '127.0.0.1');
  return { app, base: (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('localhost', '127.0.0.1') };
}

async function call(api: Api, path: string, options: { method?: string; user?: string; org?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'idempotency-key': randomUUID() };
  if (options.user !== undefined) headers[USER_HEADER] = options.user;
  if (options.org !== undefined) headers['x-dozor-org'] = options.org;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${api.base}${path}`, { method: options.method ?? 'GET', headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown> };
}

async function register(company: Company, envIds: string[], name: string) {
  const answer = await call(processA, '/api/v1/agents', { method: 'POST', user: owner.userId, org: company.orgId, body: { name, env_ids: envIds } });
  expect(answer.status).toBe(201);
  return CreatedAgent.parse(answer.body);
}

function connect(api: Api, token: string): Promise<Agent> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocketClient(`${api.base.replace(/^http/, 'ws')}/agent`, { headers: { Authorization: `Bearer ${token}` } });
    const messages: Record<string, unknown>[] = [];
    let closedResolve: (code: number) => void = () => undefined;
    const closed = new Promise<number>((r) => (closedResolve = r));
    socket.on('message', (data) => messages.push(JSON.parse(String(data)) as Record<string, unknown>));
    socket.on('close', (code) => closedResolve(Number(code)));
    socket.on('open', () => resolve({ socket, messages, closed }));
    socket.on('unexpected-response', () => {
      socket.terminate();
      reject(new Error('the agent was refused'));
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

/** An agent connected to `api`, stored online (its config.sync came, so connected() has written it). */
async function online(api: Api, token: string): Promise<Agent> {
  const agent = await connect(api, token);
  await waitFor(() => agent.messages.some((m) => m['type'] === 'config.sync'));
  return agent;
}

const tests = (agent: Agent): Record<string, unknown>[] => agent.messages.filter((m) => m['type'] === 'check.test');

const answerOf = (requestId: unknown, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: 'test.result',
    request_id: requestId,
    ok: true,
    status: null,
    latency_ms: 7,
    phases: { dns: null, tcp: 7, tls: null, ttfb: null },
    body_preview: null,
    assertions: [{ name: 'banner', ok: true }],
    error: null,
    ...extra,
  });

const tcpDraft = (agentId: string, envId: string, extra: Record<string, unknown> = {}) => ({ kind: 'tcp', config: { host: '10.0.0.5', port: 5432 }, env_id: envId, run_from: `agent:${agentId}`, timeout_ms: 500, ...extra });

const testOn = (api: Api, body: unknown, company: Company = a, user: Person = owner) => call(api, '/api/v1/checks/test', { method: 'POST', user: user.userId, org: company.orgId, body });

async function testAudit(company: Company) {
  return db.tenant(company.orgId, ({ query }) => query("SELECT diff FROM audit_log WHERE action = 'checks.test' ORDER BY at"));
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  viewer = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, owner);
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction })).id);
  await addMember(db, a, viewer, 'viewer');
  processA = await startApi();
  processB = await startApi();
}, 60_000);

afterAll(async () => {
  await processA?.app.close();
  await processB?.app.close();
  await db.close();
});

describe('a test runs on the agent', () => {
  it('asked of A, the agent connected to B runs it: its answer is the answer; the draft names secrets only; audited', async () => {
    const created = await register(a, [a.envId], 'tester');
    const agent = await online(processB, created.token);
    expect((await call(processA, '/api/v1/secrets', { method: 'POST', user: owner.userId, org: a.orgId, body: { name: 'agent-pg', type: 'password', values: [{ env_id: null, value: SECRET_VALUE }] } })).status).toBe(201);
    agent.socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message['type'] === 'check.test') agent.socket.send(answerOf(message['request_id']));
    });
    const draft = {
      kind: 'postgres',
      config: { host: '10.0.0.7', port: 5432, db: 'app', user: 'monitor', password: { secret: 'agent-pg' }, ssl: false, reject_unauthorized: true },
      env_id: a.envId,
      run_from: `agent:${created.agent.id}`,
      timeout_ms: 2_000,
    };
    // The relays connect in the background at the start; the first ask may come before B's is ready.
    let answer = await testOn(processA, draft);
    for (let attempt = 0; attempt < 20 && answer.body['ok'] !== true; attempt += 1) {
      await new Promise((r) => setTimeout(r, 500));
      answer = await testOn(processA, draft);
    }
    expect(answer.body).toMatchObject({ ok: true });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ ok: true, status: null, latency_ms: 7, phases: { dns: null, tcp: 7, tls: null, ttfb: null }, body_preview: null, assertions: [{ name: 'banner', ok: true }], error: null });
    const sent = tests(agent).at(-1);
    expect(sent).toMatchObject({ type: 'check.test', check: { kind: 'postgres', env_ids: [a.envId], timeout_ms: 2_000, config: { host: '10.0.0.7', password: { secret: 'agent-pg' } } } });
    expect(JSON.stringify(agent.messages)).not.toContain(SECRET_VALUE);
    const audit = await testAudit(a);
    expect(audit.length).toBeGreaterThanOrEqual(1);
    expect(audit.at(-1)?.['diff']).toEqual({ after: { kind: 'postgres', target: '10.0.0.7:5432', env_id: a.envId, agent_id: created.agent.id, references: ['agent-pg'] } });
    expect(JSON.stringify(audit)).not.toContain(SECRET_VALUE);
    agent.socket.close();
  }, 60_000);

  it('the agent connected to the asked process itself answers without the relay', async () => {
    const created = await register(a, [a.envId], 'local');
    const agent = await online(processA, created.token);
    agent.socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message['type'] === 'check.test') agent.socket.send(answerOf(message['request_id'], { ok: false, error: 'ECONNREFUSED', assertions: [] }));
    });
    const answer = await testOn(processA, tcpDraft(created.agent.id, a.envId));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ ok: false, error: 'ECONNREFUSED' });
    agent.socket.close();
  });
});

describe('when the agent cannot answer', () => {
  it('an agent judged offline: agent_offline at once, nothing sent, nothing audited', async () => {
    const created = await register(a, [a.envId], 'never-connected');
    const before = (await testAudit(a)).length;
    const started = Date.now();
    // a validation error says what is wrong whatever the agent's state
    const unknownSecret = await testOn(processA, { ...tcpDraft(created.agent.id, a.envId), kind: 'redis', config: { host: '10.0.0.8', port: 6379, password: { secret: 'nope' }, tls: false, reject_unauthorized: true } });
    expect(unknownSecret.status).toBe(400);
    const offline = await testOn(processA, tcpDraft(created.agent.id, a.envId));
    expect(offline.status).toBe(200);
    expect(offline.body).toMatchObject({ ok: false, error: 'agent_offline' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await testAudit(a)).length).toBe(before);
  });

  it('no answer: a clear timeout after the time-out and its grace; a late answer is dropped and the connection stays', async () => {
    const created = await register(a, [a.envId], 'silent');
    const agent = await online(processB, created.token);
    const started = Date.now();
    const answer = await testOn(processA, tcpDraft(created.agent.id, a.envId, { timeout_ms: 300 }));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ ok: false, error: 'timeout' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(300 + AGENT_TEST_WAIT_GRACE_MS - 100);
    const [late] = tests(agent);
    expect(late).toBeDefined();
    agent.socket.send(answerOf(late?.['request_id']));
    // still connected and still answering: the next test is answered
    agent.socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message['type'] === 'check.test') agent.socket.send(answerOf(message['request_id']));
    });
    const next = await testOn(processA, tcpDraft(created.agent.id, a.envId, { timeout_ms: 2_000 }));
    expect(next.body).toMatchObject({ ok: true });
    expect(agent.socket.readyState).toBe(1);
    agent.socket.close();
  }, 30_000);

  it("another company's agent never answers a test of this company, even with its request id", async () => {
    const mine = await register(a, [a.envId], 'mine');
    const foreign = await register(b, [b.envId], 'foreign');
    const agentA = await online(processB, mine.token);
    const agentB = await online(processB, foreign.token);
    // B's agent sees nothing of A's test; it sends an answer with the request id A's agent got
    agentA.socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message['type'] === 'check.test') agentB.socket.send(answerOf(message['request_id'], { ok: true, error: null }));
    });
    const answer = await testOn(processA, tcpDraft(mine.agent.id, a.envId, { timeout_ms: 300 }));
    expect(answer.body).toMatchObject({ ok: false, error: 'timeout' });
    expect(tests(agentB)).toEqual([]);
    agentA.socket.close();
    agentB.socket.close();
  }, 30_000);
});

describe('what may be tested, by whom', () => {
  it("another company's agent is not an agent of this company; an agent of other environments is refused", async () => {
    const foreign = await register(b, [b.envId], 'foreign-2');
    const refused = await testOn(processA, tcpDraft(foreign.agent.id, a.envId));
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: 'validation_failed', field: 'body.run_from' } });
    const elsewhere = await register(a, [a.envId], 'prod-only');
    const other = await testOn(processA, tcpDraft(elsewhere.agent.id, devEnv));
    expect(other.status).toBe(400);
    expect(other.body).toMatchObject({ error: { code: 'validation_failed', field: 'body.env_id' } });
  });

  it('a secret without a value in the environment of the test is refused before anything is sent; a viewer is refused', async () => {
    const created = await register(a, [a.envId, devEnv], 'both');
    const agent = await online(processA, created.token);
    expect((await call(processA, '/api/v1/secrets', { method: 'POST', user: owner.userId, org: a.orgId, body: { name: 'prod-only-pg', type: 'password', values: [{ env_id: a.envId, value: SECRET_VALUE }] } })).status).toBe(201);
    const draft = { kind: 'postgres', config: { host: '10.0.0.7', port: 5432, db: 'app', user: 'u', password: { secret: 'prod-only-pg' }, ssl: false, reject_unauthorized: true }, env_id: devEnv, run_from: `agent:${created.agent.id}` };
    const refused = await testOn(processA, draft);
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: 'validation_failed', field: 'body.config.password.secret' } });
    expect((await testOn(processA, tcpDraft(created.agent.id, a.envId), a, viewer)).status).toBe(403);
    await new Promise((r) => setTimeout(r, 200));
    expect(tests(agent)).toEqual([]);
    agent.socket.close();
  });
});
