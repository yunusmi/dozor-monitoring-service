import { describe, expect, it } from 'vitest';
import { parseExposition } from './exposition.ts';
import type { Levels } from './measure.ts';
import { METRICS, measureDisk, measureMemory } from './measure.ts';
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

  const failing = (value: string, fstype = 'ext4', extra = '') => `node_filesystem_device_error{device="/dev/sdb1",${extra}fstype="${fstype}",mountpoint="/data"} ${value}\n`;
  it.each([
    ['1', ''],
    ['NaN', ''],
    ['1', 'device_error="input/output error",'],
  ])('a file system the exporter could not read (%s %s) is no data: it sends no size for it', (value, extra) => {
    const result = measureDisk(read(scrape({ disks: [['/', '100', '90']] }) + failing(value, 'ext4', extra)), [80, 95], ignored);
    expect(result.condition).toMatchObject({ level: 'no_data', reason: 'device_error', params: { not_measured: 1 } });
    // Another unknown file system is the reason: `device_error` never alerts and must not hide it.
    const other = measureDisk(read(scrape({ disks: [['/', '100', '90'], ['/x', 'NaN', '1']] }) + failing(value, 'ext4', extra)), [80, 95], ignored);
    expect(other.condition).toMatchObject({ level: 'no_data', reason: 'not_measured', params: { not_measured: 2 } });
    expect(result.payload).toMatchObject({ total: 2, list: [{ mountpoint: '/data', used_pct: null }, { mountpoint: '/' }] });
  });
  it('an error also makes the numbers of the same file system unusable, and does not hide a full one', () => {
    for (const value of ['1', '2', 'NaN']) {
      const both = scrape({ disks: [['/data', '100', '90']] }).replaceAll('/dev/sda1', '/dev/sdb1') + failing(value);
      expect(measureDisk(read(both), [80, 95], ignored).payload).toMatchObject({ total: 1, not_measured: 1 });
    }
    expect(measureDisk(read(scrape({ disks: [['/', '100', '1']] }) + failing('1')), [80, 95], ignored).condition.level).toBe('critical');
  });
  it('no error, or an error of an ignored file system, changes nothing', () => {
    const good = scrape({ disks: [['/data', '100', '90']] }).replaceAll('/dev/sda1', '/dev/sdb1');
    expect(measureDisk(read(good + failing('0')), [80, 95], ignored).condition.level).toBe('ok');
    expect(measureDisk(read(scrape({ disks: [['/', '100', '90']] }) + failing('1', 'tmpfs')), [80, 95], ignored).condition.level).toBe('ok');
  });

  it('file systems are told apart by device, mount point and type, however these are cut', () => {
    const line = (device: string, mountpoint: string, fstype: string) =>
      ['size', 'avail'].map((m) => `node_filesystem_${m}_bytes{device="${device}",mountpoint="${mountpoint}",fstype="${fstype}"} 1\n`).join('');
    const text = line('a', 'bc', 'd') + line('ab', 'c', 'd') + line('a', 'b', 'cd') + line('', 'abc', 'd');
    expect(measureDisk(read(text), [80, 95], ignored).payload).toMatchObject({ total: 4, not_measured: 0 });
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
