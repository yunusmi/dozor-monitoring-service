import { CONFIGS } from '@dozor/contracts/checks';
import { JsonPayload } from '@dozor/contracts/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientSockets, listen, loopback, timers } from '../node/shared/testing/server.ts';
import type { TestServer } from '../node/shared/testing/server.ts';
import { testCertificate } from '../node/shared/testing/x509.ts';
import { KafkaConnection } from './connection.ts';
import { LIMITS } from './inspect.ts';
import type { KafkaOptions, KafkaRules } from './kafka.ts';
import { kafkaConfigProblem, kafkaCredentialsProblem, runKafka } from './kafka.ts';
import { MAX_ITERATIONS, MIN_ITERATIONS } from './sasl.ts';
import type { Broker, FakeCluster, FakeGroup, FakePartition, Override } from './testing/broker.ts';
import { KAFKA_SAMPLE, bodies, kafka, response } from './testing/broker.ts';
import { API, MAX_FRAME_BYTES, Writer, apiVersions, metadata } from './wire.ts';

const brokers: Broker[] = [];
const servers: TestServer[] = [];
afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.close();
  for (const server of servers.splice(0)) await server.close();
});

const rules: KafkaRules = {
  minBrokers: 1,
  atThreshold: 'fails',
  criticalLag: null,
  underReplicated: 'report',
  expiredOffsets: 'count',
  missingOffset: 'no_data',
  groupsWithoutOffsets: 'no_data',
  authWithoutSasl: 'refuse',
  allowPlainWithoutTls: false,
  onDenied: 'fail',
};
const options = (extra: Partial<KafkaOptions> = {}): KafkaOptions => ({ timeoutMs: 4000, approve: loopback().approve, tls: null, credentials: null, rules, ...extra });
const config = (broker: Pick<Broker, 'bootstrap'>, extra: object = {}): object => ({ brokers: broker.bootstrap.slice(0, 1), groups: 'events-*', max_lag: 5000, ...extra });
const withRules = (change: Partial<KafkaRules>): Partial<KafkaOptions> => ({ rules: { ...rules, ...change } });

async function cluster(value: Partial<FakeCluster> = {}, override?: Override, certificate?: ReturnType<typeof testCertificate>): Promise<Broker> {
  const broker = await kafka({ topics: { orders: [{ end: 100n }] }, groups: { 'events-a': { offsets: [['orders', 0, 100n]] } }, ...value }, override, certificate);
  brokers.push(broker);
  return broker;
}
const run = async (value: Partial<FakeCluster> = {}, extra: Partial<KafkaOptions> = {}, cfg: object = {}, override?: Override) => {
  const broker = await cluster(value, override);
  return { broker, result: await runKafka(config(broker, cfg), options(extra)) };
};
type Result = Awaited<ReturnType<typeof runKafka>>;
const reasons = (r: Result) => Object.fromEntries(r.conditions.map((c) => [c.name, c.reason ?? c.level]));
const find = (r: Result, name: string) => r.conditions.find((c) => c.name === name);

describe('config and options', () => {
  it('the sample of the contract is a valid config in both directions', () => {
    expect(CONFIGS.kafka('req').safeParse(KAFKA_SAMPLE).success).toBe(true);
    expect(kafkaConfigProblem(KAFKA_SAMPLE, rules)).toBeNull();
    expect(kafkaConfigProblem({ brokers: ['k:1'], groups: 'g', max_lag: 0 }, rules)).toBeNull();
  });
  it.each([
    ['brokers', { brokers: undefined }],
    ['brokers', { brokers: [] }],
    ['brokers.0', { brokers: ['k1'] }],
    ['brokers.0', { brokers: ['k1:0'] }],
    ['brokers.0', { brokers: ['user:pw@k1:9092'] }],
    ['groups', { groups: undefined }],
    ['groups', { groups: ' ' }],
    ['max_lag', { max_lag: undefined }],
    ['max_lag', { max_lag: 1.5 }],
    ['max_lag', { max_lag: '5000' }],
    ['sasl', { sasl: 'oauthbearer' }],
    ['auth', { auth: undefined }],
    ['auth', { auth: 'password' }],
    ['sasl', { sasl: undefined }],
  ])('%s: refused when it is saved and when it runs, nothing is sent', async (field, change) => {
    const bad = { ...KAFKA_SAMPLE, ...change };
    expect(kafkaConfigProblem(bad, rules)).toMatchObject({ code: 'config_invalid', params: { field } });
    const { result, sockets } = await clientSockets(() => runKafka(bad, options({ credentials: { username: 'u', password: 'p' } })));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'config_invalid', params: { field } } });
    expect(sockets).toEqual([]);
  });
  it('auth without sasl is what the caller says', async () => {
    const { result } = await run({}, withRules({ authWithoutSasl: 'ignore' }), { auth: { secret: 'a' } });
    expect(result.outcome).toBe('ok');
  });

  it.each(Object.keys(rules))('rule %s has no default', async (field) => {
    const broken = options({ rules: { ...rules, [field]: undefined } });
    expect(await runKafka({ ...KAFKA_SAMPLE }, broken)).toMatchObject({ outcome: 'no_data', error: { code: 'options_invalid', params: { field } } });
  });
  it.each([
    ['rules', { rules: undefined }],
    ['tls', { tls: undefined }],
    ['ca', { tls: {} }],
    ['ca', { tls: { ca: 'x' } }],
    ['minBrokers', withRules({ minBrokers: -1 })],
    ['minBrokers', withRules({ minBrokers: NaN })],
    ['criticalLag', withRules({ criticalLag: 4999 })],
    ['criticalLag', withRules({ criticalLag: NaN })],
    ['timeoutMs', { timeoutMs: NaN }],
  ])('%s out of bounds', async (field, change) => {
    const broken = { ...options(), ...change } as unknown as KafkaOptions;
    expect((await runKafka({ brokers: ['k:1'], groups: 'g', max_lag: 5000 }, broken)).error).toMatchObject({ code: 'options_invalid', params: { field } });
  });

  it.each([
    ['secret_missing', null],
    ['secret_missing', undefined],
    ['options_invalid', { username: '', password: 'p' }],
    ['options_invalid', { username: 'u', password: '' }],
    ['options_invalid', { username: 'u\0', password: 'p' }],
    ['options_invalid', { username: 'u', password: 'p\0x' }],
    ['options_invalid', { username: 'u', password: '\ud800' }],
    ['options_invalid', { username: 'u', password: 'p'.repeat(65_537) }],
    ['options_invalid', { username: 'u', password: 1 }],
  ])('%s: the same when credentials are saved and when they are used', async (code, credentials) => {
    expect(kafkaCredentialsProblem(credentials)?.code).toBe(code);
    const broken = options({ credentials: credentials as KafkaOptions['credentials'], ...withRules({ allowPlainWithoutTls: true }) });
    const { result, sockets } = await clientSockets(() => runKafka(KAFKA_SAMPLE, broken));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code } });
    expect(sockets).toEqual([]);
  });
});

describe('read only', () => {
  const all: Partial<FakeCluster> = {
    nodes: 3,
    topics: { orders: [{ end: 5n }, { end: 5n, leader: 2 }], gone: [] },
    hidden: ['gone'],
    topicErrors: { gone: 3 },
    groups: { 'events-a': { offsets: [['orders', 0, 5n], ['orders', 1, 5n], ['gone', 0, 1n]] }, 'events-b': { coordinator: 3, offsets: [['orders', 0, 5n], ['orders', 1, 5n]] } },
    user: { name: 'mon', password: 'pw' },
  };
  it('only these requests leave the process', async () => {
    for (const sasl of ['scram-sha-256', 'scram-sha-512'] as const) {
      const { broker, result } = await run(all, { credentials: { username: 'mon', password: 'pw' } }, { sasl, auth: { secret: 'a' } });
      expect(result.outcome).toBe('ok');
      expect([...new Set(broker.frames.map((f) => f.key))].sort((a, b) => a - b)).toEqual([2, 3, 9, 15, 16, 17, 18, 36]);
      const versions = new Map<number, number>(Object.values(API).map((a) => [a.key, a.version]));
      for (const f of broker.frames) expect([versions.get(f.key), f.client]).toEqual([f.version, 'dozor']);
      // Topics are asked about by name (the deleted one), and never created by that.
      const metadata = broker.frames.filter((f) => f.key === API.metadata.key);
      expect(metadata.length).toBe(2);
      for (const f of metadata) expect(f.body.at(-1)).toBe(0);
    }
  });
  it('an exact group name asks for its coordinator', async () => {
    const { broker } = await run({}, {}, { groups: 'events-a' });
    expect([...new Set(broker.frames.map((f) => f.key))].sort((a, b) => a - b)).toEqual([2, 3, 9, 10, 15, 18]);
  });
  it('there is no call for anything that changes the cluster', () => {
    // produce 0, commit 8, join 11, heartbeat 12, leave 13, sync 14, create 19, delete 20, records 21, producer 22, configs 33, groups 42
    expect(Object.values(API).map((a) => a.key).sort((a, b) => a - b)).toEqual([2, 3, 9, 10, 15, 16, 17, 18, 36]);
  });
  it('the transport refuses other bytes, whatever the caller asked for', async () => {
    const broker = await cluster();
    const { sockets, result } = await clientSockets(async () => {
      const net = await import('node:net');
      const socket = net.connect(broker.ports[0] ?? 0, '127.0.0.1');
      await new Promise((resolve) => socket.once('connect', resolve));
      const connection = new KafkaConnection(socket);
      const spy = vi.spyOn(socket, 'write');
      // A request of another kind, put behind a name of the list: the table is what decides.
      const forged = { ...API, metadata: { key: 19, version: 2 } }.metadata;
      const original = { ...API.metadata };
      Object.assign(API.metadata, forged);
      try {
        const outcome = await connection.call(metadata, null).catch((e: unknown) => String(e));
        return { outcome, writes: spy.mock.calls.length };
      } finally {
        Object.assign(API.metadata, original);
      }
    });
    expect(result).toEqual({ outcome: 'CheckFailure: internal_error', writes: 0 });
    expect(broker.frames).toEqual([]);
    for (const socket of sockets) socket.destroy();
  });
});

describe('brokers (K1)', () => {
  it.each([
    [3, 3, 'ok'],
    [3, 4, 'too_few'],
    [1, 2, 'too_few'],
    [1, 0, 'ok'],
  ])('%i listed, at least %i', async (nodes, minBrokers, reason) => {
    const { result } = await run({ nodes }, withRules({ minBrokers }));
    expect(find(result, 'brokers')).toMatchObject({ level: reason === 'ok' ? 'ok' : 'failed', params: { available: nodes, listed: nodes, min: minBrokers } });
  });
  it('a listed broker that cannot be reached is not available, and its groups are not known', async () => {
    const broker = await cluster({ nodes: 3 });
    await broker.servers[2]?.close();
    const result = await runKafka(config(broker), options(withRules({ minBrokers: 3 })));
    expect(result).toMatchObject({ outcome: 'fail', payload: { brokers: { listed: 3, available: 2 } } });
    expect(reasons(result)).toEqual({ brokers: 'too_few', leaders: 'ok', lag: 'groups_unknown' });
  });
  it('a silent broker does not use the time of the others', async () => {
    const { result } = await run({ nodes: 3, groups: { 'events-a': { offsets: [['orders', 0, 0n]] } }, topics: { orders: [{ end: 9000n }] } }, { timeoutMs: 1500 }, {}, (f) =>
      f.node === 3 ? 'silent' : null,
    );
    expect(result).toMatchObject({ outcome: 'fail', error: null });
    expect(reasons(result)).toMatchObject({ lag: 'threshold' });
  });
  it('the next configured broker is used when the first one does not answer', async () => {
    const closed = await listen(() => undefined);
    await closed.close();
    const silent = await listen(() => undefined);
    servers.push(silent);
    const broker = await cluster();
    const result = await runKafka(config(broker, { brokers: [`x:${closed.port}`, `y:${silent.port}`, ...broker.bootstrap] }), options({ timeoutMs: 3000 }));
    expect(result.outcome).toBe('ok');
  });
  it('no configured broker answers', async () => {
    const closed = await listen(() => undefined);
    await closed.close();
    expect(await runKafka(config({ bootstrap: [`x:${closed.port}`] }), options())).toMatchObject({ outcome: 'fail', error: { code: 'connection_refused' } });
  });
  it('two brokers with one id are a bad answer', async () => {
    const same: Override = (f) => (f.key === 3 ? bodies.metadata([{ nodeId: 1, host: 'a', port: 1 }, { nodeId: 1, host: 'b', port: 1 }], []) : null);
    expect((await run({}, {}, {}, same)).result.error?.code).toBe('bad_response');
  });
});

describe('addresses named by the cluster', () => {
  it('every broker goes through the approval, exactly as advertised', async () => {
    const hook = loopback();
    const broker = await cluster({ nodes: 2 });
    await runKafka(config(broker), options({ approve: hook.approve }));
    const [p1, p2] = broker.ports;
    expect(hook.asked).toEqual([{ host: 'b1', port: p1 }, { host: 'b1', port: p1 }, { host: 'b2', port: p2 }]);
  });
  it('a refused address is not connected to, and is no healthy result', async () => {
    const inside = await listen(() => undefined);
    servers.push(inside);
    const broker = await cluster({ advertised: () => ({ host: '169.254.169.254', port: inside.port }) });
    const approve: KafkaOptions['approve'] = (t) => (t.host === 'b1' ? Promise.resolve('127.0.0.1') : Promise.reject(new Error(`refused ${t.host}`)));
    const result = await runKafka(config(broker), options({ approve, ...withRules({ minBrokers: 1 }) }));
    expect(result.outcome).toBe('fail');
    expect(reasons(result)).toEqual({ brokers: 'too_few', leaders: 'ok', lag: 'address_unavailable' });
    expect(inside.connections()).toBe(0);
    expect(JSON.stringify(result)).not.toContain('169.254');
  });
  it.each([
    ['', 9092],
    ['a b', 9092],
    ['user@host', 9092],
    ['http://x', 9092],
    ['x'.repeat(300), 9092],
    ['host', 0],
    ['host', -1],
    ['host', 65_536],
    ['host', 2_147_483_647],
  ])('%s port %i does not even reach the approval', async (host, port) => {
    const hook = loopback();
    const broker = await cluster({ advertised: () => ({ host, port }) });
    const result = await runKafka(config(broker), options({ approve: hook.approve }));
    expect(hook.asked).toHaveLength(1);
    expect(reasons(result)).toMatchObject({ lag: 'address_unavailable' });
  });
  it('coordinators and leaders that are not in the list of brokers are not asked', async () => {
    const coordinator = await run({}, {}, { groups: 'events-a' }, (f) => (f.key === 10 ? bodies.findCoordinator(0, 99) : null));
    expect(reasons(coordinator.result)).toMatchObject({ lag: 'bad_response' });
    const leader = await run({ topics: { orders: [{ leader: 99 }] } });
    expect(reasons(leader.result)).toMatchObject({ lag: 'leader_unavailable' });
  });
});

describe('partitions', () => {
  const topics = (...partitions: FakePartition[]) => ({ topics: { orders: partitions } });
  it.each([
    ['error 5 and leader -1', { error: 5, leader: -1 }],
    ['leader -1 only', { leader: -1 }],
    ['error 5 only', { error: 5, leader: 1 }],
  ])('no leader: %s', async (_name, partition) => {
    const { result } = await run(topics({ end: 100n }, partition));
    expect(find(result, 'leaders')).toMatchObject({ level: 'failed', reason: 'no_leader', params: { partitions: 1 } });
    expect(reasons(result)).toMatchObject({ lag: 'no_leader' });
    expect(result.payload).toMatchObject({ partitions: { leaderless: [{ topic: 'orders', partition: 1 }], leaderless_total: 1 } });
  });
  it('no leader in a topic no group reads fails as well', async () => {
    const { result } = await run({ topics: { orders: [{ end: 100n }], other: [{ leader: -1 }] } });
    expect(reasons(result)).toEqual({ brokers: 'ok', leaders: 'no_leader', lag: 'ok' });
  });
  it('a missing replica in the list of answers is not an error of the partition', async () => {
    expect((await run(topics({ error: 9, end: 100n }))).result.outcome).toBe('ok');
  });
  it('a topic or a partition that cannot be read is no data', async () => {
    expect(reasons((await run({ topics: { orders: [{ end: 100n }], x: [] }, topicErrors: { x: 29 } })).result)).toMatchObject({ leaders: 'topic_unreadable' });
    expect(reasons((await run({ topics: { orders: [{ end: 100n }], x: [{ error: 7 }] } })).result)).toMatchObject({ leaders: 'topic_unreadable' });
    expect(reasons((await run({ topics: { orders: [{ end: 100n }], 'bad name': [] } })).result)).toMatchObject({ leaders: 'topic_unreadable' });
  });
  it('a cluster without topics is no data', async () => {
    expect(reasons((await run({ topics: {}, groups: {} })).result)).toEqual({ brokers: 'ok', leaders: 'no_topics', lag: 'no_groups' });
  });
  it('under-replicated is what the caller says', async () => {
    const under = topics({ end: 100n, replicas: [1, 2, 3], isr: [1, 2] });
    const ask = async (underReplicated: KafkaRules['underReplicated'], value = under) => (await run(value, withRules({ underReplicated }))).result;
    expect(await ask('report')).toMatchObject({ outcome: 'ok', payload: { partitions: { under_replicated_total: 1, under_replicated: [{ topic: 'orders', partition: 0 }] } } });
    expect(await ask('warning')).toMatchObject({ outcome: 'fail', level: 'warning' });
    expect(find(await ask('fail'), 'replicas')).toMatchObject({ level: 'failed', reason: 'under_replicated', params: { partitions: 1 } });
    expect(await ask('fail', topics({ end: 100n, replicas: [1, 2], isr: [2, 1] }))).toMatchObject({ outcome: 'ok' });
    // The same replica named twice is one replica.
    expect(await ask('fail', topics({ end: 100n, replicas: [1, 2], isr: [1, 1] }))).toMatchObject({ outcome: 'fail' });
  });
  it.each([
    ['the same topic twice', [['a', 0, []], ['a', 0, []]] as const],
    ['the same partition twice', [['a', 0, [{}, {}].map(() => ({}))]] as const],
  ])('%s is a bad answer', async (name, list) => {
    const body = bodies.metadata([{ nodeId: 1, host: 'b1', port: 1 }], list);
    // Both partitions get the number 0.
    if (name.includes('partition')) body.writeInt32BE(0, body.length - 28);
    expect((await run({}, {}, {}, (f) => (f.key === 3 ? body : null))).result.error?.code).toBe('bad_response');
  });
  it('too many topics is a limit of the checker: no data', async () => {
    const many = Object.fromEntries(Array.from({ length: LIMITS.topics + 1 }, (_v, i) => [`t${i}`, []]));
    expect((await run({ topics: many })).result).toMatchObject({ outcome: 'no_data', error: { code: 'too_large', params: { what: 'topics' } } });
  });
});

describe('lag', () => {
  const orders = (end: bigint, start = 0n): Pick<FakeCluster, 'topics'> => ({ topics: { orders: [{ end, start }] } });
  const at = (offset: bigint, extra: Partial<FakeGroup> = {}): Pick<FakeCluster, 'groups'> => ({ groups: { 'events-a': { offsets: [['orders', 0, offset]], ...extra } } });
  const lag = async (value: Partial<FakeCluster>, change: Partial<KafkaRules> = {}, cfg: object = {}) => find((await run(value, withRules(change), cfg)).result, 'lag');

  it('exactly at the threshold: the document says it fails, K1 says it passes', async () => {
    expect(await lag({ ...orders(5000n), ...at(1n) })).toMatchObject({ level: 'ok' });
    expect(await lag({ ...orders(5000n), ...at(0n) })).toMatchObject({ level: 'failed', reason: 'threshold', params: { max_lag: 5000, over: 1 } });
    expect(await lag({ ...orders(5000n), ...at(0n) }, { atThreshold: 'passes' })).toMatchObject({ level: 'ok' });
    expect(await lag({ ...orders(5001n), ...at(0n) }, { atThreshold: 'passes' })).toMatchObject({ level: 'failed' });
  });
  it('the second level of G2', async () => {
    expect(await lag({ ...orders(49_999n), ...at(0n) }, { criticalLag: 50_000 })).toMatchObject({ level: 'warning' });
    expect(await lag({ ...orders(50_000n), ...at(0n) }, { criticalLag: 50_000 })).toMatchObject({ level: 'critical' });
  });
  it('64-bit offsets are exact and travel as decimal text', async () => {
    const { result } = await run({ ...orders(2n ** 62n + 1n), ...at(2n ** 62n - 4999n + 1n) });
    expect(result).toMatchObject({ outcome: 'ok', payload: { groups: [{ group: 'events-a', state: 'Stable', lag: '4999', topics: [{ topic: 'orders', lag: '4999' }] }] } });
    expect((await run({ ...orders(2n ** 63n - 1n), ...at(0n) })).result).toMatchObject({ outcome: 'fail', payload: { groups: [{ lag: '9223372036854775807' }] } });
  });
  it('is the sum over topics and partitions of a group, not over groups', async () => {
    const topics = { orders: [{ end: 1500n }, { end: 1500n }], mail: [{ end: 1500n }] };
    const three = { offsets: [['orders', 0, 0n], ['orders', 1, 0n], ['mail', 0, 0n]] as const };
    const one = { offsets: [['mail', 0, 0n]] as const };
    expect(await lag({ topics, groups: { 'events-a': three, 'events-b': one } }, {}, { max_lag: 4501 })).toMatchObject({ level: 'ok' });
    expect(await lag({ topics, groups: { 'events-a': three, 'events-b': one } }, {}, { max_lag: 4500 })).toMatchObject({ level: 'failed', params: { groups: 2, over: 1 } });
  });
  it('only groups of the mask, only consumer groups, over all brokers', async () => {
    const behind: FakeGroup['offsets'] = [['orders', 0, 0n]];
    const groups = { 'events-a': { coordinator: 2, offsets: behind }, other: { offsets: behind }, 'events-connect': { type: 'connect', offsets: behind }, 'events-simple': { type: '', offsets: behind } };
    const { result } = await run({ nodes: 2, ...orders(100n), groups });
    expect((result.payload as { groups: { group: string }[] }).groups.map((g) => g.group).sort()).toEqual(['events-a', 'events-simple']);
  });
  it('a group with a name of the prototype', async () => {
    const groups = { ['__proto__x']: { offsets: [['orders', 0, 0n]] as const }, constructor: { offsets: [['orders', 0, 0n]] as const } };
    expect(await lag({ ...orders(100n), groups }, {}, { groups: '*' })).toMatchObject({ level: 'ok', params: { groups: 2 } });
  });
  it.each([
    ['missing offsets of a partition', { topics: { orders: [{ end: 5n }, { end: 5n }] }, ...at(5n) }, 'offset_missing'],
    ['an offset ahead of a log that was cut', { ...orders(5n), ...at(6n) }, 'offset_ahead'],
    ['an error of the offset', { ...orders(5n), groups: { 'events-a': { offsets: [['orders', 0, 5n, 3]] as const } } }, 'offset_error'],
    ['an error of the leader', { topics: { orders: [{ end: 5n, offsetError: 6 }] }, ...at(5n) }, 'offset_error'],
    ['an end that is not known', { ...orders(-1n), ...at(5n) }, 'offset_invalid'],
    ['a dead group', { ...orders(5n), ...at(5n, { state: 'Dead' }) }, 'group_dead'],
    ['a group without offsets', { ...orders(5n), groups: { 'events-a': { offsets: [] } } }, 'no_offsets'],
    ['a group that may not be read', { ...orders(5n), ...at(5n, { error: 30 }) }, 'forbidden'],
    ['a coordinator that moved', { ...orders(5n), ...at(5n, { error: 16 }) }, 'coordinator_error'],
    ['a topic that is not shown', { ...orders(5n), ...at(5n), hidden: ['orders'], topicErrors: { orders: 29 } }, 'topic_forbidden'],
    ['no group of the mask', { ...orders(5n), groups: { other: { offsets: [['orders', 0, 5n]] as const } } }, 'no_groups'],
  ])('%s: no data, named', async (_name, value, reason) => {
    expect(await lag(value)).toMatchObject({ level: 'no_data', reason });
  });
  it('an unknown part does not hide a known lag over the threshold', async () => {
    const value = { topics: { orders: [{ end: 9000n }, { leader: -1 }] }, ...at(0n) };
    expect(await lag(value)).toMatchObject({ level: 'failed', reason: 'threshold', params: { unknown_groups: 1 } });
  });
  it('a coordinator that closes the connection is not available', async () => {
    const value = { nodes: 2, ...orders(5n), groups: { 'events-a': { coordinator: 2, offsets: [['orders', 0, 5n]] as const } } };
    const { result } = await run(value, withRules({ minBrokers: 2 }), {}, (f, socket) => {
      if (f.key !== 9) return null;
      socket.destroy();
      return 'silent';
    });
    expect(reasons(result)).toMatchObject({ brokers: 'too_few', lag: 'coordinator_unavailable' });
  });
  it.each([
    ['of 256 characters', `events-${'x'.repeat(249)}`],
    ['that is not UTF-8', 'events-�'],
  ])('a group id %s cannot be asked for: no data', async (_name, id) => {
    const { broker, result } = await run({ ...orders(5n), groups: { [id]: { offsets: [['orders', 0, 5n]] } } });
    expect(reasons(result)).toMatchObject({ lag: 'unsupported' });
    expect(broker.frames.some((f) => f.key === API.offsetFetch.key)).toBe(false);
  });
  it('a group that cannot be read does not hide another one', async () => {
    const groups = { 'events-a': { error: 30, offsets: [] }, 'events-b': { offsets: [['orders', 0, 0n]] as const } };
    expect(await lag({ ...orders(5000n), groups })).toMatchObject({ level: 'failed' });
    expect(await lag({ ...orders(10n), groups })).toMatchObject({ level: 'no_data', reason: 'forbidden' });
  });
  it('a group without members keeps its lag', async () => {
    expect(await lag({ ...orders(5000n), ...at(0n, { state: 'Empty' }) })).toMatchObject({ level: 'failed' });
  });
  it('a deleted topic is left out', async () => {
    const groups = { 'events-a': { offsets: [['orders', 0, 5n], ['gone', 0, 1n]] as const } };
    const { result } = await run({ ...orders(5n), groups });
    expect(result).toMatchObject({ outcome: 'ok', payload: { groups: [{ deleted_topics: 1 }] } });
  });
  it('the choices of the caller', async () => {
    const missing = { topics: { orders: [{ end: 5n }, { end: 6000n, start: 500n }] }, ...at(5n) };
    expect(await lag(missing, { missingOffset: 'earliest' })).toMatchObject({ level: 'failed' });
    const empty = { ...orders(5n), groups: { 'events-a': { offsets: [] }, 'events-b': { offsets: [['orders', 0, 5n]] as const } } };
    expect(await lag(empty, { groupsWithoutOffsets: 'ignore' })).toMatchObject({ level: 'ok' });
    const expired = { ...orders(6000n, 5000n), ...at(0n) };
    expect(await lag(expired, { expiredOffsets: 'count' })).toMatchObject({ level: 'failed' });
    expect(await lag(expired, { expiredOffsets: 'clamp' })).toMatchObject({ level: 'ok' });
  });
  it('an exact name does not need the list of groups', async () => {
    expect(await lag({ ...orders(5000n), ...at(0n) }, {}, { groups: 'events-a' })).toMatchObject({ level: 'failed' });
    expect(await lag({ ...orders(5n), ...at(5n) }, {}, { groups: 'nobody' })).toMatchObject({ level: 'no_data', reason: 'group_dead' });
    const refused: Override = (f) => (f.key === 10 ? bodies.findCoordinator(30, -1) : null);
    expect(reasons((await run({}, {}, { groups: 'events-a' }, refused)).result)).toMatchObject({ lag: 'forbidden' });
  });
  it('committed offsets are read before the ends of the logs', async () => {
    const { broker } = await run();
    const keys = broker.frames.map((f) => f.key);
    expect(keys.lastIndexOf(API.offsetFetch.key)).toBeLessThan(keys.indexOf(API.listOffsets.key));
  });
  it('the list of groups may not be read', async () => {
    expect(reasons((await run({}, {}, {}, (f) => (f.key === 16 ? bodies.listGroups([], 31) : null))).result)).toMatchObject({ lag: 'forbidden', brokers: 'ok' });
    expect(reasons((await run({}, {}, {}, (f) => (f.key === 16 ? bodies.listGroups([], 15) : null))).result)).toMatchObject({ lag: 'bad_response' });
  });
  it('exactly the limit of groups is read, one more is too large: no data', async () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_v, i) => [`events-${i}`, { offsets: [['orders', 0, 5n]] as const }]));
    expect((await run({ ...orders(5n), groups: many(LIMITS.groups) })).result.outcome).toBe('ok');
    expect((await run({ ...orders(5n), groups: many(LIMITS.groups + 1) })).result).toMatchObject({ outcome: 'no_data', error: { code: 'too_large', params: { what: 'groups' } } });
  });
  it('offsets of more partitions than one request takes', async () => {
    const n = LIMITS.batchPartitions + 5;
    const topics = { orders: Array.from({ length: n }, () => ({ end: 1n })) };
    const groups = { 'events-a': { offsets: Array.from({ length: n }, (_v, i) => ['orders', i, 0n] as const) } };
    expect((await run({ topics, groups })).result).toMatchObject({ payload: { groups: [{ lag: String(n) }] } });
  });
  it('offsets of a partition sent twice are a bad answer of that leader', async () => {
    const twice: Override = (f) => (f.key === 2 ? bodies.listOffsets([['orders', [[0, 0, 5n], [0, 0, 5n]]]]) : null);
    expect(reasons((await run({ ...orders(5n), ...at(5n) }, {}, {}, twice)).result)).toMatchObject({ lag: 'leader_unavailable' });
  });
  it('the payload is bounded, fits the contract and shows no text of the server', async () => {
    const groups = Object.fromEntries(Array.from({ length: 100 }, (_v, i) => [`events-\u0007${i}`, { offsets: Array.from({ length: 30 }, (_w, t) => [`t${t}`, 0, 0n] as const) }]));
    const topics = Object.fromEntries(Array.from({ length: 30 }, (_v, i) => [`t${i}`, [{ end: 1n, leader: 1, replicas: [1, 2], isr: [1] }]]));
    const { result } = await run({ topics, groups });
    expect(JsonPayload.safeParse(result.payload).success).toBe(true);
    const payload = result.payload as { groups: { group: string | null; topics: unknown[] }[]; partitions: { under_replicated: unknown[] } };
    expect([payload.groups.length, payload.groups[0]?.topics.length, payload.partitions.under_replicated.length]).toEqual([20, 5, 20]);
    expect(payload.groups.every((g) => g.group === null)).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/127\.0\.0\.1|"b1"|10\.0\.0\.1/);
  });
});

describe('SASL', () => {
  const user = { name: 'mon,=user', password: 'пароль, with =' };
  const credentials = { username: user.name, password: user.password };
  const sasl = (mechanism: string) => ({ sasl: mechanism, auth: { secret: 'kafka-auth' } });

  it.each(['scram-sha-256', 'scram-sha-512'])('%s', async (mechanism) => {
    const { broker, result } = await run({ user }, { credentials }, sasl(mechanism));
    expect(result.outcome).toBe('ok');
    // The password itself never leaves.
    expect(broker.frames.some((f) => f.body.includes(Buffer.from(user.password)))).toBe(false);
  });
  it('plain without TLS only when the caller allows it', async () => {
    const broker = await cluster({ user });
    const ask = (allowPlainWithoutTls: boolean) => runKafka(config(broker, sasl('plain')), options({ credentials, ...withRules({ allowPlainWithoutTls }) }));
    expect(await ask(false)).toMatchObject({ outcome: 'no_data', error: { code: 'plaintext_refused' } });
    expect(broker.frames).toEqual([]);
    expect((await ask(true)).outcome).toBe('ok');
  });
  it.each(['plain', 'scram-sha-256', 'scram-sha-512'])('%s: wrong password', async (mechanism) => {
    for (const onDenied of ['fail', 'no_data'] as const) {
      const extra = { credentials: { ...credentials, password: 'wrong-password' }, ...withRules({ allowPlainWithoutTls: true, onDenied }) };
      const { result } = await run({ user }, extra, sasl(mechanism));
      expect(result).toMatchObject({ outcome: onDenied, error: { code: 'auth_failed', params: {} } });
      expect(JSON.stringify(result)).not.toMatch(/wrong|password|mon/);
    }
  });
  it('wrong credentials are not offered to the other brokers', async () => {
    const [a, b] = [await cluster({ user }), await cluster({ user })];
    const result = await runKafka(config(a, { brokers: [...a.bootstrap, ...b.bootstrap], ...sasl('scram-sha-256') }), options({ credentials: { username: 'x', password: 'y' } }));
    expect(result.error?.code).toBe('auth_failed');
    expect(b.frames).toEqual([]);
  });
  it.each([
    [MIN_ITERATIONS, undefined],
    [MAX_ITERATIONS, undefined],
    [MIN_ITERATIONS - 1, 'unsupported'],
    [MAX_ITERATIONS + 1, 'unsupported'],
    [2_147_483_647, 'unsupported'],
    [9_999_999_999, 'unsupported'],
  ])('%i iterations', async (iterations, code) => {
    // Above the limit the fake never hashes either: it waits for a proof that must not come.
    const { broker, result } = await run({ user, scram: { iterations } }, { credentials }, sasl('scram-sha-256'));
    expect(result.error?.code).toBe(code);
    if (code !== undefined) expect(broker.frames.filter((f) => f.key === API.saslAuthenticate.key)).toHaveLength(1);
  });
  it('a server that does not know the password is not believed', async () => {
    // 32 bytes: for SHA-256 only the content is wrong, for SHA-512 the length as well.
    for (const mechanism of ['scram-sha-256', 'scram-sha-512']) {
      const { broker, result } = await run({ user, scram: { wrongSignature: true } }, { credentials }, sasl(mechanism));
      expect(result).toMatchObject({ outcome: 'fail', error: { code: 'bad_response', params: { what: 'sasl' } } });
      expect(broker.frames.some((f) => f.key === API.metadata.key)).toBe(false);
    }
  });
  it.each(['other', 'same'] as const)('a nonce that does not continue ours (%s) is refused before the proof', async (nonce) => {
    const { broker, result } = await run({ user, scram: { nonce } }, { credentials }, sasl('scram-sha-256'));
    expect(result.error?.code).toBe('bad_response');
    expect(broker.frames.filter((f) => f.key === API.saslAuthenticate.key)).toHaveLength(1);
  });
  it.each(['', 'r=,s=,i=', 'r=abc', 'e=other-error', 'x'.repeat(9000), 'm=ext,r=a,s=YWJj,i=4096'])('the first answer of the server %#', async (text) => {
    const answer: Override = (f) => (f.key === 36 ? bodies.saslAuthenticate(0, Buffer.from(text)) : null);
    expect((await run({ user }, { credentials }, sasl('scram-sha-256'), answer)).result.error?.code).toBe('bad_response');
  });
  it('a mechanism the broker does not have', async () => {
    const { result } = await run({ user }, { credentials }, sasl('scram-sha-256'), (f) => (f.key === 17 ? bodies.saslHandshake(33) : null));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'unsupported', params: { what: 'sasl' } } });
  });
  it('a broker that wants a login, and the check has none', async () => {
    expect((await run({ user })).result).toMatchObject({ outcome: 'fail', error: { code: 'connection_closed' } });
  });
  it('a group named like the password is not shown', async () => {
    const groups = { [`events-${user.password}`]: { offsets: [['orders', 0, 0n]] as const } };
    const { result } = await run({ user, groups }, { credentials }, sasl('scram-sha-256'));
    expect(result.payload).toMatchObject({ groups: [{ group: null }] });
    expect(JSON.stringify(result)).not.toContain(user.password);
  });
});

describe('TLS', () => {
  const certificate = testCertificate({ dns: ['b1'] });
  it.each([
    ['the CA of the options', certificate.cert, undefined],
    ['another CA', testCertificate({ dns: ['b1'] }).cert, 'tls_verify_failed'],
    ['the built-in roots', null, 'tls_verify_failed'],
  ])('%s', async (_name, ca, code) => {
    const broker = await cluster({ user: { name: 'u', password: 'p' } }, undefined, certificate);
    const result = await runKafka(config(broker, { sasl: 'plain', auth: { secret: 'a' } }), options({ tls: { ca }, credentials: { username: 'u', password: 'p' } }));
    expect(result.error?.code).toBe(code);
    if (code !== undefined) expect(broker.frames).toEqual([]);
  });
  it('a broker advertised under a name that is not in its certificate gets no password', async () => {
    const broker = await cluster({ user: { name: 'u', password: 'p' }, advertised: (_n, port) => ({ host: 'evil', port }) }, undefined, certificate);
    const result = await runKafka(config(broker, { sasl: 'plain', auth: { secret: 'a' } }), options({ tls: { ca: certificate.cert }, credentials: { username: 'u', password: 'p' } }));
    expect(reasons(result)).toMatchObject({ brokers: 'too_few', lag: 'tls_verify_failed' });
    expect(broker.frames.filter((f) => f.key === API.saslAuthenticate.key)).toHaveLength(1);
  });
});

describe('protocol', () => {
  it.each(Object.entries(API).filter(([name]) => !name.startsWith('sasl')))('a broker without %s is unsupported: no data', async (_name, api) => {
    for (const versions of [[], [[api.key, 0, api.version - 1]], [[api.key, api.version + 1, 99]]] as const) {
      const rest = Object.values(API).filter((a) => a.key !== api.key).map((a) => [a.key, 0, 99] as const);
      const { result } = await run({ versions: [...rest, ...versions] });
      expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'unsupported' } });
    }
  });
  it('exactly the versions of the check are enough', async () => {
    const versions = Object.values(API).map((a) => [a.key, a.version, a.version] as const);
    expect((await run({ versions })).result.outcome).toBe('ok');
  });
  it('a broker that does not answer the question about versions', async () => {
    expect((await run({}, {}, {}, (f) => (f.key === 18 ? bodies.apiVersions(undefined, 35) : null))).result.error).toMatchObject({ code: 'unsupported' });
  });
  const raw = (make: (id: number) => Buffer): Override => (f) => (f.key === 18 ? { raw: make(f.correlationId) } : null);
  it.each([
    ['another correlation id', raw((id) => response(id + 1, bodies.apiVersions())), 'bad_response'],
    ['a frame of size 0', raw(() => new Writer().int32(0).done()), 'bad_response'],
    ['a frame of size 3', raw(() => new Writer().int32(3).int32(0).done()), 'bad_response'],
    ['a negative size', raw(() => new Writer().int32(-1).done()), 'bad_response'],
    ['a size over the limit', raw(() => new Writer().int32(MAX_FRAME_BYTES + 1).done()), 'too_large'],
    ['a second frame nobody asked for', raw((id) => Buffer.concat([response(id, bodies.apiVersions()), response(id + 1, Buffer.alloc(4))])), 'bad_response'],
    ['an HTTP server', raw(() => Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n')), 'too_large'],
  ])('%s', async (_name, override, code) => {
    expect((await run({}, {}, {}, override)).result.error?.code).toBe(code);
  });
  it('a frame in single bytes is put together', async () => {
    const drip: Override = (f, socket) => {
      const bytes = response(f.correlationId, bodies.apiVersions());
      if (f.key !== 18) return null;
      socket.setNoDelay(true);
      // With a pause, so that the bytes really arrive one by one (the four of the size too).
      const next = (i: number): void => {
        socket.write(i < 10 ? bytes.subarray(i, i + 1) : bytes.subarray(i));
        if (i < 10) setTimeout(() => next(i + 1), 2);
      };
      next(0);
      return 'silent';
    };
    expect((await run({}, {}, {}, drip)).result.outcome).toBe('ok');
  });
  it('bytes nobody asked for are refused at once, and the connection is closed at once', async () => {
    const extra = raw((id) => Buffer.concat([response(id, bodies.apiVersions()), Buffer.from([0, 0])]));
    const { result } = await run({}, {}, {}, extra);
    expect(result.error).toMatchObject({ code: 'bad_response', params: { what: 'unexpected' } });
  });
  it('a connection closes itself on the first bad byte, and every later call fails', async () => {
    const broker = await cluster({}, raw(() => new Writer().int32(0).done()));
    const { sockets, result } = await clientSockets(async () => {
      const net = await import('node:net');
      const socket = net.connect(broker.ports[0] ?? 0, '127.0.0.1');
      await new Promise((resolve) => socket.once('connect', resolve));
      const connection = new KafkaConnection(socket);
      const call = () => connection.call(apiVersions, null).then(() => 'answered', String);
      return [await call(), await call(), connection.failed];
    });
    expect(result).toEqual(['CheckFailure: bad_response', 'CheckFailure: bad_response', true]);
    expect(sockets.map((s) => s.destroyed)).toEqual([true]);
  });
  it('a broker that was given up is closed before the run ends', async () => {
    const bad = await cluster({}, raw(() => new Writer().int32(0).done()));
    const silent = await cluster({}, () => 'silent');
    let open: number[] = [];
    const broker = await cluster({}, (f) => {
      if (f.key === 3) open = [bad, silent].map((b) => b.servers[0]?.open() ?? -1);
      return null;
    });
    const result = await runKafka(config(broker, { brokers: [...bad.bootstrap, ...silent.bootstrap, ...broker.bootstrap] }), options({ timeoutMs: 900 }));
    expect(result.outcome).toBe('ok');
    expect(open).toEqual([0, 0]);
  });
  it('an approval that comes after its attempt was given up opens nothing', async () => {
    const late = await cluster();
    const broker = await cluster();
    const [lateHost] = late.bootstrap;
    const approve: KafkaOptions['approve'] = (t) =>
      `${t.host}:${t.port}` === lateHost ? new Promise((resolve) => setTimeout(() => resolve('127.0.0.1'), 250)) : Promise.resolve('127.0.0.1');
    const slow: Override = (f) => (f.key === 16 ? 'silent' : null);
    const second = await cluster({}, slow);
    expect((await runKafka(config(broker, { brokers: [...late.bootstrap, ...second.bootstrap] }), options({ timeoutMs: 400, approve }))).outcome).not.toBe('ok');
    expect(late.servers[0]?.connections()).toBe(0);
  });
});

describe('one deadline and abort for everything', () => {
  const silentAt = (key: number): Override => (f) => (f.key === key ? 'silent' : null);
  const credentials = { username: 'u', password: 'p' };
  const cases: readonly (readonly [string, Partial<KafkaOptions>, object, Override])[] = [
    ['an approval that ignores its signal', { approve: () => new Promise(() => undefined) }, {}, () => null],
    ['versions', {}, {}, silentAt(18)],
    ['login', { credentials }, { sasl: 'scram-sha-256', auth: { secret: 'a' } }, silentAt(36)],
    ['topics', {}, {}, silentAt(3)],
    ['a frame that never ends', {}, {}, (f) => (f.key === 3 ? { raw: new Writer().int32(1000).int32(f.correlationId).done() } : null)],
  ];
  it.each(cases)('%s: timeout', async (_name, extra, cfg, override) => {
    const broker = await cluster({ user: 'sasl' in cfg ? { name: 'u', password: 'p' } : undefined }, override);
    const before = timers();
    const start = performance.now();
    const { result, sockets } = await clientSockets(() => runKafka(config(broker, cfg), options({ timeoutMs: 300, ...extra })));
    expect(result).toMatchObject({ outcome: 'fail', error: { code: 'timeout' } });
    expect(performance.now() - start).toBeLessThan(1000);
    expect(sockets.every((s) => s.destroyed)).toBe(true);
    expect(timers()).toBeLessThanOrEqual(before);
  });
  it.each(cases)('%s: abort', async (_name, extra, cfg, override) => {
    const broker = await cluster({ user: 'sasl' in cfg ? { name: 'u', password: 'p' } : undefined }, override);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 60);
    const start = performance.now();
    const { result, sockets } = await clientSockets(() => runKafka(config(broker, cfg), options({ timeoutMs: 20_000, signal: controller.signal, ...extra })));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'aborted' } });
    expect(performance.now() - start).toBeLessThan(1000);
    expect(sockets.every((s) => s.destroyed)).toBe(true);
  });
  it.each([2, 9, 15, 16])('request %i is never answered: the run ends inside its time', async (key) => {
    const broker = await cluster({}, silentAt(key));
    const start = performance.now();
    const { result, sockets } = await clientSockets(() => runKafka(config(broker), options({ timeoutMs: 600 })));
    expect(performance.now() - start).toBeLessThan(1300);
    expect(result.outcome).not.toBe('ok');
    expect(sockets.every((s) => s.destroyed)).toBe(true);
  });
  it('a good run leaves no socket and no timer', async () => {
    const broker = await cluster({ nodes: 3 });
    const before = timers();
    const { result, sockets } = await clientSockets(() => runKafka(config(broker), options()));
    expect(result.outcome).toBe('ok');
    expect(sockets.length).toBe(4);
    expect(sockets.every((s) => s.destroyed)).toBe(true);
    expect(timers()).toBe(before);
  });
  it('writes nothing to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    await run({ topics: { orders: [{ leader: -1 }] } });
    await run({}, {}, {}, (f) => (f.key === 3 ? Buffer.alloc(3) : null));
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});
