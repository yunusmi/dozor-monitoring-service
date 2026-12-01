// Disk, memory and CPU of a node-exporter scrape (G2: every partition, MemAvailable, all cores). Pure.
import { evaluateThreshold } from '@dozor/core/checks';
import type { Sample } from './exposition.ts';
import type { Condition, Json } from './shared/result.ts';
import { condition, isRecord, safeName, worst } from './shared/result.ts';

export type Scrape = ReadonlyMap<string, readonly Sample[]>;
export type Levels = readonly [warning: number, critical: number | null];

export const METRICS: ReadonlySet<string> = new Set([
  'node_filesystem_size_bytes',
  'node_filesystem_avail_bytes',
  'node_memory_MemTotal_bytes',
  'node_memory_MemAvailable_bytes',
  'node_cpu_seconds_total',
  'node_boot_time_seconds',
]);

const MAX_SHOWN_DISKS = 50;
// Printable text without control, format and separator characters except the space.
const MOUNTPOINT = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;

const round2 = (value: number): number => Math.round(value * 100) / 100;
const amount = (value: number | undefined): value is number => value !== undefined && Number.isFinite(value) && value >= 0;

/** Multiplied before the division: 80 of 100 is exactly 80, so "exactly at the threshold" does not depend on rounding. */
const percent = (part: number, whole: number): number => (part * 100) / whole;

type Level = 'ok' | 'warning' | 'critical' | 'no_data';
function levelOf(metric: 'disk' | 'memory' | 'cpu', value: number, levels: Levels): Level {
  return evaluateThreshold(metric, value, { warning: levels[0], critical: levels[1] });
}

function thresholdCondition(metric: 'memory' | 'cpu', value: number, levels: Levels): Condition {
  const level = levelOf(metric, value, levels);
  return condition(metric, level, level === 'no_data' ? 'not_measured' : 'threshold', {
    value: round2(value),
    warning: levels[0],
    critical: levels[1],
  });
}

// ---- disk ----
export interface Measured {
  readonly condition: Condition;
  readonly payload: Json;
}

type DiskReading = { readonly kind: 'value'; readonly value: number } | { readonly kind: 'missing'; readonly reason: string } | { readonly kind: 'empty' };

interface Disk {
  readonly mountpoint: string;
  readonly sizes: number[];
  readonly avails: number[];
}

function readDisk(disk: Disk): DiskReading {
  const [size] = disk.sizes;
  const [avail] = disk.avails;
  if (disk.sizes.length > 1 || disk.avails.length > 1) return { kind: 'missing', reason: 'duplicate' };
  // A pseudo file system has no size: nothing to fill up.
  if (size === 0 && (avail === 0 || avail === undefined)) return { kind: 'empty' };
  if (!amount(size) || !amount(avail) || size === 0 || avail > size) return { kind: 'missing', reason: 'not_measured' };
  return { kind: 'value', value: percent(size - avail, size) };
}

/** Every file system except those of `ignoredFsTypes`; used = size minus what an ordinary user may still write. */
export function measureDisk(scrape: Scrape, levels: Levels, ignoredFsTypes: ReadonlySet<string>): Measured {
  const disks = new Map<string, Disk>();
  const collect = (metric: string, list: 'sizes' | 'avails'): void => {
    for (const { labels, value } of scrape.get(metric) ?? []) {
      const fstype = labels.get('fstype') ?? '';
      if (ignoredFsTypes.has(fstype)) continue;
      const mountpoint = labels.get('mountpoint') ?? '';
      const key = JSON.stringify([labels.get('device') ?? '', mountpoint, fstype]);
      let disk = disks.get(key);
      if (disk === undefined) {
        disk = { mountpoint, sizes: [], avails: [] };
        disks.set(key, disk);
      }
      disk[list].push(value);
    }
  };
  collect('node_filesystem_size_bytes', 'sizes');
  collect('node_filesystem_avail_bytes', 'avails');

  const rows: { readonly name: string | null; readonly value: number | null; readonly level: Level }[] = [];
  let missing = 0;
  for (const disk of disks.values()) {
    const reading = readDisk(disk);
    if (reading.kind === 'empty') continue;
    const name = safeName(disk.mountpoint, MOUNTPOINT, 200, []);
    if (reading.kind === 'missing') {
      missing += 1;
      rows.push({ name, value: null, level: 'no_data' });
    } else {
      rows.push({ name, value: reading.value, level: levelOf('disk', reading.value, levels) });
    }
  }
  // Unknown ones first, then the fullest.
  rows.sort((a, b) => (b.value ?? Infinity) - (a.value ?? Infinity) || 0);
  const level = worst(rows.map((r) => r.level));
  const fullest = rows.find((r) => r.value !== null);
  const reason = rows.length === 0 ? 'no_filesystems' : level === 'no_data' ? 'not_measured' : 'threshold';
  return {
    condition: condition('disk', level, reason, {
      mountpoint: fullest?.name ?? null,
      value: fullest?.value == null ? null : round2(fullest.value),
      not_measured: missing,
      warning: levels[0],
      critical: levels[1],
    }),
    payload: {
      total: rows.length,
      not_measured: missing,
      list: rows
        .slice(0, MAX_SHOWN_DISKS)
        .map((r) => ({ mountpoint: r.name, used_pct: r.value === null ? null : round2(r.value), level: r.level })),
    },
  };
}

// ---- memory ----
function only(scrape: Scrape, metric: string): number | undefined {
  const samples = scrape.get(metric) ?? [];
  const [first] = samples;
  return samples.length === 1 && first !== undefined && first.labels.size === 0 ? first.value : undefined;
}

export function measureMemory(scrape: Scrape, levels: Levels): Measured {
  const total = only(scrape, 'node_memory_MemTotal_bytes');
  const available = only(scrape, 'node_memory_MemAvailable_bytes');
  if (!amount(total) || !amount(available) || total === 0 || available > total) {
    return { condition: condition('memory', 'no_data', 'not_measured'), payload: null };
  }
  const value = percent(total - available, total);
  return { condition: thresholdCondition('memory', value, levels), payload: { used_pct: round2(value) } };
}

// ---- CPU ----
const MAX_CPU_SERIES = 40_000;
/** Boot time is computed by the exporter and moves a little with the clock of the host. */
const BOOT_TOLERANCE_S = 60;

/** Counters of one scrape; the caller keeps it and passes it back with the next run. */
export interface NodeState {
  readonly version: 1;
  readonly url: string;
  readonly at_ms: number;
  readonly boot_s: number | null;
  /** `[cpu, mode, seconds]` */
  readonly cpu: readonly (readonly [string, string, number])[];
}

const seriesKey = (cpu: string, mode: string): string => JSON.stringify([cpu, mode]);

/** The CPU counters of a scrape, null when they are missing or broken (then there is nothing to keep either). */
export function cpuState(scrape: Scrape, url: string, nowMs: number): NodeState | null {
  const samples = scrape.get('node_cpu_seconds_total') ?? [];
  if (samples.length === 0 || samples.length > MAX_CPU_SERIES) return null;
  const seen = new Set<string>();
  const cpu: [string, string, number][] = [];
  for (const { labels, value } of samples) {
    const name = labels.get('cpu');
    const mode = labels.get('mode');
    if (name === undefined || mode === undefined || name.length > 32 || mode.length > 32 || !amount(value)) return null;
    const key = seriesKey(name, mode);
    if (seen.has(key)) return null;
    seen.add(key);
    cpu.push([name, mode, value]);
  }
  const boot = only(scrape, 'node_boot_time_seconds');
  return { version: 1, url, at_ms: nowMs, boot_s: amount(boot) ? boot : null, cpu };
}

/** A state as the caller kept it: anything that is not exactly one is null. */
export function readState(value: unknown): NodeState | null {
  if (!isRecord(value) || value.version !== 1 || typeof value.url !== 'string') return null;
  const { at_ms, boot_s, cpu, url } = value;
  if (typeof at_ms !== 'number' || !Number.isSafeInteger(at_ms) || at_ms < 0) return null;
  if (boot_s !== null && (typeof boot_s !== 'number' || !amount(boot_s))) return null;
  if (!Array.isArray(cpu) || cpu.length === 0 || cpu.length > MAX_CPU_SERIES) return null;
  const rows: [string, string, number][] = [];
  for (const row of cpu as readonly unknown[]) {
    if (!Array.isArray(row) || row.length !== 3) return null;
    const [name, mode, seconds] = row as readonly unknown[];
    if (typeof name !== 'string' || typeof mode !== 'string' || typeof seconds !== 'number' || !amount(seconds)) return null;
    rows.push([name, mode, seconds]);
  }
  return { version: 1, url, at_ms, boot_s, cpu: rows };
}

export interface CpuRules {
  readonly levels: Levels;
  readonly idleModes: ReadonlySet<string>;
  readonly maxSampleAgeMs: number;
}

/** Use of all cores between two scrapes, or the reason why it cannot be told. */
export function cpuUsage(previous: NodeState | null, current: NodeState | null, rules: CpuRules): { readonly value: number } | { readonly reason: string } {
  if (current === null) return { reason: 'not_measured' };
  if (previous === null || previous.url !== current.url) return { reason: 'no_previous_sample' };
  const age = current.at_ms - previous.at_ms;
  if (age <= 0 || age > rules.maxSampleAgeMs) return { reason: 'previous_sample_unusable' };
  if (previous.boot_s !== null && current.boot_s !== null && Math.abs(previous.boot_s - current.boot_s) > BOOT_TOLERANCE_S) {
    return { reason: 'counter_reset' };
  }
  const before = new Map(previous.cpu.map(([cpu, mode, seconds]) => [seriesKey(cpu, mode), seconds]));
  if (before.size !== current.cpu.length) return { reason: 'cpu_set_changed' };
  let idle = 0;
  let total = 0;
  let idleSeries = 0;
  for (const [cpu, mode, seconds] of current.cpu) {
    const earlier = before.get(seriesKey(cpu, mode));
    if (earlier === undefined) return { reason: 'cpu_set_changed' };
    const delta = seconds - earlier;
    if (delta < 0) return { reason: 'counter_reset' };
    total += delta;
    if (rules.idleModes.has(mode)) {
      idle += delta;
      idleSeries += 1;
    }
  }
  // No idle counter would read as "fully busy", no movement as "fully idle": neither is a measurement.
  if (idleSeries === 0 || !(total > 0)) return { reason: 'not_measured' };
  const value = percent(total - idle, total);
  return { value: Math.min(100, Math.max(0, value)) };
}

export function measureCpu(previous: NodeState | null, current: NodeState | null, rules: CpuRules): Measured {
  const usage = cpuUsage(previous, current, rules);
  if ('reason' in usage) return { condition: condition('cpu', 'no_data', usage.reason), payload: null };
  return { condition: thresholdCondition('cpu', usage.value, rules.levels), payload: { used_pct: round2(usage.value) } };
}
