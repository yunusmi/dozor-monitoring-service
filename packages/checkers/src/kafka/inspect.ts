// What the check asks a cluster and what it concludes (K1): brokers, partitions without a leader, replicas, lag per group.
// Knows only the KafkaReader interface.
import { CheckFailure, toFailure } from '../node/shared/failure.ts';
import type { Condition, Json, Payload } from '../node/shared/result.ts';
import { condition, safeName } from '../node/shared/result.ts';
import type { GroupLag, LagRules, PartitionLog, Threshold, TopicState } from './lag.ts';
import { groupLag, lagLevel } from './lag.ts';
import { maskMatcher } from './mask.ts';
import type { KafkaReader } from './reader.ts';
import type { Committed, OffsetKind, PartitionMetadata, TopicMetadata } from './wire.ts';

export interface InspectRules extends LagRules {
  readonly minBrokers: number;
  readonly underReplicated: 'fail' | 'warning' | 'report';
  readonly groupsWithoutOffsets: 'no_data' | 'ignore';
}

export interface InspectConfig {
  readonly groups: string;
  readonly threshold: Threshold;
  readonly rules: InspectRules;
  /** Never shown, also when the cluster repeats them. */
  readonly secrets: readonly string[];
}

export const LIMITS = { topics: 20_000, partitions: 100_000, groups: 200, parallel: 8, batchPartitions: 2000, batchGroups: 50 } as const;
const MAX_SHOWN = 20;
const MAX_SHOWN_TOPICS = 5;
const NO_LEADER = 5;
const REPLICA_NOT_AVAILABLE = 9;
const UNKNOWN_TOPIC = 3;
const TOPIC_FORBIDDEN = 29;
const GROUP_FORBIDDEN = 30;
const TOPIC_NAME = /^[A-Za-z0-9._-]+$/;
const isTopicName = (name: string): boolean => name.length <= 249 && TOPIC_NAME.test(name);
/** The contract allows a mask of 255 characters. */
const MAX_GROUP_ID = 255;
/** What bytes that are not UTF-8 are read as. */
const REPLACEMENT = String.fromCharCode(0xfffd);
// Printable text without control, format and separator characters except the space.
const GROUP_NAME = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;

/** Runs `work` for every item, a few at a time. A failure of one item is the result of this item. */
async function each<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<readonly (R | CheckFailure)[]> {
  const results = new Array<R | CheckFailure>(items.length);
  let next = 0;
  const runner = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) {
      const item = items[i];
      if (item === undefined) return;
      try {
        results[i] = await work(item);
      } catch (error) {
        results[i] = toFailure(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(LIMITS.parallel, items.length) }, runner));
  return results;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

interface Group {
  readonly id: string;
  readonly broker: number;
}
interface Groups {
  readonly found: readonly Group[];
  /** Brokers that could not be asked: their groups are not known. */
  readonly unasked: readonly CheckFailure[];
}

async function findGroups(reader: KafkaReader, mask: string, brokers: readonly number[], failed: Set<number>): Promise<Groups> {
  if (!mask.includes('*')) {
    const { error, nodeId } = await reader.coordinatorOf(mask);
    if (error === GROUP_FORBIDDEN) return { found: [], unasked: [new CheckFailure('forbidden')] };
    if (error !== 0 || !brokers.includes(nodeId)) return { found: [], unasked: [new CheckFailure('bad_response', { what: 'coordinator' })] };
    return { found: [{ id: mask, broker: nodeId }], unasked: [] };
  }
  const matches = maskMatcher(mask);
  const lists = await each(brokers, async (broker) => reader.groupsOf(broker));
  const found = new Map<string, Group>();
  const unasked: CheckFailure[] = [];
  lists.forEach((list, i) => {
    const broker = brokers[i] ?? -1;
    if (list instanceof CheckFailure) {
      unasked.push(list);
      if (list.code !== 'forbidden') failed.add(broker);
      return;
    }
    for (const { groupId, protocolType } of list) {
      // Kafka Connect and others keep no offsets in their group; an empty type is a group that only commits.
      if ((protocolType !== 'consumer' && protocolType !== '') || !matches(groupId) || found.has(groupId)) continue;
      // An id that does not survive the way there and back cannot be asked for.
      if (groupId.length > MAX_GROUP_ID || groupId.includes(REPLACEMENT)) unasked.push(new CheckFailure('unsupported', { what: 'group_id' }));
      else found.set(groupId, { id: groupId, broker });
    }
  });
  if (found.size > LIMITS.groups) throw new CheckFailure('too_large', { what: 'groups' });
  return { found: [...found.values()], unasked };
}

interface ClusterView {
  readonly partitions: ReadonlyMap<string, ReadonlyMap<number, PartitionMetadata>>;
  readonly unreadable: number;
  readonly leaderless: readonly string[];
  readonly underReplicated: readonly string[];
  readonly partitionCount: number;
}

function view(topics: readonly TopicMetadata[]): ClusterView {
  if (topics.length > LIMITS.topics) throw new CheckFailure('too_large', { what: 'topics' });
  const all = new Map<string, Map<number, PartitionMetadata>>();
  const leaderless: string[] = [];
  const underReplicated: string[] = [];
  let unreadable = 0;
  let partitionCount = 0;
  for (const { error, topic, partitions } of topics) {
    if (all.has(topic)) throw new CheckFailure('bad_response', { what: 'topics' });
    const known = new Map<number, PartitionMetadata>();
    if (error !== 0 || !isTopicName(topic)) unreadable += 1;
    for (const partition of partitions) {
      if (known.has(partition.partition)) throw new CheckFailure('bad_response', { what: 'partitions' });
      known.set(partition.partition, partition);
      partitionCount += 1;
      const name = `${topic}/${partition.partition}`;
      if (partition.leader < 0 || partition.error === NO_LEADER) leaderless.push(name);
      else if (partition.error !== 0 && partition.error !== REPLICA_NOT_AVAILABLE) unreadable += 1;
      if (new Set(partition.isr).size < new Set(partition.replicas).size) underReplicated.push(name);
    }
    if (error === 0 && isTopicName(topic)) all.set(topic, known);
  }
  if (partitionCount > LIMITS.partitions) throw new CheckFailure('too_large', { what: 'partitions' });
  return { partitions: all, unreadable, leaderless, underReplicated, partitionCount };
}

const logKey = (topic: string, partition: number): string => `${partition} ${topic}`;

/** Start and end of the log of every partition of `topics`, asked from the leaders. */
async function readLogs(
  reader: KafkaReader,
  topics: readonly string[],
  cluster: ClusterView,
  failed: Set<number>,
): Promise<ReadonlyMap<string, PartitionLog>> {
  const logs = new Map<string, PartitionLog>();
  const byLeader = new Map<number, { topic: string; partition: number }[]>();
  for (const topic of topics) {
    for (const [partition, meta] of cluster.partitions.get(topic) ?? []) {
      if (meta.leader < 0 || meta.error === NO_LEADER) {
        logs.set(logKey(topic, partition), { reason: 'no_leader' });
        continue;
      }
      const list = byLeader.get(meta.leader) ?? [];
      byLeader.set(meta.leader, list);
      list.push({ topic, partition });
    }
  }
  const jobs = [...byLeader].flatMap(([leader, list]) => chunks(list, LIMITS.batchPartitions).map((part) => ({ leader, part })));
  const answers = await each(jobs, async ({ leader, part }) => {
    const grouped = new Map<string, number[]>();
    for (const { topic, partition } of part) grouped.set(topic, [...(grouped.get(topic) ?? []), partition]);
    const request = [...grouped].map(([topic, partitions]) => ({ topic, partitions }));
    const ask = async (kind: OffsetKind): Promise<ReadonlyMap<string, bigint | null>> => {
      const offsets = new Map<string, bigint | null>();
      for (const o of await reader.offsets(leader, { kind, topics: request })) {
        const key = logKey(o.topic, o.partition);
        if (offsets.has(key)) throw new CheckFailure('bad_response', { what: 'offsets' });
        offsets.set(key, o.error === 0 ? o.offset : null);
      }
      return offsets;
    };
    const ends = await ask('latest');
    return { starts: await ask('earliest'), ends };
  });
  answers.forEach((answer, i) => {
    const job = jobs[i];
    if (job === undefined) return;
    if (answer instanceof CheckFailure) failed.add(job.leader);
    for (const { topic, partition } of job.part) {
      const key = logKey(topic, partition);
      const start = answer instanceof CheckFailure ? null : answer.starts.get(key);
      const end = answer instanceof CheckFailure ? null : answer.ends.get(key);
      const reason = answer instanceof CheckFailure ? 'leader_unavailable' : 'offset_error';
      logs.set(key, typeof start === 'bigint' && typeof end === 'bigint' ? { start, end } : { reason });
    }
  });
  return logs;
}

/** Topics with committed offsets that the list of all topics does not have: deleted, or not shown to this account. */
async function readMissing(reader: KafkaReader, topics: readonly string[]): Promise<ReadonlyMap<string, TopicState>> {
  const states = new Map<string, TopicState>();
  if (topics.length === 0) return states;
  let answer: readonly TopicMetadata[] = [];
  try {
    answer = await reader.topics(topics);
  } catch (error) {
    const { code } = toFailure(error);
    for (const topic of topics) states.set(topic, { kind: 'unknown', reason: code });
  }
  for (const { topic, error } of answer) {
    if (error === UNKNOWN_TOPIC) states.set(topic, { kind: 'deleted' });
    else states.set(topic, { kind: 'unknown', reason: error === TOPIC_FORBIDDEN ? 'topic_forbidden' : 'topic_unreadable' });
  }
  return states;
}

interface GroupOffsets {
  readonly group: Group;
  readonly state: string | null;
  readonly offsets: readonly Committed[] | null;
  readonly reason: string | null;
}

async function readGroups(reader: KafkaReader, groups: readonly Group[], failed: Set<number>): Promise<readonly GroupOffsets[]> {
  const byBroker = new Map<number, string[]>();
  for (const { id, broker } of groups) byBroker.set(broker, [...(byBroker.get(broker) ?? []), id]);
  const batches = [...byBroker].flatMap(([broker, ids]) => chunks(ids, LIMITS.batchGroups).map((part) => ({ broker, part })));
  const described = await each(batches, async ({ broker, part }) => reader.states(broker, part));
  const states = new Map<string, string>();
  for (const list of described) {
    if (list instanceof CheckFailure) continue;
    for (const { groupId, error, state } of list) if (error === 0) states.set(groupId, state);
  }
  const offsets = await each(groups, async ({ id, broker }) => reader.committed(broker, id));
  return groups.map((group, i) => {
    const answer = offsets[i];
    const state = states.get(group.id) ?? null;
    if (answer === undefined || answer instanceof CheckFailure) {
      failed.add(group.broker);
      return { group, state, offsets: null, reason: 'coordinator_unavailable' };
    }
    if (answer.error !== 0) return { group, state, offsets: null, reason: answer.error === GROUP_FORBIDDEN ? 'forbidden' : 'coordinator_error' };
    // The coordinator does not know the group: no offsets, and nobody who could fall behind.
    if (state === 'Dead') return { group, state, offsets: null, reason: 'group_dead' };
    return { group, state, offsets: answer.offsets, reason: null };
  });
}

// ---- the answers ----
interface Judged {
  readonly group: Group;
  readonly state: string | null;
  readonly lag: GroupLag | null;
  readonly unknown: ReadonlyMap<string, number>;
  readonly level: ReturnType<typeof lagLevel>;
}

function judgeGroup(entry: GroupOffsets, state: (topic: string) => TopicState, config: InspectConfig): Judged {
  const { group, offsets, reason } = entry;
  if (offsets === null) return { group, state: entry.state, lag: null, unknown: new Map([[reason ?? 'unknown', 1]]), level: 'ok' };
  const lag = groupLag(offsets, state, config.rules);
  const unknown = new Map(lag.unknown);
  if (lag.empty && config.rules.groupsWithoutOffsets === 'no_data') unknown.set('no_offsets', 1);
  // The known part is already over the threshold: what is missing cannot make it less.
  return { group, state: entry.state, lag, unknown, level: lagLevel(lag.lag, config.threshold) };
}

function lagCondition(groups: readonly Judged[], unasked: readonly CheckFailure[], threshold: Threshold): Condition {
  const worstLevel = groups.some((g) => g.level === 'critical') ? 'critical' : groups.some((g) => g.level === 'warning') ? 'warning' : groups.some((g) => g.level === 'failed') ? 'failed' : 'ok';
  const unknown = groups.filter((g) => g.unknown.size > 0);
  const params = {
    max_lag: threshold.maxLag,
    critical_lag: threshold.criticalLag,
    groups: groups.length,
    over: groups.filter((g) => g.level !== 'ok').length,
    unknown_groups: unknown.length,
    unasked_brokers: unasked.length,
  };
  if (worstLevel !== 'ok') return condition('lag', worstLevel, 'threshold', params);
  const [firstUnasked] = unasked;
  if (firstUnasked !== undefined) return condition('lag', 'no_data', groups.length === 0 ? firstUnasked.code : 'groups_unknown', params);
  if (groups.length === 0) return condition('lag', 'no_data', 'no_groups', params);
  const reason = unknown[0]?.unknown.keys().next().value;
  return reason === undefined ? condition('lag', 'ok', null, params) : condition('lag', 'no_data', reason, params);
}

export async function inspect(reader: KafkaReader, config: InspectConfig): Promise<{ readonly conditions: readonly Condition[]; readonly payload: Payload }> {
  const { rules, threshold, secrets } = config;
  const metadata = await reader.cluster();
  const cluster = view(metadata.topics);
  const brokers = metadata.brokers.map((b) => b.nodeId);
  const failed = new Set<number>();

  const groups = await findGroups(reader, config.groups, brokers, failed);
  // Committed offsets first, the ends of the logs after them: so a busy group is not taken for one ahead of its log.
  const read = await readGroups(reader, groups.found, failed);
  const consumed = new Set(read.flatMap((g) => (g.offsets ?? []).filter((o) => o.offset !== -1n).map((o) => o.topic)));
  const present = [...consumed].filter((topic) => cluster.partitions.has(topic));
  const absent = [...consumed].filter((topic) => !cluster.partitions.has(topic) && isTopicName(topic));
  const missing = await readMissing(reader, absent.slice(0, LIMITS.batchPartitions));
  const logs = await readLogs(reader, present, cluster, failed);
  const stateOf = (topic: string): TopicState => {
    const partitions = cluster.partitions.get(topic);
    if (partitions === undefined) return missing.get(topic) ?? { kind: 'unknown', reason: 'topic_unreadable' };
    const known = new Map<number, PartitionLog>();
    for (const partition of partitions.keys()) known.set(partition, logs.get(logKey(topic, partition)) ?? { reason: 'offset_error' });
    return { kind: 'present', partitions: known };
  };
  const judged = read.map((entry) => judgeGroup(entry, stateOf, config));

  const conditions: Condition[] = [];
  const available = brokers.filter((id) => !failed.has(id)).length;
  const brokerParams = { available, listed: brokers.length, min: rules.minBrokers };
  conditions.push(available < rules.minBrokers ? condition('brokers', 'failed', 'too_few', brokerParams) : condition('brokers', 'ok', null, brokerParams));

  const leaderParams = { partitions: cluster.leaderless.length, unreadable: cluster.unreadable };
  if (cluster.leaderless.length > 0) conditions.push(condition('leaders', 'failed', 'no_leader', leaderParams));
  else if (cluster.unreadable > 0) conditions.push(condition('leaders', 'no_data', 'topic_unreadable', leaderParams));
  else if (cluster.partitionCount === 0) conditions.push(condition('leaders', 'no_data', 'no_topics', leaderParams));
  else conditions.push(condition('leaders', 'ok', null, leaderParams));

  if (rules.underReplicated !== 'report') {
    const params = { partitions: cluster.underReplicated.length };
    if (cluster.underReplicated.length > 0) conditions.push(condition('replicas', rules.underReplicated === 'fail' ? 'failed' : 'warning', 'under_replicated', params));
    else if (cluster.partitionCount === 0 || cluster.unreadable > 0) conditions.push(condition('replicas', 'no_data', 'topic_unreadable', params));
    else conditions.push(condition('replicas', 'ok', null, params));
  }
  conditions.push(lagCondition(judged, groups.unasked, threshold));

  return { conditions, payload: payloadOf(judged, cluster, brokers.length, available, secrets) };
}

function payloadOf(groups: readonly Judged[], cluster: ClusterView, listed: number, available: number, secrets: readonly string[]): Payload {
  const topicName = (name: string): string | null => safeName(name, TOPIC_NAME, 249, secrets);
  const place = (name: string): Json => {
    const slash = name.lastIndexOf('/');
    return { topic: topicName(name.slice(0, slash)), partition: Number(name.slice(slash + 1)) };
  };
  const order = [...groups].sort((a, b) => {
    const [x, y] = [a.lag?.lag ?? -1n, b.lag?.lag ?? -1n];
    return x < y ? 1 : x > y ? -1 : 0;
  });
  return {
    brokers: { listed, available },
    partitions: {
      total: cluster.partitionCount,
      leaderless: cluster.leaderless.slice(0, MAX_SHOWN).map(place),
      leaderless_total: cluster.leaderless.length,
      under_replicated: cluster.underReplicated.slice(0, MAX_SHOWN).map(place),
      under_replicated_total: cluster.underReplicated.length,
    },
    groups_total: groups.length,
    // Lags are decimal texts: a JSON number cannot hold 64 bits.
    groups: order.slice(0, MAX_SHOWN).map((g) => ({
      group: safeName(g.group.id, GROUP_NAME, 255, secrets),
      state: g.state === null ? null : safeName(g.state, /^[A-Za-z]+$/, 40, secrets),
      lag: g.lag === null ? null : g.lag.lag.toString(),
      topics: (g.lag?.topics ?? []).slice(0, MAX_SHOWN_TOPICS).map((t) => ({ topic: topicName(t.topic), lag: t.lag.toString() })),
      expired_partitions: g.lag?.expired ?? 0,
      deleted_topics: g.lag?.deletedTopics ?? 0,
      unknown: Object.fromEntries(g.unknown),
    })),
  };
}
