import { z } from 'zod';
import {
  LIMITS,
  NONE,
  NoContent,
  RunFrom,
  Severity,
  Timestamp,
  USER,
  Uuid,
  checkPatchVariants,
  checkVariants,
  defineEndpoint,
  list,
  pageQueryShape,
  text,
  userOrToken,
} from '../common/index.ts';

export * from '../common/check-config.ts';

export const MIN_INTERVAL_S = 30;
export const MAX_INTERVAL_S = 86_400;
export const Interval = z.int().min(MIN_INTERVAL_S).max(MAX_INTERVAL_S);
/** Structural bounds only; the relation to the interval is checked by the server (Q-36). */
export const TimeoutMs = z.int().min(1).max(600_000);
const Flap = z.int().min(1).max(20);
const MinLocations = z.int().min(1).max(10);
export const MAX_RUN_FROM = LIMITS.checkRunFrom;
export const MAX_CHECK_ENVS = LIMITS.environments;
/** The environments of a check: `null` = all of the service, otherwise a NON-EMPTY list (the database refuses an empty one). */
const CheckEnvIds = z.array(Uuid).min(1).max(MAX_CHECK_ENVS);

const RunFromList = z
  .array(RunFrom)
  .min(1)
  .max(MAX_RUN_FROM)
  .check(z.refine((a) => new Set(a).size === a.length, { message: 'run_from must not repeat a location' }));

/** Fields of a new check. The defaults are those of DATA_MODEL: 30 s, 5000 ms, critical, 2 of 3, 2 locations. */
const createFields = {
  interval_s: Interval.default(30),
  timeout_ms: TimeoutMs.default(5000),
  severity: Severity.default('critical'),
  run_from: RunFromList,
  env_ids: CheckEnvIds.nullable().default(null),
  flap_n: Flap.default(2),
  flap_m: Flap.default(3),
  min_locations: MinLocations.default(2),
} as const;
/** A heartbeat runs by cron: no locations, interval or flapping window. */
const createHeartbeatFields = {
  severity: Severity.default('critical'),
  env_ids: CheckEnvIds.nullable().default(null),
} as const;
/** The same fields for a change: nothing is defaulted, so an omitted field stays as it is. */
const patchFields = {
  interval_s: Interval.optional(),
  timeout_ms: TimeoutMs.optional(),
  severity: Severity.optional(),
  run_from: RunFromList.optional(),
  env_ids: CheckEnvIds.nullable().optional(),
  flap_n: Flap.optional(),
  flap_m: Flap.optional(),
  min_locations: MinLocations.optional(),
} as const;
const patchHeartbeatFields = {
  severity: Severity.optional(),
  env_ids: CheckEnvIds.nullable().optional(),
} as const;

const flapOrder = (c: object): boolean => {
  const n = 'flap_n' in c ? c.flap_n : undefined;
  const m = 'flap_m' in c ? c.flap_m : undefined;
  return typeof n === 'number' && typeof m === 'number' ? n <= m : true;
};
const flapMessage = { message: 'flap_n must not exceed flap_m', path: ['flap_n'] };

/** `kind` + `config` as a discriminated union exactly as DATA_MODEL "checks.config". */
export const CheckSpec = checkVariants('req', {});
export const CreateCheckRequest = checkVariants('req', createFields, createHeartbeatFields).check(z.refine(flapOrder, flapMessage));
/** `kind` is required and cannot change; `config`, when sent, replaces the whole config. */
export const UpdateCheckRequest = checkPatchVariants(patchFields, patchHeartbeatFields).check(z.refine(flapOrder, flapMessage));

const storedFields = {
  id: Uuid,
  service_id: Uuid,
  interval_s: z.int().min(1),
  timeout_ms: z.int().min(1),
  severity: Severity,
  run_from: z.array(RunFrom).max(MAX_RUN_FROM),
  env_ids: CheckEnvIds.nullable(),
  flap_n: z.int().min(1),
  flap_m: z.int().min(1),
  min_locations: z.int().min(1),
  created_at: Timestamp,
  updated_at: Timestamp,
} as const;
const storedHeartbeatFields = {
  id: Uuid,
  service_id: Uuid,
  severity: Severity,
  env_ids: CheckEnvIds.nullable(),
  created_at: Timestamp,
  updated_at: Timestamp,
} as const;
export const Check = checkVariants('res', storedFields, storedHeartbeatFields);

// ---- test run (POST /checks/test) ----
export const TestCheckRequest = checkVariants('req', { env_id: Uuid, run_from: RunFrom }, { env_id: Uuid });
export const TestPhases = z.object({
  dns: z.number().min(0).nullable(),
  tcp: z.number().min(0).nullable(),
  tls: z.number().min(0).nullable(),
  ttfb: z.number().min(0).nullable(),
});
export const TestAssertion = z.object({ name: text(200), ok: z.boolean() });
export const TestCheckResponse = z.object({
  ok: z.boolean(),
  status: z.int().nullable(),
  latency_ms: z.number().min(0).nullable(),
  phases: TestPhases,
  body_preview: text(4096).nullable(),
  assertions: list(TestAssertion, 50),
  error: text(1000).nullable().optional(),
});

// ---- results (GET /checks/{id}/results) ----
export const RESULT_STEPS = ['1m', '1h', '1d'] as const;
export const ResultStep = z.enum(RESULT_STEPS);
export const ResultsQuery = z.strictObject({
  ...pageQueryShape,
  env: Uuid.optional(),
  from: Timestamp.optional(),
  to: Timestamp.optional(),
  step: ResultStep.optional(),
});
export const RawResultPoint = z.object({
  time: Timestamp,
  env_id: Uuid,
  location: text(64),
  ok: z.boolean(),
  latency_ms: z.int().min(0).nullable(),
  status: z.int().nullable(),
  error: text(1000).nullable(),
});
export const AggregatedResultPoint = z.object({
  time: Timestamp,
  total: z.int().min(0),
  failed: z.int().min(0),
  avg_latency_ms: z.number().min(0).nullable(),
  p95_latency_ms: z.number().min(0).nullable(),
});
export const MAX_RESULT_POINTS = 1000; // one page (a day of 1-minute points is 1440: ask for a smaller range or follow the cursor)
/** Without `step` raw points, with `step` aggregates; the response says which. */
export const ResultsResponse = z.object({
  step: ResultStep.nullable(),
  next_cursor: text(512, 1).nullable(),
  points: list(z.union([AggregatedResultPoint, RawResultPoint]), MAX_RESULT_POINTS),
});

const CHECKS = userOrToken('checks:write');
const CheckIdParams = z.strictObject({ id: Uuid });

/** Checks of a service */
export const checksList = defineEndpoint({
    ...NONE,
    id: 'checks.list', action: 'checks.view',
    method: 'GET',
    path: '/api/v1/services/{id}/checks',
    auth: CHECKS,
    params: CheckIdParams,
    query: z.strictObject({ env: Uuid.optional() }),
    response: list(Check, 1000),
    summary: 'Checks of a service',
  });

/** Create a check */
export const checksCreate = defineEndpoint({ ...NONE, id: 'checks.create', action: 'checks.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/services/{id}/checks', auth: CHECKS, params: CheckIdParams, body: CreateCheckRequest, response: Check, summary: 'Create a check' });

/** Change a check */
export const checksUpdate = defineEndpoint({ ...NONE, id: 'checks.update', action: 'checks.manage', minRole: 'engineer', method: 'PATCH', path: '/api/v1/checks/{id}', auth: CHECKS, params: CheckIdParams, body: UpdateCheckRequest, response: Check, summary: 'Change a check' });

/** Delete a check */
export const checksDelete = defineEndpoint({ ...NONE, id: 'checks.delete', action: 'checks.manage', minRole: 'engineer', method: 'DELETE', path: '/api/v1/checks/{id}', auth: CHECKS, params: CheckIdParams, response: NoContent, status: 204, summary: 'Delete a check' });

/** Run a check once without saving it */
export const checksTest = defineEndpoint({ ...NONE, id: 'checks.test', action: 'checks.test', minRole: 'engineer', audited: false, idempotent: false, method: 'POST', path: '/api/v1/checks/test', auth: USER, body: TestCheckRequest, response: TestCheckResponse, status: 200, summary: 'Run a check once without saving it' });

/** Results: raw or aggregated by step */
export const checksResults = defineEndpoint({ ...NONE, id: 'checks.results', action: 'checks.view', method: 'GET', path: '/api/v1/checks/{id}/results', auth: USER, params: CheckIdParams, query: ResultsQuery, response: ResultsResponse, summary: 'Results: raw or aggregated by step' });

export const endpoints = [checksList, checksCreate, checksUpdate, checksDelete, checksTest, checksResults] as const;

