// Test code only: a Kafka cluster in this process that answers the requests of the check. Its answers are compared with
// the decoder of kafkajs in wire.test.ts, so it is not just the mirror of the code under test.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import type net from 'node:net';
import { listen } from '../../node/shared/testing/server.ts';
import type { TestServer } from '../../node/shared/testing/server.ts';
import type { TestCertificate } from '../../node/shared/testing/x509.ts';
import { API, Writer } from '../wire.ts';

export const KAFKA_SAMPLE = { brokers: ['k1:9092', 'k2:9092'], sasl: 'plain', auth: { secret: 'kafka-auth' }, groups: 'events-*', max_lag: 5000 };

export interface FakePartition {
  /** Its number when it is not its position. */
  readonly id?: number;
  readonly error?: number;
  readonly leader?: number;
  readonly replicas?: readonly number[];
  readonly isr?: readonly number[];
  readonly start?: bigint;
  readonly end?: bigint;
  readonly offsetError?: number;
}
export interface FakeGroup {
  readonly type?: string;
  readonly state?: string;
  readonly coordinator?: number;
  readonly error?: number;
  readonly offsets: readonly (readonly [topic: string, partition: number, offset: bigint, error?: number])[];
}
export interface FakeCluster {
  readonly topics: Readonly<Record<string, readonly FakePartition[]>>;
  readonly groups: Readonly<Record<string, FakeGroup>>;
  /** Errors of topics, also of those that are not in the list of all topics. */
  readonly topicErrors?: Readonly<Record<string, number>>;
  readonly hidden?: readonly string[];
  readonly nodes?: number;
  readonly user?: { readonly name: string; readonly password: string } | undefined;
  readonly scram?: { readonly iterations?: number; readonly wrongSignature?: boolean; readonly nonce?: 'other' | 'same' };
  readonly versions?: readonly (readonly [key: number, min: number, max: number])[];
  /** What the brokers say about themselves instead of the truth. */
  readonly advertised?: (nodeId: number, port: number) => { readonly host: string; readonly port: number };
}

export interface Frame {
  readonly key: number;
  readonly version: number;
  readonly correlationId: number;
  readonly client: string;
  readonly body: Buffer;
  readonly node: number;
}

/** null: the default answer; bytes: the body of the answer; `raw`: sent as it is; `silent`: nothing. */
export type Override = (frame: Frame, socket: net.Socket) => Buffer | { readonly raw: Buffer } | 'silent' | null;

/** `body` with the header of an answer. */
export function response(correlationId: number, body: Buffer): Buffer {
  return Buffer.concat([new Writer().int32(body.length + 4).int32(correlationId).done(), body]);
}

const ALL_VERSIONS = [...Object.values(API).map((a) => [a.key, 0, 99] as const), [0, 0, 9] as const, [1, 0, 13] as const];

export const bodies = {
  apiVersions: (versions: readonly (readonly [number, number, number])[] = ALL_VERSIONS, error = 0): Buffer =>
    new Writer().int16(error).array(versions, (w, [key, min, max]) => w.int16(key).int16(min).int16(max)).done(),
  saslHandshake: (error: number): Buffer => new Writer().int16(error).array(['PLAIN', 'SCRAM-SHA-256', 'SCRAM-SHA-512'], (w, m) => w.string(m)).done(),
  saslAuthenticate: (error: number, bytes: Buffer): Buffer => {
    const writer = new Writer().int16(error);
    return (error === 0 ? writer.int16(-1) : writer.string('password of the user is wrong')).bytes(bytes).done();
  },
  metadata: (brokers: readonly { nodeId: number; host: string; port: number }[], topics: readonly (readonly [string, number, readonly FakePartition[]])[]): Buffer =>
    new Writer()
      // Throttle time, rack and offline replicas are not empty: a wrong size of one of them would show.
      .int32(250)
      .array(brokers, (w, b, i) => (i % 2 === 0 ? w.int32(b.nodeId).string(b.host).int32(b.port).string('rack-a') : w.int32(b.nodeId).string(b.host).int32(b.port).int16(-1)))
      .string('cluster')
      .int32(1)
      .array(topics, (w, [name, error, partitions]) => {
        w.int16(error).string(name).int8(0);
        w.array(partitions, (p, value, index) => {
          const replicas = value.replicas ?? [1];
          p.int16(value.error ?? 0)
            .int32(value.id ?? index)
            .int32(value.leader ?? 1)
            .array(replicas, (x, id) => x.int32(id))
            .array(value.isr ?? replicas, (x, id) => x.int32(id))
            .array(index % 2 === 0 ? [8, 9] : [], (x, id) => x.int32(id));
        });
      })
      .done(),
  listGroups: (groups: readonly (readonly [string, string])[], error = 0): Buffer =>
    new Writer().int32(250).int16(error).array(groups, (w, [id, type]) => w.string(id).string(type)).done(),
  describeGroups: (groups: readonly (readonly [string, string, number])[]): Buffer =>
    new Writer()
      .int32(0)
      .array(groups, (w, [id, state, error]) => {
        w.int16(error).string(id).string(state).string('consumer').string('range');
        w.array(state === 'Stable' ? ['m1'] : [], (m, name) => m.string(name).string('client').string('/10.0.0.1').bytes(Buffer.from('meta')).bytes(Buffer.alloc(0)));
      })
      .done(),
  offsetFetch: (offsets: FakeGroup['offsets'], error = 0): Buffer => {
    const topics = new Map<string, FakeGroup['offsets'][number][]>();
    for (const row of offsets) {
      const rows = topics.get(row[0]);
      if (rows === undefined) topics.set(row[0], [row]);
      else rows.push(row);
    }
    return new Writer()
      .int32(250)
      .array([...topics], (w, [topic, rows]) => {
        w.string(topic).array(rows, (p, [, partition, offset, code]) => p.int32(partition).int64(offset).string('').int16(code ?? 0));
      })
      .int16(error)
      .done();
  },
  listOffsets: (topics: readonly (readonly [string, readonly (readonly [number, number, bigint])[]])[]): Buffer =>
    new Writer()
      .int32(0)
      .array(topics, (w, [topic, rows]) => {
        w.string(topic).array(rows, (p, [partition, error, offset]) => p.int32(partition).int16(error).int64(-1n).int64(offset));
      })
      .done(),
};

class In {
  private at = 0;
  private readonly bytes: Buffer;
  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }
  int8 = (): number => this.bytes.readInt8((this.at += 1) - 1);
  int16 = (): number => this.bytes.readInt16BE((this.at += 2) - 2);
  int32 = (): number => this.bytes.readInt32BE((this.at += 4) - 4);
  int64 = (): bigint => this.bytes.readBigInt64BE((this.at += 8) - 8);
  string = (): string => {
    const size = this.int16();
    return this.bytes.toString('utf8', this.at, (this.at += size));
  };
  list = <T>(read: () => T): T[] | null => {
    const count = this.int32();
    return count < 0 ? null : Array.from({ length: count }, read);
  };
  rest = (): Buffer => this.bytes.subarray(this.at);
}

export interface Broker {
  readonly servers: readonly TestServer[];
  readonly ports: readonly number[];
  /** Every request that arrived, as it left the check. */
  readonly frames: Frame[];
  readonly bootstrap: readonly string[];
  close(): Promise<void>;
}

/** A SCRAM server for one connection. */
function scram(cluster: FakeCluster, digest: 'sha256' | 'sha512'): (message: string) => { error: number; text: string } {
  const user = cluster.user ?? { name: '', password: '' };
  const salt = Buffer.from('salt of the user');
  const iterations = cluster.scram?.iterations ?? 4096;
  let first = '';
  let serverFirst = '';
  return (message) => {
    if (first === '') {
      const [, name = '', nonce = ''] = /^n,,n=([^,]*),r=(.*)$/.exec(message) ?? [];
      first = message.slice(3);
      if (name.replaceAll('=2C', ',').replaceAll('=3D', '=') !== user.name) return { error: 58, text: '' };
      const other = cluster.scram?.nonce;
      const full = other === 'other' ? randomBytes(20).toString('hex') : other === 'same' ? nonce : `${nonce}server`;
      serverFirst = `r=${full},s=${salt.toString('base64')},i=${iterations}`;
      return { error: 0, text: serverFirst };
    }
    const [, withoutProof = '', proof = ''] = /^(c=biws,r=[^,]*),p=(.*)$/.exec(message) ?? [];
    const hmac = (key: Buffer, data: string): Buffer => createHmac(digest, key).update(data).digest();
    const salted = pbkdf2Sync(user.password, salt, iterations, digest === 'sha256' ? 32 : 64, digest);
    const authMessage = `${first},${serverFirst},${withoutProof}`;
    const key = hmac(salted, 'Client Key');
    const signature = hmac(createHash(digest).update(key).digest(), authMessage);
    const expected = Buffer.from(key.map((b, i) => b ^ (signature[i] ?? 0)));
    if (!expected.equals(Buffer.from(proof, 'base64'))) return { error: 58, text: '' };
    const server = cluster.scram?.wrongSignature === true ? randomBytes(32) : hmac(hmac(salted, 'Server Key'), authMessage);
    return { error: 0, text: `v=${server.toString('base64')}` };
  };
}

export async function kafka(cluster: FakeCluster, override: Override = () => null, certificate?: TestCertificate): Promise<Broker> {
  const frames: Frame[] = [];
  const ports: number[] = [];
  const coordinatorOf = (g: FakeGroup): number => g.coordinator ?? 1;

  const answer = (frame: Frame, session: { sasl: ((m: string) => { error: number; text: string }) | null; ok: boolean }): Buffer | null => {
    const input = new In(frame.body);
    const { key, node } = frame;
    if (key === API.apiVersions.key) return bodies.apiVersions(cluster.versions);
    if (key === API.saslHandshake.key) {
      const mechanism = input.string();
      if (mechanism === 'SCRAM-SHA-256') session.sasl = scram(cluster, 'sha256');
      else if (mechanism === 'SCRAM-SHA-512') session.sasl = scram(cluster, 'sha512');
      else {
        session.sasl = (m) => {
          const [, name, password] = m.split('\0');
          // Bytes nobody needs: the answer of PLAIN may hold some.
          return { error: name === cluster.user?.name && password === cluster.user?.password ? 0 : 58, text: 'v=welcome' };
        };
      }
      return bodies.saslHandshake(['PLAIN', 'SCRAM-SHA-256', 'SCRAM-SHA-512'].includes(mechanism) ? 0 : 33);
    }
    if (key === API.saslAuthenticate.key) {
      const size = input.int32();
      const result = session.sasl?.(input.rest().subarray(0, size).toString('utf8')) ?? { error: 58, text: '' };
      if (result.error === 0 && (result.text === '' || result.text.startsWith('v='))) session.ok = true;
      return bodies.saslAuthenticate(result.error, Buffer.from(result.text));
    }
    if (cluster.user !== undefined && !session.ok) return null;
    switch (key) {
      case API.metadata.key: {
        const names = input.list(input.string);
        const brokers = ports.map((port, i) => ({ nodeId: i + 1, ...(cluster.advertised?.(i + 1, port) ?? { host: `b${i + 1}`, port }) }));
        const listed = names ?? Object.keys(cluster.topics).filter((name) => cluster.hidden?.includes(name) !== true);
        return bodies.metadata(
          brokers,
          listed.map((name) => [name, cluster.topicErrors?.[name] ?? (cluster.topics[name] === undefined ? 3 : 0), cluster.topics[name] ?? []]),
        );
      }
      case API.listGroups.key:
        return bodies.listGroups(Object.entries(cluster.groups).filter(([, g]) => coordinatorOf(g) === node).map(([id, g]) => [id, g.type ?? 'consumer']));
      case API.describeGroups.key:
        return bodies.describeGroups((input.list(input.string) ?? []).map((id) => [id, cluster.groups[id]?.state ?? (cluster.groups[id] === undefined ? 'Dead' : 'Stable'), 0]));
      case API.offsetFetch.key: {
        const group = cluster.groups[input.string()];
        return bodies.offsetFetch(group?.offsets ?? [], group?.error ?? 0);
      }
      case API.listOffsets.key: {
        input.int32();
        input.int8();
        const asked = input.list(() => {
          const topic = input.string();
          const rows = input.list(() => [input.int32(), input.int64()] as const) ?? [];
          return [topic, rows] as const;
        });
        return bodies.listOffsets(
          (asked ?? []).map(([topic, rows]) => [
            topic,
            rows.map(([partition, time]) => {
              const p = cluster.topics[topic]?.[partition];
              return [partition, p?.offsetError ?? 0, time === -1n ? (p?.end ?? 0n) : (p?.start ?? 0n)] as const;
            }),
          ]),
        );
      }
      default:
        return null;
    }
  };

  const serve = (node: number) => (socket: net.Socket): void => {
    const session = { sasl: null, ok: false };
    let received = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      while (received.length >= 4 && received.length >= 4 + received.readInt32BE(0)) {
        const size = received.readInt32BE(0);
        const bytes = received.subarray(4, 4 + size);
        received = received.subarray(4 + size);
        const clientSize = bytes.readInt16BE(8);
        const frame: Frame = {
          key: bytes.readInt16BE(0),
          version: bytes.readInt16BE(2),
          correlationId: bytes.readInt32BE(4),
          client: bytes.toString('utf8', 10, 10 + clientSize),
          body: bytes.subarray(10 + clientSize),
          node,
        };
        frames.push(frame);
        const own = override(frame, socket);
        if (own === 'silent') continue;
        if (own !== null && 'raw' in own) socket.write(own.raw);
        else {
          const body = own ?? answer(frame, session);
          if (body === null) socket.destroy();
          else socket.write(response(frame.correlationId, body));
        }
      }
    });
    socket.on('end', () => socket.end());
  };
  const servers: TestServer[] = [];
  for (let node = 1; node <= (cluster.nodes ?? 1); node += 1) {
    const server = await listen(serve(node), certificate);
    servers.push(server);
    ports.push(server.port);
  }
  return {
    servers,
    ports,
    frames,
    bootstrap: ports.map((port, i) => `b${i + 1}:${port}`),
    close: async () => {
      for (const server of servers) await server.close();
    },
  };
}
