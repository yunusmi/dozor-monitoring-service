import { z } from 'zod';
import {
  LIMITS,
  NONE,
  HeartbeatToken,
  Name,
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
/**
 * min_locations of a new check when the request leaves it out: 1, not the 2 of DATA_MODEL (owner answer Q-20, 2026-12-23: v1 has one
 * probe location). A stored check keeps whatever it was saved with; a check counting fewer locations than its min_locations is shown
 * with a warning (T-423).
 */
export const DEFAULT_MIN_LOCATIONS = 1;
export const MAX_RUN_FROM = LIMITS.checkRunFrom;
export const MAX_CHECK_ENVS = LIMITS.environments;
/** The environments of a check: `null` = all of the service, otherwise a NON-EMPTY list (the database refuses an empty one). */
const CheckEnvIds = z.array(Uuid).min(1).max(MAX_CHECK_ENVS);

const RunFromList = z
  .array(RunFrom)
  .min(1)
  .max(MAX_RUN_FROM)
  .check(z.refine((a) => new Set(a).size === a.length, { message: 'run_from must not repeat a location' }));

/** Fields of a new check. The defaults are those of DATA_MODEL (30 s, 5000 ms, critical, 2 of 3) except min_locations (Q-20: 1). */
const createFields = {
  interval_s: Interval.default(30),
  timeout_ms: TimeoutMs.default(5000),
  severity: Severity.default('critical'),
  run_from: RunFromList,
  env_ids: CheckEnvIds.nullable().default(null),
  flap_n: Flap.default(2),
  flap_m: Flap.default(3),
  min_locations: MinLocations.default(DEFAULT_MIN_LOCATIONS),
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

/** At most this many bars in `CheckStats.recent`. */
export const MAX_CHECK_RECENT = 48;
/**
 * S3/G1 (T-413): what the list of checks shows per row, over the environments the row is shown in. `p95_ms`: the p95 latency of the
 * last 24 hours (results with a latency only), null without one (a heartbeat stores none). `recent`: one bar per hour of the last
 * 24 hours, oldest first: `down` when the hour had a failure, `up` when it had results with data and none failed; an hour with only
 * no_data or without results is left out. Optional: only the list of a service fills it.
 */
export const CheckStats = z.object({ p95_ms: z.int().min(0).nullable(), recent: list(z.enum(['up', 'down']), MAX_CHECK_RECENT) });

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
  stats: CheckStats.optional(),
} as const;
const storedHeartbeatFields = {
  id: Uuid,
  service_id: Uuid,
  severity: Severity,
  env_ids: CheckEnvIds.nullable(),
  created_at: Timestamp,
  updated_at: Timestamp,
  stats: CheckStats.optional(),
} as const;
export const Check = checkVariants('res', storedFields, storedHeartbeatFields);

// ---- test run (POST /checks/test) ----
/**
 * An HTTP check is `base_url` of its service in `env_id` + `path` (DATA_MODEL), so a run needs the service: `service_id` is optional
 * (required by the server for `http`, and for the stored environments of the service in the rights check). `timeout_ms` is optional
 * too: 5000 ms when absent, at most what the server allows for a test. Both are additive: a body without them keeps working.
 */
export const TestCheckRequest = checkVariants(
  'req',
  { env_id: Uuid, run_from: RunFrom, service_id: Uuid.optional(), timeout_ms: TimeoutMs.optional() },
  { env_id: Uuid, service_id: Uuid.optional() },
);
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
/** At most this many subject alternative names of one certificate (the stored lists of the worker hold at most 50 items). */
export const MAX_CERT_SAN = 50;
/**
 * K4 (T-350): the server's certificate as one SSL result stored it (`details.chain[0]` and `details.tls_version` of the worker's
 * payload). `days_left` is counted by the API at the time of the request (whole days, rounded down, negative once expired: core
 * sslDaysLeft), not the days the worker counted when it ran. `san` is null when the result does not store the names (the worker
 * does not store them yet); `tls` is the protocol as the TLS library names it (`TLSv1.3`), null when the handshake did not say.
 */
export const CertificateReading = z.object({
  issuer: text(1000).nullable(),
  valid_to: Timestamp,
  days_left: z.int(),
  san: list(text(256, 1), MAX_CERT_SAN).nullable(),
  tls: text(32, 1).nullable(),
});
export const RawResultPoint = z.object({
  time: Timestamp,
  env_id: Uuid,
  location: text(64),
  ok: z.boolean(),
  /** `no_data`: the probe produced nothing (an agent offline); it is not a failure of the target, and `ok` is false for it. */
  outcome: z.enum(['ok', 'fail', 'no_data']),
  latency_ms: z.int().min(0).nullable(),
  status: z.int().nullable(),
  error: text(1000).nullable(),
  /**
   * Only on the results of an SSL check (absent for every other kind): the certificate this result saw; null when it saw none or
   * its stored details cannot be read (a failure before the handshake, no_data, an older or broken payload). Never guessed.
   */
  cert: CertificateReading.nullable().optional(),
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

// ---- checks that run nowhere (GET /checks/not-running, Q-62) ----
/**
 * Why a check runs nowhere: it is kept and shown, never deleted. `domain_revoked` (T-353, Q-123): the confirmation of its domain ended
 * and the check is over the limits of unconfirmed domains, so its cloud runs are paused until a confirmation covers it again (agent
 * locations of it, if any, keep running). Added after the others: a client that knows only those shows an unknown reason.
 */
export const NOT_RUNNING_REASONS = ['no_environments', 'agent_removed', 'agent_offline', 'domain_revoked'] as const;
export const NotRunningReason = z.enum(NOT_RUNNING_REASONS);
/** At most this many rows; `truncated` says there are more. */
export const MAX_NOT_RUNNING = 1000;
export const NotRunningCheck = z.object({
  id: Uuid,
  kind: z.string().max(20),
  /** A label made from the kind and the config (a check has no name of its own): `GET /health`, `db.example.com:5432`. */
  name: text(200),
  service_id: Uuid,
  service_name: Name,
  reason: NotRunningReason,
});
export const NotRunningResponse = z.object({ items: list(NotRunningCheck, MAX_NOT_RUNNING), truncated: z.boolean() });

// ---- run a stored check now on its agents (POST /checks/{id}/run, T-253) ----
/**
 * What asking one agent of the check came to: `sent` (the agent got `check.run_now`; its result arrives like any other), `not_connected`
 * (no live connection of the agent on any API process), `not_assigned` (the agent's config.sync does not hold the check: disabled,
 * archived, not in its environments), `sync_too_large` (the agent's config is above what it accepts), `busy` (the agent's connection
 * has too many requests waiting), `rate_limited` (the check was sent to this agent a few seconds ago), `unreachable` (the API process
 * holding the agent could not be asked or failed; try again).
 */
export const RUN_NOW_OUTCOMES = ['sent', 'not_connected', 'not_assigned', 'sync_too_large', 'busy', 'rate_limited', 'unreachable'] as const;
export const RunNowOutcome = z.enum(RUN_NOW_OUTCOMES);
/** One entry per agent location of the check (cloud locations are not run on demand). 202 only when at least one is `sent`. */
export const RunNowResponse = z.object({ runs: list(z.object({ agent_id: Uuid, outcome: RunNowOutcome }), MAX_RUN_FROM) });

// ---- the ping URL of a heartbeat (GET /checks/{id}/heartbeat-url, T-209) ----
/**
 * Where a job sends its signals: the path of `heartbeat.ping` (API.md; Q-05 is open: BUSINESS_LOGIC and X5 say `/hb/{token}`) with the
 * token, relative to the origin of the API. `/start`, `/finish` and `/fail` are appended to it. The server names the path, so an answer
 * of Q-05 changes the server only.
 */
export const HEARTBEAT_PING_PREFIX = '/api/v1/heartbeat/';
/**
 * The ping token and its path, for people who may change the check. Never cached (Cache-Control: no-store) and never stored for an
 * Idempotency-Key; every answer is an audit entry without the token.
 */
export const HeartbeatUrlResponse = z
  .object({ token: HeartbeatToken, path: text(HEARTBEAT_PING_PREFIX.length + 128, 1) })
  .check(z.refine((r) => r.path === `${HEARTBEAT_PING_PREFIX}${r.token}`, { message: 'path is the ping path of the token', path: ['path'] }));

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

/** One check (the form of a check cannot edit without it). Visible as in the list of its service. */
export const checksGet = defineEndpoint({ ...NONE, id: 'checks.get', action: 'checks.view', method: 'GET', path: '/api/v1/checks/{id}', auth: CHECKS, params: CheckIdParams, response: Check, summary: 'One check' });

/** Checks that run nowhere, with the reason (Q-62). Routed before `/checks/{id}`. */
export const checksNotRunning = defineEndpoint({ ...NONE, id: 'checks.notRunning', action: 'checks.view', method: 'GET', path: '/api/v1/checks/not-running', auth: USER, response: NotRunningResponse, summary: 'Checks that run nowhere, with the reason' });

/**
 * Run a stored check once now on the agents it runs from (T-253; the "Проверить сейчас" button). People only, who may change the check
 * (`checks.manage` on the stored check). A check without an agent location is 409 `invalid_state`; none sent: 409, 429 or 503 by why.
 */
export const checksRunNow = defineEndpoint({ ...NONE, id: 'checks.runNow', action: 'checks.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/checks/{id}/run', auth: USER, params: CheckIdParams, response: RunNowResponse, status: 202, summary: 'Run a check once now on its agents' });

/**
 * The ping URL of a heartbeat check, shown again from its encrypted copy (X5, Q-42, T-209). People only, who may change the check
 * (`checks.manage` on the stored check, so a member limited to some environments must cover all of the check's); a check the caller
 * does not see, or one that is not a heartbeat, is 404. Every reveal is audited (without the token); the answer is not cached.
 */
export const checksHeartbeatUrl = defineEndpoint({ ...NONE, id: 'checks.heartbeatUrl', action: 'checks.manage', minRole: 'engineer', audited: true, idempotent: false, method: 'GET', path: '/api/v1/checks/{id}/heartbeat-url', auth: USER, params: CheckIdParams, response: HeartbeatUrlResponse, summary: 'The ping URL of a heartbeat check' });

export const endpoints = [checksList, checksCreate, checksUpdate, checksDelete, checksTest, checksResults, checksNotRunning, checksGet, checksRunNow, checksHeartbeatUrl] as const;

