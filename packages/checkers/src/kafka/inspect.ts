// What the check asks a cluster and what it concludes (K1): brokers, partitions without a leader, replicas, lag per group.
// Knows only the KafkaReader interface.
//
// Sizes, ids and names are chosen by the cluster. So nothing here costs a product of them; an answer is reduced to what is
// needed before the next one is asked for; the event loop turns between groups; names are keys only behind a prefix (V8
// does not seed the hash of numbers and of texts that look like one); numbers of the cluster are keys only where there are
// at most MAX_BROKERS of them.
import { CheckFailure, toFailure } from '../node/shared/failure.ts';
import type { Params } from '../node/shared/failure.ts';
import type { Condition, Json, OutcomeRules, Payload, UnknownOutcome } from '../node/shared/result.ts';
import { condition, safeName, unknownLevel } from '../node/shared/result.ts';
import type { GroupLag, LagRules, Reason, Rows, Threshold, TopicState } from './lag.ts';
import { FORBIDDEN, REASONS, TopicLog, groupLag, lagLevel } from './lag.ts';
import { maskMatcher } from './mask.ts';
import type { GroupListing, KafkaReader, Pace } from './reader.ts';
import type { CommittedTopic, OffsetKind, OffsetTopic, TopicMetadata } from './wire.ts';

export interface InspectRules extends LagRules {
  readonly minBrokers: number;
  readonly underReplicated: 'fail' | 'warning' | 'report';
  /**
   * A group that has no offset in any topic that exists: new, dead, its offsets expired, its topics deleted, or the offsets of
   * the cluster are lost. The last two never alert with no_data, and are green with `ignore`.
   */
  readonly groupsWithoutOffsets: UnknownOutcome | 'ignore';
  /** The mask matches no group, or the cluster shows no topic: a typo would never alert with no_data. */
  readonly noGroups: UnknownOutcome;
  readonly outcomes: OutcomeRules;
}

export interface InspectConfig {
  readonly groups: string;
  readonly threshold: Threshold;
  readonly rules: InspectRules;
  /** Never shown, also when the cluster repeats them. */
  readonly secrets: readonly string[];
}

export const LIMITS = {
  topics: 20_000,
  partitions: 100_000,
  /** Of one partition. */
  replicas: 100,
  groups: 200,
  parallel: 8,
  batchPartitions: 2000,
  absentTopics: 2000,
} as const;
const MAX_SHOWN = 20;
const ERROR = { unknownTopic: 3, noLeader: 5, replicaNotAvailable: 9, loading: 14, coordinator: 15, notCoordinator: 16, topicForbidden: 29, groupForbidden: 30, clusterForbidden: 31 };
const TOPIC_NAME = /^[A-Za-z0-9._-]+$/;
const isTopicName = (name: string): boolean => name.length <= 249 && TOPIC_NAME.test(name);
/** The contract allows a mask of 255 characters. */
const MAX_GROUP_ID = 255;
/** What bytes that are not UTF-8 are read as. */
const REPLACEMENT = String.fromCharCode(0xfffd);
// Printable text without control, format and separator characters except the space.
const GROUP_NAME = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;

/** Never a text that looks like a number, whatever the name is. */
export const key = (name: string): string => `n:${name}`;

/** The limits of the whole run are the end of the run, not a property of one broker. */
const endsRun = (failure: CheckFailure): boolean => failure.code === 'too_large' && failure.params.what === 'run';

/** Runs `work` for every item, a few at a time. A failure of one item is the result of this item. */
async function each<T, R>(pace: Pace, items: readonly T[], work: (item: T, index: number) => Promise<R>): Promise<readonly (R | CheckFailure)[]> {
  const results = new Array<R | CheckFailure>(items.length);
  let next = 0;
  const runner = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) {
      const item = items[i];
      if (item === undefined) return;
      if (pace.ended) throw new CheckFailure('aborted');
      try {
        results[i] = await work(item, i);
      } catch (error) {
        const failure = toFailure(error);
        if (endsRun(failure)) throw failure;
        results[i] = failure;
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

// ---- brokers ----
/**
 * Codes that say "this broker cannot be used": it does not answer, its name does not resolve, or what answers there is not a
 * broker. The others are limits of the checker, its policy, its rights or its protocol versions.
 */
const DOWN = [
  'address_unavailable',
  'bad_response',
  'connection_closed',
  'connection_refused',
  'connect_failed',
  'internal_error',
  'timeout',
  'tls_failed',
  'tls_verify_failed',
  'unreachable',
];

class Brokers {
  readonly ids: readonly number[];
  private readonly down = new Set<number>();
  /** It answered, but not in a way that tells whether it works. */
  private readonly doubtful = new Map<number, string>();
  private readonly rules: InspectRules;

  constructor(ids: readonly number[], rules: InspectRules) {
    this.ids = ids;
    this.rules = rules;
  }

  failed(id: number, failure: CheckFailure): void {
    // Only ids of the list: at most MAX_BROKERS of them.
    if (!this.ids.includes(id)) return;
    if (DOWN.includes(failure.code)) this.down.add(id);
    else if (failure.code !== 'forbidden') this.doubtful.set(id, failure.code);
  }

  get available(): number {
    return this.ids.length - this.down.size;
  }

  condition(): Condition {
    const { minBrokers } = this.rules;
    const doubtful = [...this.doubtful].filter(([id]) => !this.down.has(id)).map(([, code]) => code);
    const params = { available: this.available, listed: this.ids.length, min: minBrokers, unknown: doubtful.length };
    if (this.available < minBrokers) return condition('brokers', 'failed', 'too_few', params);
    if (this.available - doubtful.length < minBrokers) {
      const alerts = doubtful.some((code) => unknownLevel(code, this.rules.outcomes) === 'failed');
      return condition('brokers', alerts ? 'failed' : 'no_data', 'brokers_unknown', params);
    }
    return condition('brokers', 'ok', null, params);
  }
}

// ---- topics ----
interface TopicMeta {
  readonly name: string;
  readonly size: number;
  /** -1: no leader; by partition. */
  readonly leaders: Int32Array;
}

interface ClusterView {
  readonly topics: readonly TopicMeta[];
  /** Position of a topic by `key` of its name. */
  readonly positions: ReadonlyMap<string, number>;
  /** Topics and partitions whose state is not known, by reason. */
  readonly unreadable: ReadonlyMap<string, number>;
  readonly leaderless: Places;
  readonly underReplicated: Places;
  readonly partitionCount: number;
}

/** A count and the first few: there can be as many as partitions. */
class Places {
  readonly shown: { readonly topic: string; readonly partition: number }[] = [];
  count = 0;

  add(topic: string, partition: number): void {
    this.count += 1;
    if (this.shown.length < MAX_SHOWN) this.shown.push({ topic, partition });
  }
}

const topicReason = (error: number): string => (error === ERROR.topicForbidden ? 'topic_forbidden' : 'topic_unreadable');

/** `brokers`: ids of the brokers in the same answer, at most MAX_BROKERS. */
function view(topics: readonly TopicMetadata[], brokers: ReadonlySet<number>): ClusterView {
  if (topics.length > LIMITS.topics) throw new CheckFailure('too_large', { what: 'topics' });
  const list: TopicMeta[] = [];
  const positions = new Map<string, number>();
  const leaderless = new Places();
  const underReplicated = new Places();
  const unreadable = new Map<string, number>();
  const unread = (error: number): void => void unreadable.set(topicReason(error), (unreadable.get(topicReason(error)) ?? 0) + 1);
  let partitionCount = 0;
  for (const { error, topic, partitions } of topics) {
    partitionCount += partitions.length;
    if (partitionCount > LIMITS.partitions) throw new CheckFailure('too_large', { what: 'partitions' });
    const size = partitions.length;
    const leaders = new Int32Array(size).fill(-1);
    const seen = new Uint8Array(size);
    // Kafka numbers partitions 0..n-1. Anything else is not understood, and no number of it is used any further.
    let readable = error === 0 && size > 0 && isTopicName(topic);
    for (const { error: code, partition, leader, replicas, isr } of partitions) {
      if (partition < 0 || partition >= size || seen[partition] === 1 || replicas.length > LIMITS.replicas || isr.length > LIMITS.replicas) {
        readable = false;
        break;
      }
      seen[partition] = 1;
      if (leader < 0 || code === ERROR.noLeader) leaderless.add(topic, partition);
      else if (code !== 0 && code !== ERROR.replicaNotAvailable) unread(code);
      // A leader that the same answer does not list as a broker is not known to lead.
      else if (!brokers.has(leader)) unread(0);
      if (code !== ERROR.noLeader) leaders[partition] = leader;
      if (new Set(isr).size < new Set(replicas).size) underReplicated.add(topic, partition);
    }
    if (!readable) {
      unread(error);
      continue;
    }
    const name = key(topic);
    if (positions.has(name)) throw new CheckFailure('bad_response', { what: 'topics' });
    positions.set(name, list.length);
    list.push({ name: topic, size, leaders });
  }
  return { topics: list, positions, unreadable, leaderless, underReplicated, partitionCount };
}

// ---- groups ----
interface Group {
  readonly id: string;
  readonly broker: number;
}
interface Groups {
  readonly found: readonly Group[];
  /** Why groups may be missing: brokers that could not be asked and ids that cannot be used, one entry for each reason. */
  readonly missing: ReadonlyMap<string, number>;
}

/** Codes of a broker that is there and cannot answer about groups now (it is starting, or the group is moving). */
const LOADING = [ERROR.loading, ERROR.coordinator, ERROR.notCoordinator];

/** Also for an exact name the lists are read: FindCoordinator would make a fresh cluster create its offsets topic. */
async function findGroups(reader: KafkaReader, pace: Pace, mask: string, brokers: Brokers): Promise<Groups> {
  const matches = maskMatcher(mask);
  const found = new Map<string, Group>();
  const missing = new Map<string, number>();
  const note = (reason: string): void => void missing.set(reason, (missing.get(reason) ?? 0) + 1);
  const take = (groups: readonly GroupListing[], broker: number): void => {
    for (const { groupId, protocolType } of groups) {
      // Kafka Connect and others keep no offsets in their group; an empty type is a group that only commits.
      if ((protocolType !== 'consumer' && protocolType !== '') || !matches(groupId)) continue;
      // An id that does not survive the way there and back cannot be asked for.
      if (groupId.length > MAX_GROUP_ID || groupId.includes(REPLACEMENT)) {
        note('unsupported');
        continue;
      }
      const name = key(groupId);
      if (found.has(name)) continue;
      if (found.size >= LIMITS.groups) throw new CheckFailure('too_large', { what: 'run', limit: 'groups' });
      found.set(name, { id: groupId, broker });
    }
  };
  await each(pace, brokers.ids, async (broker) => {
    try {
      const { error, groups } = await reader.groupsOf(broker);
      if (error === 0) take(groups, broker);
      else if (error === ERROR.groupForbidden || error === ERROR.clusterForbidden) note('forbidden');
      else if (LOADING.includes(error)) note('coordinator_loading');
      // An error of the protocol is an answer of a broker that works.
      else note('groups_error');
    } catch (error) {
      const failure = toFailure(error);
      if (endsRun(failure)) throw failure;
      brokers.failed(broker, failure);
      note(failure.code);
    }
    await pace.turn();
  });
  return { found: [...found.values()], missing };
}

interface GroupOffsets {
  readonly group: Group;
  readonly rows: Rows | null;
  readonly reason: string | null;
}

const NO_ROWS: Rows = { topics: new Uint32Array(0), partitions: new Int32Array(0), offsets: new BigInt64Array(0), errors: new Uint8Array(0), unreadableTopics: 0 };

/** Names of committed topics that are not in the list of all topics; their positions come after those of the list. */
class AbsentTopics {
  readonly names: string[] = [];
  private readonly positions = new Map<string, number>();
  private readonly offset: number;

  constructor(offset: number) {
    this.offset = offset;
  }

  /** null: too many of them, or a name that is not one. */
  position(name: string): number | null {
    if (!isTopicName(name)) return null;
    const known = this.positions.get(key(name));
    if (known !== undefined) return known;
    if (this.names.length >= LIMITS.absentTopics) return null;
    const position = this.offset + this.names.length;
    this.names.push(name);
    this.positions.set(key(name), position);
    return position;
  }
}

/** An answer of OffsetFetch as numbers in flat arrays: the answer itself is not kept. */
function reduceRows(topics: readonly CommittedTopic[], cluster: ClusterView, absent: AbsentTopics): Rows {
  // A topic with offsets -1 only was never consumed.
  const used = topics.filter(({ rows }) => rows.some((row) => row.offset !== -1n || row.error !== 0));
  if (used.length === 0) return NO_ROWS;
  const placed: { readonly position: number; readonly topic: CommittedTopic }[] = [];
  let unreadableTopics = 0;
  let size = 0;
  for (const topic of used) {
    const position = cluster.positions.get(key(topic.topic)) ?? absent.position(topic.topic);
    if (position === null) {
      unreadableTopics += 1;
      continue;
    }
    placed.push({ position, topic });
    size += topic.rows.length;
  }
  const rows = { topics: new Uint32Array(size), partitions: new Int32Array(size), offsets: new BigInt64Array(size), errors: new Uint8Array(size), unreadableTopics };
  let i = 0;
  for (const { position, topic } of placed) {
    for (const { partition, offset, error } of topic.rows) {
      rows.topics[i] = position;
      rows.partitions[i] = partition;
      rows.offsets[i] = offset;
      rows.errors[i] = error === 0 ? 0 : error === ERROR.topicForbidden ? FORBIDDEN : 1;
      i += 1;
    }
  }
  return rows;
}

async function readGroups(
  reader: KafkaReader,
  pace: Pace,
  groups: readonly Group[],
  cluster: ClusterView,
  absent: AbsentTopics,
  brokers: Brokers,
): Promise<readonly GroupOffsets[]> {
  const answers = await each(pace, groups, async ({ id, broker }): Promise<Omit<GroupOffsets, 'group'>> => {
    const { error, topics } = await reader.committed(broker, id);
    if (error === ERROR.groupForbidden) return { rows: null, reason: 'forbidden' };
    if (error !== 0) return { rows: null, reason: 'coordinator_error' };
    const rows = reduceRows(topics, cluster, absent);
    await pace.turn();
    return { rows, reason: null };
  });
  return groups.map((group, i) => {
    const answer = answers[i];
    if (answer !== undefined && !(answer instanceof CheckFailure)) return { group, ...answer };
    const failure = answer ?? new CheckFailure('internal_error');
    brokers.failed(group.broker, failure);
    const reason = DOWN.includes(failure.code) ? 'coordinator_unavailable' : failure.code;
    return { group, rows: null, reason };
  });
}

// ---- logs ----
/** Start and end of the log of every partition of the topics at `positions`, asked from the leaders. */
async function readLogs(
  reader: KafkaReader,
  pace: Pace,
  positions: readonly number[],
  cluster: ClusterView,
  brokers: Brokers,
): Promise<ReadonlyMap<number, TopicLog>> {
  const logs = new Map<number, TopicLog>();
  // By position in the list of brokers: a leader that is not in the list is never a key.
  const byLeader: { log: TopicLog; partition: number }[][] = brokers.ids.map(() => []);
  const leaderAt = new Map(brokers.ids.map((id, i) => [id, i]));
  for (const position of positions) {
    const meta = cluster.topics[position];
    if (meta === undefined) continue;
    const log = new TopicLog(meta.name, meta.size);
    logs.set(position, log);
    for (let partition = 0; partition < meta.size; partition += 1) {
      const leader = meta.leaders[partition] ?? -1;
      const list = leader < 0 ? undefined : byLeader[leaderAt.get(leader) ?? -1];
      if (list === undefined) log.unknown(partition, leader < 0 ? 'no_leader' : 'leader_unavailable');
      else list.push({ log, partition });
    }
  }
  const jobs = byLeader.flatMap((list, i) => chunks(list, LIMITS.batchPartitions).map((part) => ({ leader: brokers.ids[i] ?? -1, part })));
  const answers = await each(pace, jobs, async ({ leader, part }) => {
    const request: { topic: string; partitions: number[] }[] = [];
    for (const { log, partition } of part) {
      const last = request.at(-1);
      if (last?.topic === log.name) last.partitions.push(partition);
      else request.push({ topic: log.name, partitions: [partition] });
    }
    const ask = async (kind: OffsetKind): Promise<readonly Offset[]> => place(part, await reader.offsets(leader, { kind, topics: request }));
    const ends = await ask('latest');
    const starts = await ask('earliest');
    part.forEach(({ log, partition }, i) => {
      const [start, end] = [starts[i], ends[i]];
      if (typeof start === 'bigint' && typeof end === 'bigint') log.set(partition, start, end);
      else if (start === 'topic_forbidden' || end === 'topic_forbidden') log.unknown(partition, 'topic_forbidden');
    });
    await pace.turn();
  });
  answers.forEach((answer, i) => {
    const job = jobs[i];
    if (job === undefined || !(answer instanceof CheckFailure)) return;
    brokers.failed(job.leader, answer);
    // The failures with a rule of their own keep it; everything else is a leader that cannot be used.
    const reason = REASONS.find((r) => r === answer.code) ?? 'leader_unavailable';
    for (const { log, partition } of job.part) log.unknown(partition, reason);
  });
  for (const log of logs.values()) log.seal();
  return logs;
}

type Offset = bigint | 'topic_forbidden' | null;

/** The offsets of an answer at the positions of the request; null where the broker reports an error or nothing. */
function place(part: readonly { readonly log: TopicLog; readonly partition: number }[], answer: readonly OffsetTopic[]): readonly Offset[] {
  const bad = (): CheckFailure => new CheckFailure('bad_response', { what: 'offsets' });
  if (answer.reduce((sum, t) => sum + t.rows.length, 0) > part.length) throw bad();
  const byTopic = new Map<string, Map<number, number>>();
  part.forEach(({ log, partition }, i) => {
    const name = key(log.name);
    const own = byTopic.get(name) ?? new Map<number, number>();
    byTopic.set(name, own);
    // Our own numbers 0..n-1, not those of the answer.
    own.set(partition, i);
  });
  const offsets = new Array<Offset>(part.length).fill(null);
  const seen = new Uint8Array(part.length);
  for (const { topic, rows } of answer) {
    const own = byTopic.get(key(topic));
    for (const { partition, error, offset } of rows) {
      const i = own?.get(partition);
      if (i === undefined || seen[i] === 1) throw bad();
      seen[i] = 1;
      offsets[i] = error === 0 ? offset : error === ERROR.topicForbidden ? 'topic_forbidden' : null;
    }
  }
  return offsets;
}

/** Topics with committed offsets that the list of all topics does not have: deleted, or not shown to this account. */
async function readAbsent(reader: KafkaReader, names: readonly string[]): Promise<readonly TopicState[]> {
  if (names.length === 0) return [];
  const states = new Map<string, TopicState>();
  let failure: CheckFailure | null = null;
  try {
    const answer = await reader.topics(names);
    if (answer.length > names.length) throw new CheckFailure('bad_response', { what: 'topics' });
    for (const { topic, error } of answer) {
      // Long names would be hashed by their length alone.
      if (!isTopicName(topic)) continue;
      if (error === ERROR.unknownTopic) states.set(key(topic), { kind: 'deleted' });
      else states.set(key(topic), { kind: 'unknown', reason: topicReason(error) });
    }
  } catch (error) {
    failure = toFailure(error);
    if (endsRun(failure)) throw failure;
  }
  const reason = failure?.code ?? 'topic_unreadable';
  return names.map((name) => states.get(key(name)) ?? { kind: 'unknown', reason });
}

// ---- the answers ----
/**
 * Every reason decides: one that alerts must not be hidden by another one that came first. The reasons with a rule of this
 * check are answered here, all others by unknownLevel.
 */
function unknownCondition(name: string, reasons: Iterable<string>, rules: InspectRules, params: Params): Condition {
  const all = [...reasons];
  const alerts = (reason: string): boolean => {
    if (reason === 'no_groups' || reason === 'no_topics') return rules.noGroups === 'fail';
    if (reason === 'no_offsets') return rules.groupsWithoutOffsets === 'fail';
    return unknownLevel(reason, rules.outcomes) === 'failed';
  };
  const alerting = all.find(alerts);
  return condition(name, alerting === undefined ? 'no_data' : 'failed', alerting ?? all[0] ?? 'unknown', params);
}

interface Judged {
  readonly group: Group;
  readonly lag: GroupLag | null;
  readonly unknown: ReadonlyMap<string, number>;
  readonly level: ReturnType<typeof lagLevel>;
}

function judgeGroup(index: number, entry: GroupOffsets, states: readonly TopicState[], config: InspectConfig): Judged {
  const { group, rows, reason } = entry;
  if (rows === null) return { group, lag: null, unknown: new Map([[reason ?? 'unknown', 1]]), level: 'ok' };
  const lag = groupLag(index, rows, states, config.rules);
  const unknown = new Map(lag.unknown);
  if (lag.empty && config.rules.groupsWithoutOffsets !== 'ignore') unknown.set('no_offsets', 1);
  // The known part is already over the threshold: what is missing cannot make it less.
  return { group, lag, unknown, level: lagLevel(lag.lag, config.threshold) };
}

function lagCondition(groups: readonly Judged[], missing: ReadonlyMap<string, number>, config: InspectConfig): Condition {
  const { threshold, rules } = config;
  const over = groups.filter((g) => g.level !== 'ok');
  const unknown = groups.filter((g) => g.unknown.size > 0);
  const params = {
    max_lag: threshold.maxLag,
    critical_lag: threshold.criticalLag,
    groups: groups.length,
    over: over.length,
    unknown_groups: unknown.length,
    missing: [...missing.values()].reduce((sum, n) => sum + n, 0),
  };
  const worstLevel = over.some((g) => g.level === 'critical') ? 'critical' : (over[0]?.level ?? 'ok');
  if (worstLevel !== 'ok') return condition('lag', worstLevel, 'threshold', params);
  const reasons = new Set<string>(unknown.flatMap((g) => [...g.unknown.keys()]));
  // An exact name that was found does not depend on the other brokers.
  const complete = groups.length > 0 && !config.groups.includes('*');
  if (!complete) for (const reason of missing.keys()) reasons.add(reason);
  if (groups.length === 0 && reasons.size === 0) reasons.add('no_groups');
  return reasons.size === 0 ? condition('lag', 'ok', null, params) : unknownCondition('lag', reasons, rules, params);
}

export async function inspect(
  reader: KafkaReader,
  pace: Pace,
  config: InspectConfig,
): Promise<{ readonly conditions: readonly Condition[]; readonly payload: Payload }> {
  const { rules } = config;
  const metadata = await reader.cluster();
  const cluster = view(metadata.topics, new Set(metadata.brokers.map((b) => b.nodeId)));
  await pace.turn();
  const brokers = new Brokers(
    metadata.brokers.map((b) => b.nodeId),
    rules,
  );

  const groups = await findGroups(reader, pace, config.groups, brokers);
  const absent = new AbsentTopics(cluster.topics.length);
  // Committed offsets first, the ends of the logs after them: so a busy group is not taken for one ahead of its log.
  const read = await readGroups(reader, pace, groups.found, cluster, absent, brokers);
  const used = new Uint8Array(cluster.topics.length);
  for (const { rows } of read) for (const position of rows?.topics ?? []) if (position < used.length) used[position] = 1;
  const logs = await readLogs(reader, pace, [...used.keys()].filter((position) => used[position] === 1), cluster, brokers);
  const absentStates = await readAbsent(reader, absent.names);
  const notAsked: TopicState = { kind: 'unknown', reason: 'offset_error' satisfies Reason };
  const states: TopicState[] = [...cluster.topics.map((_topic, position) => logs.get(position) ?? notAsked), ...absentStates];

  const judged: Judged[] = [];
  for (const [index, entry] of read.entries()) {
    judged.push(judgeGroup(index, entry, states, config));
    await pace.turn();
  }

  const conditions: Condition[] = [brokers.condition()];
  const unread = [...cluster.unreadable.keys(), ...(cluster.topics.length === 0 && cluster.unreadable.size === 0 ? ['no_topics'] : [])];
  const leaderParams = { partitions: cluster.leaderless.count, unreadable: [...cluster.unreadable.values()].reduce((sum, n) => sum + n, 0) };
  if (cluster.leaderless.count > 0) conditions.push(condition('leaders', 'failed', 'no_leader', leaderParams));
  else if (unread.length > 0) conditions.push(unknownCondition('leaders', unread, rules, leaderParams));
  else conditions.push(condition('leaders', 'ok', null, leaderParams));

  if (rules.underReplicated !== 'report') {
    const params = { partitions: cluster.underReplicated.count };
    if (cluster.underReplicated.count > 0) conditions.push(condition('replicas', rules.underReplicated === 'fail' ? 'failed' : 'warning', 'under_replicated', params));
    else if (unread.length > 0) conditions.push(unknownCondition('replicas', unread, rules, params));
    else conditions.push(condition('replicas', 'ok', null, params));
  }
  conditions.push(lagCondition(judged, groups.missing, config));
  return { conditions, payload: payloadOf(judged, cluster, brokers, config.secrets) };
}

function payloadOf(groups: readonly Judged[], cluster: ClusterView, brokers: Brokers, secrets: readonly string[]): Payload {
  const topicName = (name: string): string | null => safeName(name, TOPIC_NAME, 249, secrets);
  const places = (list: Places): Json => list.shown.map(({ topic, partition }) => ({ topic: topicName(topic), partition }));
  const order = [...groups].sort((a, b) => {
    const [x, y] = [a.lag?.lag ?? -1n, b.lag?.lag ?? -1n];
    return x < y ? 1 : x > y ? -1 : 0;
  });
  return {
    brokers: { listed: brokers.ids.length, available: brokers.available },
    partitions: {
      total: cluster.partitionCount,
      leaderless: places(cluster.leaderless),
      leaderless_total: cluster.leaderless.count,
      under_replicated: places(cluster.underReplicated),
      under_replicated_total: cluster.underReplicated.count,
    },
    groups_total: groups.length,
    // Lags are decimal texts: a JSON number cannot hold 64 bits.
    groups: order.slice(0, MAX_SHOWN).map((g) => ({
      group: safeName(g.group.id, GROUP_NAME, 255, secrets),
      lag: g.lag === null ? null : g.lag.lag.toString(),
      topics: (g.lag?.topics ?? []).map((t) => ({ topic: topicName(t.topic), lag: t.lag.toString() })),
      expired_partitions: g.lag?.expired ?? 0,
      deleted_topics: g.lag?.deletedTopics ?? 0,
      unknown: Object.fromEntries(g.unknown),
    })),
  };
}
