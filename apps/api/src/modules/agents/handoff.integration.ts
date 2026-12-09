// Agent results from the gateway to the incident engine (T-215), end to end on the stand: a real agent WebSocket -> the API gateway ->
// RabbitMQ (vhost slot_<slot> of the first slot database, as ws/cluster.integration.ts) -> the worker's consumer and writer (imported
// from apps/worker: this test is the one place that runs both sides against each other) -> the slot database. The message, the queues
// and their arguments are the shared contract (@dozor/contracts/agents, T-318), never the worker's sources.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import {
  AGENT_RESULTS_DEAD_QUEUE,
  AGENT_RESULTS_DEAD_QUEUE_ARGUMENTS,
  AGENT_RESULTS_QUEUE as CONTRACT_QUEUE,
  AGENT_RESULTS_QUEUE_ARGUMENTS,
  AgentResultMessage,
  CreatedAgent,
  MAX_AGENT_RESULT_BYTES as CONTRACT_MAX_BYTES,
  parseAgentResult,
} from '@dozor/contracts/agents';
import { parseKeyring } from '@dozor/crypto/keyring';
import { type ChannelModel, connect as amqpConnect } from 'amqplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { MAIN } from '../../../test/slots.ts';
import { Broker } from '../../../../worker/src/amqp/broker.ts';
import { IncidentEngine } from '../../../../worker/src/incidents/engine.ts';
import { AgentResultConsumer } from '../../../../worker/src/jobs/agent-consumer.ts';
import { silentLogger } from '../../../../worker/src/logger.ts';
import { AgentResultWriter } from '../../../../worker/src/results/agent-writer.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { AGENT_RESULTS_QUEUE, MAX_AGENT_RESULT_BYTES } from './handoff.ts';
import { defineAgentsModule } from './module.ts';
import { roundOf } from './results.ts';

const SLOT = MAIN.replace(/^dozor_/, '');
/** Development password of the slot user (infra/dev/db.sh): it exists on the local stand only. */
const AMQP_URL = `amqp://slot_${SLOT}:dev-only-rabbit-${SLOT}@127.0.0.1:56729/slot_${SLOT}`;
/** Nothing listens here: a broker that is down. */
const DOWN_URL = 'amqp://nobody:nothing@127.0.0.1:1/none';
const WORKER_QUEUE = CONTRACT_QUEUE;

/** The topology as the worker declares it, from the contract (dead-letter queue first: the main queue names it). */
async function assertAgentResultTopology(channel: { assertQueue(name: string, options: object): Promise<unknown> }): Promise<void> {
  await channel.assertQueue(AGENT_RESULTS_DEAD_QUEUE, { durable: true, arguments: { ...AGENT_RESULTS_DEAD_QUEUE_ARGUMENTS } });
  await channel.assertQueue(WORKER_QUEUE, { durable: true, arguments: { ...AGENT_RESULTS_QUEUE_ARGUMENTS } });
}

/** A body as the worker reads it (bound, JSON, contract), or null. */
function decodeAgentResult(body: Buffer): AgentResultMessage | null {
  if (body.length > CONTRACT_MAX_BYTES) return null;
  try {
    return parseAgentResult(JSON.parse(body.toString('utf8')));
  } catch {
    return null;
  }
}

const encodeAgentResult = (message: AgentResultMessage): Buffer => Buffer.from(JSON.stringify(AgentResultMessage.parse(message)), 'utf8');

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

let db: ApiDatabase;
let owner: Person;
let a: Company;
let api: { app: INestApplication; base: string };
let down: { app: INestApplication; base: string };
let inspect: ChannelModel;

async function startApi(url: string): Promise<{ app: INestApplication; base: string }> {
  const app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [
      { name: 'agents', module: defineAgentsModule({ results: { url, confirmTimeoutMs: 3_000, backoff: { initialMs: 50, maxMs: 500, factor: 2 } } }) },
      { name: 'test-auth', module: TestAuthModule, authenticators: [HeaderAuthenticator] },
    ],
  });
  await app.listen(0, '127.0.0.1');
  return { app, base: (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('localhost', '127.0.0.1') };
}

/** The worker side: its broker connection and the consumer of agent results with the real engine. */
async function startWorker(): Promise<{ consumer: AgentResultConsumer; stop: () => Promise<void> }> {
  const broker = new Broker({ url: AMQP_URL, logger: silentLogger, connectionName: 'worker-it-agents', backoff: { initialMs: 50, maxMs: 500, factor: 2 } });
  const consumer = new AgentResultConsumer({
    broker,
    writer: new AgentResultWriter(db, { engine: new IncidentEngine({ logger: silentLogger }) }),
    logger: silentLogger,
    backoff: { initialMs: 10, maxMs: 50, factor: 2 },
  });
  await broker.start();
  return {
    consumer,
    stop: async () => {
      await consumer.stop(5_000);
      await broker.close();
    },
  };
}

async function call(path: string, options: { method?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'idempotency-key': randomUUID(), [USER_HEADER]: owner.userId, 'x-dozor-org': a.orgId };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${api.base}${path}`, { method: options.method ?? 'GET', headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown> };
}

async function register(name: string) {
  const answer = await call('/api/v1/agents', { method: 'POST', body: { name, env_ids: [a.envId] } });
  expect(answer.status).toBe(201);
  return CreatedAgent.parse(answer.body);
}

/** A check run only from `agentId` (one location: min_locations 1; flap 2 of 3 by default). */
async function agentCheck(agentId: string): Promise<string> {
  return db.tenant(a.orgId, async ({ models, transaction, orgId, query }) => {
    const service = await models.Service.create({ orgId, name: `svc-${randomUUID().slice(0, 6)}`, type: 'postgres' }, { transaction });
    await models.ServiceEnv.create({ orgId, serviceId: service.id, envId: a.envId, baseUrl: null, addressVia: 'agent' }, { transaction });
    const check = await models.Check.create(
      { orgId, serviceId: service.id, kind: 'tcp', config: { host: 'db.internal', port: 5432 }, runFrom: [`agent:${agentId}`], intervalS: 30, timeoutMs: 5000 },
      { transaction },
    );
    await query('UPDATE checks SET min_locations = 1 WHERE org_id = $1 AND id = $2', [orgId, check.id]);
    return check.id;
  });
}

interface Client {
  readonly socket: WsClient;
  readonly messages: unknown[];
  readonly pongs: string[];
  readonly closed: Promise<number>;
}

function connect(base: string, token: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocketClient(`${base.replace(/^http/, 'ws')}/agent`, { headers: { Authorization: `Bearer ${token}` } });
    const messages: unknown[] = [];
    const pongs: string[] = [];
    let closedResolve: (code: number) => void = () => undefined;
    const closed = new Promise<number>((r) => (closedResolve = r));
    socket.on('message', (data) => messages.push(JSON.parse(String(data))));
    socket.on('pong', (data) => pongs.push(Buffer.from(data as Buffer).toString('hex')));
    socket.on('close', (code) => closedResolve(Number(code)));
    socket.on('open', () => resolve({ socket, messages, pongs, closed }));
    socket.on('unexpected-response', () => reject(new Error('upgrade refused')));
    socket.on('error', () => undefined);
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const resultFrame = (checkId: string, at: number, outcome: 'ok' | 'fail' = 'fail') =>
  JSON.stringify({
    type: 'result',
    check_id: checkId,
    env_id: a.envId,
    ok: outcome === 'ok',
    latency_ms: 5,
    error: outcome === 'ok' ? null : 'refused',
    payload: { v: 1, at: new Date(at).toISOString(), outcome, judges_target: true },
  });

const results = (checkId: string) =>
  db.tenant(a.orgId, ({ query }) => query('SELECT time, location, round_at, outcome FROM check_results_of_org WHERE check_id = $1 ORDER BY time', [checkId]));
const incidents = (checkId: string) => db.tenant(a.orgId, ({ query }) => query('SELECT id, status FROM incidents WHERE root_check_id = $1', [checkId]));

async function queued(): Promise<number> {
  const channel = await inspect.createChannel();
  try {
    return (await channel.checkQueue(WORKER_QUEUE)).messageCount;
  } finally {
    await channel.close().catch(() => undefined);
  }
}

/**
 * Takes `count` messages of the queue (acknowledged, so they are gone) and returns their bodies. A consumer, not basic.get: a quorum
 * queue with a single active consumer refuses basic.get.
 */
async function drain(count: number): Promise<Buffer[]> {
  const channel = await inspect.createChannel();
  const bodies: Buffer[] = [];
  try {
    const { consumerTag } = await channel.consume(WORKER_QUEUE, (message) => {
      if (message !== null) bodies.push(message.content);
    }, { noAck: true });
    await waitFor(() => bodies.length >= count);
    await channel.cancel(consumerTag);
    return bodies;
  } finally {
    await channel.close().catch(() => undefined);
  }
}

async function declare(): Promise<void> {
  const channel = await inspect.createChannel();
  await assertAgentResultTopology(channel);
  await channel.purgeQueue(WORKER_QUEUE);
  await channel.purgeQueue(AGENT_RESULTS_DEAD_QUEUE);
  await channel.close();
}

/** Run times in rounds of the check's grid from an hour ago (fixed once per check), `n` rounds apart (each a round of its own). */
const bases = new Map<string, number>();
function atOfRound(checkId: string, n: number): number {
  const base = bases.get(checkId) ?? roundOf(checkId, 30, Date.now() - 3_600_000);
  bases.set(checkId, base);
  return base + n * 30_000 + 200;
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  a = await createCompany(db, owner);
  inspect = await amqpConnect(AMQP_URL);
  inspect.on('error', () => undefined);
  await declare();
  api = await startApi(AMQP_URL);
  down = await startApi(DOWN_URL);
});

afterAll(async () => {
  await api.app.close();
  await down.app.close();
  await inspect.close().catch(() => undefined);
  await db.close();
});

describe('agent results through the broker to the incident engine (T-215)', () => {
  it('the API publishes to the queue of the contract, with the bound of the contract', () => {
    expect(AGENT_RESULTS_QUEUE).toBe(CONTRACT_QUEUE);
    expect(MAX_AGENT_RESULT_BYTES).toBe(CONTRACT_MAX_BYTES);
    expect(MAX_AGENT_RESULT_BYTES).toBe(64 * 1024);
  });

  it('a pong means the broker has the results; the worker then stores them and a failing agent opens an incident; a redelivery is stored once', async () => {
    const created = await register('to-engine');
    const checkId = await agentCheck(created.agent.id);
    const client = await connect(api.base, created.token);
    await waitFor(() => client.messages.length > 0);
    // no worker consumes yet: the pong can only come from the broker's confirm
    client.socket.send(resultFrame(checkId, atOfRound(checkId, 0)));
    client.socket.send(resultFrame(checkId, atOfRound(checkId, 1)));
    client.socket.ping(Buffer.from([0, 0, 0, 1]));
    await waitFor(() => client.pongs.length === 1);
    expect(await queued()).toBe(2);
    expect(await results(checkId)).toHaveLength(0);
    // the message as the worker reads it: the authenticated company and agent, the agent's location is derived by the worker
    const bodies = await drain(2);
    const decoded = bodies.map((body) => decodeAgentResult(body));
    expect(decoded.map((m) => [m?.org_id, m?.agent_id, m?.check_id, m?.outcome, m?.at])).toEqual([
      [a.orgId, created.agent.id, checkId, 'fail', atOfRound(checkId, 0)],
      [a.orgId, created.agent.id, checkId, 'fail', atOfRound(checkId, 1)],
    ]);
    // put them back, each twice (a redelivery after a lost acknowledgement), and start the worker
    const channel = await inspect.createConfirmChannel();
    for (const body of [...bodies, ...bodies]) channel.sendToQueue(WORKER_QUEUE, body, { persistent: true });
    await channel.waitForConfirms();
    await channel.close();
    const worker = await startWorker();
    try {
      await waitFor(async () => (await queued()) === 0 && worker.consumer.inFlight === 0 && (await incidents(checkId)).length === 1);
      const rows = await results(checkId);
      expect(rows.map((r) => [r['location'], r['outcome'], (r['round_at'] as Date).getTime()])).toEqual([
        [`agent:${created.agent.id}`, 'fail', roundOf(checkId, 30, atOfRound(checkId, 0))],
        [`agent:${created.agent.id}`, 'fail', roundOf(checkId, 30, atOfRound(checkId, 1))],
      ]);
      expect((await incidents(checkId)).map((r) => r['status'])).toEqual(['triggered']);
      expect(worker.consumer.count('written')).toBe(2);
      expect(worker.consumer.count('duplicate')).toBe(2);
      // the agent sends a result again (its pong was lost) and a new one while the worker runs: one row more, one duplicate more
      client.socket.send(resultFrame(checkId, atOfRound(checkId, 1)));
      client.socket.send(resultFrame(checkId, atOfRound(checkId, 2), 'ok'));
      client.socket.ping(Buffer.from([0, 0, 0, 2]));
      await waitFor(() => client.pongs.length === 2);
      await waitFor(() => worker.consumer.count('written') === 3 && worker.consumer.count('duplicate') === 3);
      expect(await results(checkId)).toHaveLength(3);
      // the ok round closes the incident (Q-43), in the transaction of its result
      expect((await incidents(checkId)).map((r) => r['status'])).toEqual(['resolved']);
    } finally {
      await worker.stop();
      client.socket.close();
    }
  });

  it('broker down: the result is not acknowledged (1011, no pong) and stored nowhere; sent again when the broker is back, it is stored once', async () => {
    const created = await register('outage');
    const checkId = await agentCheck(created.agent.id);
    const at = atOfRound(checkId, 0);
    const offline = await connect(down.base, created.token);
    await waitFor(() => offline.messages.length > 0);
    offline.socket.send(resultFrame(checkId, at));
    offline.socket.ping(Buffer.from([0, 0, 0, 3]));
    expect(await offline.closed).toBe(1011);
    expect(offline.pongs).toEqual([]);
    // the queue is missing (the worker declares it): the broker returns the message, the API takes it as not stored
    const channel = await inspect.createChannel();
    await channel.deleteQueue(WORKER_QUEUE);
    await channel.close();
    const returned = await connect(api.base, created.token);
    await waitFor(() => returned.messages.length > 0);
    returned.socket.send(resultFrame(checkId, at));
    returned.socket.ping(Buffer.from([0, 0, 0, 4]));
    expect(await returned.closed).toBe(1011);
    expect(returned.pongs).toEqual([]);
    expect(await results(checkId)).toHaveLength(0);
    // the worker is back (it declares the queue); the agent reconnects and sends its unacknowledged result again
    const worker = await startWorker();
    try {
      const again = await connect(api.base, created.token);
      await waitFor(() => again.messages.length > 0);
      again.socket.send(resultFrame(checkId, at));
      again.socket.ping(Buffer.from([0, 0, 0, 5]));
      await waitFor(() => again.pongs.length === 1);
      await waitFor(async () => (await results(checkId)).length === 1);
      again.socket.close();
    } finally {
      await worker.stop();
    }
    expect(await results(checkId)).toHaveLength(1);
  });

  it('declaring the queue again with the same arguments is harmless (worker restarts); a body above the bound is dead-lettered', async () => {
    await declare();
    const channel = await inspect.createConfirmChannel();
    channel.sendToQueue(WORKER_QUEUE, Buffer.alloc(MAX_AGENT_RESULT_BYTES + 1, 0x20), { persistent: true });
    channel.sendToQueue(WORKER_QUEUE, encodeAgentResult({
      v: 1,
      org_id: a.orgId,
      agent_id: randomUUID(),
      check_id: randomUUID(),
      env_id: a.envId,
      at: Date.now(),
      received_at: Date.now(),
      outcome: 'fail',
      latency_ms: null,
      status: null,
      error: null,
      payload: null,
    }), { persistent: true });
    await channel.waitForConfirms();
    await channel.close();
    const worker = await startWorker();
    try {
      await waitFor(() => worker.consumer.count('invalid') === 1 && worker.consumer.count('not_assigned') === 1);
    } finally {
      await worker.stop();
    }
    // dead-lettering (at least once) is asynchronous: the message reaches the dead-letter queue a moment after the nack
    const dead = await inspect.createChannel();
    await waitFor(async () => (await dead.checkQueue(AGENT_RESULTS_DEAD_QUEUE)).messageCount > 0);
    const message = await dead.get(AGENT_RESULTS_DEAD_QUEUE, { noAck: true });
    await dead.close();
    expect(message === false ? 0 : message.content.length).toBe(MAX_AGENT_RESULT_BYTES + 1);
  });
});
