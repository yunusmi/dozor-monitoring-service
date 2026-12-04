import { z } from 'zod';
import { NONE, Uuid, defineEndpoint, list, userOrToken } from '../common/index.ts';

/** `30d`, `7d`: a number of days, at most 400 (the retention of aggregates). */
export const AnalyticsPeriod = z.string().max(4).regex(/^(?:[1-9]\d{0,2})d$/).check(z.refine((p) => Number.parseInt(p, 10) <= 400, { message: 'at most 400d' }));
export const AnalyticsQuery = z.strictObject({ period: AnalyticsPeriod.default('30d') });

export const NoisyCheck = z.object({ check_id: Uuid, count: z.int().min(0) });
export const OncallLoad = z.object({ user_id: Uuid, incidents: z.int().min(0), minutes: z.int().min(0).optional() });
/** `mtta` and `mttr` are in seconds; `null` when the period has no acknowledged or resolved incident. */
export const Analytics = z.object({
  count: z.int().min(0),
  mtta: z.number().min(0).nullable(),
  mttr: z.number().min(0).nullable(),
  suppressed: z.int().min(0),
  noisy_checks: list(NoisyCheck, 100),
  oncall_load: list(OncallLoad, 1000),
});

/** Incident analytics for a period */
export const analyticsGet = defineEndpoint({ ...NONE, id: 'analytics.get', action: 'view', method: 'GET', path: '/api/v1/analytics', auth: userOrToken('metrics:read'), query: AnalyticsQuery, response: Analytics, summary: 'Incident analytics for a period' });

export const endpoints = [analyticsGet] as const;
