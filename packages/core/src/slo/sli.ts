// SLI: share of good events. "No data" is its own result: an empty window must never read as 100%.

import { assertArray, assertBoolean, assertCounts, assertFinite, assertObject, invalid } from './errors.ts';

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
  assertArray(results, 'results');
  for (const r of results) {
    assertObject(r, 'result');
    assertBoolean(r.ok, 'ok');
    if (r.ok) good++;
  }
  return sliFromCounts(good, results.length);
}

/** Latency: share of requests strictly faster than the threshold. */
export function latencySli(latenciesMs: readonly number[], thresholdMs: number): Sli {
  assertFinite(thresholdMs, 'thresholdMs');
  if (thresholdMs <= 0) throw invalid('thresholdMs must be > 0');
  let good = 0;
  for (const l of latenciesMs) {
    assertFinite(l, 'latency');
    if (l < 0) throw invalid('latencies must be >= 0');
    if (l < thresholdMs) good++;
  }
  return sliFromCounts(good, latenciesMs.length);
}

/**
 * Percentage truncated (never rounded up) to `fractionDigits`: 99.999 stays 99.99 with two digits, and any
 * failure keeps the value below 100. Exact integer arithmetic (BigInt), safe up to 2^53 events. No events gives null.
 */
export function uptimePercent(good: number, total: number, fractionDigits = 2): number | null {
  assertCounts(good, total);
  if (!Number.isInteger(fractionDigits) || fractionDigits < 0 || fractionDigits > 6) {
    throw invalid('fractionDigits must be an integer in 0..6');
  }
  if (total === 0) return null;
  const q = (BigInt(good) * 10n ** BigInt(2 + fractionDigits)) / BigInt(total);
  return Number(q) / 10 ** fractionDigits;
}
