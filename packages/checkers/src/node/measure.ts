// Disk, memory and CPU of a node-exporter scrape (G2: every partition, MemAvailable, all cores). Pure.
import { createHash } from 'node:crypto';
import { evaluateThreshold } from '@dozor/core/checks';
import type { Sample } from './exposition.ts';
import type { Condition, Json, OutcomeRules } from './shared/result.ts';
import { condition, isRecord, safeName, unknownLevel, worst } from './shared/result.ts';

export type Scrape = ReadonlyMap<string, readonly Sample[]>;
export type Levels = readonly [warning: number, critical: number | null];

export const METRICS: ReadonlySet<string> = new Set([
  'node_filesystem_size_bytes',
  'node_filesystem_avail_bytes',
  'node_filesystem_device_error',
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
  readonly errors: number[];
}

function readDisk(disk: Disk): DiskReading {
  const [size] = disk.sizes;
  const [avail] = disk.avails;
  // The exporter could not read the file system (I/O error, hung mount): it sends this metric and leaves the others out.
  if (disk.errors.some((value) => value !== 0)) return { kind: 'missing', reason: 'device_error' };
  if (disk.sizes.length > 1 || disk.avails.length > 1) return { kind: 'missing', reason: 'duplicate' };
  // A pseudo file system has no size: nothing to fill up.
  if (size === 0 && (avail === 0 || avail === undefined)) return { kind: 'empty' };
  if (!amount(size) || !amount(avail) || size === 0 || avail > size) return { kind: 'missing', reason: 'not_measured' };
  return { kind: 'value', value: percent(size - avail, size) };
}

/** Every file system except those of `ignoredFsTypes`; used = size minus what an ordinary user may still write. */
export function measureDisk(scrape: Scrape, levels: Levels, ignoredFsTypes: ReadonlySet<string>): Measured {
  const disks = new Map<string, Disk>();
  // The keys never look like a number (V8 does not seed the hash of those) and are shorter than 16,384 characters (longer
  // ones are hashed by their length alone): three label values of at most 4096.
  const collect = (metric: string, list: 'sizes' | 'avails' | 'errors'): void => {
    for (const { labels, value } of scrape.get(metric) ?? []) {
      const fstype = labels.get('fstype') ?? '';
      if (ignoredFsTypes.has(fstype)) continue;
      const mountpoint = labels.get('mountpoint') ?? '';
      const device = labels.get('device') ?? '';
      const key = `${device.length}:${mountpoint.length}:${device}${mountpoint}${fstype}`;
      let disk = disks.get(key);
      if (disk === undefined) {
        disk = { mountpoint, sizes: [], avails: [], errors: [] };
        disks.set(key, disk);
      }
      disk[list].push(value);
    }
  };
  collect('node_filesystem_size_bytes', 'sizes');
  collect('node_filesystem_avail_bytes', 'avails');
  collect('node_filesystem_device_error', 'errors');

  const rows: { readonly name: string | null; readonly value: number | null; readonly level: Level }[] = [];
  let missing = 0;
  let unreadable = 0;
  for (const disk of disks.values()) {
    const reading = readDisk(disk);
    if (reading.kind === 'empty') continue;
    const name = safeName(disk.mountpoint, MOUNTPOINT, 200, []);
    if (reading.kind === 'missing') {
      missing += 1;
      if (reading.reason === 'device_error') unreadable += 1;
      rows.push({ name, value: null, level: 'no_data' });
    } else {
      rows.push({ name, value: reading.value, level: levelOf('disk', reading.value, levels) });
    }
  }
  // Unknown ones first, then the fullest.
  rows.sort((a, b) => (b.value ?? Infinity) - (a.value ?? Infinity) || 0);
  const level = worst(rows.map((r) => r.level));
  const fullest = rows.find((r) => r.value !== null);
  // `device_error` never alerts, so it is the reason only when there is no other one.
  const unknown = missing > unreadable ? 'not_measured' : 'device_error';
  const reason = rows.length === 0 ? 'no_filesystems' : level === 'no_data' ? unknown : 'threshold';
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
/** 1024 cores with 8 modes: some 180 KB of state. */
export const MAX_CPU_SERIES = 8192;
/** Boot time is computed by the exporter and moves a little with the clock of the host. */
const BOOT_TOLERANCE_S = 60;
/** Linux lets these two step back a little; the caller says by how much. */
const LOOSE_MODES: ReadonlySet<string> = new Set(['idle', 'iowait']);

const digest = (text: string): string => createHash('sha256').update(text).digest('base64url');

/**
 * Counters of one scrape; the caller keeps it and passes it back with the next run. It holds numbers and digests only: the
 * url may carry a token, and labels are texts of the target. A digest hides a long random secret; a short or guessable one
 * can be found by trying, so the state is still not for everybody's eyes.
 */
export interface NodeState {
  readonly version: 2;
  /** Digest of the url. */
  readonly target: string;
  /** Digest of all (cpu, mode) pairs in order. */
  readonly series: string;
  readonly at_ms: number;
  readonly boot_s: number | null;
  /** Seconds of every series, in the same order. */
  readonly seconds: readonly number[];
}

export interface CpuSample {
  readonly state: NodeState;
  /** Mode of every series, in the same order. */
  readonly modes: readonly string[];
}

/** The CPU counters of a scrape, or why there are none (then there is nothing to keep either). */
export function cpuSample(scrape: Scrape, url: string, nowMs: number): CpuSample | 'not_measured' | 'too_large' {
  const samples = scrape.get('node_cpu_seconds_total') ?? [];
  if (samples.length > MAX_CPU_SERIES) return 'too_large';
  const rows: { readonly key: string; readonly mode: string; readonly value: number }[] = [];
  for (const { labels, value } of samples) {
    const cpu = labels.get('cpu');
    const mode = labels.get('mode');
    if (cpu === undefined || mode === undefined || cpu.length > 32 || mode.length > 32 || !amount(value)) return 'not_measured';
    rows.push({ key: JSON.stringify([cpu, mode]), mode, value });
  }
  rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  if (rows.length === 0 || rows.some((row, i) => row.key === rows[i + 1]?.key)) return 'not_measured';
  const boot = only(scrape, 'node_boot_time_seconds');
  return {
    state: {
      version: 2,
      target: digest(url),
      series: digest(rows.map((r) => r.key).join('\n')),
      at_ms: nowMs,
      boot_s: amount(boot) ? boot : null,
      seconds: rows.map((r) => r.value),
    },
    modes: rows.map((r) => r.mode),
  };
}

/** A state as the caller kept it: anything that is not exactly one is null. */
export function readState(value: unknown): NodeState | null {
  if (!isRecord(value) || value.version !== 2) return null;
  const { target, series, at_ms, boot_s, seconds } = value;
  if (typeof target !== 'string' || target.length > 64 || typeof series !== 'string' || series.length > 64) return null;
  if (typeof at_ms !== 'number' || !Number.isSafeInteger(at_ms) || at_ms < 0) return null;
  if (boot_s !== null && (typeof boot_s !== 'number' || !amount(boot_s))) return null;
  if (!Array.isArray(seconds) || seconds.length === 0 || seconds.length > MAX_CPU_SERIES) return null;
  const numbers = (seconds as readonly unknown[]).filter((s): s is number => typeof s === 'number' && amount(s));
  return numbers.length === seconds.length ? { version: 2, target, series, at_ms, boot_s, seconds: numbers } : null;
}

export interface CpuRules {
  readonly levels: Levels;
  readonly idleModes: ReadonlySet<string>;
  readonly maxSampleAgeMs: number;
  /** How far a counter of idle or iowait may step back and still count as standing still; 0: not at all. */
  readonly toleranceS: number;
}

export type CpuUsage = { readonly value: number } | { readonly reason: string };

/** Use of all cores between two scrapes, or the reason why it cannot be told. */
export function cpuUsage(previous: NodeState | null, current: CpuSample | 'not_measured' | 'too_large', rules: CpuRules): CpuUsage {
  if (typeof current === 'string') return { reason: current };
  const { state, modes } = current;
  if (previous === null || previous.target !== state.target) return { reason: 'no_previous_sample' };
  const age = state.at_ms - previous.at_ms;
  if (age <= 0 || age > rules.maxSampleAgeMs) return { reason: 'previous_sample_unusable' };
  if (previous.boot_s !== null && state.boot_s !== null && Math.abs(previous.boot_s - state.boot_s) > BOOT_TOLERANCE_S) {
    return { reason: 'counter_reset' };
  }
  if (previous.series !== state.series || previous.seconds.length !== state.seconds.length) return { reason: 'cpu_set_changed' };
  let idle = 0;
  let total = 0;
  let idleSeries = 0;
  for (const [i, seconds] of state.seconds.entries()) {
    const mode = modes[i] ?? '';
    let delta = seconds - (previous.seconds[i] ?? Number.NaN);
    if (delta < 0 && LOOSE_MODES.has(mode) && -delta <= rules.toleranceS) delta = 0;
    if (!(delta >= 0)) return { reason: 'counter_reset' };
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

export function judgeCpu(usage: CpuUsage, levels: Levels, outcomes: OutcomeRules): Measured {
  if ('reason' in usage) return { condition: condition('cpu', unknownLevel(usage.reason, outcomes), usage.reason), payload: null };
  return { condition: thresholdCondition('cpu', usage.value, levels), payload: { used_pct: round2(usage.value) } };
}

