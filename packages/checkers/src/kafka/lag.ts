// Consumer lag of one group. Offsets are 64-bit and stay bigint; what is not known makes the group unknown, it never
// counts as zero. Pure.
//
// The work of a group is proportional to the offsets it has committed, never to groups x partitions: what concerns all
// partitions of a topic is summed up once, when the topic is sealed. Nothing the cluster chose (ids, names) is a key here:
// partitions are positions 0..n-1 in typed arrays, topics are positions in a list.
import { evaluateThreshold } from '@dozor/core/checks';
import type { ConditionLevel } from '../node/shared/result.ts';

export interface LagRules {
  /** Committed offset below the start of the log (the records are deleted): count them as lag, or only what is left. */
  readonly expiredOffsets: 'count' | 'clamp';
  /** A partition of a consumed topic without a committed offset: lag unknown, or counted from the start of the log. */
  readonly missingOffset: 'no_data' | 'earliest';
}

const NONE = -1n;

/** Why a partition is not known. `offset_error` is also the state of a partition nobody answered for. */
export const REASONS = [
  'offset_error',
  'no_leader',
  'leader_unavailable',
  'offset_invalid',
  'topic_forbidden',
  // Codes of failures that have a rule of their own.
  'address_refused',
  'auth_failed',
  'too_large',
  'unsupported',
] as const;
export type Reason = (typeof REASONS)[number];
/** Value of Rows.errors for an offset that may not be read. */
export const FORBIDDEN = 2;
const KNOWN = REASONS.length;

type PartitionLag = { readonly lag: bigint; readonly expired: boolean } | { readonly reason: string };

/** Lag of a committed offset in a log that is known. */
export function partitionLag(committed: bigint, start: bigint, end: bigint, rules: Pick<LagRules, 'expiredOffsets'>): PartitionLag {
  if (committed < 0n) return { reason: 'offset_invalid' };
  // The log was cut or created again: the difference would be negative and look like "no lag".
  if (committed > end) return { reason: 'offset_ahead' };
  const expired = committed < start;
  return { lag: end - (expired && rules.expiredOffsets === 'clamp' ? start : committed), expired };
}

/** The log of every partition of one topic, and sums over them. */
export class TopicLog {
  readonly name: string;
  readonly size: number;
  readonly starts: BigInt64Array;
  readonly ends: BigInt64Array;
  /** Index in REASONS, or KNOWN. */
  private readonly states: Uint8Array;
  /** Number of the last group (plus one) that had a row for the partition. */
  private readonly seen: Uint32Array;
  private readonly counts = new Uint32Array(REASONS.length);
  /** Known partitions that hold records, and all their records: what a group without offsets would have to read. */
  readable = 0;
  records = 0n;

  constructor(name: string, size: number) {
    this.name = name;
    this.size = size;
    this.starts = new BigInt64Array(size);
    this.ends = new BigInt64Array(size);
    this.states = new Uint8Array(size);
    this.seen = new Uint32Array(size);
  }

  unknown(partition: number, reason: Reason): void {
    this.states[partition] = REASONS.indexOf(reason);
  }

  set(partition: number, start: bigint, end: bigint): void {
    const valid = start >= 0n && end >= start;
    this.states[partition] = valid ? KNOWN : REASONS.indexOf('offset_invalid');
    this.starts[partition] = start;
    this.ends[partition] = end;
  }

  isKnown(partition: number): boolean {
    return this.states[partition] === KNOWN;
  }

  recordsOf(partition: number): bigint {
    return (this.ends[partition] ?? 0n) - (this.starts[partition] ?? 0n);
  }

  /** true the first time this group has a row for the partition. */
  mark(partition: number, group: number): boolean {
    if (this.seen[partition] === group + 1) return false;
    this.seen[partition] = group + 1;
    return true;
  }

  /** After the last `set`: the sums. */
  seal(): void {
    this.counts.fill(0);
    this.readable = 0;
    this.records = 0n;
    for (let p = 0; p < this.size; p += 1) {
      const state = this.states[p] ?? 0;
      if (state !== KNOWN) this.counts[state] = (this.counts[state] ?? 0) + 1;
      else if (this.recordsOf(p) > 0n) {
        this.readable += 1;
        this.records += this.recordsOf(p);
      }
    }
  }

  forUnknown(note: (reason: Reason, count: number) => void): void {
    REASONS.forEach((reason, i) => {
      const count = this.counts[i] ?? 0;
      if (count > 0) note(reason, count);
    });
  }
}

/** deleted: the broker says it does not exist; unknown: it is not shown to this account, or its state cannot be read. */
export type TopicState = TopicLog | { readonly kind: 'deleted' } | { readonly kind: 'unknown'; readonly reason: string };

/** Committed rows of one group: position of the topic, partition, offset, error (0, 1 or FORBIDDEN). */
export interface Rows {
  readonly topics: Uint32Array;
  readonly partitions: Int32Array;
  readonly offsets: BigInt64Array;
  readonly errors: Uint8Array;
  /** Topics whose name cannot be asked about. */
  readonly unreadableTopics: number;
}

export interface TopicLag {
  readonly topic: string;
  readonly lag: bigint;
}

export const SHOWN_TOPICS = 5;

export interface GroupLag {
  /** Lag of all partitions that are known. */
  readonly lag: bigint;
  /** The topics with the largest lag. */
  readonly topics: readonly TopicLag[];
  /** Partitions (or topics) that are not known, by reason. */
  readonly unknown: ReadonlyMap<string, number>;
  readonly deletedTopics: number;
  /** Partitions whose committed records are deleted already. */
  readonly expired: number;
  /** The group has no offset in any topic. */
  readonly empty: boolean;
}

interface Sum {
  readonly log: TopicLog;
  lag: bigint;
  /** What is left of the partitions with records, and of these records, when the rows are taken away. */
  readable: number;
  records: bigint;
}

/** `group`: position of the group in the run, so that a partition sent twice is seen. */
export function groupLag(group: number, rows: Rows, states: readonly TopicState[], rules: LagRules): GroupLag {
  const unknown = new Map<string, number>();
  const note = (reason: string, n = 1): void => void unknown.set(reason, (unknown.get(reason) ?? 0) + n);
  if (rows.unreadableTopics > 0) note('topic_unreadable', rows.unreadableTopics);
  const sums = new Map<number, Sum | null>();
  let deletedTopics = 0;
  let expired = 0;
  let consumed = 0;

  for (let i = 0; i < rows.topics.length; i += 1) {
    const position = rows.topics[i] ?? 0;
    let sum = sums.get(position);
    if (sum === undefined) {
      const state = states[position] ?? { kind: 'unknown', reason: 'topic_unreadable' };
      sum = state instanceof TopicLog ? { log: state, lag: 0n, readable: state.readable, records: state.records } : null;
      sums.set(position, sum);
      if (!(state instanceof TopicLog) && state.kind === 'deleted') deletedTopics += 1;
      else consumed += 1;
      if (state instanceof TopicLog) state.forUnknown(note);
      else if (state.kind === 'unknown') note(state.reason);
    }
    if (sum === null) continue;
    const { log } = sum;
    const partition = rows.partitions[i] ?? -1;
    const offset = rows.offsets[i] ?? NONE;
    const failed = rows.errors[i] !== 0;
    if (partition < 0 || partition >= log.size) {
      if (failed || offset !== NONE) note('partition_missing');
      continue;
    }
    if (!log.mark(partition, group)) {
      note('offset_invalid');
      continue;
    }
    if (!log.isKnown(partition)) continue;
    // Without an offset it stays among the partitions nobody has read.
    if (!failed && offset === NONE) continue;
    const records = log.recordsOf(partition);
    if (records > 0n) {
      sum.readable -= 1;
      sum.records -= records;
    }
    const start = log.starts[partition] ?? 0n;
    const part = failed ? { reason: rows.errors[i] === FORBIDDEN ? 'topic_forbidden' : 'offset_error' } : partitionLag(offset, start, log.ends[partition] ?? 0n, rules);
    if ('reason' in part) note(part.reason);
    else {
      sum.lag += part.lag;
      if (part.expired) expired += 1;
    }
  }

  let total = 0n;
  const top: TopicLag[] = [];
  for (const sum of sums.values()) {
    if (sum === null) continue;
    if (sum.readable > 0) {
      if (rules.missingOffset === 'earliest') sum.lag += sum.records;
      else note('offset_missing', sum.readable);
    }
    total += sum.lag;
    const at = top.findIndex((t) => t.lag < sum.lag);
    top.splice(at === -1 ? top.length : at, 0, { topic: sum.log.name, lag: sum.lag });
    if (top.length > SHOWN_TOPICS) top.pop();
  }
  return { lag: total, topics: top, unknown, deletedTopics, expired, empty: consumed === 0 && unknown.size === 0 };
}

export interface Threshold {
  readonly maxLag: number;
  /** G2 has a second level (50 000), the contract does not: null leaves one level with the severity of the check. */
  readonly criticalLag: number | null;
  readonly atThreshold: 'fails' | 'passes';
}

/** Both thresholds are far below 2^53, so a larger lag is the same as 2^53 - 1 for them. */
const asNumber = (lag: bigint): number => Number(lag > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : lag);

export function lagLevel(lag: bigint, threshold: Threshold): Exclude<ConditionLevel, 'no_data'> {
  // "passes" is "more than" (K1): for whole numbers the same as "at least one more".
  const shift = threshold.atThreshold === 'passes' ? 1 : 0;
  const critical = threshold.criticalLag === null ? null : threshold.criticalLag + shift;
  const level = evaluateThreshold('lag', asNumber(lag), { warning: threshold.maxLag + shift, critical });
  if (level === 'no_data' || level === 'ok') return level === 'ok' ? 'ok' : 'failed';
  return threshold.criticalLag === null ? 'failed' : level;
}
