import { describe, expect, it } from 'vitest';
import { CheckFailure } from '../node/shared/failure.ts';
import { collidingIntegers } from '../node/shared/testing/rules.ts';
import type { LagRules, Rows, TopicState } from './lag.ts';
import { TopicLog, groupLag, lagLevel, partitionLag } from './lag.ts';
import { maskMatcher } from './mask.ts';

const rules: LagRules = { expiredOffsets: 'count', missingOffset: 'no_data' };
const MAX = 2n ** 63n - 1n;

describe('a committed offset in a known log', () => {
  it.each([
    ['caught up', 10n, 0n, 10n, 0n],
    ['one behind', 9n, 0n, 10n, 1n],
    ['a full log of 64 bits', 0n, 0n, MAX, MAX],
    ['one behind beyond 2^53', 2n ** 53n, 0n, 2n ** 53n + 1n, 1n],
    ['beyond 2^53, not rounded', 2n ** 60n + 1n, 0n, 2n ** 60n + 4n, 3n],
    ['exactly at the start of the log', 5n, 5n, 10n, 5n],
  ])('%s', (_name, committed, start, end, lag) => expect(partitionLag(committed, start, end, rules)).toEqual({ lag, expired: false }));

  it('records deleted before they were read: counted, or only what is left', () => {
    expect(partitionLag(40n, 100n, 150n, rules)).toEqual({ lag: 110n, expired: true });
    expect(partitionLag(40n, 100n, 150n, { expiredOffsets: 'clamp' })).toEqual({ lag: 50n, expired: true });
    expect(partitionLag(100n, 100n, 150n, { expiredOffsets: 'clamp' })).toEqual({ lag: 50n, expired: false });
  });
  it.each([
    ['ahead of a log that was cut', 11n, 'offset_ahead'],
    ['negative', -2n, 'offset_invalid'],
  ])('%s is not known, never zero', (_name, committed, reason) => {
    for (const expiredOffsets of ['count', 'clamp'] as const) expect(partitionLag(committed, 0n, 10n, { expiredOffsets })).toEqual({ reason });
  });
});

type Row = readonly [topic: number, partition: number, offset: bigint, error?: number];
const rowsOf = (rows: readonly Row[], unreadableTopics = 0): Rows => ({
  topics: Uint32Array.from(rows.map((r) => r[0])),
  partitions: Int32Array.from(rows.map((r) => r[1])),
  offsets: BigInt64Array.from(rows.map((r) => r[2])),
  errors: Uint8Array.from(rows.map((r) => (r[3] === undefined || r[3] === 0 ? 0 : 1))),
  unreadableTopics,
});
type Part = readonly [start: bigint, end: bigint] | 'no_leader' | 'leader_unavailable' | 'offset_error' | null;
function topic(name: string, ...parts: Part[]): TopicLog {
  const log = new TopicLog(name, parts.length);
  parts.forEach((part, i) => {
    if (typeof part === 'string') log.unknown(i, part);
    else if (part !== null) log.set(i, part[0], part[1]);
  });
  log.seal();
  return log;
}
const ends = (name: string, ...values: bigint[]): TopicLog => topic(name, ...values.map((end) => [0n, end] as const));

describe('one group', () => {
  const unknown = (r: ReturnType<typeof groupLag>) => Object.fromEntries(r.unknown);
  let next = 0;
  const lag = (rows: readonly Row[], states: readonly TopicState[], change: Partial<LagRules> = {}) => groupLag(next++, rowsOf(rows), states, { ...rules, ...change });

  it('adds up partitions and topics without rounding', () => {
    const r = lag([[0, 0, 1n], [0, 1, 2n], [1, 0, 0n]], [ends('a', 2n, 4n), ends('b', 2n ** 60n)]);
    expect(r.lag).toBe(2n ** 60n + 3n);
    expect(r.topics).toEqual([{ topic: 'b', lag: 2n ** 60n }, { topic: 'a', lag: 3n }]);
    expect([r.unknown.size, r.empty]).toEqual([0, false]);
  });
  it('a sum over 64 bits stays exact', () => {
    expect(lag([[0, 0, 0n], [0, 1, 0n], [0, 2, 0n]], [ends('a', MAX, MAX, MAX)]).lag).toBe(MAX * 3n);
  });
  it('shows the topics with the largest lag', () => {
    const states = [3n, 9n, 1n, 7n, 5n, 8n, 2n].map((n, i) => ends(`t${i}`, n));
    const r = lag(states.map((_s, i) => [i, 0, 0n] as const), states);
    expect(r.topics.map((t) => t.lag)).toEqual([9n, 8n, 7n, 5n, 3n]);
    expect(r.lag).toBe(35n);
  });
  it('no offset: nothing to read is no lag, otherwise the caller decides', () => {
    const log = topic('a', [0n, 2n], [7n, 7n], [0n, 0n], [10n, 14n], [20n, 23n]);
    expect([lag([[0, 0, 2n]], [log]).lag, unknown(lag([[0, 0, 2n]], [log]))]).toEqual([0n, { offset_missing: 2 }]);
    const earliest = lag([[0, 0, 1n], [0, 4, 22n], [0, 3, -1n]], [log], { missingOffset: 'earliest' });
    expect([earliest.lag, earliest.unknown.size]).toEqual([1n + 1n + 4n, 0]);
  });
  it('a partition that is empty needs no offset, with one it is judged', () => {
    const log = topic('a', [5n, 5n], [0n, 1n]);
    expect(lag([[0, 1, 1n]], [log])).toMatchObject({ lag: 0n, empty: false });
    expect(unknown(lag([[0, 0, 9n], [0, 1, 1n]], [log]))).toEqual({ offset_ahead: 1 });
    // The offset of an empty partition does not stand for the missing one of another.
    expect(unknown(lag([[0, 0, 5n]], [log]))).toEqual({ offset_missing: 1 });
  });
  it('an offset with an error is not "no offset": the partition stays unknown', () => {
    const log = topic('a', [0n, 1n], [0n, 1_000_000n]);
    for (const missingOffset of ['earliest', 'no_data'] as const) {
      const r = lag([[0, 0, 1n], [0, 1, 1_000_000n, 29]], [log], { missingOffset });
      expect([r.lag, unknown(r)]).toEqual([0n, { offset_error: 1 }]);
      const none = lag([[0, 0, 1n], [0, 1, -1n, 29]], [log], { missingOffset });
      expect([none.lag, unknown(none)]).toEqual([0n, { offset_error: 1 }]);
    }
  });
  it('a deleted topic is left out and counted; alone it leaves an empty group', () => {
    const states: TopicState[] = [ends('a', 3n), { kind: 'deleted' }];
    expect(lag([[0, 0, 1n], [1, 0, 5n], [1, 1, 5n]], states)).toMatchObject({ lag: 2n, deletedTopics: 1, empty: false });
    expect(lag([[1, 0, 5n]], states)).toMatchObject({ deletedTopics: 1, empty: true });
  });
  it('a topic that is not visible is not known, once', () => {
    const r = lag([[0, 0, 5n], [0, 1, 5n]], [{ kind: 'unknown', reason: 'topic_forbidden' }]);
    expect([unknown(r), r.empty]).toEqual([{ topic_forbidden: 1 }, false]);
  });
  it('topics that cannot be asked about are not known', () => {
    expect(unknown(groupLag(0, rowsOf([], 3), [], rules))).toEqual({ topic_unreadable: 3 });
    expect(unknown(lag([[7, 0, 1n]], []))).toEqual({ topic_unreadable: 1 });
  });
  it.each([
    ['a partition without a leader', [[0, 0, 0n]], topic('a', 'no_leader'), { no_leader: 1 }],
    ['a partition whose leader does not answer, without an offset', [[0, 0, 1n]], topic('a', [0n, 1n], 'leader_unavailable'), { leader_unavailable: 1 }],
    ['a partition nobody answered for', [[0, 0, 1n]], topic('a', [0n, 1n], null), { offset_error: 1 }],
    ['an end that is not known', [[0, 0, 0n]], topic('a', [0n, -1n]), { offset_invalid: 1 }],
    ['a start that is not known', [[0, 0, 0n]], topic('a', [-1n, 5n]), { offset_invalid: 1 }],
    ['a start behind the end', [[0, 0, 0n]], topic('a', [9n, 5n]), { offset_invalid: 1 }],
    ['the same partition twice', [[0, 0, 1n], [0, 0, 1n]], ends('a', 1n), { offset_invalid: 1 }],
    ['a partition the topic does not have', [[0, 0, 1n], [0, 4, 1n], [0, -1, 1n], [0, 5, 1n, 3], [0, 6, -1n]], ends('a', 1n), { partition_missing: 3 }],
    ['an offset ahead of the log', [[0, 0, 9n]], ends('a', 1n), { offset_ahead: 1 }],
  ] as const)('%s is not known', (_name, rows, state, expected) => expect(unknown(lag(rows, [state]))).toEqual(expected));
  it('a partition sent twice is seen in every group for itself', () => {
    const log = ends('a', 5n);
    for (const group of [0, 1, 2]) expect(groupLag(group, rowsOf([[0, 0, 1n]]), [log], rules)).toMatchObject({ lag: 4n, unknown: new Map() });
  });
  it('a group does not change what the next one sees', () => {
    const log = ends('a', 5n, 5n);
    expect(groupLag(0, rowsOf([[0, 0, 5n], [0, 1, 5n]]), [log], rules).unknown.size).toBe(0);
    expect(Object.fromEntries(groupLag(1, rowsOf([[0, 0, 5n]]), [log], rules).unknown)).toEqual({ offset_missing: 1 });
  });
  it('no offsets at all is an empty group, only offsets with errors is not', () => {
    expect(lag([], [])).toMatchObject({ lag: 0n, empty: true });
    expect(lag([[0, 0, 1n, 29]], [ends('a', 1n)])).toMatchObject({ empty: false });
  });
});

describe('work', () => {
  const time = (work: () => unknown): number => {
    const start = performance.now();
    work();
    return performance.now() - start;
  };
  it('of many groups does not depend on the partitions they did not commit', () => {
    const size = 100_000;
    const log = new TopicLog('t', size);
    for (let p = 0; p < size; p += 1) log.set(p, 0n, 10n);
    log.seal();
    const rows = rowsOf([[0, 0, 0n]]);
    // Before: 200 groups x 100,000 partitions, 7.5 s.
    const ms = time(() => {
      for (let group = 0; group < 200; group += 1) {
        expect(groupLag(group, rows, [log], { ...rules, missingOffset: 'earliest' }).lag).toBe(BigInt(size) * 10n);
      }
    });
    expect(ms).toBeLessThan(500);
  });
  it('does not depend on the numbers a broker chose', () => {
    const chosen = collidingIntegers(20_000);
    const log = ends('t', 1n);
    // Before: 1 s and quadratic.
    expect(time(() => groupLag(0, rowsOf(chosen.map((p) => [0, p, 0n] as const)), [log], rules))).toBeLessThan(300);
  });
});

describe('threshold', () => {
  const level = (lag: bigint, atThreshold: 'fails' | 'passes', criticalLag: number | null = null) => lagLevel(lag, { maxLag: 5000, criticalLag, atThreshold });
  it('one level: failed with the severity of the check', () => {
    expect([4999n, 5000n, 5001n].map((l) => level(l, 'fails'))).toEqual(['ok', 'failed', 'failed']);
    expect([4999n, 5000n, 5001n].map((l) => level(l, 'passes'))).toEqual(['ok', 'ok', 'failed']);
  });
  it('two levels (G2)', () => {
    expect([4999n, 5000n, 49_999n, 50_000n].map((l) => level(l, 'fails', 50_000))).toEqual(['ok', 'warning', 'warning', 'critical']);
    expect([5000n, 5001n, 50_000n, 50_001n].map((l) => level(l, 'passes', 50_000))).toEqual(['ok', 'warning', 'warning', 'critical']);
  });
  it('a lag beyond 2^53 is over every threshold', () => {
    expect(level(MAX, 'fails', 50_000)).toBe('critical');
    expect(lagLevel(2n ** 70n, { maxLag: 1_000_000_000, criticalLag: Number.MAX_SAFE_INTEGER - 1, atThreshold: 'passes' })).toBe('critical');
  });
  it('a threshold of 0', () => {
    const zero = (lag: bigint, atThreshold: 'fails' | 'passes') => lagLevel(lag, { maxLag: 0, criticalLag: null, atThreshold });
    expect([zero(0n, 'fails'), zero(0n, 'passes'), zero(1n, 'passes')]).toEqual(['failed', 'ok', 'failed']);
  });
});

describe('mask of groups', () => {
  it.each([
    ['events-*', 'events-a', true],
    ['events-*', 'events-', true],
    ['events-*', 'events', false],
    ['events-*', 'my-events-a', false],
    ['*', '', true],
    ['*', 'anything', true],
    ['**', 'a', true],
    ['a*c', 'abc', true],
    ['a*c', 'ac', true],
    ['a*c', 'abcd', false],
    ['a*b*c', 'a1b2c', true],
    ['a*b*c', 'acb', false],
    ['*a', 'aaa', true],
    ['a.c', 'abc', false],
    ['a?', 'ab', false],
    ['[a]', 'a', false],
    ['', 'a', false],
    ['a', 'A', false],
  ])('%s against %s: %s', (mask, value, expected) => expect(maskMatcher(mask)(value)).toBe(expected));
  it('the work of one run is bounded over all values', () => {
    const match = maskMatcher('*a*a*a*b', 1000);
    const start = performance.now();
    expect(() => {
      for (let i = 0; i < 100; i += 1) match('a'.repeat(100));
    }).toThrow(CheckFailure);
    expect(() => maskMatcher(`${'*a'.repeat(120)}*b`)('a'.repeat(30_000_000))).toThrow(CheckFailure);
    expect(performance.now() - start).toBeLessThan(3000);
  });
});
