// When the error budget of a rolling window runs out if the burn rate stays as it is.

import { assertBucket, MAX_BUCKETS } from './burn.ts';
import type { DowntimeBucket } from './burn.ts';
import { assertArray, assertFinite, assertObject, assertSafeInteger, invalid } from './errors.ts';

export type Forecast =
  /** Nothing was observed in the whole window: no statement is possible. */
  | { readonly status: 'no_data' }
  /** `coverageShare`: observed share of the window (0..1); time without data counts as no downtime, as in errorBudget. */
  | { readonly status: 'exhausted'; readonly atMs: number; readonly coverageShare: number }
  | { readonly status: 'will_not_exhaust'; readonly coverageShare: number }
  | { readonly status: 'at'; readonly atMs: number; readonly coverageShare: number };

const MAX_WINDOW_MS = 3660 * 86_400_000;
const US_PER_MS = 1000;
/** The rate is taken with 12 decimals, so 0.9 is exactly nine tenths. */
const RATE_SCALE = 1_000_000_000_000;

/**
 * The first instant at which the downtime inside the rolling window reaches the budget, while new downtime arrives at
 * `rate` (rate 1 = the whole budget per window) and old downtime leaves the window at its far end.
 *
 * `buckets` cover exactly [nowMs - windowMs, nowMs) without holes; a stretch without data is a bucket with
 * observedMs = 0. Downtime is taken as spread evenly over its bucket, so a finer bucket gives a finer answer.
 * After one window all the old downtime has left and the amount inside is constant, hence the answer is never later
 * than nowMs + windowMs. At a rate of 1 or more there always is one, below 1 only when old downtime is added to it.
 *
 * `horizonMs` is inclusive and has no default (Q-37): a later end is will_not_exhaust. `atMs` is rounded up to a whole
 * ms. Integer arithmetic (downtime to a microsecond); one pass over at most MAX_BUCKETS buckets.
 */
export function forecastExhaustion(input: {
  budgetMs: number;
  windowMs: number;
  rate: number;
  nowMs: number;
  horizonMs: number;
  buckets: readonly DowntimeBucket[];
}): Forecast {
  assertObject(input, 'input');
  const { budgetMs, windowMs, rate, nowMs, horizonMs, buckets } = input;
  assertSafeInteger(budgetMs, 'budgetMs');
  assertSafeInteger(windowMs, 'windowMs');
  assertSafeInteger(nowMs, 'nowMs');
  assertSafeInteger(horizonMs, 'horizonMs');
  assertFinite(rate, 'rate');
  if (windowMs <= 0 || windowMs > MAX_WINDOW_MS) throw invalid('windowMs must be in 1 ms..3660 days');
  if (budgetMs <= 0 || budgetMs > windowMs) throw invalid('budgetMs must be in 1..windowMs');
  if (horizonMs <= 0) throw invalid('horizonMs must be > 0');
  if (rate < 0) throw invalid('rate must be >= 0');
  // a total outage burns windowMs / budgetMs; the margin is for the rounding of a computed rate
  if (rate * budgetMs > windowMs * (1 + 1e-9)) throw invalid('rate is above that of a total outage');
  assertArray(buckets, 'buckets');
  if (buckets.length > MAX_BUCKETS) throw invalid(`at most ${MAX_BUCKETS} buckets`);

  const windowStart = nowMs - windowMs;
  // endX: ms from nowMs to the moment the bucket has left the window completely
  const segments: { readonly endX: number; readonly downUs: bigint }[] = [];
  let cursor = windowStart;
  let observedMs = 0;
  let insideUs = 0n;
  for (const b of buckets) {
    assertBucket(b);
    if (!Number.isSafeInteger(b.startMs) || !Number.isSafeInteger(b.endMs)) throw invalid('bucket bounds must be safe integers');
    if (b.startMs !== cursor) throw invalid('buckets must cover the window without holes or overlaps');
    cursor = b.endMs;
    const downUs = BigInt(Math.round(b.downMs * US_PER_MS));
    observedMs += b.observedMs;
    insideUs += downUs;
    segments.push({ endX: b.endMs - windowStart, downUs });
  }
  if (cursor !== nowMs) throw invalid('buckets must cover the whole window up to nowMs');
  if (observedMs === 0) return { status: 'no_data' };
  const coverageShare = Math.min(1, observedMs / windowMs);

  // excess(x) = (downtime inside the window at nowMs + x) - budget, in us scaled by windowMs * RATE_SCALE. It is linear
  // between the moments at which buckets finish leaving, so it first reaches 0 in the first segment that ends at >= 0.
  const budgetUs = BigInt(budgetMs) * BigInt(US_PER_MS);
  const scale = BigInt(windowMs) * BigInt(RATE_SCALE);
  const gainPerMs = BigInt(Math.round(rate * RATE_SCALE)) * budgetUs;
  let x = 0;
  let excess = (insideUs - budgetUs) * scale;
  if (excess >= 0n) return { status: 'exhausted', atMs: nowMs, coverageShare };
  for (const s of segments) {
    if (x >= horizonMs) break;
    insideUs -= s.downUs;
    const next = (insideUs - budgetUs) * scale + gainPerMs * BigInt(s.endX);
    if (next >= 0n) {
      const rise = next - excess;
      const atX = x + Number((BigInt(s.endX - x) * -excess + rise - 1n) / rise);
      return atX <= horizonMs ? { status: 'at', atMs: nowMs + atX, coverageShare } : { status: 'will_not_exhaust', coverageShare };
    }
    x = s.endX;
    excess = next;
  }
  return { status: 'will_not_exhaust', coverageShare };
}
