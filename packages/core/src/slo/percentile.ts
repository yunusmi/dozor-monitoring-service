import { assertFinite, invalid } from './errors.ts';

export interface Percentiles {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
}

/**
 * Nearest-rank percentile: the smallest sample such that at least p percent of the samples are <= it,
 * i.e. sorted[ceil(p * n / 100) - 1]. Always returns an observed sample (no interpolation), so a reported p99
 * latency was really seen. p is in (0, 100] with at most 3 decimals; the rank is computed in integers.
 * No samples gives null, never 0.
 */
export function percentile(samples: readonly number[], p: number): number | null {
  const pMilli = toMilli(p);
  if (samples.length === 0) return null;
  return pick(sortedCopy(samples), pMilli);
}

export function percentiles(samples: readonly number[]): Percentiles | null {
  if (samples.length === 0) return null;
  const sorted = sortedCopy(samples);
  return { p50: pick(sorted, 50_000), p95: pick(sorted, 95_000), p99: pick(sorted, 99_000) };
}

function toMilli(p: number): number {
  assertFinite(p, 'percentile');
  const milli = Math.round(p * 1000);
  if (Math.abs(p * 1000 - milli) > 1e-6 || milli <= 0 || milli > 100_000) {
    throw invalid('percentile must be in (0, 100] with at most 3 decimals');
  }
  return milli;
}

function sortedCopy(samples: readonly number[]): number[] {
  for (const s of samples) assertFinite(s, 'sample');
  return [...samples].sort((a, b) => a - b);
}

function pick(sorted: readonly number[], pMilli: number): number {
  // ceil(pMilli * n / 100000) in integers
  const rank = Number((BigInt(pMilli) * BigInt(sorted.length) + 99_999n) / 100_000n);
  const v = sorted[Math.max(1, Math.min(rank, sorted.length)) - 1];
  if (v === undefined) throw invalid('no samples');
  return v;
}
