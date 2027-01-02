// GET /overview: the read model of the web A1 (T-342; first served by T-032 from a local descriptor, the fields of that answer stay
// as they were and everything A1 still needed is added). Values without data are null, never 0. Exported by services/index.ts: the
// overview is about services, and a domain imports no other domain.
import { z } from 'zod';
import {
  CHECK_KINDS,
  CheckKind,
  IncidentStatus,
  LIMITS,
  NONE,
  Name,
  ServiceState,
  ServiceType,
  Severity,
  Timestamp,
  USER,
  Uuid,
  defineEndpoint,
  list,
  text,
} from '../common/index.ts';

/** Services in one answer (the first ones by name); `truncated` says there are more. */
export const MAX_OVERVIEW_SERVICES = 1000;
export const MAX_OVERVIEW_INCIDENTS = 200;
/** Days of the strip of a service (A1 "90 дней"), one state per UTC day, oldest first; the last one is today and still running. */
export const OVERVIEW_DAYS = 90;
export const MAX_OVERVIEW_REGIONS = 20;
export const MAX_OVERVIEW_AGENTS = 50;
/** Days of the usual response time (`usual_ms`, `slow_ms`) of a service: this many UTC days, the last one today. */
export const USUAL_WINDOW_DAYS = 7;

/**
 * State of one day from the results of that day: `none` without a judged result, `up` without a failure, `down` below the share of
 * good results the server is configured with (an open question, Q-33), `degraded` otherwise. The same states as the K6 heat map.
 */
export const DAY_STATES = ['none', 'up', 'degraded', 'down'] as const;
export const DayState = z.enum(DAY_STATES);
export type DayState = z.infer<typeof DayState>;

export const OverviewQuery = z.strictObject({ env: Uuid.optional() });

/** An agent a check of the service runs through. `name` is null for a caller who may not see agents (Q-57). */
export const OverviewAgent = z.object({ id: Uuid, name: Name.nullable() });

export const OverviewService = z.object({
  id: Uuid,
  name: Name,
  type: ServiceType,
  state: ServiceState,
  /** Percent over 30 days in the environments shown; null without results. */
  uptime: z.number().min(0).max(100).nullable(),
  /** p95 latency over 24 hours in milliseconds; null without results. */
  p95_ms: z.int().min(0).nullable(),
  /** The environments of the service that the answer is about (those in scope and asked). */
  env_ids: list(Uuid, LIMITS.environments),
  /** Kinds of the checks of the service that run in the environments shown, in the order of CHECK_KINDS. */
  check_kinds: list(CheckKind, CHECK_KINDS.length),
  /** Cloud locations those checks run from, sorted. */
  regions: list(text(64, 1), MAX_OVERVIEW_REGIONS),
  /** Agents those checks run through (agents that no longer exist are left out). */
  agents: list(OverviewAgent, MAX_OVERVIEW_AGENTS),
  /** The last OVERVIEW_DAYS UTC days, oldest first; the last one is today. */
  days: list(DayState, OVERVIEW_DAYS),
  // T-553 (SV1/SV2). The server always sends the three fields below; they are optional so that an answer of an older server (and the
  // fixtures of clients written against it) stays valid: a client reads a missing one as null.
  /**
   * Whole days left of the certificate of the service that expires first (SSL checks in the environments shown, the earliest valid_to of
   * the chain of the last result not older than the configured age, counted to now and rounded down once); negative once expired; null
   * without such a result ("Сертификат").
   */
  ssl_days_left: z.int().nullable().optional(),
  /** The usual response time: the median latency of the last USUAL_WINDOW_DAYS UTC days in milliseconds; null without an answer ("обычно"). */
  usual_ms: z.int().min(0).nullable().optional(),
  /** The slow answers of the same days: the p95 latency in milliseconds; null without an answer ("медленные ответы до"). */
  slow_ms: z.int().min(0).nullable().optional(),
});

/** The incident another one was grouped into, as the probable cause (A1 banner); null when there is none or it is not visible. */
export const OverviewCause = z.object({ incident_id: Uuid, service_id: Uuid, name: Name });

export const OverviewIncident = z.object({
  id: Uuid,
  number: z.int().min(1),
  service_id: Uuid.nullable(),
  env_id: Uuid,
  severity: Severity,
  status: IncidentStatus,
  opened_at: Timestamp,
  title: text(300, 1),
  acked_at: Timestamp.nullable(),
  acked_by: Uuid.nullable(),
  /** Name of the member who acknowledged; null when unknown (no name, no longer a member). */
  acked_by_name: text(200).nullable(),
  cause: OverviewCause.nullable(),
});

export const OverviewKpis = z.object({
  services_total: z.int().min(0),
  services_ok: z.int().min(0),
  services_failing: z.int().min(0),
  open_incidents: z.int().min(0),
  uptime: z.number().min(0).max(100).nullable(),
  /** Checks of the services shown that run in the environments shown. */
  checks_total: z.int().min(0),
  /** Mean time to acknowledge in seconds over the incidents of the last 30 days; null when none was acknowledged. */
  mtta: z.number().min(0).nullable(),
  /** Certificates (SSL check and environment) that expire within the configured number of days, or have expired. */
  ssl_expiring: z.int().min(0),
  /** The SLO target (percent) the uptime is compared with; null without an SLO of the services shown. */
  slo_target: z.number().min(0).max(100).nullable(),
});

export const Overview = z.object({
  as_of: Timestamp,
  /** The environment asked for; null: every environment in scope. */
  env_id: Uuid.nullable(),
  /** True when the company has more services in view than `services` holds (the first MAX_OVERVIEW_SERVICES by name). */
  truncated: z.boolean(),
  services: list(OverviewService, MAX_OVERVIEW_SERVICES),
  open_incidents: list(OverviewIncident, MAX_OVERVIEW_INCIDENTS),
  kpis: OverviewKpis,
});

/** Overview of the services of an environment (A1) */
export const overviewGet = defineEndpoint({
  ...NONE,
  id: 'overview.get',
  action: 'services.view',
  method: 'GET',
  path: '/api/v1/overview',
  auth: USER,
  query: OverviewQuery,
  response: Overview,
  summary: 'Overview of the services of an environment',
});
