export interface Percentiles {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
}

/**
 * Nearest-rank percentile: the smallest sample such that at least p percent of the samples are <= it,
 * i.e. sorted[ceil(p * n / 100) - 1]. Always returns an observed sample (no interpolation), so a
 * reported p99 latency was really seen. p is in (0, 100]; no samples gives null, never 0.
 */
export function percentile(samples: readonly number[], p: number): number | null {
  if (!(p > 0 && p <= 100)) throw new RangeError('percentile must be in (0, 100]');
  if (samples.length === 0) return null;
  const sorted = sortedCopy(samples);
  return pick(sorted, p);
}

export function percentiles(samples: readonly number[]): Percentiles | null {
  if (samples.length === 0) return null;
  const sorted = sortedCopy(samples);
  return { p50: pick(sorted, 50), p95: pick(sorted, 95), p99: pick(sorted, 99) };
}

function sortedCopy(samples: readonly number[]): number[] {
  for (const s of samples) if (!Number.isFinite(s)) throw new RangeError('samples must be finite numbers');
  return [...samples].sort((a, b) => a - b);
}

function pick(sorted: readonly number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p * sorted.length) / 100));
  const v = sorted[Math.min(rank, sorted.length) - 1];
  if (v === undefined) throw new RangeError('no samples');
  return v;
}
