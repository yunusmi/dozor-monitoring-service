// Test code only, run by hostile.test.ts in a process of its own: changed, truncated and hostile frames against runKafka.
import { Monitor } from '../../node/shared/testing/monitor.ts';
import { corrupt, listen, loopback, random } from '../../node/shared/testing/server.ts';
import { runKafka } from '../kafka.ts';
import { MAX_FRAME_BYTES, Writer } from '../wire.ts';
import type { FakeCluster, Override } from './broker.ts';
import { bodies, kafka, response } from './broker.ts';

const monitor = new Monitor();
const seed = Number(process.env.SEED ?? '1');
const pick = random(seed);
const user = { name: 'mon', password: 'secret-of-the-check' };

const check = async (bootstrap: readonly string[], timeoutMs: number, sasl: boolean) => {
  const result = await runKafka(
    { brokers: bootstrap, groups: '*', max_lag: 5000, ...(sasl ? { sasl: 'scram-sha-256', auth: { secret: 'a' } } : {}) },
    {
      timeoutMs,
      approve: loopback().approve,
      tls: null,
      credentials: sasl ? { username: user.name, password: user.password } : null,
      rules: {
        minBrokers: 1,
        atThreshold: 'fails',
        criticalLag: null,
        underReplicated: 'fail',
        expiredOffsets: 'count',
        missingOffset: 'no_data',
        groupsWithoutOffsets: 'no_data',
        authWithoutSasl: 'refuse',
        allowPlainWithoutTls: false,
        onDenied: 'fail',
      },
    },
  );
  if (JSON.stringify(result).includes(user.password)) monitor.note('password in the result');
  return result;
};

const normal: FakeCluster = {
  nodes: 2,
  topics: { orders: [{ end: 100n, replicas: [1, 2] }, { end: 50n, leader: 2 }], mail: [{ end: 5n }] },
  groups: { 'events-a': { offsets: [['orders', 0, 90n], ['orders', 1, 50n]] }, 'events-b': { coordinator: 2, offsets: [['mail', 0, 5n]] } },
  user,
};

// ---- seeded: one answer of the run is changed, every kind in turn ----
const KEYS = [18, 17, 36, 3, 16, 15, 9, 2];
let target = 0;
let mode = 0;
const fuzz: Override = (frame, socket) => {
  if (frame.key !== target || pick(3) === 0) return null;
  // The answer of the fake, changed in the body or with its header.
  const body = fakeBody(frame.key);
  if (mode === 0) return corrupt(body, pick);
  if (mode === 1) return { raw: corrupt(response(frame.correlationId, body), pick) };
  if (mode === 2) {
    const bytes = response(frame.correlationId, body);
    socket.end(bytes.subarray(0, pick(bytes.length)));
    return 'silent';
  }
  if (mode === 3) {
    socket.write(response(frame.correlationId, body).subarray(0, 4 + pick(8)), () => socket.resetAndDestroy());
    return 'silent';
  }
  const noise = Buffer.alloc(pick(64));
  noise.forEach((_b, i) => (noise[i] = pick(256)));
  return { raw: noise };
};
function fakeBody(key: number): Buffer {
  if (key === 18) return bodies.apiVersions();
  if (key === 17) return bodies.saslHandshake(0);
  if (key === 36) return bodies.saslAuthenticate(0, Buffer.from('r=abc,s=YWJj,i=4096'));
  if (key === 3) return bodies.metadata([{ nodeId: 1, host: 'b1', port: ports[0] ?? 1 }, { nodeId: 2, host: 'b2', port: ports[1] ?? 1 }], [['orders', 0, [{ replicas: [1, 2] }, { leader: 2 }]]]);
  if (key === 16) return bodies.listGroups([['events-a', 'consumer']]);
  if (key === 15) return bodies.describeGroups([['events-a', 'Stable', 0]]);
  if (key === 9) return bodies.offsetFetch([['orders', 0, 90n]]);
  return bodies.listOffsets([['orders', [[0, 0, 100n], [1, 0, 50n]]]]);
}
let ports: readonly number[] = [];
const fuzzed = await kafka(normal, fuzz);
ports = fuzzed.ports;
for (let i = 0; i < 800; i += 1) {
  target = KEYS[i % KEYS.length] ?? 18;
  mode = pick(5);
  await monitor.run(`seed ${seed} case ${i} key ${target} mode ${mode}`, () => check(fuzzed.bootstrap, 200, true));
}
await fuzzed.close();

// ---- frames that are valid and as large or as small-grained as the limits allow ----
const zeros = (n: number): Buffer => Buffer.alloc(n);
const count = (n: number): Buffer => new Writer().int32(n).done();
const large: readonly (readonly [string, number, Buffer])[] = [
  ['a list of two billion', 16, Buffer.concat([zeros(6), count(2_147_483_647)])],
  ['as many empty groups as fit', 16, Buffer.concat([zeros(6), count(699_999), zeros(699_999 * 4)])],
  ['as many empty topics as fit', 3, Buffer.concat([zeros(4), count(0), Buffer.from([0xff, 0xff]), zeros(4), count(460_000), zeros(460_000 * 9)])],
  ['as many empty partitions as fit', 3, Buffer.concat([zeros(4), count(0), Buffer.from([0xff, 0xff]), zeros(4), count(1), zeros(5), count(190_000), zeros(190_000 * 22)])],
  ['a full frame of one group', 15, Buffer.concat([zeros(4), count(1), zeros(10), count(290_000), zeros(290_000 * 14)])],
  ['offsets', 9, Buffer.concat([zeros(4), count(1), zeros(2), count(260_000), zeros(260_000 * 16), zeros(2)])],
  ['versions', 18, Buffer.concat([zeros(2), count(690_000), zeros(690_000 * 6)])],
];
for (const [name, key, body] of large) {
  const cluster = await kafka({ ...normal, nodes: 1, topics: { mail: [{ end: 1n }] }, groups: { g: { offsets: [['mail', 0, 1n]] } }, user: undefined }, (f) => (f.key === key ? body : null));
  await monitor.run(name, () => check(cluster.bootstrap, 8000, false));
  await cluster.close();
}
const huge = new Map<string, Override>([
  ['a size without content', () => ({ raw: new Writer().int32(MAX_FRAME_BYTES).done() })],
  [
    'single bytes',
    (_f, socket) => {
      socket.setNoDelay(true);
      socket.write(new Writer().int32(MAX_FRAME_BYTES).done());
      const more = (): void => {
        for (let i = 0; i < 200 && !socket.destroyed; i += 1) socket.write(Buffer.from([0]));
        if (!socket.destroyed) setImmediate(more);
      };
      more();
      return 'silent';
    },
  ],
  [
    'an endless stream of answers',
    (f, socket) => {
      const bytes = response(f.correlationId, bodies.apiVersions());
      const more = (): void => {
        while (!socket.destroyed && socket.write(bytes));
      };
      socket.on('drain', more);
      more();
      return 'silent';
    },
  ],
]);
for (const [name, override] of huge) {
  const cluster = await kafka({ ...normal, nodes: 1 }, override);
  await monitor.run(name, () => check(cluster.bootstrap, 800, false));
  await cluster.close();
}

// ---- a hundred brokers that are all silent, and SCRAM with the most iterations ----
const silent = await listen(() => undefined);
const many = await kafka({ ...normal, nodes: 1, user: undefined }, (f) =>
  f.key === 3 ? bodies.metadata(Array.from({ length: 100 }, (_v, i) => ({ nodeId: i, host: `b${i}`, port: silent.port })), []) : null,
);
await monitor.run('a hundred silent brokers', () => check(many.bootstrap, 600, false));
await many.close();
await silent.close();
const slow = await kafka({ ...normal, scram: { iterations: 2_147_483_647 } });
await monitor.run('two billion iterations', () => check(slow.bootstrap, 3000, true));
await slow.close();
monitor.report();
