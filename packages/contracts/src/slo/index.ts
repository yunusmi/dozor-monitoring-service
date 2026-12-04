import { z } from 'zod';
import { NONE, Name, Page, Timestamp, USER, Uuid, defineEndpoint, list, pageQueryShape, text } from '../common/index.ts';

const MAX_SLI_CHECKS = 100;
/**
 * The highest latency threshold a new or changed SLI may have (T-153). Whole hours of a latency SLI are counted from the hourly
 * histogram of the results, which has buckets of 100 ms up to 10 s: above that the server could not tell a fast result from a slow one.
 */
export const MAX_LATENCY_THRESHOLD_MS = 10_000;
const sliBase = { check_ids: z.array(Uuid).min(1).max(MAX_SLI_CHECKS), route: text(500, 1).optional() } as const;
/** `{kind:'availability'|'latency', check_ids, route?, threshold_ms?}`; a latency SLI needs the threshold (1..10 000 ms). */
export const SliInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('availability'), ...sliBase }),
  z.strictObject({ kind: z.literal('latency'), ...sliBase, threshold_ms: z.int().min(1).max(MAX_LATENCY_THRESHOLD_MS) }),
]);
/** A stored SLI as answered: a threshold above 10 000 ms of an SLO made before T-153 still reads (its budget answers 409). */
export const Sli = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('availability'), ...sliBase }),
  z.object({ kind: z.literal('latency'), ...sliBase, threshold_ms: z.int().min(1).max(600_000) }),
]);

/** Percent with up to 3 decimals (numeric(5,3)). A 100% target is an open question (Q-37). */
export const SloTarget = z.number().gt(0).max(100);
export const WINDOW_DAYS_MAX = 400;
const WindowDays = z.int().min(1).max(WINDOW_DAYS_MAX);

export const Slo = z.object({
  id: Uuid,
  name: Name,
  service_ids: z.array(Uuid).max(1000),
  sli: Sli,
  target: SloTarget,
  window_days: WindowDays,
});
export const CreateSloRequest = z.strictObject({
  name: Name,
  service_ids: z.array(Uuid).min(1).max(1000),
  sli: SliInput,
  target: SloTarget,
  window_days: WindowDays.default(30),
});
export const UpdateSloRequest = z.strictObject({
  name: Name.optional(),
  service_ids: z.array(Uuid).min(1).max(1000).optional(),
  sli: SliInput.optional(),
  target: SloTarget.optional(),
  window_days: WindowDays.optional(),
});

/** `no_data`: no event of the SLI in the window (core: never a full budget); used_min and left_pct are null then. */
export const SLO_DATA_STATUSES = ['ok', 'no_data'] as const;
export const SloDataStatus = z.enum(SLO_DATA_STATUSES);

/**
 * Error budget of the window. `budget_min` is the budget of the whole window; `used_min` the failed share of the events of the
 * window times `observed_min` (judged on observed time, T-185), and `left_pct` the budget left on that basis; `observed_min` the observed time of the window at hour precision: 60 for every whole
 * hour with an event of the SLI (a result other than no_data; latency: a measured latency), the elapsed minutes of the hour in
 * progress when it has one. It does not depend on how often a check runs.
 * A burn rate is null when its look-back window has no event (never 0 for "no data").
 */
export const SloBudget = z.object({
  target: SloTarget,
  status: SloDataStatus,
  budget_min: z.number().min(0),
  used_min: z.number().min(0).nullable(),
  left_pct: z.number().min(0).max(100).nullable(),
  observed_min: z.int().min(0),
  burn_rate_1h: z.number().min(0).nullable(),
  burn_rate_6h: z.number().min(0).nullable(),
});

/** At most 400 daily buckets plus the partial first day, the hour in progress and the part before the first whole hour. */
export const MAX_SERIES_BUCKETS = 500;
/**
 * A stretch [start, end) of the SLO window. `observed_ms`: its observed time at hour precision (see SloBudget.observed_min);
 * `down_ms`: that time times the failed share of the events of the stretch (an estimate from counts, never above observed_ms).
 */
export const SloSeriesBucket = z.object({
  start: Timestamp,
  end: Timestamp,
  down_ms: z.number().min(0),
  observed_ms: z.int().min(0),
});
/** Counts of a look-back window ending at `now`: `bad` of `total` events; `burn_rate` null without an event. */
export const SloBurnWindow = z.object({
  window_ms: z.int().positive(),
  bad: z.int().min(0),
  total: z.int().min(0),
  burn_rate: z.number().min(0).nullable(),
});
/**
 * The burn-down of the SLO window [now - window_days, now): consecutive buckets without holes (hourly for a window up to 7 days,
 * else by UTC day; the part before the first whole hour has observed_ms 0, it is not counted) and the look-back windows of the burn
 * rules (1 h, 6 h, 3 d). `now` is the last whole minute.
 */
export const SloSeries = z.object({
  now: Timestamp,
  buckets: list(SloSeriesBucket, MAX_SERIES_BUCKETS),
  windows: list(SloBurnWindow, 10),
});

const IdParams = z.strictObject({ id: Uuid });

/** SLOs */
export const slosList = defineEndpoint({ ...NONE, id: 'slos.list', action: 'slo.view', method: 'GET', path: '/api/v1/slos', auth: USER, query: z.strictObject(pageQueryShape), response: Page(Slo), summary: 'SLOs' });

/** Create an SLO */
export const slosCreate = defineEndpoint({ ...NONE, id: 'slos.create', action: 'slo.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/slos', auth: USER, body: CreateSloRequest, response: Slo, summary: 'Create an SLO' });

/** Change an SLO */
export const slosUpdate = defineEndpoint({ ...NONE, id: 'slos.update', action: 'slo.manage', minRole: 'engineer', method: 'PATCH', path: '/api/v1/slos/{id}', auth: USER, params: IdParams, body: UpdateSloRequest, response: Slo, summary: 'Change an SLO' });

/** Error budget and burn rate */
export const slosBudget = defineEndpoint({ ...NONE, id: 'slos.budget', action: 'slo.view', method: 'GET', path: '/api/v1/slos/{id}/budget', auth: USER, params: IdParams, response: SloBudget, summary: 'Error budget and burn rate' });

/** Burn-down series and burn windows */
export const slosSeries = defineEndpoint({ ...NONE, id: 'slos.series', action: 'slo.view', method: 'GET', path: '/api/v1/slos/{id}/series', auth: USER, params: IdParams, response: SloSeries, summary: 'Burn-down series and burn windows' });

export const endpoints = [slosList, slosCreate, slosUpdate, slosBudget, slosSeries] as const;
