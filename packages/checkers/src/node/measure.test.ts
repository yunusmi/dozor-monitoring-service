import { describe, expect, it } from 'vitest';
import { parseExposition } from './exposition.ts';
import type { CpuRules, Levels, NodeState } from './measure.ts';
import { METRICS, cpuState, cpuUsage, measureCpu, measureDisk, measureMemory, readState } from './measure.ts';
import { scrape } from './testing/scrape.ts';

const read = (text: string) => parseExposition(Buffer.from(text), METRICS);
const ignored = new Set(['tmpfs']);
const disk = (disks: readonly (readonly [string, string, string, string?])[], levels: Levels = [80, 95]) =>
  measureDisk(read(scrape({ disks })), levels, ignored);

describe('disk: every partition', () => {
  it.each([
    ['just below the warning', '20001', 'ok'],
    ['exactly at the warning', '20000', 'warning'],
    ['just below critical', '5001', 'warning'],
    ['exactly at critical', '5000', 'critical'],
    ['full', '0', 'critical'],
    ['empty', '100000', 'ok'],
  ])('%s', (_name, avail, level) => expect(disk([['/', '100000', avail]]).condition.level).toBe(level));

  it.each(Array.from({ length: 101 }, (_v, i) => i))('%i of 100 percent used is exactly the threshold %i', (used) => {
    // Odd sizes: the quotient is not a round binary number.
    expect(disk([['/', '7000000000000', String(70_000_000_000 * (100 - used))]], [used, null]).condition.level).toBe('warning');
  });

  it('one full partition decides, and is named', () => {
    const result = disk([
      ['/', '1000', '900'],
      ['/data', '1000', '10'],
      ['/home', '1000', '150'],
    ]);
    expect(result.condition).toMatchObject({ level: 'critical', reason: 'threshold', params: { mountpoint: '/data', value: 99 } });
    expect(result.payload).toMatchObject({ total: 3, list: [{ mountpoint: '/data', used_pct: 99 }, { mountpoint: '/home' }, { mountpoint: '/' }] });
  });

  it('ignored file systems do not count, other ones do', () => {
    expect(disk([['/run', '100', '0', 'tmpfs'], ['/', '100', '50']]).condition.level).toBe('ok');
    expect(disk([['/run', '100', '0', 'squashfs'], ['/', '100', '50']]).condition.level).toBe('critical');
  });

  it.each([
    ['NaN size', 'NaN', '50'],
    ['NaN free space', '100', 'NaN'],
    ['infinite size', '+Inf', '50'],
    ['negative free space', '100', '-1'],
    ['more free than there is', '100', '101'],
    ['no size but free space', '0', '5'],
  ])('%s is no data', (_name, size, avail) => {
    expect(disk([['/', size, avail]]).condition).toMatchObject({ level: 'no_data', reason: 'not_measured', params: { not_measured: 1, value: null } });
  });

  it('an unknown partition next to a healthy one is no data, next to a full one it is the failure', () => {
    expect(disk([['/', '100', '50'], ['/x', '100', 'NaN']]).condition).toMatchObject({ level: 'no_data', params: { not_measured: 1, value: 50 } });
    expect(disk([['/', '100', '1'], ['/x', '100', 'NaN']]).condition).toMatchObject({ level: 'critical', params: { not_measured: 1 } });
  });

  it('a partition without its free space, or without its size, is no data', () => {
    for (const drop of ['avail', 'size']) {
      const text = scrape({ disks: [['/', '100', '50']] }).replace(new RegExp(`node_filesystem_${drop}_bytes.*\n`), '');
      expect(measureDisk(read(text), [80, 95], ignored).condition.level).toBe('no_data');
    }
  });

  it('a series sent twice is no data', () => {
    const text = scrape({ disks: [['/', '100', '50']] });
    expect(measureDisk(read(text + (/node_filesystem_size_bytes.*\n/.exec(text)?.[0] ?? '')), [80, 95], ignored).condition.level).toBe('no_data');
  });

  it('a pseudo file system without a size is not a partition; nothing at all is no data', () => {
    expect(disk([['/proc/x', '0', '0'], ['/', '100', '50']]).payload).toMatchObject({ total: 1 });
    expect(disk([['/proc/x', '0', '0']]).condition).toMatchObject({ level: 'no_data', reason: 'no_filesystems' });
    expect(disk([]).condition).toMatchObject({ level: 'no_data', reason: 'no_filesystems' });
  });

  it('a mount point with control characters or of unbounded length is not shown, but counts', () => {
    const result = disk([['/a\\nb', '100', '0'], [`/${'x'.repeat(300)}`, '100', '1']]);
    expect(result.condition.level).toBe('critical');
    expect(result.payload).toMatchObject({ list: [{ mountpoint: null }, { mountpoint: null }] });
  });

  it('shows at most 50 partitions, and judges all of them', () => {
    const many = Array.from({ length: 80 }, (_v, i) => [`/d${i}`, '100', i === 70 ? '1' : '90'] as const);
    const result = disk(many);
    expect(result.condition.level).toBe('critical');
    expect(result.payload).toMatchObject({ total: 80 });
    expect((result.payload as { list: unknown[] }).list).toHaveLength(50);
  });
});

describe('memory: MemAvailable', () => {
  const memory = (total: string, available: string) => measureMemory(read(scrape({ memory: [total, available] })), [85, 95]).condition;
  it.each([
    ['1001', '151', 'ok'],
    ['1000', '150', 'warning'],
    ['1000', '51', 'warning'],
    ['1000', '50', 'critical'],
  ])('%s total, %s available', (total, available, level) => expect(memory(total, available).level).toBe(level));
  it.each([
    ['0', '0'],
    ['NaN', '1'],
    ['1000', 'NaN'],
    ['+Inf', '1'],
    ['1000', '-1'],
    ['1000', '1001'],
  ])('%s total, %s available is no data', (total, available) => expect(memory(total, available)).toMatchObject({ level: 'no_data', reason: 'not_measured' }));
  it('a missing, labelled or repeated metric is no data', () => {
    const texts = [scrape({ memory: null }), 'node_memory_MemTotal_bytes 1000\n', 'node_memory_MemAvailable_bytes 1\n'];
    const good = 'node_memory_MemTotal_bytes 1000\nnode_memory_MemAvailable_bytes 1\n';
    for (const text of [...texts, `${good}node_memory_MemTotal_bytes 1000\n`, good.replace(' 1\n', '{a="b"} 1\n')]) {
      expect(measureMemory(read(text), [85, 95]).condition.level).toBe('no_data');
    }
    expect(measureMemory(read(good), [85, 95]).condition.level).toBe('critical');
  });
});

describe('CPU between two scrapes', () => {
  const URL_ = 'http://n/metrics';
  const rules: CpuRules = { levels: [90, 98], idleModes: new Set(['idle']), maxSampleAgeMs: 600_000 };
  const at = (cpu: readonly (readonly [string, string])[], nowMs: number, boot: string | null = '1000'): NodeState => {
    const state = cpuState(read(scrape({ cpu, boot })), URL_, nowMs);
    if (state === null) throw new Error('no state');
    return state;
  };
  const first = at([['100', '900']], 1000);

  it.each([
    ['exactly at the warning', [['190', '910']], 90, 'warning'],
    ['just below it', [['189', '911']], 89, 'ok'],
    ['exactly critical', [['198', '902']], 98, 'critical'],
    ['idle', [['100', '1000']], 0, 'ok'],
    ['fully busy', [['200', '900']], 100, 'critical'],
  ] as const)('%s', (_name, cpu, value, level) => {
    const second = at(cpu, 31_000);
    expect(cpuUsage(first, second, rules)).toEqual({ value });
    expect(measureCpu(first, second, rules).condition.level).toBe(level);
  });

  it('is taken over all cores, not the busiest one', () => {
    const before = at([['0', '0'], ['0', '0']], 1000);
    expect(cpuUsage(before, at([['100', '0'], ['0', '100']], 31_000), rules)).toEqual({ value: 50 });
  });

  it('modes that count as idle are the caller choice', () => {
    const text = (idle: number, io: number, user: number) =>
      read(`node_cpu_seconds_total{cpu="0",mode="idle"} ${idle}\nnode_cpu_seconds_total{cpu="0",mode="iowait"} ${io}\nnode_cpu_seconds_total{cpu="0",mode="user"} ${user}\n`);
    const a = cpuState(text(0, 0, 0), URL_, 0);
    const b = cpuState(text(50, 40, 10), URL_, 1000);
    expect(cpuUsage(a, b, rules)).toEqual({ value: 50 });
    expect(cpuUsage(a, b, { ...rules, idleModes: new Set(['idle', 'iowait']) })).toEqual({ value: 10 });
    expect(cpuUsage(a, b, { ...rules, idleModes: new Set(['nothing']) })).toEqual({ reason: 'not_measured' });
  });

  it('a missing critical level (Q-08) leaves the warning', () => {
    expect(measureCpu(first, at([['200', '900']], 31_000), { ...rules, levels: [90, null] }).condition.level).toBe('warning');
  });

  const second = at([['190', '910']], 31_000);
  it.each([
    ['no previous sample', null, second, 'no_previous_sample'],
    ['a sample of another url', { ...first, url: 'http://other/metrics' }, second, 'no_previous_sample'],
    ['the same moment', { ...first, at_ms: 31_000 }, second, 'previous_sample_unusable'],
    ['a clock that went back', { ...first, at_ms: 40_000 }, second, 'previous_sample_unusable'],
    ['a sample that is too old', { ...first, at_ms: 31_000 - 600_001 }, second, 'previous_sample_unusable'],
    ['a counter that went back', first, at([['99', '1000']], 31_000), 'counter_reset'],
    ['an idle counter that went back', first, at([['200', '899']], 31_000), 'counter_reset'],
    ['a restart of the host with higher counters', first, at([['190', '910']], 31_000, '1061'), 'counter_reset'],
    ['a core more', first, at([['190', '910'], ['1', '1']], 31_000), 'cpu_set_changed'],
    ['a core less', at([['1', '1'], ['1', '1']], 1000), second, 'cpu_set_changed'],
    ['counters that stand still', first, at([['100', '900']], 31_000), 'not_measured'],
    ['no counters', first, null, 'not_measured'],
  ] as const)('%s is no data', (_name, previous, current, reason) => {
    expect(cpuUsage(previous, current, rules)).toEqual({ reason });
    expect(measureCpu(previous, current, rules).condition).toMatchObject({ level: 'no_data', reason });
  });

  it('accepts a sample exactly as old as allowed and a boot time that moved by a minute', () => {
    expect(cpuUsage({ ...first, at_ms: 31_000 - 600_000 }, second, rules)).toEqual({ value: 90 });
    expect(cpuUsage(first, at([['190', '910']], 31_000, '1060'), rules)).toEqual({ value: 90 });
    expect(cpuUsage(first, at([['190', '910']], 31_000, null), rules)).toEqual({ value: 90 });
  });

  it('the same cores under other names are another set', () => {
    const renamed = read('node_cpu_seconds_total{cpu="1",mode="user"} 190\nnode_cpu_seconds_total{cpu="1",mode="idle"} 910\n');
    expect(cpuUsage(first, cpuState(renamed, URL_, 31_000), rules)).toEqual({ reason: 'cpu_set_changed' });
  });

  it.each(['NaN', '+Inf', '-1'])('a counter of %s gives no state', (value) => {
    expect(cpuState(read(scrape({ cpu: [['1', value]] })), URL_, 0)).toBeNull();
  });
  it('a repeated, unlabelled or missing counter gives no state', () => {
    const line = 'node_cpu_seconds_total{cpu="0",mode="idle"} 1\n';
    expect(cpuState(read(line), URL_, 0)).not.toBeNull();
    for (const text of [line + line, 'node_cpu_seconds_total 1\n', 'node_cpu_seconds_total{cpu="0"} 1\n', scrape({ cpu: [] })]) {
      expect(cpuState(read(text), URL_, 0)).toBeNull();
    }
  });

  it('a state survives JSON, and anything else is not a state', () => {
    expect(readState(JSON.parse(JSON.stringify(first)))).toEqual(first);
    const broken: unknown[] = [null, undefined, 1, 'x', [], {}, { ...first, version: 2 }, { ...first, at_ms: NaN }, { ...first, at_ms: -1 }];
    broken.push({ ...first, at_ms: '1' }, { ...first, boot_s: 'x' }, { ...first, boot_s: NaN }, { ...first, url: 1 }, { ...first, cpu: {} }, { ...first, cpu: [] });
    broken.push({ ...first, cpu: [['0', 'idle']] }, { ...first, cpu: [['0', 'idle', NaN]] }, { ...first, cpu: [['0', 'idle', -1]] }, { ...first, cpu: [[0, 'idle', 1]] });
    broken.push({ ...first, cpu: [null] }, { ...first, cpu: Array.from({ length: 40_001 }, () => ['0', 'idle', 1]) });
    for (const value of broken) expect(readState(value), JSON.stringify(value)?.slice(0, 80)).toBeNull();
  });
});
