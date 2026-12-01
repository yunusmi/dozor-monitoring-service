// The Kafka messages of the check, written and read here.
//
// Why not kafkajs. Its `metadata` fails as a whole when one partition has no leader (exactly a condition of K1), it lets
// the broker create topics by default, its decoder allocates arrays from an unchecked count, and its connections, retries
// and timers cannot be ended at a deadline. Only its codec would have been usable, behind a guard that walks every byte of
// an answer first; that guard is the decoder below. kafkajs stays the reference of the tests: every request is compared
// with its encoder byte by byte, every answer with its decoder (wire.test.ts).
//
// Fixed versions: all exist from Kafka 1.0 on; a broker that does not offer one is reported as unsupported.
import { CheckFailure } from '../node/shared/failure.ts';

/**
 * Everything that may ever be sent. There is no call that produces, commits, joins, creates or deletes, and none that does
 * so on the side: FindCoordinator is missing because a fresh cluster creates its offsets topic when it is asked.
 */
export const API = {
  listOffsets: { key: 2, version: 2 },
  metadata: { key: 3, version: 5 },
  offsetFetch: { key: 9, version: 3 },
  describeGroups: { key: 15, version: 1 },
  listGroups: { key: 16, version: 1 },
  saslHandshake: { key: 17, version: 1 },
  apiVersions: { key: 18, version: 0 },
  saslAuthenticate: { key: 36, version: 0 },
} as const;
export type Api = keyof typeof API;

export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
/** All elements of all arrays of one answer. */
export const MAX_ELEMENTS = 700_000;

/** Of one run: all answers of all brokers together. One broker can be asked many times, and all of them can be one host. */
export const RUN_LIMITS = { bytes: 32 * 1024 * 1024, elements: 2_000_000 } as const;

export class Budget {
  private bytes: number;
  private elements: number;

  constructor(limits: { readonly bytes: number; readonly elements: number } = RUN_LIMITS) {
    this.bytes = limits.bytes;
    this.elements = limits.elements;
  }

  takeBytes(count: number): void {
    this.bytes -= count;
    if (this.bytes < 0) throw new CheckFailure('too_large', { what: 'run' });
  }

  takeElements(count: number): void {
    this.elements -= count;
    if (this.elements < 0) throw new CheckFailure('too_large', { what: 'run' });
  }
}

const bad = (what: string): CheckFailure => new CheckFailure('bad_response', { what });

// ---- writing ----
export class Writer {
  private buffer = Buffer.allocUnsafe(256);
  private used = 0;

  /** Position of `size` new bytes. */
  private take(size: number): number {
    const at = this.used;
    this.used += size;
    if (this.used > this.buffer.length) {
      const grown = Buffer.allocUnsafe(Math.max(this.used, this.buffer.length * 2));
      this.buffer.copy(grown, 0, 0, at);
      this.buffer = grown;
    }
    return at;
  }

  int8(value: number): this {
    const at = this.take(1);
    this.buffer.writeInt8(value, at);
    return this;
  }
  int16(value: number): this {
    const at = this.take(2);
    this.buffer.writeInt16BE(value, at);
    return this;
  }
  int32(value: number): this {
    const at = this.take(4);
    this.buffer.writeInt32BE(value, at);
    return this;
  }
  int64(value: bigint): this {
    const at = this.take(8);
    this.buffer.writeBigInt64BE(value, at);
    return this;
  }
  string(value: string): this {
    const size = Buffer.byteLength(value, 'utf8');
    this.int16(size);
    const at = this.take(size);
    this.buffer.write(value, at, 'utf8');
    return this;
  }
  bytes(value: Buffer): this {
    this.int32(value.length);
    const at = this.take(value.length);
    value.copy(this.buffer, at);
    return this;
  }
  array<T>(items: readonly T[], write: (writer: this, item: T, index: number) => void): this {
    this.int32(items.length);
    items.forEach((item, index) => write(this, item, index));
    return this;
  }
  done(): Buffer {
    return Buffer.from(this.buffer.subarray(0, this.used));
  }
}

// ---- reading ----
/** Every length is compared with what is there before anything is allocated. */
export class Reader {
  private readonly buffer: Buffer;
  private readonly budget: Budget;
  private at = 0;
  private elements = 0;

  constructor(buffer: Buffer, budget: Budget) {
    this.buffer = buffer;
    this.budget = budget;
  }

  private take(size: number): number {
    const start = this.at;
    if (size < 0 || size > this.buffer.length - start) throw bad('truncated');
    this.at = start + size;
    return start;
  }

  boolean(): boolean {
    return this.buffer.readInt8(this.take(1)) === 1;
  }
  int16(): number {
    return this.buffer.readInt16BE(this.take(2));
  }
  int32(): number {
    return this.buffer.readInt32BE(this.take(4));
  }
  int64(): bigint {
    return this.buffer.readBigInt64BE(this.take(8));
  }
  nullableString(): string | null {
    const size = this.int16();
    if (size === -1) return null;
    const start = this.take(size);
    return this.buffer.toString('utf8', start, start + size);
  }
  string(): string {
    const value = this.nullableString();
    if (value === null) throw bad('string');
    return value;
  }
  skipString(): void {
    const size = this.int16();
    if (size !== -1) this.take(size);
  }
  bytes(): Buffer {
    const size = this.int32();
    // No bytes at all and an empty list of them mean the same here.
    if (size === -1) return Buffer.alloc(0);
    const start = this.take(size);
    return this.buffer.subarray(start, start + size);
  }
  /** `min`: the smallest size of one element, so that a count cannot promise more than the frame holds. */
  array<T>(min: number, read: (reader: this) => T): T[] {
    const count = this.int32();
    if (count < 0 || count > Math.floor((this.buffer.length - this.at) / min)) throw bad('array');
    this.elements += count;
    if (this.elements > MAX_ELEMENTS) throw new CheckFailure('too_large', { what: 'elements' });
    this.budget.takeElements(count);
    const items: T[] = [];
    for (let i = 0; i < count; i += 1) items.push(read(this));
    return items;
  }
  end(): void {
    if (this.at !== this.buffer.length) throw bad('trailing');
  }
}

function decode<T>(body: Buffer, budget: Budget, read: (reader: Reader) => T): T {
  const reader = new Reader(body, budget);
  const value = read(reader);
  reader.end();
  return value;
}

// ---- messages ----
export interface PartitionMetadata {
  readonly error: number;
  readonly partition: number;
  readonly leader: number;
  readonly replicas: readonly number[];
  readonly isr: readonly number[];
}
export interface TopicMetadata {
  readonly error: number;
  readonly topic: string;
  readonly partitions: readonly PartitionMetadata[];
}
export interface BrokerAddress {
  readonly nodeId: number;
  readonly host: string;
  readonly port: number;
}
export interface Metadata {
  readonly brokers: readonly BrokerAddress[];
  readonly topics: readonly TopicMetadata[];
}

/** One request and the answer to it: `request` builds the body, `read` reads the whole body of the answer. */
export interface Call<Request, Response> {
  readonly api: Api;
  readonly request: (value: Request) => Buffer;
  readonly read: (body: Buffer, budget: Budget) => Response;
}

export const apiVersions: Call<null, { error: number; apis: { key: number; min: number; max: number }[] }> = {
  api: 'apiVersions',
  request: () => Buffer.alloc(0),
  read: (body, budget) =>
    decode(body, budget, (r) => ({
      error: r.int16(),
      apis: r.array(6, (a) => ({ key: a.int16(), min: a.int16(), max: a.int16() })),
    })),
};

export const saslHandshake: Call<string, { error: number; mechanisms: string[] }> = {
  api: 'saslHandshake',
  request: (mechanism) => new Writer().string(mechanism).done(),
  read: (body, budget) => decode(body, budget, (r) => ({ error: r.int16(), mechanisms: r.array(2, (a) => a.string()) })),
};

/** The error message of the broker is skipped: it is never shown. */
export const saslAuthenticate: Call<Buffer, { error: number; bytes: Buffer }> = {
  api: 'saslAuthenticate',
  request: (bytes) => new Writer().bytes(bytes).done(),
  read: (body, budget) =>
    decode(body, budget, (r) => {
      const error = r.int16();
      r.skipString();
      return { error, bytes: r.bytes() };
    }),
};

/**
 * `null`: all topics. Topics are named only together with "do not create them": a broker would otherwise create a topic
 * because somebody asked about it.
 */
export const metadata: Call<readonly string[] | null, Metadata> = {
  api: 'metadata',
  request: (topics) => {
    const writer = new Writer();
    if (topics === null) writer.int32(-1);
    else writer.array(topics, (w, topic) => w.string(topic));
    return writer.int8(0).done();
  },
  read: (body, budget) =>
    decode(body, budget, (r) => {
      r.int32();
      const brokers = r.array(12, (b) => {
        const broker = { nodeId: b.int32(), host: b.string(), port: b.int32() };
        b.skipString();
        return broker;
      });
      r.skipString();
      r.int32();
      const topics = r.array(9, (t) => {
        const error = t.int16();
        const topic = t.string();
        t.boolean();
        const partitions = t.array(22, (p) => {
          const value = { error: p.int16(), partition: p.int32(), leader: p.int32(), replicas: p.array(4, (x) => x.int32()), isr: p.array(4, (x) => x.int32()) };
          p.array(4, (x) => x.int32());
          return value;
        });
        return { error, topic, partitions };
      });
      return { brokers, topics };
    }),
};

export const listGroups: Call<null, { error: number; groups: { groupId: string; protocolType: string }[] }> = {
  api: 'listGroups',
  request: () => Buffer.alloc(0),
  read: (body, budget) =>
    decode(body, budget, (r) => {
      r.int32();
      return { error: r.int16(), groups: r.array(4, (g) => ({ groupId: g.string(), protocolType: g.string() })) };
    }),
};

export const describeGroups: Call<readonly string[], { groups: { error: number; groupId: string; state: string }[] }> = {
  api: 'describeGroups',
  request: (ids) => new Writer().array(ids, (w, id) => w.string(id)).done(),
  read: (body, budget) =>
    decode(body, budget, (r) => {
      r.int32();
      return {
        groups: r.array(14, (g) => {
          const group = { error: g.int16(), groupId: g.string(), state: g.string() };
          g.skipString();
          g.skipString();
          g.array(14, (m) => {
            m.skipString();
            m.skipString();
            m.skipString();
            m.bytes();
            m.bytes();
          });
          return group;
        }),
      };
    }),
};

export interface CommittedRow {
  readonly partition: number;
  readonly offset: bigint;
  readonly error: number;
}
export interface CommittedTopic {
  readonly topic: string;
  readonly rows: readonly CommittedRow[];
}

/** Offsets of every topic the group has committed to. */
export const offsetFetch: Call<string, { error: number; topics: readonly CommittedTopic[] }> = {
  api: 'offsetFetch',
  request: (groupId) => new Writer().string(groupId).int32(-1).done(),
  read: (body, budget) =>
    decode(body, budget, (r) => {
      r.int32();
      const topics = r.array(6, (t) => ({
        topic: t.string(),
        rows: t.array(16, (p) => {
          const partition = p.int32();
          const offset = p.int64();
          p.skipString();
          return { partition, offset, error: p.int16() };
        }),
      }));
      return { error: r.int16(), topics };
    }),
};

export type OffsetKind = 'earliest' | 'latest';
export interface OffsetRequest {
  readonly kind: OffsetKind;
  readonly topics: readonly { readonly topic: string; readonly partitions: readonly number[] }[];
}
export interface OffsetRow {
  readonly partition: number;
  readonly error: number;
  readonly offset: bigint;
}
export interface OffsetTopic {
  readonly topic: string;
  readonly rows: readonly OffsetRow[];
}

/** Read uncommitted: the end is the high watermark, what consumer tools compare with. */
export const listOffsets: Call<OffsetRequest, readonly OffsetTopic[]> = {
  api: 'listOffsets',
  request: ({ kind, topics }) =>
    new Writer()
      .int32(-1)
      .int8(0)
      .array(topics, (w, t) => {
        w.string(t.topic).array(t.partitions, (p, partition) => p.int32(partition).int64(kind === 'latest' ? -1n : -2n));
      })
      .done(),
  read: (body, budget) =>
    decode(body, budget, (r) => {
      r.int32();
      return r.array(6, (t) => ({
        topic: t.string(),
        rows: t.array(22, (p) => {
          const partition = p.int32();
          const error = p.int16();
          p.int64();
          return { partition, error, offset: p.int64() };
        }),
      }));
    }),
};

/** A whole request: size, header, body. */
export function frame(api: Api, correlationId: number, body: Buffer): Buffer {
  const head = new Writer().int16(API[api].key).int16(API[api].version).int32(correlationId).string('dozor').done();
  return Buffer.concat([new Writer().int32(head.length + body.length).done(), head, body]);
}
