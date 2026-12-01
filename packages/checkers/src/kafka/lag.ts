// Consumer lag of one group. Offsets are 64-bit and stay bigint; what is not known makes the group unknown, it never
// counts as zero. Pure.
import { evaluateThreshold } from '@dozor/core/checks';
import type { ConditionLevel } from '../node/shared/result.ts';
import type { Committed } from './wire.ts';

export interface LagRules {
  /** Committed offset below the start of the log (the records are deleted): count them as lag, or only what is left. */
  readonly expiredOffsets: 'count' | 'clamp';
  /** A partition of a consumed topic without a committed offset: lag unknown, or counted from the start of the log. */
  readonly missingOffset: 'no_data' | 'earliest';
}

export interface LogRange {
  readonly start: bigint;
  readonly end: bigint;
}

/** What is known about one partition: its log, or why it is not known. */
export type PartitionLog = LogRange | { readonly reason: string };

export interface TopicLog {
  readonly kind: 'present';
  readonly partitions: ReadonlyMap<number, PartitionLog>;
}
/** deleted: the broker says it does not exist; unknown: it is not shown to this account, or its state cannot be read. */
export type TopicState = TopicLog | { readonly kind: 'deleted' } | { readonly kind: 'unknown'; readonly reason: string };

export interface TopicLag {
  readonly topic: string;
  readonly lag: bigint;
}

export interface GroupLag {
  /** Lag of all partitions that are known. */
  readonly lag: bigint;
  readonly topics: readonly TopicLag[];
  /** Partitions (or topics) that are not known, by reason. */
  readonly unknown: ReadonlyMap<string, number>;
  readonly deletedTopics: number;
  /** Partitions whose committed records are deleted already. */
  readonly expired: number;
  /** The group has no offset in any topic. */
  readonly empty: boolean;
}

const NONE = -1n;

type PartitionLag = { readonly lag: bigint; readonly expired: boolean } | { readonly reason: string };

/** `committed` -1: no offset. */
export function partitionLag(committed: bigint, log: PartitionLog, rules: LagRules): PartitionLag {
  if ('reason' in log) return log;
  const { start, end } = log;
  if (start < 0n || end < start || committed < NONE) return { reason: 'offset_invalid' };
  if (committed === NONE) {
    // Nothing was ever written, or everything is deleted: there is nothing to lag behind.
    if (start === end) return { lag: 0n, expired: false };
    return rules.missingOffset === 'earliest' ? { lag: end - start, expired: false } : { reason: 'offset_missing' };
  }
  // The log was cut or created again: the difference would be negative and look like "no lag".
  if (committed > end) return { reason: 'offset_ahead' };
  const expired = committed < start;
  return { lag: end - (expired && rules.expiredOffsets === 'clamp' ? start : committed), expired };
}

export function groupLag(offsets: readonly Committed[], topicState: (topic: string) => TopicState, rules: LagRules): GroupLag {
  const unknown = new Map<string, number>();
  const note = (reason: string, n = 1): void => void unknown.set(reason, (unknown.get(reason) ?? 0) + n);
  const topics = new Map<string, Map<number, bigint>>();
  for (const { topic, partition, offset, error } of offsets) {
    if (error !== 0) {
      note('offset_error');
      continue;
    }
    const partitions = topics.get(topic) ?? new Map<number, bigint>();
    topics.set(topic, partitions);
    if (partitions.has(partition)) note('offset_invalid');
    partitions.set(partition, offset);
  }

  const result: TopicLag[] = [];
  let total = 0n;
  let deletedTopics = 0;
  let expired = 0;
  let consumed = 0;
  for (const [topic, committed] of topics) {
    // Only -1: the group was never there.
    if ([...committed.values()].every((offset) => offset === NONE)) continue;
    const state = topicState(topic);
    if (state.kind === 'deleted') {
      deletedTopics += 1;
      continue;
    }
    consumed += 1;
    if (state.kind === 'unknown') {
      note(state.reason);
      continue;
    }
    let lag = 0n;
    for (const [partition, log] of state.partitions) {
      const part = partitionLag(committed.get(partition) ?? NONE, log, rules);
      if ('reason' in part) note(part.reason);
      else {
        lag += part.lag;
        if (part.expired) expired += 1;
      }
    }
    for (const [partition, offset] of committed) if (offset !== NONE && !state.partitions.has(partition)) note('partition_missing');
    total += lag;
    result.push({ topic, lag });
  }
  result.sort((a, b) => (a.lag < b.lag ? 1 : a.lag > b.lag ? -1 : 0));
  return { lag: total, topics: result, unknown, deletedTopics, expired, empty: consumed === 0 && unknown.size === 0 };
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
