// The codec against kafkajs 2.2.4 as an independent reference: its encoder for our requests, its decoder for the answers.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { CheckFailure } from '../node/shared/failure.ts';
import { corrupt, random } from '../node/shared/testing/server.ts';
import { bodies } from './testing/broker.ts';
import type { Call } from './wire.ts';
import {
  type API,
  MAX_ELEMENTS,
  Writer,
  apiVersions,
  describeGroups,
  findCoordinator,
  frame,
  listGroups,
  listOffsets,
  metadata,
  offsetFetch,
  saslAuthenticate,
  saslHandshake,
} from './wire.ts';

const require = createRequire(import.meta.url);
interface Request {
  readonly apiKey: number;
  readonly apiVersion: number;
  encode(): Promise<{ readonly buffer: Buffer }>;
}
const request = (name: string, version: number, args?: object): Request => (require(`kafkajs/src/protocol/requests/${name}/v${version}/request`) as (a?: object) => Request)(args);
const decode = (name: string, version: number, body: Buffer): Promise<unknown> =>
  (require(`kafkajs/src/protocol/requests/${name}/v${version}/response`) as { decode(b: Buffer): Promise<unknown> }).decode(body);

const I64 = [0n, 1n, -1n, 2n ** 31n, 2n ** 53n, 2n ** 53n + 1n, 2n ** 63n - 1n, -(2n ** 63n)];
const topics = [{ topic: 'a', partitions: [0, 1, 7] }, { topic: 'b.c_d-e', partitions: [2] }];

it('the deep paths used here were written for exactly this version of kafkajs', () => {
  const manifest = JSON.parse(readFileSync(require.resolve('kafkajs/package.json'), 'utf8')) as { version: string };
  expect(manifest.version).toBe('2.2.4');
});

describe('requests are those of kafkajs, byte by byte', () => {
  const mapped = topics.map((t) => ({ topic: t.topic, partitions: t.partitions.map((partition) => ({ partition, timestamp: -1 })) }));
  const earliest = topics.map((t) => ({ topic: t.topic, partitions: t.partitions.map((partition) => ({ partition, timestamp: -2 })) }));
  const cases: readonly (readonly [string, keyof typeof API, Buffer, Request])[] = [
    ['api versions', 'apiVersions', apiVersions.request(null), request('apiVersions', 0)],
    ['sasl handshake', 'saslHandshake', saslHandshake.request('SCRAM-SHA-512'), request('saslHandshake', 1, { mechanism: 'SCRAM-SHA-512' })],
    ['sasl bytes', 'saslAuthenticate', saslAuthenticate.request(Buffer.from('\0u\0пароль')), request('saslAuthenticate', 0, { authBytes: new Writer().bytes(Buffer.from('\0u\0пароль')).done() })],
    ['all topics', 'metadata', metadata.request(null), request('metadata', 5, { topics: [], allowAutoTopicCreation: false })],
    ['named topics', 'metadata', metadata.request(['a', 'b']), request('metadata', 5, { topics: ['a', 'b'], allowAutoTopicCreation: false })],
    ['groups', 'listGroups', listGroups.request(null), request('listGroups', 1)],
    ['group states', 'describeGroups', describeGroups.request(['g1', 'группа']), request('describeGroups', 1, { groupIds: ['g1', 'группа'] })],
    ['coordinator', 'findCoordinator', findCoordinator.request('g1'), request('findCoordinator', 1, { coordinatorKey: 'g1', coordinatorType: 0 })],
    ['committed offsets of all topics', 'offsetFetch', offsetFetch.request('g1'), request('offsetFetch', 3, { groupId: 'g1', topics: [] })],
    ['ends', 'listOffsets', listOffsets.request({ kind: 'latest', topics }), request('listOffsets', 2, { replicaId: -1, isolationLevel: 0, topics: mapped })],
    ['starts', 'listOffsets', listOffsets.request({ kind: 'earliest', topics }), request('listOffsets', 2, { replicaId: -1, isolationLevel: 0, topics: earliest })],
  ];
  it.each(cases)('%s', async (_name, api, body, reference) => {
    const whole = require('kafkajs/src/protocol/request') as (r: object) => Promise<{ buffer: Buffer }>;
    const encoded = await whole({ correlationId: 77, clientId: 'dozor', request: reference });
    expect(frame(api, 77, body).toString('hex')).toBe(encoded.buffer.toString('hex'));
  });
  it('asking about topics never allows the broker to create them', () => {
    for (const names of [null, ['a']]) expect(metadata.request(names).at(-1)).toBe(0);
  });
});

describe('answers are read like kafkajs reads them', () => {
  it('api versions', async () => {
    const body = bodies.apiVersions([[3, 0, 12], [18, 0, 3]]);
    expect(apiVersions.read(body)).toEqual({ error: 0, apis: [{ key: 3, min: 0, max: 12 }, { key: 18, min: 0, max: 3 }] });
    expect(await decode('apiVersions', 0, body)).toMatchObject({ apiVersions: [{ apiKey: 3, minVersion: 0, maxVersion: 12 }, { apiKey: 18 }] });
  });
  it('sasl', async () => {
    expect(saslHandshake.read(bodies.saslHandshake(0))).toEqual({ error: 0, mechanisms: ['PLAIN', 'SCRAM-SHA-256', 'SCRAM-SHA-512'] });
    expect(await decode('saslHandshake', 1, bodies.saslHandshake(0))).toMatchObject({ enabledMechanisms: ['PLAIN', 'SCRAM-SHA-256', 'SCRAM-SHA-512'] });
    const body = bodies.saslAuthenticate(0, Buffer.from('v=x'));
    expect(saslAuthenticate.read(body)).toEqual({ error: 0, bytes: Buffer.from('v=x') });
    expect(await decode('saslAuthenticate', 0, body)).toMatchObject({ errorCode: 0, errorMessage: null, authBytes: Buffer.from('\0\0\0\x03v=x') });
    expect(saslAuthenticate.read(new Writer().int16(58).int16(-1).int32(-1).done())).toEqual({ error: 58, bytes: Buffer.alloc(0) });
  });
  it('metadata', async () => {
    const body = bodies.metadata(
      [{ nodeId: 1, host: 'b1', port: 9092 }, { nodeId: 2, host: 'b2', port: 9093 }],
      [
        ['a', 0, [{ leader: 1, replicas: [1, 2], isr: [1] }, { error: 5, leader: -1, replicas: [1, 2], isr: [] }]],
        ['b', 3, []],
      ],
    );
    const own = metadata.read(body);
    expect(own).toEqual({
      brokers: [{ nodeId: 1, host: 'b1', port: 9092 }, { nodeId: 2, host: 'b2', port: 9093 }],
      topics: [
        { error: 0, topic: 'a', partitions: [{ error: 0, partition: 0, leader: 1, replicas: [1, 2], isr: [1] }, { error: 5, partition: 1, leader: -1, replicas: [1, 2], isr: [] }] },
        { error: 3, topic: 'b', partitions: [] },
      ],
    });
    expect(await decode('metadata', 5, body)).toMatchObject({
      brokers: own.brokers,
      topicMetadata: own.topics.map((t) => ({
        topicErrorCode: t.error,
        topic: t.topic,
        partitionMetadata: t.partitions.map((p) => ({ partitionErrorCode: p.error, partitionId: p.partition, leader: p.leader, replicas: p.replicas, isr: p.isr })),
      })),
    });
  });
  it('groups', async () => {
    const list = bodies.listGroups([['g1', 'consumer'], ['группа', '']]);
    expect(listGroups.read(list)).toEqual({ error: 0, groups: [{ groupId: 'g1', protocolType: 'consumer' }, { groupId: 'группа', protocolType: '' }] });
    expect(await decode('listGroups', 1, list)).toMatchObject({ groups: listGroups.read(list).groups });
    const states = bodies.describeGroups([['g1', 'Stable', 0], ['g2', 'Empty', 0]]);
    expect(describeGroups.read(states)).toEqual({ groups: [{ error: 0, groupId: 'g1', state: 'Stable' }, { error: 0, groupId: 'g2', state: 'Empty' }] });
    expect(await decode('describeGroups', 1, states)).toMatchObject({ groups: [{ groupId: 'g1', state: 'Stable' }, { groupId: 'g2', state: 'Empty' }] });
    expect(findCoordinator.read(bodies.findCoordinator(0, 7))).toEqual({ error: 0, nodeId: 7 });
    expect(await decode('findCoordinator', 1, bodies.findCoordinator(0, 7))).toMatchObject({ errorCode: 0, coordinator: { nodeId: 7 } });
  });
  it.each(I64)('offset %s is exact', async (value) => {
    const fetch = bodies.offsetFetch([['a', 3, value, 1]], 16);
    expect(offsetFetch.read(fetch)).toEqual({ error: 16, offsets: [{ topic: 'a', partition: 3, offset: value, error: 1 }] });
    expect(await decode('offsetFetch', 3, fetch)).toMatchObject({ errorCode: 16, responses: [{ topic: 'a', partitions: [{ partition: 3, offset: String(value), errorCode: 1 }] }] });
    const list = bodies.listOffsets([['a', [[3, 6, value]]]]);
    expect(listOffsets.read(list)).toEqual([{ topic: 'a', partition: 3, error: 6, offset: value }]);
    expect(await decode('listOffsets', 2, list)).toMatchObject({ responses: [{ topic: 'a', partitions: [{ partition: 3, errorCode: 6, offset: String(value) }] }] });
  });
});

describe('malformed answers', () => {
  const code = (call: Call<never, unknown>, body: Buffer): string => {
    try {
      call.read(body);
    } catch (error) {
      if (error instanceof CheckFailure) return error.code;
      throw error;
    }
    return 'ok';
  };
  const good: readonly (readonly [Call<never, unknown>, Buffer])[] = [
    [apiVersions, bodies.apiVersions()],
    [saslHandshake, bodies.saslHandshake(0)],
    [saslAuthenticate, bodies.saslAuthenticate(58, Buffer.from('abc'))],
    [metadata, bodies.metadata([{ nodeId: 1, host: 'b', port: 1 }], [['a', 0, [{ replicas: [1, 2] }, {}]]])],
    [listGroups, bodies.listGroups([['g', 'consumer']])],
    [describeGroups, bodies.describeGroups([['g', 'Stable', 0]])],
    [findCoordinator, bodies.findCoordinator(0, 1)],
    [offsetFetch, bodies.offsetFetch([['a', 0, 1n]])],
    [listOffsets, bodies.listOffsets([['a', [[0, 0, 1n]]]])],
  ];
  it.each(good.map(([call, body]) => [call.api, call, body] as const))('%s: every shorter body and every longer one is refused', (_api, call, body) => {
    expect(code(call, body)).toBe('ok');
    for (let n = 0; n < body.length; n += 1) expect(code(call, body.subarray(0, n)), `cut to ${n}`).toBe('bad_response');
    expect(code(call, Buffer.concat([body, Buffer.from([0])]))).toBe('bad_response');
  });
  it.each(good.map(([call, body]) => [call.api, call, body] as const))('%s: changed bytes end in a value or a typed failure', (_api, call, body) => {
    const pick = random(73);
    for (let i = 0; i < 3000; i += 1) expect(['ok', 'bad_response', 'too_large']).toContain(code(call, corrupt(body, pick)));
  });
  it.each([-2147483648, -2, -1, 2147483647, 1_000_000])('an array of %i elements is refused before it is built', (count) => {
    expect(code(listGroups, new Writer().int32(0).int16(0).int32(count).done())).toBe('bad_response');
    expect(code(metadata, new Writer().int32(0).int32(count).done())).toBe('bad_response');
  });
  it.each([-2, -32768, 5])('a text of %i bytes is refused', (size) => {
    expect(code(listGroups, new Writer().int32(0).int16(0).int32(1).int16(size).int16(0).done())).toBe('bad_response');
  });
  it('a text that must be there cannot be null', () => expect(code(listGroups, new Writer().int32(0).int16(0).int32(1).int16(-1).int16(0).done())).toBe('bad_response'));
  it('the elements of all arrays together are limited, exactly', () => {
    const body = (n: number): Buffer => Buffer.concat([new Writer().int16(0).int32(n).done(), Buffer.alloc(n * 2)]);
    expect(code(saslHandshake, body(MAX_ELEMENTS))).toBe('ok');
    expect(code(saslHandshake, body(MAX_ELEMENTS + 1))).toBe('too_large');
  });
});
