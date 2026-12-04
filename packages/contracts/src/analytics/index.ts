import { z } from 'zod';
import { NONE, Timestamp, Uuid, boundedRecord, defineEndpoint, list, text, userOrToken } from '../common/index.ts';

/** `30d`, `7d`: a number of days, at most 400 (the retention of aggregates). */
export const AnalyticsPeriod = z.string().max(4).regex(/^(?:[1-9]\d{0,2})d$/).check(z.refine((p) => Number.parseInt(p, 10) <= 400, { message: 'at most 400d' }));
export const AnalyticsQuery = z.strictObject({ period: AnalyticsPeriod.default('30d') });

export const NoisyCheck = z.object({ check_id: Uuid, count: z.int().min(0) });
export const OncallLoad = z.object({ user_id: Uuid, incidents: z.int().min(0), minutes: z.int().min(0).optional() });
/** Incidents acknowledged by a person in the period; `mtta` in seconds (T-153). */
export const AcksByUser = z.object({ user_id: Uuid, acked: z.int().min(0), mtta: z.number().min(0) });
/**
 * `mtta` and `mttr` are in seconds; `null` when the period has no acknowledged or resolved incident.
 * `oncall_load` is the load by pages (who was called): `null` while the service keeps no record of who was paged (T-153: the
 * notifier does not write one yet), never a list made of something else. `acks_by_user` is who acknowledged what.
 */
export const Analytics = z.object({
  count: z.int().min(0),
  mtta: z.number().min(0).nullable(),
  mttr: z.number().min(0).nullable(),
  suppressed: z.int().min(0),
  noisy_checks: list(NoisyCheck, 100),
  oncall_load: list(OncallLoad, 1000).nullable(),
  acks_by_user: list(AcksByUser, 1000),
});

/** The longest span of `GET /analytics/records`: a period of at most 400 days and the previous one of the same length. */
export const MAX_RECORDS_SPAN_DAYS = 800;
/** Rows of one kind in one answer; a longer span is refused (`limit_reached`), never cut. */
export const MAX_RECORDS = 20_000;

export const AnalyticsRecordsQuery = z
  .strictObject({ from: Timestamp, to: Timestamp })
  .check(
    z.refine((q) => Date.parse(q.from) < Date.parse(q.to), { message: 'from must be before to', path: ['to'] }),
    z.refine((q) => Date.parse(q.to) - Date.parse(q.from) <= MAX_RECORDS_SPAN_DAYS * 86_400_000, { message: `at most ${String(MAX_RECORDS_SPAN_DAYS)} days`, path: ['from'] }),
  );

/** An incident started in the range that stands on its own; `check_id` is null for an incident of an agent. */
export const AnalyticsIncident = z.object({
  id: Uuid,
  check_id: Uuid.nullable(),
  severity: z.enum(['warning', 'critical']),
  started_at: Timestamp,
  acked_at: Timestamp.nullable(),
  acked_by: Uuid.nullable(),
  resolved_at: Timestamp.nullable(),
  maintenance: z.boolean(),
});
/** A grouped alert (one check in one incident) first seen in the range; `suppressed`: folded into another incident or raised in maintenance. */
export const AnalyticsAlert = z.object({ check_id: Uuid, at: Timestamp, suppressed: z.boolean() });
/** A person paged at `at`. */
export const AnalyticsPage = z.object({ user_id: Uuid, at: Timestamp });

/**
 * The raw records of a range, for screens that compute their own numbers with @dozor/core/slo (I2). Everything is filtered by the
 * environments of the caller. `pages` is null while no record of who was paged is kept (see `Analytics.oncall_load`).
 * `names` holds the checks and people the records mention (a person without a name, or no longer a member, is missing).
 * `previous_available` is false when `from` lies before the 400 days the service keeps (Q-62).
 */
export const AnalyticsRecords = z.object({
  incidents: list(AnalyticsIncident, MAX_RECORDS),
  alerts: list(AnalyticsAlert, MAX_RECORDS),
  pages: list(AnalyticsPage, MAX_RECORDS).nullable(),
  names: z.object({ checks: boundedRecord(text(300), MAX_RECORDS), users: boundedRecord(text(200), MAX_RECORDS) }),
  previous_available: z.boolean(),
});

/** Incident analytics for a period */
export const analyticsGet = defineEndpoint({ ...NONE, id: 'analytics.get', action: 'analytics.view', method: 'GET', path: '/api/v1/analytics', auth: userOrToken('metrics:read'), query: AnalyticsQuery, response: Analytics, summary: 'Incident analytics for a period' });

/** Raw incident records of a range */
export const analyticsRecords = defineEndpoint({ ...NONE, id: 'analytics.records', action: 'analytics.view', method: 'GET', path: '/api/v1/analytics/records', auth: userOrToken('metrics:read'), query: AnalyticsRecordsQuery, response: AnalyticsRecords, summary: 'Raw incident records of a range' });

export const endpoints = [analyticsGet, analyticsRecords] as const;
