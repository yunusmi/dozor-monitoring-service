import { z } from 'zod';
import { NONE, Timestamp, USER, Uuid, defineEndpoint, list, text } from '../common/index.ts';

/**
 * `GET /services/{id}/metrics` (K3): what the web screen reads, one place. The numbers come from the RESULTS OF THE CHECKS of the service
 * (probes), not from the traffic of the service (Q-81, whether Prometheus or an agent will feed real request metrics, is open): `rps` is
 * probes per second, `err_pct` the percent of failed probes, the latencies are those of the probes, `routes` has one row per check.
 * Percentiles of 24h and 7d are approximate (histogram of 100 ms bins up to 10 s, linear inside a bin), those of 1h are exact.
 */
export const METRICS_RANGES = ['1h', '24h', '7d'] as const;
export const MetricsRange = z.enum(METRICS_RANGES);
export const MetricsQuery = z.strictObject({ env: Uuid.optional(), range: MetricsRange.default('24h') });
export const MetricsParams = z.strictObject({ id: Uuid });

/** At most 200 points (the screen drops the rest), ascending; a bucket without a latency has no point. p50 <= p95 <= p99. */
export const MetricsPoint = z.object({
  at: Timestamp,
  p50_ms: z.number().min(0),
  p95_ms: z.number().min(0),
  p99_ms: z.number().min(0),
  /** Probes (check results) per second of the covered part of the bucket. */
  rps: z.number().min(0),
  /** Percent (0..100) of failed probes; a missing number is never turned into 0 (the point is dropped instead). */
  err_pct: z.number().min(0).max(100),
});
export const MetricsSummary = z.object({
  rps: z.number().min(0).nullable(),
  rps_prev: z.number().min(0).nullable(),
  p95_ms: z.number().min(0).nullable(),
  err_pct: z.number().min(0).max(100).nullable(),
  err_pct_after_deploy: z.number().min(0).max(100).nullable(),
  sql_p95_ms: z.number().min(0).nullable(),
});
/** One row per check of the service, named after its kind and target (`tcp gateway.internal:443`; a repeated name gets ` #2`); the slow and failing ones first. */
export const MetricsRoute = z.object({
  route: text(120, 1),
  rps: z.number().min(0),
  p95_ms: z.number().min(0).nullable(),
  err_pct: z.number().min(0).max(100).nullable(),
});
export const MetricsSource = z.object({ kind: text(40, 1), metrics: list(text(60, 1), 10) });
/** `source` is null when no check of the service has run in the environment (nothing to read from). */
export const ServiceMetrics = z.object({
  source: MetricsSource.nullable(),
  points: list(MetricsPoint, 200),
  summary: MetricsSummary,
  routes: list(MetricsRoute, 50),
});

/** Latency and failed probes of a service (semantics: see the head of this file) */
export const servicesMetrics = defineEndpoint({ ...NONE, id: 'services.metrics', action: 'services.view', method: 'GET', path: '/api/v1/services/{id}/metrics', auth: USER, params: MetricsParams, query: MetricsQuery, response: ServiceMetrics, summary: 'Latency and failed probes of a service' });

export const endpoints = [servicesMetrics] as const;
