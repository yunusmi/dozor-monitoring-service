// Every state in which a condition is not known or empty, against every value of the rules that concern it. What a state
// means is written here a second time, so a state that falls through to "no data" or to ok is seen.
import { describe, expect, it } from 'vitest';
import type { FailureCode } from '../node/shared/failure.ts';
import { CheckFailure } from '../node/shared/failure.ts';
import type { Outcome } from '../node/shared/result.ts';
import { ALL_OUTCOMES, STRICT, vary } from '../node/shared/testing/rules.ts';
import { LIMITS } from './inspect.ts';
import type { KafkaRules } from './kafka.ts';
import { runKafka } from './kafka.ts';
import type { KafkaReader } from './reader.ts';
import { RULES } from './testing/rules.ts';
import type { CommittedRow, OffsetRow, PartitionMetadata, TopicMetadata } from './wire.ts';

const strict: KafkaRules = { ...RULES, noGroups: 'fail', groupsWithoutOffsets: 'fail', outcomes: STRICT };
const ALL_RULES: readonly KafkaRules[] = [
  ...vary(
    strict,
    ALL_OUTCOMES.map((outcomes) => ({ outcomes })),
    [{}, { noGroups: 'no_data' }],
    [{}, { groupsWithoutOffsets: 'no_data' }, { groupsWithoutOffsets: 'ignore' }],
  ),
  ...vary(
    strict,
    [{}, { outcomes: RULES.outcomes }],
    [{}, { underReplicated: 'fail' }, { underReplicated: 'warning' }],
    [{}, { missingOffset: 'earliest' }],
    [{}, { expiredOffsets: 'clamp' }],
    [{}, { atThreshold: 'passes' }],
  ),
];

// ---- a cluster in memory: two brokers, one topic with two partitions, one group that has read everything ----
interface World {
  readonly brokers: number;
  readonly topics: readonly TopicMetadata[];
  readonly groups: Readonly<Record<number, readonly string[]>>;
  readonly groupsError: number;
  readonly groupsErrorOf: number;
  readonly committedError: number;
  readonly committed: Readonly<Record<string, readonly (readonly [topic: string, rows: readonly CommittedRow[]])[]>>;
  readonly ends: readonly OffsetRow[];
  readonly starts: readonly OffsetRow[];
  readonly absent: readonly TopicMetadata[];
  readonly fails: Partial<Record<'cluster' | 'groups' | 'committed' | 'offsets' | 'absent', CheckFailure>>;
  readonly mask: string;
}
const partition = (id: number, change: Partial<PartitionMetadata> = {}): PartitionMetadata => ({ error: 0, partition: id, leader: 1, replicas: [1], isr: [1], ...change });
const topic = (change: Partial<TopicMetadata> = {}): TopicMetadata => ({ error: 0, topic: 'orders', partitions: [partition(0), partition(1)], ...change });
const other = (change: Partial<TopicMetadata> = {}): TopicMetadata => topic({ topic: 'other', ...change });
const row = (id: number, offset = 10n, error = 0): CommittedRow => ({ partition: id, offset, error });
const end = (id: number, offset = 10n, error = 0): OffsetRow => ({ partition: id, offset, error });
const commits = (...rows: CommittedRow[]): World['committed'] => ({ g: [['orders', rows]] });
const world: World = {
  brokers: 2,
  topics: [topic()],
  groups: { 1: ['g'] },
  groupsError: 0,
  groupsErrorOf: 1,
  committedError: 0,
  committed: commits(row(0), row(1)),
  ends: [end(0), end(1)],
  starts: [end(0, 0n), end(1, 0n)],
  absent: [],
  fails: {},
  mask: 'g*',
};

function readerOf(w: World): KafkaReader {
  const unless = <T>(failure: CheckFailure | undefined, value: T): Promise<T> => (failure === undefined ? Promise.resolve(value) : Promise.reject(failure));
  return {
    cluster: () => unless(w.fails.cluster, { brokers: Array.from({ length: w.brokers }, (_v, i) => ({ nodeId: i + 1, host: 'b', port: 1 })), topics: w.topics }),
    topics: () => unless(w.fails.absent, w.absent),
    groupsOf: (broker) =>
      unless(broker === w.groupsErrorOf ? w.fails.groups : undefined, {
        error: broker === w.groupsErrorOf ? w.groupsError : 0,
        groups: (w.groups[broker] ?? []).map((groupId) => ({ groupId, protocolType: groupId.endsWith('connect') ? 'connect' : 'consumer' })),
      }),
    committed: (_broker, id) => unless(w.fails.committed, { error: w.committedError, topics: (w.committed[id] ?? []).map(([name, rows]) => ({ topic: name, rows })) }),
    offsets: (_broker, { kind }) => unless(w.fails.offsets, [{ topic: 'orders', rows: kind === 'latest' ? w.ends : w.starts }]),
  };
}

// ---- what a state means ----
type Meaning = (rules: KafkaRules) => Outcome | 'ignore';
const ok: Meaning = () => 'ok';
const fail: Meaning = () => 'fail';
const never: Meaning = () => 'no_data';
/** Refused credentials always alert, whatever the rules are (Q-59, owner 2026-12-23, T-422). */
const denied: Meaning = fail;
const partlyDenied: Meaning = (r) => r.outcomes.partlyDenied;
const refused: Meaning = (r) => r.outcomes.addressRefused;
const unreachable: Meaning = (r) => r.outcomes.partlyUnreachable;
const overLimit: Meaning = (r) => r.outcomes.overLimit;
const unsupported: Meaning = (r) => r.outcomes.unsupported;
const noGroups: Meaning = (r) => r.noGroups;
const withoutOffsets: Meaning = (r) => r.groupsWithoutOffsets;
/** Every reason decides. */
const any =
  (...all: readonly Meaning[]): Meaning =>
  (rules) => {
    const found = all.map((meaning) => meaning(rules));
    return found.includes('fail') ? 'fail' : found.includes('no_data') ? 'no_data' : 'ok';
  };

/** `minBrokers`: `min_brokers` of the config, 1 when it is not given. */
type State = readonly [name: string, change: Partial<World>, meaning: Meaning, minBrokers?: number];
const configOf = (w: World, minBrokers = 1): object => ({
  brokers: Array.from({ length: minBrokers }, () => 'k:1'),
  tls: false,
  min_brokers: minBrokers,
  groups: w.mask,
  max_lag: 9,
});
const failure = (code: FailureCode): CheckFailure => new CheckFailure(code);
/** The codes a broker can end in. */
const DEAD = ['address_unavailable', 'bad_response', 'connection_closed', 'connection_refused', 'connect_failed', 'internal_error', 'timeout', 'tls_failed', 'tls_verify_failed', 'unreachable'] as const;
const DOUBT = [['too_large', overLimit], ['address_refused', refused], ['unsupported', unsupported], ['auth_failed', denied]] as const;
const CODES: readonly (readonly [FailureCode, Meaning])[] = [...DEAD.map((code) => [code, unreachable] as const), ...DOUBT];

const STATES: readonly State[] = [
  ['healthy', {}, ok],
  ['healthy, exact name', { mask: 'g' }, ok],
  ['an exact name that was found, and another broker that fails', { mask: 'g', groupsErrorOf: 2, fails: { groups: failure('timeout') } }, ok],

  // The whole run.
  ...DEAD.map((code): State => [`the cluster does not answer: ${code}`, { fails: { cluster: failure(code) } }, fail]),
  ...DOUBT.map(([code, meaning]): State => [`the cluster does not answer: ${code}`, { fails: { cluster: failure(code) } }, meaning]),
  ['too many groups', { groups: { 1: Array.from({ length: LIMITS.groups + 1 }, (_v, i) => `g${i}`) } }, overLimit],

  // brokers
  ['no broker in the list', { brokers: 0, topics: [] }, fail],
  ['fewer brokers than wanted', {}, fail, 3],
  ...DEAD.map((code): State => [`a broker that is needed is down: ${code}`, { fails: { groups: failure(code) } }, fail, 2]),
  ...DOUBT.map(([code, meaning]): State => [`a broker that is needed is in doubt: ${code}`, { fails: { groups: failure(code) } }, meaning, 2]),

  // groups
  ...CODES.map(([code, meaning]): State => [`the list of groups of one broker: ${code}`, { groupsErrorOf: 2, fails: { groups: failure(code) } }, meaning]),
  ...CODES.map(([code, meaning]): State => [`the list of groups, an exact name that is not found: ${code}`, { mask: 'nobody', groupsErrorOf: 2, fails: { groups: failure(code) } }, meaning]),
  ...[14, 15, 16, -1, 7, 42].map((error): State => [`the list of groups: error ${error}`, { groupsError: error }, unreachable]),
  ...[14, 15, 16, -1, 7, 42].map((error): State => [`the list of groups of another broker: error ${error}`, { groupsErrorOf: 2, groupsError: error }, unreachable]),
  ...[30, 31].map((error): State => [`the list of groups: error ${error}`, { groupsError: error }, partlyDenied]),
  ['no group at all', { groups: {} }, noGroups],
  ['no group of the mask', { mask: 'nobody-*' }, noGroups],
  ['only groups of another kind', { groups: { 1: ['g-connect'] } }, noGroups],
  ['a group id that cannot be asked for', { groups: { 1: ['g', `g${String.fromCharCode(0xfffd)}`] } }, unsupported],

  // committed offsets
  ...CODES.map(([code, meaning]): State => [`committed offsets: ${code}`, { fails: { committed: failure(code) } }, meaning]),
  ...[14, 15, 16, -1, 7, 25].map((error): State => [`committed offsets: error ${error}`, { committedError: error }, unreachable]),
  ['committed offsets that may not be read', { committedError: 30 }, partlyDenied],
  ...[-1, 3, 7].map((error): State => [`a committed offset: error ${error}`, { committed: commits(row(0), row(1, -1n, error)) }, unreachable]),
  ['a committed offset that may not be read', { committed: commits(row(0), row(1, -1n, 29)) }, partlyDenied],
  ['a group without offsets', { committed: {} }, withoutOffsets],
  ['only offsets -1', { committed: commits(row(0, -1n), row(1, -1n)) }, withoutOffsets],
  ['a partition without an offset', { committed: commits(row(0)) }, (r) => (r.missingOffset === 'earliest' ? 'fail' : 'no_data')],
  ['an offset ahead of the log', { committed: commits(row(0), row(1, 11n)) }, never],
  ['a negative offset', { committed: commits(row(0), row(1, -2n)) }, unreachable],
  ['an offset twice', { committed: commits(row(0), row(0), row(1)) }, unreachable],
  ['a partition the topic does not have', { committed: commits(row(0), row(1), row(2)) }, unreachable],
  ['a topic whose name cannot be asked for', { committed: { g: [['orders', [row(0), row(1)]], ['bad name', [row(0)]]] } }, unreachable],
  ['one group may not be read, another one has no offsets', { groups: { 1: ['g', 'g2'] }, committed: { g2: [['orders', [row(0), row(1, -1n, 29)]]] } }, any(withoutOffsets, partlyDenied)],

  // ends of the logs
  ...CODES.map(([code, meaning]): State => [`ends of the logs: ${code}`, { fails: { offsets: failure(code) } }, meaning]),
  ...[-1, 3, 5, 6, 7].map((error): State => [`the end of a log: error ${error}`, { ends: [end(0), end(1, -1n, error)] }, unreachable]),
  ['the end of a log that may not be read', { ends: [end(0), end(1, -1n, 29)] }, partlyDenied],
  ['the start of a log: error -1', { starts: [end(0, 0n), end(1, -1n, -1)] }, unreachable],
  ['the start of a log that may not be read', { starts: [end(0, 0n), end(1, -1n, 29)] }, partlyDenied],
  ['an end that is not sent', { ends: [end(0)] }, unreachable],
  ['an end that is not known', { ends: [end(0), end(1, -1n)] }, unreachable],
  ['a start behind the end', { starts: [end(0, 0n), end(1, 11n)] }, unreachable],
  ['an end twice', { ends: [end(0), end(0)] }, unreachable],
  ['an end nobody asked for', { ends: [end(0), end(7)] }, unreachable],

  // topics that are not in the list
  ...CODES.map(([code, meaning]): State => [`a topic that is not listed: ${code}`, { topics: [other()], fails: { absent: failure(code) } }, meaning]),
  ...[0, -1, 5].map((error): State => [`a topic that is not listed: error ${error}`, { topics: [other()], absent: [topic({ error })] }, unreachable]),
  ['a topic that is not listed and may not be seen', { topics: [other()], absent: [topic({ error: 29 })] }, partlyDenied],
  ['a topic that is not listed, no answer about it', { topics: [other()] }, unreachable],
  ['all topics of the group are deleted', { topics: [other()], absent: [topic({ error: 3 })] }, withoutOffsets],
  ['all topics of the cluster are gone', { topics: [], absent: [topic({ error: 3 })] }, any(noGroups, withoutOffsets)],
  ['one topic of the group is deleted', { committed: { g: [['orders', [row(0), row(1)]], ['gone', [row(0)]]] }, absent: [topic({ topic: 'gone', error: 3 })] }, ok],

  // leaders and replicas
  ['no topics and no groups', { topics: [], groups: {} }, noGroups],
  ['a partition without a leader', { topics: [topic(), other({ partitions: [partition(0, { leader: -1 })] })] }, fail],
  ['a partition without a leader, error 5', { topics: [topic(), other({ partitions: [partition(0, { error: 5 })] })] }, fail],
  ...[-1, 5, 7].map((error): State => [`a topic: error ${error}`, { topics: [topic(), other({ error, partitions: [] })] }, unreachable]),
  ['a topic that may not be seen', { topics: [topic(), other({ error: 29, partitions: [] })] }, partlyDenied],
  ['two topics, one not understood and one that may not be seen', { topics: [topic(), other({ error: 29, partitions: [] }), topic({ topic: 'x', error: 7, partitions: [] })] }, any(partlyDenied, unreachable)],
  ['a topic without partitions', { topics: [topic(), other({ partitions: [] })] }, unreachable],
  ['only a topic without partitions', { topics: [other({ partitions: [] })], absent: [topic({ error: 3 })] }, any(unreachable, withoutOffsets)],
  ['a topic with a bad name', { topics: [topic(), topic({ topic: 'bad name' })] }, unreachable],
  ['a partition: error 7', { topics: [topic(), other({ partitions: [partition(0, { error: 7 })] })] }, unreachable],
  ['a partition twice', { topics: [topic(), other({ partitions: [partition(0), partition(0)] })] }, unreachable],
  ['a leader that is not in the list of brokers', { topics: [topic(), other({ partitions: [partition(0, { leader: 9 })] })] }, unreachable],
  ['a missing replica of the answer (9)', { topics: [topic(), other({ partitions: [partition(0, { error: 9 })] })] }, ok],
  ['under-replicated', { topics: [topic(), other({ partitions: [partition(0, { replicas: [1, 2] })] })] }, (r) => (r.underReplicated === 'report' ? 'ok' : 'fail')],

  // A known outage is seen whatever else is not known.
  ['a lag over the threshold', { ends: [end(0), end(1, 9000n)] }, fail],
  ['a lag over the threshold, next to a partition that is not known', { ends: [end(0, 9000n), end(1, -1n, 29)] }, fail],
  ['a lag over the threshold, next to a broker that fails', { ends: [end(0), end(1, 9000n)], groupsErrorOf: 2, fails: { groups: failure('too_large') } }, fail],
  ['a lag over the threshold, next to a topic that is not known', { ends: [end(0), end(1, 9000n)], topics: [topic(), other({ error: 29, partitions: [] })] }, fail],
];

describe('every state against every value of the rules', () => {
  it.each(STATES.map(([name, ...state]) => [name, state] as const))('%s', async (_name, [change, meaning, minBrokers]) => {
    const w: World = { ...world, ...change };
    for (const rules of ALL_RULES) {
      const options = { timeoutMs: 60_000, approve: () => Promise.resolve(null), auth: null, ca: null, rules };
      // A partition without an offset has 10 records.
      const result = await runKafka(configOf(w, minBrokers), options, () => readerOf(w));
      const expected = meaning(rules);
      expect([result.outcome, rules, result.conditions]).toEqual([expected === 'ignore' ? 'ok' : expected, rules, result.conditions]);
    }
  });
  it('with every rule on fail only a complete correct answer is ok, and only what never alerts is no data', async () => {
    const seen: Record<string, string[]> = { ok: [], no_data: [], fail: [] };
    for (const [name, change, , minBrokers] of STATES) {
      const options = { timeoutMs: 60_000, approve: () => Promise.resolve(null), auth: null, ca: null, rules: { ...strict, underReplicated: 'fail' as const } };
      const w: World = { ...world, ...change };
      seen[(await runKafka(configOf(w, minBrokers), options, () => readerOf(w))).outcome]?.push(name);
    }
    expect(seen.ok).toEqual([
      'healthy',
      'healthy, exact name',
      'an exact name that was found, and another broker that fails',
      'one topic of the group is deleted',
      'a missing replica of the answer (9)',
    ]);
    expect(seen.no_data).toEqual(['a partition without an offset', 'an offset ahead of the log']);
    expect(seen.fail?.length).toBe(STATES.length - 7);
  });
});
