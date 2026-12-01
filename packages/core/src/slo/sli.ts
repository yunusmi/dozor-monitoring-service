// SLI: share of good events. "No data" is its own result: an empty window must never read as 100%.

export type Sli =
  | { readonly status: 'no_data' }
  | { readonly status: 'ok'; readonly good: number; readonly total: number; readonly ratio: number };

export function sliFromCounts(good: number, total: number): Sli {
  assertCounts(good, total);
  if (total === 0) return { status: 'no_data' };
  return { status: 'ok', good, total, ratio: good / total };
}

/** Availability: share of successful checks. */
export function availabilitySli(results: readonly { readonly ok: boolean }[]): Sli {
  let good = 0;
  for (const r of results) if (r.ok) good++;
  return sliFromCounts(good, results.length);
}

/** Latency: share of requests strictly faster than the threshold. */
export function latencySli(latenciesMs: readonly number[], thresholdMs: number): Sli {
  if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) throw new RangeError('thresholdMs must be > 0');
  let good = 0;
  for (const l of latenciesMs) {
    if (!Number.isFinite(l) || l < 0) throw new RangeError('latencies must be finite numbers >= 0');
    if (l < thresholdMs) good++;
  }
  return sliFromCounts(good, latenciesMs.length);
}

export function assertCounts(good: number, total: number): void {
  if (!Number.isInteger(good) || !Number.isInteger(total) || good < 0 || good > total) {
    throw new RangeError('good and total must be integers with 0 <= good <= total');
  }
}

/**
 * Percentage truncated (never rounded up) to `fractionDigits`: 99.999 stays 99.99 with two digits, and any
 * failure keeps the value below 100. Exact integer arithmetic. No events gives null.
 */
export function uptimePercent(good: number, total: number, fractionDigits = 2): number | null {
  assertCounts(good, total);
  if (!Number.isInteger(fractionDigits) || fractionDigits < 0 || fractionDigits > 6) {
    throw new RangeError('fractionDigits must be an integer in 0..6');
  }
  if (total === 0) return null;
  const q = (BigInt(good) * 10n ** BigInt(2 + fractionDigits)) / BigInt(total);
  return Number(q) / 10 ** fractionDigits;
}
