import { describe, expect, it } from 'vitest';
import { CheckFailure } from '../node/shared/failure.ts';
import type { LagRules, PartitionLog, TopicState } from './lag.ts';
import { groupLag, lagLevel, partitionLag } from './lag.ts';
import { maskMatcher } from './mask.ts';

const rules: LagRules = { expiredOffsets: 'count', missingOffset: 'no_data' };
const MAX = 2n ** 63n - 1n;

describe('one partition', () => {
  it.each([
    ['caught up', 10n, 0n, 10n, 0n],
    ['one behind', 9n, 0n, 10n, 1n],
    ['a full log of 64 bits', 0n, 0n, MAX, MAX],
    ['one behind beyond 2^53', 2n ** 53n, 0n, 2n ** 53n + 1n, 1n],
    ['beyond 2^53, not rounded', 2n ** 60n + 1n, 0n, 2n ** 60n + 4n, 3n],
    ['exactly at the start of the log', 5n, 5n, 10n, 5n],
  ])('%s', (_name, committed, start, end, lag) => expect(partitionLag(committed, { start, end }, rules)).toEqual({ lag, expired: false }));

  it('records deleted before they were read: counted, or only what is left', () => {
    const log = { start: 100n, end: 150n };
    expect(partitionLag(40n, log, rules)).toEqual({ lag: 110n, expired: true });
    expect(partitionLag(40n, log, { ...rules, expiredOffsets: 'clamp' })).toEqual({ lag: 50n, expired: true });
    expect(partitionLag(100n, log, { ...rules, expiredOffsets: 'clamp' })).toEqual({ lag: 50n, expired: false });
  });
  it('no offset: nothing to read is no lag, otherwise the caller decides', () => {
    expect(partitionLag(-1n, { start: 7n, end: 7n }, rules)).toEqual({ lag: 0n, expired: false });
    expect(partitionLag(-1n, { start: 7n, end: 9n }, rules)).toEqual({ reason: 'offset_missing' });
    expect(partitionLag(-1n, { start: 7n, end: 9n }, { ...rules, missingOffset: 'earliest' })).toEqual({ lag: 2n, expired: false });
  });
  it.each([
    ['ahead of a log that was cut', 11n, 0n, 10n, 'offset_ahead'],
    ['an end that is not known', 5n, 0n, -1n, 'offset_invalid'],
    ['a start that is not known', 5n, -1n, 10n, 'offset_invalid'],
    ['a start behind the end', 5n, 11n, 10n, 'offset_invalid'],
    ['a negative offset', -2n, 0n, 10n, 'offset_invalid'],
  ])('%s is not known, never zero', (_name, committed, start, end, reason) => {
    for (const expiredOffsets of ['count', 'clamp'] as const) {
      for (const missingOffset of ['no_data', 'earliest'] as const) {
        expect(partitionLag(committed, { start, end }, { expiredOffsets, missingOffset })).toEqual({ reason });
      }
    }
  });
});

describe('one group', () => {
  const at = (topic: string, partition: number, offset: bigint, error = 0) => ({ topic, partition, offset, error });
  const topic = (...logs: PartitionLog[]): TopicState => ({ kind: 'present', partitions: new Map(logs.map((log, i) => [i, log])) });
  const states = (map: Record<string, TopicState>) => (name: string): TopicState => map[name] ?? { kind: 'unknown', reason: 'topic_unreadable' };
  const log = (end: bigint): PartitionLog => ({ start: 0n, end });
  const unknown = (r: ReturnType<typeof groupLag>) => Object.fromEntries(r.unknown);

  it('adds up partitions and topics without rounding', () => {
    const r = groupLag([at('a', 0, 1n), at('a', 1, 2n), at('b', 0, 0n)], states({ a: topic(log(2n), log(4n)), b: topic(log(2n ** 60n)) }), rules);
    expect(r.lag).toBe(2n ** 60n + 3n);
    expect(r.topics).toEqual([{ topic: 'b', lag: 2n ** 60n }, { topic: 'a', lag: 3n }]);
    expect([r.unknown.size, r.empty]).toEqual([0, false]);
  });
  it('a partition without offset of a consumed topic counts as missing', () => {
    const r = groupLag([at('a', 0, 2n)], states({ a: topic(log(2n), log(4n)) }), rules);
    expect([r.lag, unknown(r)]).toEqual([0n, { offset_missing: 1 }]);
  });
  it('a topic with offsets -1 only was never consumed', () => {
    const r = groupLag([at('a', 0, -1n)], states({ a: topic(log(2n)) }), rules);
    expect([r.lag, r.unknown.size, r.empty]).toEqual([0n, 0, true]);
  });
  it('a deleted topic is left out and counted; alone it leaves an empty group', () => {
    const r = groupLag([at('a', 0, 1n), at('gone', 0, 5n)], states({ a: topic(log(3n)), gone: { kind: 'deleted' } }), rules);
    expect([r.lag, r.deletedTopics, r.unknown.size, r.empty]).toEqual([2n, 1, 0, false]);
    expect(groupLag([at('gone', 0, 5n)], states({ gone: { kind: 'deleted' } }), rules)).toMatchObject({ deletedTopics: 1, empty: true });
  });
  it('a topic that is not visible is not known', () => {
    const r = groupLag([at('x', 0, 5n)], states({ x: { kind: 'unknown', reason: 'topic_forbidden' } }), rules);
    expect([unknown(r), r.empty]).toEqual([{ topic_forbidden: 1 }, false]);
  });
  it.each([
    ['a partition without a leader', [at('a', 0, 0n)], topic({ reason: 'no_leader' }), { no_leader: 1 }],
    ['an offset with an error', [at('a', 0, 1n), at('a', 0, 1n, 3)], topic(log(1n)), { offset_error: 1 }],
    ['the same partition twice', [at('a', 0, 1n), at('a', 0, 1n)], topic(log(1n)), { offset_invalid: 1 }],
    ['a partition the topic does not have', [at('a', 0, 1n), at('a', 4, 1n)], topic(log(1n)), { partition_missing: 1 }],
    ['an offset ahead of the log', [at('a', 0, 9n)], topic(log(1n)), { offset_ahead: 1 }],
  ])('%s is not known', (_name, offsets, state, expected) => expect(unknown(groupLag(offsets, states({ a: state }), rules))).toEqual(expected));
  it('no offsets at all is an empty group', () => expect(groupLag([], states({}), rules)).toMatchObject({ lag: 0n, empty: true }));
  it('only offsets with errors is not an empty group', () => expect(groupLag([at('a', 0, 1n, 29)], states({}), rules)).toMatchObject({ empty: false }));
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
