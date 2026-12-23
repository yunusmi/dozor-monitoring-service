import { CONFIGS } from '@dozor/contracts/checks';
import { JsonPayload } from '@dozor/contracts/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckFailure } from '../node/shared/failure.ts';
import type { OutcomeRules } from '../node/shared/result.ts';
import { QUIET_OUTCOMES, STRICT } from '../node/shared/testing/rules.ts';
import { clientSockets, listen, loopback, timers } from '../node/shared/testing/server.ts';
import type { TestServer } from '../node/shared/testing/server.ts';
import { testCertificate } from '../node/shared/testing/x509.ts';
import { KafkaConnection, MAX_CHUNKS, MAX_HANDSHAKE_BYTES } from './connection.ts';
import { LIMITS, key } from './inspect.ts';
import type { KafkaOptions, KafkaRules } from './kafka.ts';
import { kafkaConfigProblem, kafkaCredentialsProblem, runKafka } from './kafka.ts';
import type { KafkaReader } from './reader.ts';
import { MAX_ITERATIONS, MIN_ITERATIONS, SaltedPasswords } from './sasl.ts';
import type { Broker, FakeCluster, FakeGroup, FakePartition, Override } from './testing/broker.ts';
import { KAFKA_SAMPLE, bodies, kafka, plainConfig, response } from './testing/broker.ts';
import { RULES } from './testing/rules.ts';
import { API, Budget, MAX_FRAME_BYTES, RUN_LIMITS, Writer, apiVersions, metadata } from './wire.ts';

const brokers: Broker[] = [];
const servers: TestServer[] = [];
afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.close();
  for (const server of servers.splice(0)) await server.close();
});

const rules = RULES;
const withOutcomes = (change: Partial<OutcomeRules>): Partial<KafkaOptions> => ({ rules: { ...rules, outcomes: { ...rules.outcomes, ...change } } });
/** The head of an answer that is larger than the checker takes. */
const tooLarge = (id: number): Buffer => new Writer().int32(MAX_FRAME_BYTES + 1).int32(id).done();
const noTurn =(): Promise<void> => Promise.resolve();
const options = (extra: Partial<KafkaOptions> = {}): KafkaOptions => ({ timeoutMs: 4000, approve: loopback().approve, auth: null, ca: null, rules, ...extra });
const config = (broker: Pick<Broker, 'bootstrap'>, extra: object = {}): object => plainConfig(broker.bootstrap.slice(0, 1), extra);
/** `sasl` and `auth` of the config, with the value of the login secret for the options. */
const LOGIN = 'u:p';
/** `min_brokers` may not be more than the configured brokers: the first one is named as often as needed. */
const atLeast = (broker: Pick<Broker, 'bootstrap'>, min: number): object => ({
  min_brokers: min,
  brokers: Array.from({ length: Math.max(min, broker.bootstrap.length) }, (_v, i) => broker.bootstrap[i] ?? broker.bootstrap[0]),
});
const withRules = (change: Partial<KafkaRules>): Partial<KafkaOptions> => ({ rules: { ...rules, ...change } });

async function cluster(value: Partial<FakeCluster> = {}, override?: Override, certificate?: ReturnType<typeof testCertificate>): Promise<Broker> {
  const broker = await kafka({ topics: { orders: [{ end: 100n }] }, groups: { 'events-a': { offsets: [['orders', 0, 100n]] } }, ...value }, override, certificate);
  brokers.push(broker);
  return broker;
}
type Cfg = Readonly<Record<string, unknown>> | ((broker: Broker) => object);
const run = async (value: Partial<FakeCluster> = {}, extra: Partial<KafkaOptions> = {}, cfg: Cfg = {}, override?: Override) => {
  const broker = await cluster(value, override);
  const own: object = typeof cfg === 'function' ? cfg(broker) : cfg;
  return { broker, result: await runKafka(config(broker, own), options(extra)) };
};
type Result = Awaited<ReturnType<typeof runKafka>>;
const reasons = (r: Result) => Object.fromEntries(r.conditions.map((c) => [c.name, c.reason ?? c.level]));
const find = (r: Result, name: string) => r.conditions.find((c) => c.name === name);

describe('config and options', () => {
  it('the sample of the contract is a valid config in both directions', () => {
    expect(CONFIGS.kafka('req').safeParse(KAFKA_SAMPLE).success).toBe(true);
    expect(kafkaConfigProblem(KAFKA_SAMPLE, rules)).toBeNull();
    expect(kafkaConfigProblem(plainConfig(['k:1'], { max_lag: 1 }), rules)).toBeNull();
  });
  it('thresholds that contradict the rules are refused when the check is saved and when it runs', async () => {
    const check = (max_lag: number, extra: object = {}) => plainConfig(['k:1'], { max_lag, ...extra });
    const both = async (max_lag: number, change: Partial<KafkaRules>, extra: object = {}) => {
      const { result, sockets } = await clientSockets(() => runKafka(check(max_lag, extra), options({ ...withRules(change), approve: () => Promise.resolve(null) })));
      expect(sockets).toEqual([]);
      return [kafkaConfigProblem(check(max_lag, extra), { ...rules, ...change })?.params.field, result.error?.code === 'address_refused' ? undefined : result.error?.params.field];
    };
    // "Fails at a lag of 0" would always alert.
    expect(await both(0, { atThreshold: 'fails' })).toEqual(['max_lag', 'max_lag']);
    expect(await both(0, { atThreshold: 'passes' })).toEqual([undefined, undefined]);
    expect(await both(1, { atThreshold: 'fails' })).toEqual([undefined, undefined]);
    // The contract refuses the second level below the first one.
    expect(await both(5000, {}, { crit_lag: 4999 })).toEqual(['crit_lag', 'crit_lag']);
    expect(await both(5000, {}, { crit_lag: 5000 })).toEqual([undefined, undefined]);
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
    // `sasl` and `auth` go together.
    ['auth', { sasl: undefined }],
    ['tls', { tls: undefined }],
    ['tls', { tls: 'yes' }],
    ['ca', { ca: { secret: 'kafka-ca' } }],
    ['min_brokers', { min_brokers: undefined }],
    ['min_brokers', { min_brokers: 0 }],
    ['min_brokers', { min_brokers: 3 }],
    ['crit_lag', { crit_lag: 4999 }],
    ['crit_lag', { crit_lag: 1.5 }],
  ])('%s: refused when it is saved and when it runs, nothing is sent', async (field, change) => {
    const bad = { ...KAFKA_SAMPLE, ...change };
    expect(kafkaConfigProblem(bad, rules)).toMatchObject({ code: 'config_invalid', params: { field } });
    const { result, sockets } = await clientSockets(() => runKafka(bad, options({ auth: LOGIN })));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'config_invalid', params: { field } } });
    expect(sockets).toEqual([]);
  });

  it.each(Object.keys(rules))('rule %s has no default', async (field) => {
    const broken = options({ rules: { ...rules, [field]: undefined } });
    expect(await runKafka({ ...KAFKA_SAMPLE }, broken)).toMatchObject({ outcome: 'no_data', error: { code: 'options_invalid', params: { field } } });
  });
  it.each([
    ['rules', { rules: undefined }],
    ['timeoutMs', { timeoutMs: NaN }],
  ])('%s out of bounds', async (field, change) => {
    const broken = { ...options(), ...change } as unknown as KafkaOptions;
    expect((await runKafka(plainConfig(['k:1']), broken)).error).toMatchObject({ code: 'options_invalid', params: { field } });
  });
  it.each([
    // The config names a secret, its value is missing.
    ['secret_missing', 'ca', { tls: true, ca: { secret: 'c' } }, { ca: null }],
    ['secret_missing', 'ca', { tls: true, ca: { secret: 'c' } }, { ca: '' }],
    ['secret_missing', 'auth', { sasl: 'scram-sha-256', auth: { secret: 'a' } }, { auth: null }],
    // A value the config does not ask for: the config decides, never an option on its own.
    ['options_invalid', 'ca', { tls: true }, { ca: testCertificate({ dns: ['b1'] }).cert }],
    ['options_invalid', 'ca', {}, { ca: testCertificate({ dns: ['b1'] }).cert }],
    ['options_invalid', 'auth', {}, { auth: LOGIN }],
    // A value that is not a certificate.
    ['options_invalid', 'ca', { tls: true, ca: { secret: 'c' } }, { ca: 'x' }],
  ])('%s: %s of the options and of the config disagree, nothing is sent', async (code, field, cfg, extra) => {
    const { result, sockets } = await clientSockets(() => runKafka(plainConfig(['k:1'], cfg), options(extra)));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code, params: { field } } });
    expect(sockets).toEqual([]);
  });

  it.each([
    ['secret_missing', null],
    ['secret_missing', undefined],
    ['secret_missing', ''],
    ['options_invalid', 'no colon'],
    ['options_invalid', ':p'],
    ['options_invalid', 'u:'],
    ['options_invalid', 'u\u0001:p'],
    ['options_invalid', 'u:p\0x'],
    ['options_invalid', 'u:\ud800'],
    ['options_invalid', `u:${'p'.repeat(65_537)}`],
    ['secret_missing', 1],
  ])('%s: the same when the login secret is saved and when it is used', async (code, value) => {
    expect(kafkaCredentialsProblem(value)?.code).toBe(code);
    const broken = options({ auth: value as KafkaOptions['auth'], ...withRules({ allowPlainWithoutTls: true }) });
    const { result, sockets } = await clientSockets(() => runKafka(KAFKA_SAMPLE, broken));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code } });
    expect(sockets).toEqual([]);
  });
  it('the user name of a login secret ends at the first colon', () => {
    expect(kafkaCredentialsProblem('user:pass:word')).toBeNull();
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
      const { broker, result } = await run(all, { auth: 'mon:pw' }, { sasl, auth: { secret: 'a' } });
      expect(result.outcome).toBe('ok');
      expect([...new Set(broker.frames.map((f) => f.key))].sort((a, b) => a - b)).toEqual([2, 3, 9, 16, 17, 18, 36]);
      const versions = new Map<number, number>(Object.values(API).map((a) => [a.key, a.version]));
      for (const f of broker.frames) expect([versions.get(f.key), f.client]).toEqual([f.version, 'dozor']);
      // Topics are asked about by name (the deleted one), and never created by that.
      const metadata = broker.frames.filter((f) => f.key === API.metadata.key);
      expect(metadata.length).toBe(2);
      for (const f of metadata) expect(f.body.at(-1)).toBe(0);
    }
  });
  it('an exact group name is looked up in the lists as well: FindCoordinator would create the offsets topic', async () => {
    const { broker, result } = await run({}, {}, { groups: 'events-a' });
    expect(result.outcome).toBe('ok');
    expect([...new Set(broker.frames.map((f) => f.key))].sort((a, b) => a - b)).toEqual([2, 3, 9, 16, 18]);
  });
  it('there is no call for anything that changes the cluster', () => {
    // produce 0, commit 8, join 11, heartbeat 12, leave 13, sync 14, create 19, delete 20, records 21, producer 22, configs 33, groups 42
    expect(Object.values(API).map((a) => a.key).sort((a, b) => a - b)).toEqual([2, 3, 9, 16, 17, 18, 36]);
  });
  it('the transport refuses other bytes, whatever the caller asked for', async () => {
    const broker = await cluster();
    const { sockets, result } = await clientSockets(async () => {
      const net = await import('node:net');
      const socket = net.connect(broker.ports[0] ?? 0, '127.0.0.1');
      await new Promise((resolve) => socket.once('connect', resolve));
      const connection = new KafkaConnection(socket, new Budget(), noTurn);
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
    [1, 1, 'ok'],
  ])('%i listed, at least %i', async (nodes, minBrokers, reason) => {
    const broker = await cluster({ nodes });
    const result = await runKafka(config(broker, atLeast(broker, minBrokers)), options());
    expect(find(result, 'brokers')).toMatchObject({ level: reason === 'ok' ? 'ok' : 'failed', params: { available: nodes, listed: nodes, min: minBrokers } });
  });
  it('a listed broker that cannot be reached is not available, and its groups are not known', async () => {
    const broker = await cluster({ nodes: 3 });
    await broker.servers[2]?.close();
    const result = await runKafka(config(broker, atLeast(broker, 3)), options());
    expect(result).toMatchObject({ outcome: 'fail', payload: { brokers: { listed: 3, available: 2 } } });
    expect(reasons(result)).toEqual({ brokers: 'too_few', leaders: 'ok', lag: 'connection_refused' });
  });
  // The broker answered: a limit of the checker or a state that passes is not "broker down".
  const answering: readonly (readonly [string, Override, string])[] = [
    ['an answer over the limit', (f) => (f.key === 16 ? { raw: tooLarge(f.correlationId) } : null), 'brokers_unknown'],
    ['an unknown error code', (f) => (f.key === 16 ? bodies.listGroups([], 42) : null), 'ok'],
    ['offsets over the limit', (f) => (f.key === 9 ? { raw: tooLarge(f.correlationId) } : null), 'brokers_unknown'],
    ['a coordinator that is loading (14)', (f) => (f.key === 16 ? bodies.listGroups([], 14) : null), 'ok'],
    ['a coordinator that is not available (15)', (f) => (f.key === 16 ? bodies.listGroups([], 15) : null), 'ok'],
    ['another coordinator (16)', (f) => (f.key === 16 ? bodies.listGroups([], 16) : null), 'ok'],
    ['lists that may not be read (30)', (f) => (f.key === 16 ? bodies.listGroups([], 30) : null), 'ok'],
  ];
  it.each(answering)('%s is not a broker that is down', async (_name, override, expected) => {
    const { result } = await run({}, {}, {}, override);
    expect(result.outcome).toBe('no_data');
    expect(reasons(result)).toMatchObject({ brokers: expected });
    expect(find(result, 'brokers')?.params).toMatchObject({ available: 1 });
    expect(find(result, 'lag')?.level).toBe('no_data');
  });
  it('a broker in doubt is no matter when there are enough others', async () => {
    const { result } = await run({ nodes: 2 }, {}, {}, (f) => (f.key === 16 && f.node === 2 ? { raw: tooLarge(f.correlationId) } : null));
    expect(find(result, 'brokers')).toMatchObject({ level: 'ok', params: { available: 2, unknown: 1, min: 1 } });
  });
  it('a doubt follows its own rule', async () => {
    const override: Override = (f) => (f.key === 16 ? { raw: tooLarge(f.correlationId) } : null);
    const { result } = await run({}, withOutcomes({ overLimit: 'fail' }), {}, override);
    expect(result.conditions.filter((c) => c.level === 'failed').map((c) => [c.name, c.reason])).toEqual([['brokers', 'brokers_unknown'], ['lag', 'too_large']]);
    // The offsets of one group that are too large, with enough other brokers.
    const offsets: Override = (f) => (f.key === 9 ? { raw: tooLarge(f.correlationId) } : null);
    const group = await run({ nodes: 2 }, withOutcomes({ overLimit: 'fail' }), {}, offsets);
    expect(reasons(group.result)).toEqual({ brokers: 'ok', leaders: 'ok', lag: 'too_large' });
    expect(group.result.outcome).toBe('fail');
  });
  // What answers there is not a broker, or not one that works. In doubt it is a failure, no rule makes it quiet.
  const broken: readonly (readonly [string, Override])[] = [
    ['an answer that cannot be read', (f) => (f.key === 16 ? Buffer.alloc(3) : null)],
    ['another service', (f) => (f.key === 16 ? { raw: Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n') } : null)],
    ['a large size with the number of another answer', (f) => (f.key === 16 ? { raw: tooLarge(f.correlationId + 1) } : null)],
    ['an endless answer in pieces', (f) => (f.key === 16 ? { raw: new Writer().int32(-5).int32(f.correlationId).done() } : null)],
  ];
  it.each(broken)('%s is a broker that is down', async (_name, override) => {
    const quiet: OutcomeRules = { partlyDenied: 'no_data', addressRefused: 'no_data', partlyUnreachable: 'no_data', overLimit: 'no_data', unsupported: 'no_data' };
    const { result } = await run({}, withRules({ outcomes: quiet }), {}, override);
    expect(result.outcome).toBe('fail');
    expect(reasons(result)).toMatchObject({ brokers: 'too_few', lag: 'bad_response' });
  });
  it('enough brokers, and one that does not answer: what its groups say is what the caller says (Q-59)', async () => {
    const closed: Override = (f, socket) => {
      if (f.node !== 2) return null;
      socket.destroy();
      return 'silent';
    };
    for (const partlyUnreachable of ['fail', 'no_data'] as const) {
      const { result } = await run({ nodes: 2 }, withOutcomes({ partlyUnreachable }), {}, closed);
      expect(result.outcome).toBe(partlyUnreachable);
      expect(reasons(result)).toEqual({ brokers: 'ok', leaders: 'ok', lag: 'connection_closed' });
    }
  });
  it('a silent broker does not use the time of the others', async () => {
    const { result } = await run({ nodes: 3, groups: { 'events-a': { offsets: [['orders', 0, 0n]] } }, topics: { orders: [{ end: 9000n }] } }, { timeoutMs: 1500 }, {}, (f) =>
      f.node === 3 ? 'silent' : null,
    );
    expect(result).toMatchObject({ outcome: 'fail', error: null });
    expect(reasons(result)).toMatchObject({ lag: 'threshold' });
    // It does not answer: it is not available.
    expect(find(result, 'brokers')?.params).toMatchObject({ available: 2, listed: 3, unknown: 0 });
  });
  it('after the abort nothing more is asked', async () => {
    const controller = new AbortController();
    let asked = 0;
    const reader: KafkaReader = {
      cluster: () => Promise.resolve({ brokers: Array.from({ length: 100 }, (_v, nodeId) => ({ nodeId, host: 'b', port: 1 })), topics: [] }),
      topics: () => Promise.resolve([]),
      groupsOf: () => {
        asked += 1;
        if (asked === 10) controller.abort();
        return Promise.reject(new Error('no'));
      },
      committed: () => Promise.resolve({ error: 0, topics: [] }),
      offsets: () => Promise.resolve([]),
    };
    const result = await runKafka(plainConfig(['k:1'], { groups: '*', max_lag: 1 }), options({ signal: controller.signal }), () => reader);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.error?.code).toBe('aborted');
    expect(asked).toBeLessThanOrEqual(10 + LIMITS.parallel);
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
  it('several configured brokers fail in different ways: their order does not decide what the check says', async () => {
    const closed = await listen(() => undefined);
    await closed.close();
    const large: Override = (f) => (f.key === 18 ? bodies.apiVersions(Array.from({ length: 60_000 }, () => [0, 0, 1] as const)) : null);
    const [dead, other, noise, big] = [`dead:${closed.port}`, await cluster({ versions: [[3, 0, 1]] }), await cluster({}, () => ({ raw: Buffer.from('220 mail ready\r\n') })), await cluster({}, large)];
    const at = (broker: Broker, name: string): string => `${name}:${broker.ports[0] ?? 0}`;
    const brokerOf = { dead, refused: 'refused:9092', unsupported: at(other, 'unsupported'), noise: at(noise, 'noise'), big: at(big, 'big'), unresolved: 'unresolved:9092' };
    type Kind = keyof typeof brokerOf;
    const approve: KafkaOptions['approve'] = (t) =>
      t.host === 'refused' ? Promise.resolve(null) : t.host === 'unresolved' ? Promise.reject(new Error('ENOTFOUND')) : Promise.resolve('127.0.0.1');
    const ask = (kinds: readonly Kind[], change: Partial<OutcomeRules>) =>
      runKafka(plainConfig(kinds.map((k) => brokerOf[k]), { groups: '*', max_lag: 1 }), options({ approve, ...withOutcomes(change) }));
    const orders = <T>(items: readonly T[]): T[][] => (items.length < 2 ? [[...items]] : items.flatMap((item, i) => orders(items.filter((_v, k) => k !== i)).map((rest) => [item, ...rest])));
    const quiet = { partlyDenied: 'no_data', addressRefused: 'no_data', partlyUnreachable: 'no_data', overLimit: 'no_data', unsupported: 'no_data' } as const;
    for (const judging of ['dead', 'noise', 'unresolved', 'big'] as const) {
      for (const kinds of orders([judging, 'refused', 'unsupported'] as const)) {
        const result = await ask(kinds, quiet);
        expect([kinds, result.outcome, ['address_refused', 'unsupported'].includes(result.error?.code ?? '')]).toEqual([kinds, 'fail', false]);
      }
      // A failure that does not judge the target is not the answer either when the rules let it alert.
      for (const kinds of orders([judging, 'refused'] as const)) expect((await ask(kinds, { ...quiet, addressRefused: 'fail' })).error?.code).not.toBe('address_refused');
    }
    for (const kinds of orders(['refused', 'unsupported'] as const)) {
      expect(await ask(kinds, quiet)).toMatchObject({ outcome: 'no_data' });
      expect(await ask(kinds, { ...quiet, addressRefused: 'fail' })).toMatchObject({ outcome: 'fail', error: { code: 'address_refused' } });
      expect(await ask(kinds, { ...quiet, unsupported: 'fail' })).toMatchObject({ outcome: 'fail', error: { code: 'unsupported' } });
    }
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
    const refuse: KafkaOptions['approve'] = (t) => Promise.resolve(t.host === 'b1' ? '127.0.0.1' : null);
    // Q-59: whether the policy of the checker is a failure of the cluster.
    for (const addressRefused of ['fail', 'no_data'] as const) {
      const result = await runKafka(config(broker), options({ approve: refuse, ...withOutcomes({ addressRefused }) }));
      expect(result.outcome).toBe(addressRefused);
      expect(reasons(result)).toEqual({ brokers: 'brokers_unknown', leaders: 'ok', lag: 'address_refused' });
      expect(JSON.stringify(result)).not.toContain('169.254');
    }
    // A name that does not resolve is a broker that is down, whatever the rules say.
    const unresolved: KafkaOptions['approve'] = (t) => (t.host === 'b1' ? Promise.resolve('127.0.0.1') : Promise.reject(new Error(`unknown ${t.host}`)));
    const result = await runKafka(config(broker), options({ approve: unresolved }));
    expect(result.outcome).toBe('fail');
    expect(reasons(result)).toEqual({ brokers: 'too_few', leaders: 'ok', lag: 'address_unavailable' });
    expect(inside.connections()).toBe(0);
  });
  it('after the abort the approval is not asked any more', async () => {
    const controller = new AbortController();
    const broker = await cluster({ nodes: 1, advertised: (_n, port) => ({ host: 'b1', port }) });
    const asked: boolean[] = [];
    const many: Override = (f) => (f.key === 3 ? bodies.metadata(Array.from({ length: 100 }, (_v, i) => ({ nodeId: i, host: `h${i}`, port: broker.ports[0] ?? 1 })), []) : null);
    const first = await cluster({}, many);
    const approve: KafkaOptions['approve'] = (t, signal) => {
      asked.push(signal.aborted);
      if (t.host === 'h3') controller.abort();
      return Promise.resolve('127.0.0.1');
    };
    expect((await runKafka(config(first), options({ approve, signal: controller.signal }))).error?.code).toBe('aborted');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked.length).toBeGreaterThan(3);
    expect(asked).not.toContain(true);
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
  it('leaders that are not in the list of brokers are not asked', async () => {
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
    expect(reasons((await run({ topics: { orders: [{ end: 100n }], x: [] }, topicErrors: { x: 29 } })).result)).toMatchObject({ leaders: 'topic_forbidden' });
    expect(reasons((await run({ topics: { orders: [{ end: 100n }], x: [] } })).result)).toMatchObject({ leaders: 'topic_unreadable' });
    expect(reasons((await run({ topics: { orders: [{ end: 100n }], x: [{ leader: 99 }] } })).result)).toMatchObject({ leaders: 'topic_unreadable' });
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
    // A topic that is not understood is not "all replicas in sync", and neither is none at all.
    const unread = { topics: { orders: [{ end: 100n }], x: [{ error: 7 }] } };
    for (const choice of ['fail', 'warning'] as const) {
      expect(find(await ask(choice, unread), 'replicas')).toMatchObject({ level: 'no_data', reason: 'topic_unreadable' });
      expect(find((await run({ topics: {} }, withRules({ underReplicated: choice, noGroups: 'fail' }))).result, 'replicas')).toMatchObject({ level: 'failed', reason: 'no_topics' });
    }
    // The same replica named twice is one replica.
    expect(await ask('fail', topics({ end: 100n, replicas: [1, 2], isr: [1, 1] }))).toMatchObject({ outcome: 'fail' });
  });
  it('the same topic twice is a bad answer', async () => {
    const body = bodies.metadata([{ nodeId: 1, host: 'b1', port: 1 }], [['a', 0, [{}]], ['a', 0, [{}]]]);
    expect((await run({}, {}, {}, (f) => (f.key === 3 ? body : null))).result.error?.code).toBe('bad_response');
  });
  const replicas = Array.from({ length: LIMITS.replicas + 1 }, (_v, i) => i);
  it.each([
    ['the same number twice', [{ end: 1n }, { id: 0, end: 1n }]],
    ['a number that is too large', [{ end: 1n }, { id: 2, end: 1n }]],
    ['a negative number', [{ id: -1, end: 1n }]],
    ['the largest number', [{ id: 2_147_483_647, end: 1n }]],
    ['more replicas than a partition can have', [{ end: 1n, replicas, isr: [1] }]],
    ['more replicas in sync than a partition can have', [{ end: 1n, isr: replicas }]],
  ])('partitions with %s are not understood: no data, and none of them is asked about', async (_name, partitions) => {
    const { broker, result } = await run({ topics: { orders: partitions }, groups: { 'events-a': { offsets: [['orders', 0, 1n]] } } });
    expect(result.outcome).toBe('no_data');
    expect(reasons(result)).toMatchObject({ leaders: 'topic_unreadable', lag: 'topic_unreadable' });
    expect(broker.frames.some((f) => f.key === API.listOffsets.key)).toBe(false);
  });
  it('exactly the limit of partitions is read, one more is too large: no data', async () => {
    const of = (n: number) => bodies.metadata([{ nodeId: 1, host: 'b1', port: 1 }], [['a', 0, Array.from({ length: n }, () => ({ replicas: [], isr: [] }))]]);
    const ask = async (n: number) => {
      const body = of(n);
      return (await run({ groups: {} }, {}, {}, (f) => (f.key === 3 ? body : null))).result;
    };
    expect(await ask(LIMITS.partitions)).toMatchObject({ error: null, payload: { partitions: { total: LIMITS.partitions } } });
    expect(await ask(LIMITS.partitions + 1)).toMatchObject({ outcome: 'no_data', error: { code: 'too_large', params: { what: 'partitions' } } });
  });
  it('a name is never a key that looks like a number', () => {
    for (const name of ['0', '65536', '4294967294', '']) expect(key(name)).toMatch(/^\D/);
    expect(new Set(['a', '1', 'n:1', ':1'].map(key)).size).toBe(4);
  });
  it('the order of the partitions does not matter', async () => {
    const partitions = [{ id: 1, end: 7n }, { id: 0, end: 5n }];
    const value = { topics: { orders: partitions }, groups: { 'events-a': { offsets: [['orders', 0, 0n], ['orders', 1, 0n]] as const } } };
    expect((await run(value)).result).toMatchObject({ outcome: 'ok', payload: { groups: [{ lag: '12' }] } });
  });
  it('too many topics is a limit of the checker: no data', async () => {
    const many = Object.fromEntries(Array.from({ length: LIMITS.topics + 1 }, (_v, i) => [`t${i}`, []]));
    expect((await run({ topics: many })).result).toMatchObject({ outcome: 'no_data', error: { code: 'too_large', params: { what: 'topics' } } });
    expect((await run({ topics: many }, withOutcomes({ overLimit: 'fail' }))).result).toMatchObject({ outcome: 'fail' });
  });
});

describe('lag', () => {
  const orders = (end: bigint, start = 0n): Pick<FakeCluster, 'topics'> => ({ topics: { orders: [{ end, start }] } });
  const at = (offset: bigint, extra: Partial<FakeGroup> = {}): Pick<FakeCluster, 'groups'> => ({ groups: { 'events-a': { offsets: [['orders', 0, offset]], ...extra } } });
  const lag = async (value: Partial<FakeCluster>, change: Partial<KafkaRules> = {}, cfg: Cfg = {}) => find((await run(value, withRules(change), cfg)).result, 'lag');

  it('exactly at the threshold: the document says it fails, K1 says it passes', async () => {
    expect(await lag({ ...orders(5000n), ...at(1n) })).toMatchObject({ level: 'ok' });
    expect(await lag({ ...orders(5000n), ...at(0n) })).toMatchObject({ level: 'failed', reason: 'threshold', params: { max_lag: 5000, over: 1 } });
    expect(await lag({ ...orders(5000n), ...at(0n) }, { atThreshold: 'passes' })).toMatchObject({ level: 'ok' });
    expect(await lag({ ...orders(5001n), ...at(0n) }, { atThreshold: 'passes' })).toMatchObject({ level: 'failed' });
  });
  it('the second level of G2', async () => {
    expect(await lag({ ...orders(49_999n), ...at(0n) }, {}, { crit_lag: 50_000 })).toMatchObject({ level: 'warning' });
    expect(await lag({ ...orders(50_000n), ...at(0n) }, {}, { crit_lag: 50_000 })).toMatchObject({ level: 'critical' });
  });
  it('64-bit offsets are exact and travel as decimal text', async () => {
    const { result } = await run({ ...orders(2n ** 62n + 1n), ...at(2n ** 62n - 4999n + 1n) });
    expect(result).toMatchObject({ outcome: 'ok', payload: { groups: [{ group: 'events-a', lag: '4999', topics: [{ topic: 'orders', lag: '4999' }] }] } });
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
    ['only offsets -1', { ...orders(5n), ...at(-1n) }, 'no_offsets'],
    ['only an error instead of an offset', { ...orders(5n), groups: { 'events-a': { offsets: [['orders', 0, -1n, 7]] as const } } }, 'offset_error'],
    ['an offset that may not be read', { ...orders(5n), groups: { 'events-a': { offsets: [['orders', 0, -1n, 29]] as const } } }, 'topic_forbidden'],
    ['an end that may not be read', { topics: { orders: [{ end: 5n, offsetError: 29 }] }, ...at(5n) }, 'topic_forbidden'],
    ['a group without offsets', { ...orders(5n), groups: { 'events-a': { offsets: [] } } }, 'no_offsets'],
    ['a group that may not be read', { ...orders(5n), ...at(5n, { error: 30 }) }, 'forbidden'],
    ['a coordinator that moved', { ...orders(5n), ...at(5n, { error: 16 }) }, 'coordinator_error'],
    ['a topic that is not shown', { ...orders(5n), ...at(5n), hidden: ['orders'], topicErrors: { orders: 29 } }, 'topic_forbidden'],
    ['no group of the mask', { ...orders(5n), groups: { other: { offsets: [['orders', 0, 5n]] as const } } }, 'no_groups'],
  ])('%s: no data, named', async (_name, value, reason) => {
    expect(await lag(value)).toMatchObject({ level: 'no_data', reason });
  });
  it('nothing but what the lag needs is asked: no other large answer can take the lag of healthy groups away', async () => {
    // Found with DescribeGroups: the members of 50 ordinary groups are more than 4 MiB.
    const groups = Object.fromEntries(Array.from({ length: 50 }, (_v, i) => [`events-${i}`, { offsets: [['orders', 0, 0n]] as const }]));
    const other: Override = (f) => ([18, 3, 16, 9, 2].includes(f.key) ? null : { raw: tooLarge(f.correlationId) });
    const { result } = await run({ ...orders(999_999n), groups }, {}, {}, other);
    expect(reasons(result)).toEqual({ brokers: 'ok', leaders: 'ok', lag: 'threshold' });
    expect(result.outcome).toBe('fail');
  });
  it('no group of the mask is a failure when the caller says so (Q-59)', async () => {
    expect(await lag({ groups: {} }, { noGroups: 'fail' })).toMatchObject({ level: 'failed', reason: 'no_groups' });
  });
  it('what may not be read is a failure when the caller says so (Q-59), whatever other reason came first', async () => {
    const outcomes = { ...rules.outcomes, partlyDenied: 'fail' } as const;
    const groups = { 'events-a': { offsets: [] }, 'events-b': { error: 30, offsets: [] } };
    expect(await lag({ ...orders(5n), groups }, { outcomes })).toMatchObject({ level: 'failed', reason: 'forbidden' });
    expect(await lag({ ...orders(5n), groups })).toMatchObject({ level: 'no_data' });
  });
  it('an error of one offset is not a missing offset that counts from the start', async () => {
    const value = { topics: { orders: [{ end: 5n }, { end: 1_000_000n }] }, groups: { 'events-a': { offsets: [['orders', 0, 5n], ['orders', 1, 1_000_000n, 29]] as const } } };
    expect(await lag(value, { missingOffset: 'earliest' })).toMatchObject({ level: 'no_data', reason: 'topic_forbidden' });
  });
  it('an unknown part does not hide a known lag over the threshold', async () => {
    const value = { topics: { orders: [{ end: 9000n }, { leader: -1 }] }, ...at(0n) };
    expect(await lag(value)).toMatchObject({ level: 'failed', reason: 'threshold', params: { unknown_groups: 1 } });
  });
  it('a coordinator that closes the connection is not available', async () => {
    const value = { nodes: 2, ...orders(5n), groups: { 'events-a': { coordinator: 2, offsets: [['orders', 0, 5n]] as const } } };
    const { result } = await run(value, {}, (broker) => atLeast(broker, 2), (f, socket) => {
      if (f.key !== 9) return null;
      socket.destroy();
      return 'silent';
    });
    expect(reasons(result)).toMatchObject({ brokers: 'too_few', lag: 'coordinator_unavailable' });
  });
  it.each([
    ['of 256 characters', `events-${'x'.repeat(249)}`],
    ['that is not UTF-8', `events-${String.fromCharCode(0xfffd)}`],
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
  it('a deleted topic is left out', async () => {
    const groups = { 'events-a': { offsets: [['orders', 0, 5n], ['gone', 0, 1n]] as const } };
    const { result } = await run({ ...orders(5n), groups });
    expect(result).toMatchObject({ outcome: 'ok', payload: { groups: [{ deleted_topics: 1 }] } });
  });
  it('more topics than were asked about are no answer', async () => {
    const groups = { 'events-a': { offsets: [['orders', 0, 5n], ['gone', 0, 1n]] as const } };
    let asked = 0;
    const { result } = await run({ ...orders(5n), groups }, {}, {}, (f) => {
      if (f.key !== 3) return null;
      asked += 1;
      return asked === 1 ? null : bodies.metadata([], [['gone', 3, []], ['other', 3, []]]);
    });
    expect(reasons(result)).toMatchObject({ lag: 'bad_response' });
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
  it('an exact name that was found does not depend on the other brokers, one that was not does', async () => {
    const closed: Override = (f, socket) => {
      if (f.node !== 2) return null;
      socket.destroy();
      return 'silent';
    };
    const value = { nodes: 2, ...orders(5n), ...at(5n) };
    const ask = async (groups: string) => find((await run(value, {}, { groups }, closed)).result, 'lag');
    expect(await ask('events-a')).toMatchObject({ level: 'ok' });
    expect(await ask('events-*')).toMatchObject({ level: 'no_data', reason: 'connection_closed' });
    expect(await ask('nobody')).toMatchObject({ level: 'no_data', reason: 'connection_closed' });
    expect(await lag({ ...orders(5n), ...at(5n) }, {}, { groups: 'nobody' })).toMatchObject({ level: 'no_data', reason: 'no_groups' });
  });
  it('committed offsets are read before the ends of the logs', async () => {
    const { broker } = await run();
    const keys = broker.frames.map((f) => f.key);
    expect(keys.lastIndexOf(API.offsetFetch.key)).toBeLessThan(keys.indexOf(API.listOffsets.key));
  });
  it('the list of groups may not be read', async () => {
    expect(reasons((await run({}, {}, {}, (f) => (f.key === 16 ? bodies.listGroups([], 31) : null))).result)).toMatchObject({ lag: 'forbidden', brokers: 'ok' });
    expect(reasons((await run({}, {}, {}, (f) => (f.key === 16 ? bodies.listGroups([], 15) : null))).result)).toMatchObject({ lag: 'coordinator_loading' });
  });
  it('exactly the limit of groups is read, one more is too large: no data', async () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_v, i) => [`events-${i}`, { offsets: [['orders', 0, 5n]] as const }]));
    expect((await run({ ...orders(5n), groups: many(LIMITS.groups) })).result.outcome).toBe('ok');
    expect((await run({ ...orders(5n), groups: many(LIMITS.groups + 1) })).result).toMatchObject({ outcome: 'no_data', error: { code: 'too_large', params: { what: 'run', limit: 'groups' } } });
  });
  it('a mask that costs too much ends the run, it is not a property of a broker', async () => {
    const groups = Object.fromEntries(Array.from({ length: 2000 }, (_v, i) => [`${'a'.repeat(250)}${i}`, { offsets: [] }]));
    const { result } = await run({ groups }, {}, { groups: `*${'a'.repeat(120)}b` });
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'too_large', params: { what: 'run', limit: 'mask' } } });
  });
  it('the answers of all brokers and groups together are limited: the run ends, it does not fill the memory', async () => {
    const rows = Array.from({ length: 200_000 }, (_v, i) => ['orders', i, 1n] as const);
    const body = bodies.offsetFetch(rows);
    const groups = Object.fromEntries(Array.from({ length: 60 }, (_v, i) => [`events-${i}`, { offsets: [] }]));
    const { broker, result } = await run({ groups }, { timeoutMs: 20_000 }, {}, (f) => (f.key === 9 ? body : null));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'too_large', params: { what: 'run' } } });
    expect(broker.frames.filter((f) => f.key === 9).length).toBeLessThanOrEqual(Math.ceil(RUN_LIMITS.bytes / body.length) + LIMITS.parallel);
  });
  it('offsets of more partitions than one request takes', async () => {
    const n = LIMITS.batchPartitions + 5;
    const topics = { orders: Array.from({ length: n }, () => ({ end: 1n })) };
    const groups = { 'events-a': { offsets: Array.from({ length: n }, (_v, i) => ['orders', i, 0n] as const) } };
    expect((await run({ topics, groups })).result).toMatchObject({ payload: { groups: [{ lag: String(n) }] } });
  });
  it('offsets of a partition sent twice are a bad answer of that leader', async () => {
    const value = { topics: { orders: [{ end: 5n }, { end: 5n }] }, ...at(5n) };
    const answers = [
      [['orders', [[0, 0, 5n], [0, 0, 5n]]]],
      [['orders', [[0, 0, 5n]]], ['orders', [[0, 0, 5n]]]],
      // Nobody asked for these.
      [['orders', [[7, 0, 5n]]]],
      [['other', [[0, 0, 5n]]]],
      [['orders', [[0, 0, 5n], [1, 0, 5n], [2, 0, 5n]]]],
    ] as const;
    for (const answer of answers) {
      const { result } = await run(value, {}, {}, (f) => (f.key === 2 ? bodies.listOffsets(answer) : null));
      expect(reasons(result)).toMatchObject({ lag: 'leader_unavailable', brokers: 'too_few' });
    }
  });
  it('an answer without some of the partitions leaves them unknown', async () => {
    const value = { topics: { orders: [{ end: 5n }, { end: 5n }] }, groups: { 'events-a': { offsets: [['orders', 0, 5n], ['orders', 1, 5n]] as const } } };
    const { result } = await run(value, {}, {}, (f) => (f.key === 2 ? bodies.listOffsets([['orders', [[1, 0, 5n]]]]) : null));
    expect(result.payload).toMatchObject({ groups: [{ lag: '0', unknown: { offset_error: 1 } }] });
    expect(reasons(result)).toMatchObject({ lag: 'offset_error' });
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
  const login = `${user.name}:${user.password}`;
  const sasl = (mechanism: string) => ({ sasl: mechanism, auth: { secret: 'kafka-auth' } });

  it.each(['scram-sha-256', 'scram-sha-512'])('%s', async (mechanism) => {
    const { broker, result } = await run({ user }, { auth: login }, sasl(mechanism));
    expect(result.outcome).toBe('ok');
    // The password itself never leaves.
    expect(broker.frames.some((f) => f.body.includes(Buffer.from(user.password)))).toBe(false);
  });
  it('plain without TLS only when the caller allows it', async () => {
    const broker = await cluster({ user });
    const ask = (allowPlainWithoutTls: boolean) => runKafka(config(broker, sasl('plain')), options({ auth: login, ...withRules({ allowPlainWithoutTls }) }));
    expect(await ask(false)).toMatchObject({ outcome: 'no_data', error: { code: 'plaintext_refused' } });
    expect(broker.frames).toEqual([]);
    expect((await ask(true)).outcome).toBe('ok');
  });
  it.each(['scram-sha-256', 'scram-sha-512'])('%s without TLS only when the caller allows it', async (mechanism) => {
    const broker = await cluster({ user });
    const ask = (allowScramWithoutTls: boolean) => runKafka(config(broker, sasl(mechanism)), options({ auth: login, ...withRules({ allowScramWithoutTls, allowPlainWithoutTls: true }) }));
    expect(await ask(false)).toMatchObject({ outcome: 'no_data', error: { code: 'plaintext_refused' } });
    expect(broker.frames).toEqual([]);
    expect((await ask(true)).outcome).toBe('ok');
  });
  it('what is waiting to be hashed when the run is over is not hashed', async () => {
    let ended = false;
    const salted = new SaltedPasswords(() => ended);
    const work = Array.from({ length: 50 }, (_v, i) => salted.get('password', Buffer.from(`salt ${i}`), MAX_ITERATIONS, 'sha512').then(() => 'hashed', String));
    await work[0];
    ended = true;
    const results = await Promise.all(work);
    expect(results.filter((r) => r === 'hashed').length).toBeLessThanOrEqual(2);
    expect(results.at(-1)).toBe('CheckFailure: aborted');
  });
  it.each(['plain', 'scram-sha-256', 'scram-sha-512'])('%s: wrong password is a failure whatever the rules are (Q-59, T-422)', async (mechanism) => {
    for (const outcomes of [rules.outcomes, QUIET_OUTCOMES, STRICT]) {
      const extra = { auth: `${user.name}:wrong-password`, ...withRules({ allowPlainWithoutTls: true, outcomes }) };
      const { result } = await run({ user }, extra, sasl(mechanism));
      expect(result).toMatchObject({ outcome: 'fail', level: 'failed', error: { code: 'auth_failed', params: {} } });
      expect(JSON.stringify(result)).not.toMatch(/wrong|password|mon/);
    }
  });
  it('a caller that asks for a denial to be no data is refused', async () => {
    const extra = withRules({ allowPlainWithoutTls: true, outcomes: { ...QUIET_OUTCOMES, denied: 'no_data' } as unknown as OutcomeRules });
    const { result } = await run({ user }, { auth: `${user.name}:wrong-password`, ...extra }, sasl('plain'));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'options_invalid', params: { field: 'denied' } } });
  });
  it('wrong credentials are not offered to the other brokers', async () => {
    const [a, b] = [await cluster({ user }), await cluster({ user })];
    const result = await runKafka(config(a, { brokers: [...a.bootstrap, ...b.bootstrap], ...sasl('scram-sha-256') }), options({ auth: 'x:y' }));
    expect(result.error?.code).toBe('auth_failed');
    expect(b.frames).toEqual([]);
  });
  it.each([
    [MIN_ITERATIONS, undefined],
    [MAX_ITERATIONS, undefined],
    [MIN_ITERATIONS - 1, 'bad_response'],
    [MAX_ITERATIONS + 1, 'bad_response'],
    [2_147_483_647, 'bad_response'],
    [9_999_999_999, 'bad_response'],
  ])('%i iterations', async (iterations, code) => {
    // Above the limit the fake never hashes either: it waits for a proof that must not come.
    const { broker, result } = await run({ user, scram: { iterations } }, { auth: login }, sasl('scram-sha-256'));
    expect(result.error?.code).toBe(code);
    if (code !== undefined) expect(broker.frames.filter((f) => f.key === API.saslAuthenticate.key)).toHaveLength(1);
  });
  it('a server that does not know the password is not believed', async () => {
    // 32 bytes: for SHA-256 only the content is wrong, for SHA-512 the length as well.
    for (const mechanism of ['scram-sha-256', 'scram-sha-512']) {
      const { broker, result } = await run({ user, scram: { wrongSignature: true } }, { auth: login }, sasl(mechanism));
      expect(result).toMatchObject({ outcome: 'fail', error: { code: 'bad_response', params: { what: 'sasl' } } });
      expect(broker.frames.some((f) => f.key === API.metadata.key)).toBe(false);
    }
  });
  it.each(['other', 'same'] as const)('a nonce that does not continue ours (%s) is refused before the proof', async (nonce) => {
    const { broker, result } = await run({ user, scram: { nonce } }, { auth: login }, sasl('scram-sha-256'));
    expect(result.error?.code).toBe('bad_response');
    expect(broker.frames.filter((f) => f.key === API.saslAuthenticate.key)).toHaveLength(1);
  });
  it.each(['', 'r=,s=,i=', 'r=abc', 'e=other-error', 'x'.repeat(9000), 'm=ext,r=a,s=YWJj,i=4096'])('the first answer of the server %#', async (text) => {
    const answer: Override = (f) => (f.key === 36 ? bodies.saslAuthenticate(0, Buffer.from(text)) : null);
    expect((await run({ user }, { auth: login }, sasl('scram-sha-256'), answer)).result.error?.code).toBe('bad_response');
  });
  it('a mechanism the broker does not have', async () => {
    const { result } = await run({ user }, { auth: login }, sasl('scram-sha-256'), (f) => (f.key === 17 ? bodies.saslHandshake(33) : null));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'unsupported', params: { what: 'sasl' } } });
    const loud = await run({ user }, { auth: login, ...withOutcomes({ unsupported: 'fail' }) }, sasl('scram-sha-256'), (f) => (f.key === 17 ? bodies.saslHandshake(33) : null));
    expect(loud.result.outcome).toBe('fail');
  });
  it('a broker that wants a login, and the check has none', async () => {
    expect((await run({ user })).result).toMatchObject({ outcome: 'fail', error: { code: 'connection_closed' } });
  });
  it('a group named like the password is not shown', async () => {
    const groups = { [`events-${user.password}`]: { offsets: [['orders', 0, 0n]] as const } };
    const { result } = await run({ user, groups }, { auth: login }, sasl('scram-sha-256'));
    expect(result.payload).toMatchObject({ groups: [{ group: null }] });
    expect(JSON.stringify(result)).not.toContain(user.password);
  });
});

describe('TLS', () => {
  const certificate = testCertificate({ dns: ['b1'] });
  const plain = { tls: true, sasl: 'plain', auth: { secret: 'a' } };
  it.each([
    ['the CA the config names', certificate.cert, undefined],
    ['another CA', testCertificate({ dns: ['b1'] }).cert, 'tls_verify_failed'],
    ['the built-in roots', null, 'tls_verify_failed'],
  ])('%s', async (_name, ca, code) => {
    const broker = await cluster({ user: { name: 'u', password: 'p' } }, undefined, certificate);
    const result = await runKafka(config(broker, { ...plain, ...(ca === null ? {} : { ca: { secret: 'kafka-ca' } }) }), options({ ca, auth: LOGIN }));
    expect(result.error?.code).toBe(code);
    if (code !== undefined) expect(broker.frames).toEqual([]);
  });
  it('a broker that speaks TLS, and a config without it: not a broker that works', async () => {
    const broker = await cluster({}, undefined, certificate);
    expect((await runKafka(config(broker), options())).outcome).toBe('fail');
  });
  it('a broker advertised under a name that is not in its certificate gets no password', async () => {
    const broker = await cluster({ user: { name: 'u', password: 'p' }, advertised: (_n, port) => ({ host: 'evil', port }) }, undefined, certificate);
    const result = await runKafka(config(broker, { ...plain, ca: { secret: 'kafka-ca' } }), options({ ca: certificate.cert, auth: LOGIN }));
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
    const ask = async (body: Buffer) => (await run({}, {}, {}, (f) => (f.key === 18 ? body : null))).result;
    expect((await ask(bodies.apiVersions(undefined, 35))).error).toMatchObject({ code: 'unsupported' });
    // Not a question of versions: in doubt it is a failure.
    expect(await ask(bodies.apiVersions(undefined, -1))).toMatchObject({ outcome: 'fail', error: { code: 'bad_response' } });
    expect(await ask(bodies.apiVersions([]))).toMatchObject({ outcome: 'fail', error: { code: 'bad_response' } });
  });
  const raw = (make: (id: number) => Buffer): Override => (f) => (f.key === 18 ? { raw: make(f.correlationId) } : null);
  it.each([
    ['another correlation id', raw((id) => response(id + 1, bodies.apiVersions())), 'bad_response'],
    ['a frame of size 0', raw(() => new Writer().int32(0).done()), 'bad_response'],
    ['a frame of size 3', raw(() => new Writer().int32(3).int32(0).done()), 'bad_response'],
    ['an answer without a body', raw((id) => new Writer().int32(4).int32(id).done()), 'bad_response'],
    ['a negative size', raw(() => new Writer().int32(-1).done()), 'bad_response'],
    ['a size over the limit', raw((id) => new Writer().int32(MAX_FRAME_BYTES + 1).int32(id).done()), 'bad_response'],
    ['a first answer that is larger than any broker sends', raw((id) => new Writer().int32(MAX_HANDSHAKE_BYTES + 1).int32(id).done()), 'bad_response'],
    ['a second frame nobody asked for', raw((id) => Buffer.concat([response(id, bodies.apiVersions()), response(id + 1, Buffer.alloc(4))])), 'bad_response'],
    ['an HTTP server', raw(() => Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n')), 'bad_response'],
    ['an SMTP server', raw(() => Buffer.from('220 mail ready\r\n')), 'bad_response'],
    ['an SSH server', raw(() => Buffer.from('SSH-2.0-OpenSSH_9.6\r\n')), 'bad_response'],
    ['a TLS alert', raw(() => Buffer.from([0x15, 3, 3, 0, 2, 2, 70, 0])), 'bad_response'],
  ])('%s: a failure of the target, no limit of the checker and no question of versions', async (_name, override, code) => {
    const { result } = await run({}, {}, {}, override);
    expect(result).toMatchObject({ outcome: 'fail', error: { code } });
  });
  it('a frame in more pieces than any network makes is given up long before its end', async () => {
    const net = await import('node:net');
    // Not connected to anything: what it receives comes from here.
    const socket = new net.Socket();
    vi.spyOn(socket, 'write').mockReturnValue(true);
    const connection = new KafkaConnection(socket, new Budget(), noTurn);
    const answer = connection.call(metadata, null).then(() => 'answered', (e: unknown) => (e instanceof CheckFailure ? e.params.what : 'other'));
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    socket.emit('data', new Writer().int32(MAX_FRAME_BYTES).int32(1).done());
    for (let i = 1; i < MAX_CHUNKS; i += 1) socket.emit('data', Buffer.from([0]));
    expect(connection.failed).toBe(false);
    socket.emit('data', Buffer.from([0]));
    expect([connection.failed, await answer]).toEqual([true, 'chunks']);
  });
  it('a first answer exactly at the limit is read', async () => {
    const extra = (MAX_HANDSHAKE_BYTES - 4 - bodies.apiVersions().length) / 6;
    const versions = [...Object.values(API).map((a) => [a.key, 0, 99] as const), [0, 0, 9] as const, [1, 0, 13] as const];
    const body = bodies.apiVersions([...versions, ...Array.from({ length: Math.floor(extra) }, () => [0, 0, 1] as const)]);
    expect(body.length + 4).toBeGreaterThan(MAX_HANDSHAKE_BYTES - 6);
    expect((await run({}, {}, {}, (f) => (f.key === 18 ? body : null))).result.outcome).toBe('ok');
  });
  it('a mechanism the broker answers about with another error is a failure', async () => {
    const extra = { auth: LOGIN };
    const { result } = await run({}, extra, { sasl: 'scram-sha-256', auth: { secret: 'a' } }, (f) => (f.key === 17 ? bodies.saslHandshake(-1) : null));
    expect(result).toMatchObject({ outcome: 'fail', error: { code: 'bad_response' } });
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
      const connection = new KafkaConnection(socket, new Budget(), noTurn);
      const call = () => connection.call(apiVersions, null).then(() => 'answered', String);
      return [await call(), await call(), connection.failed];
    });
    expect(result).toEqual(['CheckFailure: bad_response', 'CheckFailure: bad_response', true]);
    expect(sockets.map((s) => s.destroyed)).toEqual([true]);
  });
  it('every frame is charged to the run before it is stored, and every answer waits for its turn', async () => {
    const broker = await cluster();
    const net = await import('node:net');
    const open = async (budget: Budget, turn: () => Promise<void>): Promise<[KafkaConnection, () => void]> => {
      const socket = net.connect(broker.ports[0] ?? 0, '127.0.0.1');
      await new Promise((resolve) => socket.once('connect', resolve));
      return [new KafkaConnection(socket, budget, turn), () => void socket.destroy()];
    };
    const size = bodies.apiVersions().length + 4;
    let turns = 0;
    const turn = (): Promise<void> => {
      turns += 1;
      return Promise.resolve();
    };
    const [connection, close] = await open(new Budget({ bytes: 2 * size, elements: 1000 }), turn);
    const call = () => connection.call(apiVersions, null).then(() => 'answered', (e: unknown) => (e instanceof CheckFailure ? e.params.what : 'other'));
    expect([await call(), await call(), await call()]).toEqual(['answered', 'answered', 'run']);
    expect(turns).toBe(2);
    close();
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
  const cases: readonly (readonly [string, Partial<KafkaOptions>, object, Override])[] = [
    ['an approval that ignores its signal', { approve: () => new Promise(() => undefined) }, {}, () => null],
    ['versions', {}, {}, silentAt(18)],
    ['login', { auth: LOGIN },{ sasl: 'scram-sha-256', auth: { secret: 'a' } }, silentAt(36)],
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
  it.each([2, 9, 16])('request %i is never answered: the run ends inside its time', async (key) => {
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
