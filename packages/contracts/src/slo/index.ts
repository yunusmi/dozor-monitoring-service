import { z } from 'zod';
import { NONE, Name, Page, USER, Uuid, defineEndpoint, pageQueryShape, text } from '../common/index.ts';

const MAX_SLI_CHECKS = 100;
const sliBase = { check_ids: z.array(Uuid).min(1).max(MAX_SLI_CHECKS), route: text(500, 1).optional() } as const;
/** `{kind:'availability'|'latency', check_ids, route?, threshold_ms?}`; a latency SLI needs the threshold. */
export const SliInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('availability'), ...sliBase }),
  z.strictObject({ kind: z.literal('latency'), ...sliBase, threshold_ms: z.int().min(1).max(600_000) }),
]);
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

export const SloBudget = z.object({
  target: SloTarget,
  budget_min: z.number().min(0),
  used_min: z.number().min(0),
  left_pct: z.number(),
  burn_rate_1h: z.number().min(0),
  burn_rate_6h: z.number().min(0),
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

export const endpoints = [slosList, slosCreate, slosUpdate, slosBudget] as const;
