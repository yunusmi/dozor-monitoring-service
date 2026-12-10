// POST /checks/{id}/run (T-253) on the stand: TWO API processes (two applications in this test process, each with its own agent
// registry and its own command relay) over the database and the RabbitMQ vhost of the slot (as agents/handoff.integration.ts). The
// agent (the `ws` client of apps/agent) connects to process B; the request goes to process A, which has no connection of it, so the
// command goes through the relay to B. Also: the cooldown of the holder across processes, the route's limits, rights, isolation, a
// check without an agent location, an agent connected nowhere, and the audit entry.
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
import { defineAgentsModule } from '../agents/module.ts';
import { checksModule } from './module.ts';
import { cloudProbeTools } from './probe.ts';
import { RunNowGate } from './run-now.ts';
import { COUNT_SCAN } from './unverified.ts';

const SLOT = MAIN.replace(/^dozor_/, '');
/** Development password of the slot user (infra/dev/db.sh): it exists on the local stand only. */
const AMQP_URL = `amqp://slot_${SLOT}:dev-only-rabbit-${SLOT}@127.0.0.1:56729/slot_${SLOT}`;

interface WsClient {
  readonly readyState: number;
  on(event: 'open' | 'close' | 'error' | 'message' | 'unexpected-response', listener: (...args: unknown[]) => void): void;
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

let db: ApiDatabase;
let owner: Person;
let limited: Person;
let viewer: Person;
let busy: Person;
let a: Company;
let b: Company;
let devEnv: string;
let processA: Api;
let processB: Api;
/** The per-caller window for the person `busy` in this test: small, so that the limit is reached within the test. */
const CALLER_LIMIT = 5;

/** The route's limits with a small window for `busy` alone, so the other tests never meet it. */
class TestGate extends RunNowGate {
  readonly #strict = new RunNowGate({ perCaller: { limit: CALLER_LIMIT, windowMs: 60_000 }, perCompany: { limit: 1_000, windowMs: 60_000 } });
  override check(caller: string, orgId: string, now: number): void {
    if (caller === `user:${busy.userId}`) this.#strict.check(caller, orgId, now);
    else super.check(caller, orgId, now);
  }
}

async function startApi(): Promise<Api> {
  // One agents module per application (global): its AGENT_COMMANDS is what the checks module asks.
  const agents: Type<unknown> = defineAgentsModule({ engine: null, results: null, commands: { url: AMQP_URL, replyTimeoutMs: 3_000, backoff: { initialMs: 50, maxMs: 500, factor: 2 } } });
  const gate = new TestGate({ perCaller: { limit: 1_000, windowMs: 60_000 }, perCompany: { limit: 1_000, windowMs: 60_000 } });
  const app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [
      { name: 'agents', module: agents },
      { name: 'checks', module: checksModule(cloudProbeTools({}), undefined, COUNT_SCAN, gate) },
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
  return { status: response.status, headers: response.headers, body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown> };
}

const run = (api: Api, checkId: string, user: Person = owner, company: Company = a) => call(api, `/api/v1/checks/${checkId}/run`, { method: 'POST', user: user.userId, org: company.orgId });

async function register(company: Company, envIds: string[], name: string) {
  const answer = await call(processA, '/api/v1/agents', { method: 'POST', user: owner.userId, org: company.orgId, body: { name, env_ids: envIds } });
  expect(answer.status).toBe(201);
  return CreatedAgent.parse(answer.body);
}

/** A tcp check of a new service in `envId`, run from the given locations. */
async function checkOf(company: Company, runFrom: string[], envId: string): Promise<string> {
  return db.tenant(company.orgId, async ({ models, transaction, orgId }) => {
    const service = await models.Service.create({ orgId, name: `rn-${randomUUID().slice(0, 8)}`, type: 'postgres' }, { transaction });
    await models.ServiceEnv.create({ orgId, serviceId: service.id, envId, baseUrl: null, addressVia: 'agent' }, { transaction });
    const check = await models.Check.create(
      { orgId, serviceId: service.id, kind: 'tcp', config: { host: 'db.internal', port: 5432 }, runFrom, envIds: [envId], intervalS: 30, timeoutMs: 5000 },
      { transaction },
    );
    return check.id;
  });
}

function connect(api: Api, token: string): Promise<{ socket: WsClient; messages: unknown[] }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocketClient(`${api.base.replace(/^http/, 'ws')}/agent`, { headers: { Authorization: `Bearer ${token}` } });
    const messages: unknown[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(String(data))));
    socket.on('open', () => resolve({ socket, messages }));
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

const runNows = (messages: unknown[]): unknown[] => messages.filter((m) => (m as { type?: string }).type === 'check.run_now');

async function auditOf(company: Company, checkId: string) {
  return db.tenant(company.orgId, ({ query }) => query("SELECT action, diff FROM audit_log WHERE object_id = $1 AND action = 'checks.runNow' ORDER BY at", [checkId]));
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  limited = await createPerson(db);
  viewer = await createPerson(db);
  busy = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, owner);
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction })).id);
  await addMember(db, a, limited, 'engineer', [devEnv]);
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, busy, 'engineer');
  processA = await startApi();
  processB = await startApi();
}, 60_000);

afterAll(async () => {
  await processA?.app.close();
  await processB?.app.close();
  await db.close();
});

describe('the agent is held by another API process', () => {
  it('A has no connection of the agent, B has it: the request on A reaches the agent through B; audited', async () => {
    const agent = await register(a, [a.envId], 'remote-holder');
    const client = await connect(processB, agent.token);
    await waitFor(() => client.messages.length > 0);
    const checkId = await checkOf(a, [`agent:${agent.agent.id}`], a.envId);
    // Both relays are connected (they connect in the background at the start).
    await waitFor(async () => (await run(processA, checkId)).status === 202, 15_000);
    await waitFor(() => runNows(client.messages).length === 1);
    expect(runNows(client.messages)).toEqual([{ type: 'check.run_now', check_id: checkId }]);
    const audit = await auditOf(a, checkId);
    expect(audit.length).toBeGreaterThanOrEqual(1);
    expect(audit[0]?.['diff']).toEqual({ after: { agent_ids: [agent.agent.id] } });

    // Within the cooldown the holder refuses, whichever process is asked; the agent gets nothing more.
    const again = await run(processA, checkId);
    expect(again.status).toBe(429);
    expect(again.headers.get('retry-after')).toBe('10');
    expect((await run(processB, checkId)).status).toBe(429);
    await new Promise((r) => setTimeout(r, 200));
    expect(runNows(client.messages)).toHaveLength(1);
    client.socket.close();
  }, 30_000);

  it('the answer lists every agent; one connected (here, on B) is enough for 202', async () => {
    const held = await register(a, [a.envId], 'held');
    const absent = await register(a, [a.envId], 'absent');
    const client = await connect(processB, held.token);
    await waitFor(() => client.messages.length > 0);
    const checkId = await checkOf(a, [`agent:${absent.agent.id}`, `agent:${held.agent.id}`], a.envId);
    const answer = await run(processB, checkId);
    expect(answer.status).toBe(202);
    expect(answer.body).toEqual({ runs: [{ agent_id: absent.agent.id, outcome: 'not_connected' }, { agent_id: held.agent.id, outcome: 'sent' }] });
    client.socket.close();
  }, 30_000);

  it('an agent connected nowhere: 409 invalid_state after the reply timeout; nothing stays audited', async () => {
    const agent = await register(a, [a.envId], 'nowhere');
    const checkId = await checkOf(a, [`agent:${agent.agent.id}`], a.envId);
    const answer = await run(processA, checkId);
    expect(answer.status).toBe(409);
    expect((answer.body['error'] as { code: string }).code).toBe('invalid_state');
    // The audit entry of step 1 is committed before the agents are asked: the attempt stays recorded.
    expect(await auditOf(a, checkId)).toHaveLength(1);
  }, 30_000);
});

describe('what may be run, by whom', () => {
  it('a check without an agent location is 409 and nothing is audited', async () => {
    const checkId = await checkOf(a, ['fra', 'hel'], a.envId);
    const answer = await run(processA, checkId);
    expect(answer.status).toBe(409);
    expect((answer.body['error'] as { code: string }).code).toBe('invalid_state');
    expect(await auditOf(a, checkId)).toHaveLength(0);
  });

  it('a viewer is refused (403); a member limited to other environments is refused; nothing is sent', async () => {
    const agent = await register(a, [a.envId], 'rights');
    const client = await connect(processA, agent.token);
    await waitFor(() => client.messages.length > 0);
    const checkId = await checkOf(a, [`agent:${agent.agent.id}`], a.envId);
    expect((await run(processA, checkId, viewer)).status).toBe(403);
    expect([403, 404]).toContain((await run(processA, checkId, limited)).status);
    await new Promise((r) => setTimeout(r, 200));
    expect(runNows(client.messages)).toEqual([]);
    expect(await auditOf(a, checkId)).toHaveLength(0);
    client.socket.close();
  });

  it('a check of another company is 404 (as if it did not exist), also when its agent is connected', async () => {
    const foreignAgent = await register(b, [b.envId], 'foreign');
    const client = await connect(processB, foreignAgent.token);
    await waitFor(() => client.messages.length > 0);
    const foreign = await checkOf(b, [`agent:${foreignAgent.agent.id}`], b.envId);
    expect((await run(processA, foreign, owner, a)).status).toBe(404);
    await new Promise((r) => setTimeout(r, 200));
    expect(runNows(client.messages)).toEqual([]);
    client.socket.close();
  });

  it('the per-caller window of the route: the limit passes (whatever the agents answer), one more is 429', async () => {
    const agent = await register(a, [a.envId], 'limits');
    const client = await connect(processB, agent.token);
    await waitFor(() => client.messages.length > 0);
    const checkId = await checkOf(a, [`agent:${agent.agent.id}`], a.envId);
    const statuses: number[] = [];
    for (let i = 0; i < CALLER_LIMIT; i += 1) statuses.push((await run(processA, checkId, busy)).status);
    // The first is sent, the rest within the holder's cooldown are 429 from the holder; each counted by the route.
    expect(statuses[0]).toBe(202);
    expect(statuses.slice(1).every((s) => s === 429)).toBe(true);
    const refused = await run(processA, checkId, busy);
    expect(refused.status).toBe(429);
    expect((refused.body['error'] as { message: string }).message).toMatch(/too many requests/);
    // Another person is not held back by that window: the holder's cooldown answers instead.
    const other = await run(processA, checkId, owner);
    expect(other.status).toBe(429);
    expect((other.body['error'] as { message: string }).message).toMatch(/a moment ago/);
    client.socket.close();
  }, 30_000);
});
