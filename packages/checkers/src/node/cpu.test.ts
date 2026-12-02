import { describe, expect, it } from 'vitest';
import { parseExposition } from './exposition.ts';
import type { CpuRules, CpuSample, Scrape } from './measure.ts';
import { MAX_CPU_SERIES, METRICS, cpuSample, cpuUsage, judgeCpu, readState } from './measure.ts';
import { OUTCOMES } from './shared/testing/rules.ts';
import { scrape } from './testing/scrape.ts';

const read = (text: string): Scrape => parseExposition(Buffer.from(text), METRICS);
const URL_ = 'http://n/metrics';
const rules: CpuRules = { levels: [90, 98], idleModes: new Set(['idle']), maxSampleAgeMs: 600_000, toleranceS: 0 };

function sample(scraped: Scrape, nowMs: number): CpuSample {
  const value = cpuSample(scraped, URL_, nowMs);
  if (typeof value === 'string') throw new Error(value);
  return value;
}
const at = (cpu: readonly (readonly [string, string])[], nowMs: number, boot: string | null = '1000'): CpuSample => sample(read(scrape({ cpu, boot })), nowMs);
const first = at([['100', '900']], 1000).state;
const second = at([['190', '910']], 31_000);
const level = (current: CpuSample, levels: readonly [number, number | null] = [90, 98]) => judgeCpu(cpuUsage(first, current, rules), levels, OUTCOMES).condition.level;

describe('CPU between two scrapes', () => {
  it.each([
    ['exactly at the warning', [['190', '910']], 90, 'warning'],
    ['just below it', [['189', '911']], 89, 'ok'],
    ['exactly critical', [['198', '902']], 98, 'critical'],
    ['idle', [['100', '1000']], 0, 'ok'],
    ['fully busy', [['200', '900']], 100, 'critical'],
  ] as const)('%s', (_name, cpu, value, expected) => {
    expect(cpuUsage(first, at(cpu, 31_000), rules)).toEqual({ value });
    expect(level(at(cpu, 31_000))).toBe(expected);
  });

  it('is taken over all cores, not the busiest one', () => {
    const before = at([['0', '0'], ['0', '0']], 1000).state;
    expect(cpuUsage(before, at([['100', '0'], ['0', '100']], 31_000), rules)).toEqual({ value: 50 });
  });

  it('compares each series with itself, whatever the order of the lines', () => {
    const lines = ['0', '1', '2', '10'].map((cpu, i) => [`node_cpu_seconds_total{cpu="${cpu}",mode="idle"} ${i * 1000}`, `node_cpu_seconds_total{cpu="${cpu}",mode="user"} ${i * 10}`]).flat();
    const a = sample(read(`${lines.join('\n')}\n`), 1000).state;
    const later = lines.map((line) => line.replace(/ (\d+)$/, (_m, n: string) => ` ${Number(n) + 5}`));
    expect(cpuUsage(a, sample(read(`${later.reverse().join('\n')}\n`), 31_000), rules)).toEqual({ value: 50 });
  });

  it('modes that count as idle are the caller choice', () => {
    const text = (idle: number, io: number, user: number) =>
      read(`node_cpu_seconds_total{cpu="0",mode="idle"} ${idle}\nnode_cpu_seconds_total{cpu="0",mode="iowait"} ${io}\nnode_cpu_seconds_total{cpu="0",mode="user"} ${user}\n`);
    const a = sample(text(0, 0, 0), 0).state;
    const b = sample(text(50, 40, 10), 1000);
    expect(cpuUsage(a, b, rules)).toEqual({ value: 50 });
    expect(cpuUsage(a, b, { ...rules, idleModes: new Set(['idle', 'iowait']) })).toEqual({ value: 10 });
    expect(cpuUsage(a, b, { ...rules, idleModes: new Set(['nothing']) })).toEqual({ reason: 'not_measured' });
  });

  it('a missing critical level (Q-08) leaves the warning', () => expect(level(at([['200', '900']], 31_000), [90, null])).toBe('warning'));

  it.each([
    ['no previous sample', null, second, 'no_previous_sample'],
    ['a sample of another url', { ...first, target: 'other' }, second, 'no_previous_sample'],
    ['the same moment', { ...first, at_ms: 31_000 }, second, 'previous_sample_unusable'],
    ['a clock that went back', { ...first, at_ms: 40_000 }, second, 'previous_sample_unusable'],
    ['a sample that is too old', { ...first, at_ms: 31_000 - 600_001 }, second, 'previous_sample_unusable'],
    ['a counter that went back', first, at([['99', '1000']], 31_000), 'counter_reset'],
    ['an idle counter that went back', first, at([['200', '899']], 31_000), 'counter_reset'],
    ['a restart of the host with higher counters', first, at([['190', '910']], 31_000, '1061'), 'counter_reset'],
    ['a core more', first, at([['190', '910'], ['1', '1']], 31_000), 'cpu_set_changed'],
    ['a core less', at([['1', '1'], ['1', '1']], 1000).state, second, 'cpu_set_changed'],
    ['a state with fewer numbers than series', { ...first, seconds: [1] }, second, 'cpu_set_changed'],
    ['counters that stand still', first, at([['100', '900']], 31_000), 'not_measured'],
    ['no counters', first, 'not_measured', 'not_measured'],
    ['too many counters', first, 'too_large', 'too_large'],
  ] as const)('%s is no data', (_name, previous, current, reason) => {
    const usage = cpuUsage(previous, current, rules);
    expect(usage).toEqual({ reason });
    expect(judgeCpu(usage, [90, 98], OUTCOMES).condition).toMatchObject({ level: 'no_data', reason });
  });

  it('accepts a sample exactly as old as allowed and a boot time that moved by a minute', () => {
    expect(cpuUsage({ ...first, at_ms: 31_000 - 600_000 }, second, rules)).toEqual({ value: 90 });
    expect(cpuUsage(first, at([['190', '910']], 31_000, '1060'), rules)).toEqual({ value: 90 });
    expect(cpuUsage(first, at([['190', '910']], 31_000, null), rules)).toEqual({ value: 90 });
  });

  it('the same cores under other names are another set', () => {
    const renamed = read('node_cpu_seconds_total{cpu="1",mode="user"} 190\nnode_cpu_seconds_total{cpu="1",mode="idle"} 910\n');
    expect(cpuUsage(first, sample(renamed, 31_000), rules)).toEqual({ reason: 'cpu_set_changed' });
  });
});

describe('a counter that steps back a little', () => {
  const text = (idle: number, io: number, user: number) =>
    read(`node_cpu_seconds_total{cpu="0",mode="idle"} ${idle}\nnode_cpu_seconds_total{cpu="0",mode="iowait"} ${io}\nnode_cpu_seconds_total{cpu="0",mode="user"} ${user}\n`);
  const usage = (toleranceS: number, change: readonly [number, number, number]) =>
    cpuUsage(sample(text(1000, 500, 100), 0).state, sample(text(1000 + change[0], 500 + change[1], 100 + change[2]), 30_000), { ...rules, toleranceS });

  it('iowait and idle: up to what the caller allows it stands still, exactly', () => {
    expect(usage(0, [15, -0.25, 5])).toEqual({ reason: 'counter_reset' });
    expect(usage(0.25, [15, -0.25, 5])).toEqual({ value: 25 });
    expect(usage(0.25, [15, -0.5, 5])).toEqual({ reason: 'counter_reset' });
    expect(usage(0.25, [-0.25, 15, 5])).toEqual({ value: 100 });
    expect(usage(0.25, [-0.5, 15, 5])).toEqual({ reason: 'counter_reset' });
  });
  it('every other counter has no tolerance', () => expect(usage(10, [15, 5, -0.25])).toEqual({ reason: 'counter_reset' }));
});

describe('the state', () => {
  it.each(['NaN', '+Inf', '-1'])('a counter of %s gives none', (value) => expect(cpuSample(read(scrape({ cpu: [['1', value]] })), URL_, 0)).toBe('not_measured'));
  it('a repeated, unlabelled or missing counter gives none', () => {
    const line = 'node_cpu_seconds_total{cpu="0",mode="idle"} 1\n';
    expect(cpuSample(read(line), URL_, 0)).toMatchObject({ modes: ['idle'] });
    for (const text of [line + line, 'node_cpu_seconds_total 1\n', 'node_cpu_seconds_total{cpu="0"} 1\n', scrape({ cpu: [] })]) {
      expect(cpuSample(read(text), URL_, 0)).toBe('not_measured');
    }
  });
  it('is bounded: exactly the limit of series is kept, and that is less than 256 KB', () => {
    const many = (n: number) => read(Array.from({ length: n }, (_v, i) => `node_cpu_seconds_total{cpu="${i}",mode="idle"} 12345678.123456789\n`).join(''));
    expect(cpuSample(many(MAX_CPU_SERIES + 1), URL_, 0)).toBe('too_large');
    expect(JSON.stringify(sample(many(MAX_CPU_SERIES), 0).state).length).toBeLessThan(262_144);
  });
  it('survives JSON, and anything else is not a state', () => {
    expect(readState(JSON.parse(JSON.stringify(first)))).toEqual(first);
    const broken: readonly unknown[] = [
      null, undefined, 1, 'x', [], {}, { ...first, version: 1 }, { ...first, at_ms: NaN }, { ...first, at_ms: -1 }, { ...first, at_ms: '1' },
      { ...first, boot_s: 'x' }, { ...first, boot_s: NaN }, { ...first, target: 1 }, { ...first, target: 'x'.repeat(65) }, { ...first, series: null },
      { ...first, series: 'x'.repeat(65) }, { ...first, seconds: {} }, { ...first, seconds: [] }, { ...first, seconds: ['1'] }, { ...first, seconds: [NaN] },
      { ...first, seconds: [-1] }, { ...first, seconds: [null] }, { ...first, seconds: Array.from({ length: MAX_CPU_SERIES + 1 }, () => 1) },
    ];
    for (const value of broken) expect(readState(value), JSON.stringify(value)?.slice(0, 80)).toBeNull();
  });
});
