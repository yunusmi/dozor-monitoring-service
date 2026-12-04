import { z } from 'zod';
import { NONE, Timestamp, USER, Uuid, defineEndpoint, list, text } from '../common/index.ts';

/** `GET /services/{id}/metrics` (K3): what the web screen reads, one place. Metrics come from the results of the checks of the service. */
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
  /** Results per second of the bucket. */
  rps: z.number().min(0),
  /** Percent (0..100) of failed results; a missing number is never turned into 0 (the point is dropped instead). */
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
/** One row per check of the service, named after its kind and the start of its id; the slow and failing ones first. */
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

/** Latency and errors of a service */
export const servicesMetrics = defineEndpoint({ ...NONE, id: 'services.metrics', action: 'services.view', method: 'GET', path: '/api/v1/services/{id}/metrics', auth: USER, params: MetricsParams, query: MetricsQuery, response: ServiceMetrics, summary: 'Latency and errors of a service' });

export const endpoints = [servicesMetrics] as const;
