// The operator API (T-198; Q4 health, Q5 super-admin, BUSINESS_LOGIC 12): the routes of the operator panel (apps/admin), under
// /api/admin/v1. They are a request target of their own, separate from every route of a company:
//   - only an operator credential (`Authorization: Bearer dz_op_...`, checked against the operators registry) is accepted; a person of
//     any company role, an API token, an agent or nobody gets `not_found` on every one of them, and an operator credential gets
//     `not_found` on every route of a company;
//   - `auth` is empty on purpose: none of the ways of a company (AuthMethod) recognises an operator, so a descriptor of this file that
//     ever reached the company pipeline would answer 401 to everybody (fail closed). The API knows them by `audience: 'operator'`;
//   - every call, a read too, writes operator_audit_log in its own transaction (`audited: true`); none takes an Idempotency-Key.
// Not in the OpenAPI document (that one is for customers and their API tokens; the operator API is internal, served for the panel).
// Names are snake_case like the rest of the API; the panel of T-087 assumed some camelCase names (the T-198 report lists them for T-207).
import { z } from 'zod';
import { type Endpoint, type EndpointDef, NONE, NoContent, Region, Timestamp, Uuid, defineEndpoint, list, qInt, text } from '../common/index.ts';

export const ADMIN_PATH_PREFIX = '/api/admin/v1/';
export const OPERATOR_AUDIENCE = 'operator';
/** `dz_op_` and 32 random bytes in base64url (43 characters). */
export const OPERATOR_CREDENTIAL_PREFIX = 'dz_op_';
export const OPERATOR_CREDENTIAL_PATTERN = /^dz_op_[A-Za-z0-9_-]{43}$/;

/** A descriptor of the operator API: an Endpoint the company pipeline never accepts, marked for the operator one. */
export type AdminEndpoint<E extends Endpoint = Endpoint> = E & { readonly audience: typeof OPERATOR_AUDIENCE };

export function isAdminEndpoint(endpoint: Endpoint): endpoint is AdminEndpoint {
  return Reflect.get(endpoint, 'audience') === OPERATOR_AUDIENCE;
}

type AdminDef<ID extends string, M extends 'GET' | 'PUT' | 'DELETE', Path extends string, P extends z.ZodType, Q extends z.ZodType, R extends z.ZodType> = Omit<
  EndpointDef<ID, M, Path, P, Q, z.ZodType, R>,
  'auth' | 'audited' | 'idempotent' | 'storeResponse' | 'minRole' | 'action' | 'fieldRoles' | 'body'
>;

function defineAdminEndpoint<
  const ID extends string,
  const M extends 'GET' | 'PUT' | 'DELETE',
  const Path extends `/api/admin/v1/${string}`,
  P extends z.ZodType,
  Q extends z.ZodType,
  R extends z.ZodType,
>(def: AdminDef<ID, M, Path, P, Q, R>) {
  const endpoint = defineEndpoint({ ...def, body: NONE.body, auth: [], audited: true, idempotent: false, storeResponse: false, action: null });
  return Object.freeze({ ...endpoint, audience: OPERATOR_AUDIENCE });
}
/** No path parameters and no query unless a route says otherwise; no route of the operator API takes a body. */
const NO_INPUT = { params: NONE.params, query: NONE.query } as const;

// ---- health (Q4) -------------------------------------------------------------------------------------------------------------
export const HEALTH_STATES = ['ok', 'degraded', 'down', 'unknown'] as const;
export const HealthState = z.enum(HEALTH_STATES);
export type HealthState = z.infer<typeof HealthState>;
/** Names of parts and codes: `[a-z0-9_]{1,40}`, never a message, a host or an address. */
export const HealthKey = z.string().regex(/^[a-z0-9_]{1,40}$/);
export const MAX_HEALTH_COMPONENTS = 50;

export const HealthComponent = z.object({ name: HealthKey, state: HealthState, code: HealthKey.nullable() });
export const HealthSnapshot = z.object({
  /** The worst state of the parts (unknown is worse than degraded, better than down); no part known is `unknown`. */
  state: HealthState,
  components: list(HealthComponent, MAX_HEALTH_COMPONENTS),
  /** Parts of the installation the API cannot see (workers, Redis, the broker, backups, the disk): neither ok nor failing here. */
  unmonitored: list(HealthKey, MAX_HEALTH_COMPONENTS),
  checked_at: Timestamp,
});
export type HealthSnapshot = z.infer<typeof HealthSnapshot>;

export const adminHealth = defineAdminEndpoint({
  ...NO_INPUT,
  id: 'admin.health',
  method: 'GET',
  path: '/api/admin/v1/health',
  response: HealthSnapshot,
  summary: 'Health of the installation as the database shows it (Q4)',
});

// ---- companies (Q5) ----------------------------------------------------------------------------------------------------------
export const SIGNUP_FLAGS = ['many_companies_same_address', 'check_burst', 'port_scan', 'signals_invalid'] as const;
export const SignupFlag = z.enum(SIGNUP_FLAGS);
export type SignupFlag = z.infer<typeof SignupFlag>;

export const REGION_FILTERS = ['all', 'ru', 'eu'] as const;
export const RegionFilter = z.enum(REGION_FILTERS);
/** The rows of one page (the aggregate functions refuse more). */
export const MAX_ADMIN_PAGE = 500;
export const DEFAULT_ADMIN_PAGE = 100;
const adminPage = { cursor: Uuid.optional(), limit: qInt(1, MAX_ADMIN_PAGE).default(DEFAULT_ADMIN_PAGE) } as const;

/** States of the Q5 status column, judged by the API with the thresholds of its admin policy (one place, apps/api admin/policy.ts). */
export const COMPANY_STATES = ['active', 'noisy_alerts', 'inactive'] as const;
export const CompanyState = z.enum(COMPANY_STATES);
export type CompanyState = z.infer<typeof CompanyState>;

const Count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);

export const CompanyRow = z.object({
  id: Uuid,
  name: text(120, 1),
  slug: text(64, 1),
  region: Region,
  created_at: Timestamp,
  /** The company asked for its deletion. */
  deleting: z.boolean(),
  members: Count,
  checks: Count,
  /** Incidents started within `window_days`. */
  incidents: Count,
  /** Alerts first seen within `window_days`. */
  alerts: Count,
  /** The last session seen of any member (in any of the member's companies); null without one. */
  last_seen_at: Timestamp.nullable(),
  inactive_days: Count.nullable().optional(),
  /** The last change (audit entry) of the company; null without one. */
  last_audit_at: Timestamp.nullable(),
  state: CompanyState,
  /** The open abuse flags an operator set (never an automatic block). */
  flags: list(SignupFlag, SIGNUP_FLAGS.length),
});

export const DeliveryCount = z.object({ channel: z.enum(['email', 'push', 'telegram', 'webhook', 'other']), status: text(40, 1), deliveries: Count });
export const RegionLoad = z.object({ region: text(20, 1), checks: Count, runs_per_minute: z.number().min(0) });

/** Region is the data region of a company. A probe location is not a data region. */
export const RegionProbe = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  state: HealthState,
  last_seen_at: Timestamp.nullable(),
  version: z.string().regex(/^[a-zA-Z0-9._+-]{1,64}$/).nullable(),
  checks_running: Count.nullable(),
  queue_lag_ms: Count.nullable(),
});
export const RegionsResponse = z.object({
  items: list(RegionLoad.extend({
    /** null: no telemetry source. []: the reporting system confirms there are no probes. */
    probes: list(RegionProbe, MAX_HEALTH_COMPONENTS).nullable(),
  }), 50),
  checked_at: Timestamp,
});
export const adminRegions = defineAdminEndpoint({
  ...NO_INPUT,
  id: 'admin.regions',
  method: 'GET',
  path: '/api/admin/v1/regions',
  response: RegionsResponse,
  summary: 'Regional check load and probe telemetry when available',
});

export const PlatformTotals = z.object({
  companies: Count,
  /** Created within `new_days`. */
  companies_new: Count,
  new_days: z.int().min(1),
  companies_deleting: Count,
  /** Companies with a member whose session was seen within `active_days`. Which "active" Q5 shows is open: both measures are given. */
  active_by_sessions: Count,
  /** Companies with a change (audit entry) within `active_days`. */
  active_by_changes: Count,
  active_days: z.int().min(1),
  /** Deliveries of alerts made within `deliveries_hours`, per channel and status. */
  deliveries: list(DeliveryCount, 200).nullable(), // No regional breakdown in stats_deliveries.
  deliveries_hours: z.int().min(1),
  /** Planned check runs per minute per region of the companies (pauses not subtracted). */
  load: list(RegionLoad, 50),
});

export const CompaniesQuery = z.strictObject({ region: RegionFilter.default('all'), ...adminPage });
export const CompaniesResponse = z.object({
  totals: PlatformTotals,
  companies: list(CompanyRow, MAX_ADMIN_PAGE),
  /** The id of the last row when there may be more: pass it as `cursor`. */
  next_cursor: Uuid.nullable(),
  /** The window of `incidents` and `alerts` of the rows and of their state. */
  window_days: z.int().min(1),
});

export const adminCompanies = defineAdminEndpoint({
  ...NO_INPUT,
  id: 'admin.companies',
  method: 'GET',
  path: '/api/admin/v1/companies',
  query: CompaniesQuery,
  response: CompaniesResponse,
  summary: 'Companies as aggregates and totals for the selected region (Q5); never a check, a person or an address',
});

// ---- sign-up signals (BUSINESS_LOGIC 12) -------------------------------------------------------------------------------------
export const SignupSignalRow = z.object({
  name: text(120, 1).nullable().optional(),
  slug: text(64, 1).nullable().optional(),
  org_id: Uuid,
  created_at: Timestamp,
  /** The address the company was created from is known (it is kept 90 days). */
  address_known: z.boolean(),
  /** Companies created from the same address (IPv4, IPv6 /64) within the look-back, this one included; null when not known. */
  companies_from_address: Count.nullable(),
  checks_in_first_window: Count,
  /** Refused targets (port scans) are not counted by this installation yet: null, and never read as clean or as a scan. */
  refused_targets: Count.nullable(),
  /** The flags the thresholds give; a mark for the operator, never stored or enforced by this read. */
  flags: list(SignupFlag, SIGNUP_FLAGS.length),
});
export const SignupThresholds = z.object({
  companies_per_address: z.int().min(1),
  checks_in_first_window: z.int().min(1),
  refused_targets: z.int().min(1),
  first_window_hours: z.number().positive(),
  lookback_days: z.int().min(1),
});
export const SignupsResponse = z.object({ items: list(SignupSignalRow, MAX_ADMIN_PAGE), next_cursor: Uuid.nullable(), thresholds: SignupThresholds });

export const adminSignups = defineAdminEndpoint({
  ...NO_INPUT,
  id: 'admin.signups',
  method: 'GET',
  path: '/api/admin/v1/signups',
  query: z.strictObject(adminPage),
  response: SignupsResponse,
  summary: 'Recent sign-ups with their signals and the flags the thresholds give',
});

// ---- abuse flags -------------------------------------------------------------------------------------------------------------
export const AbuseFlag = z.object({
  name: text(120, 1).nullable().optional(),
  slug: text(64, 1).nullable().optional(),
  org_id: Uuid,
  flag: SignupFlag,
  created_at: Timestamp,
  cleared_at: Timestamp.nullable(),
  /** The operator who cleared it. */
  cleared_by: Uuid.nullable(),
});
export const MAX_OPEN_FLAGS = 500;
export const AbuseFlagsResponse = z.object({
  items: list(AbuseFlag, MAX_OPEN_FLAGS),
  /** More open flags exist than are listed (newest first). */
  truncated: z.boolean(),
});
const flagParams = z.strictObject({ org: Uuid, flag: SignupFlag });

export const adminFlagsList = defineAdminEndpoint({
  ...NO_INPUT,
  id: 'admin.flags.list',
  method: 'GET',
  path: '/api/admin/v1/abuse-flags',
  response: AbuseFlagsResponse,
  summary: 'Open abuse flags of all companies, newest first',
});
export const CompanyLimits = z.object({
  org_id: Uuid,
  checks_total: Count,
  unverified_checks: Count.nullable(),
  max_unverified_checks: z.int().positive(),
  min_interval_seconds: z.int().positive(),
});
export const adminCompanyLimits = defineAdminEndpoint({
  ...NO_INPUT,
  id: 'admin.companies.limits',
  method: 'GET',
  path: '/api/admin/v1/companies/{org}/limits',
  params: z.strictObject({ org: Uuid }),
  response: CompanyLimits,
  summary: 'Limits on checks of unverified domains and current company usage',
});
export const adminFlagsOfCompany = defineAdminEndpoint({
  ...NO_INPUT,
  id: 'admin.flags.company',
  method: 'GET',
  path: '/api/admin/v1/companies/{org}/flags',
  params: z.strictObject({ org: Uuid }),
  response: z.object({ items: list(AbuseFlag, SIGNUP_FLAGS.length) }),
  summary: 'Every abuse flag of one company, open and cleared',
});
export const adminFlagSet = defineAdminEndpoint({
  ...NO_INPUT,
  id: 'admin.flags.set',
  method: 'PUT',
  path: '/api/admin/v1/companies/{org}/flags/{flag}',
  params: flagParams,
  response: AbuseFlag,
  summary: 'Mark a company (opens the flag; a flag cleared by another operator stays theirs: 409 invalid_state)',
});
export const adminFlagClear = defineAdminEndpoint({
  ...NO_INPUT,
  id: 'admin.flags.clear',
  method: 'DELETE',
  path: '/api/admin/v1/companies/{org}/flags/{flag}',
  params: flagParams,
  response: NoContent,
  status: 204,
  summary: 'Clear an open flag of a company (404 when it is not open)',
});

/** Every route of the operator API. Not part of `endpoints` of the company API (no domain registry lists it). */
export const AuditResponse = z.object({
  items: list(z.object({
    id: Uuid,
    at: Timestamp,
    operator_id: Uuid,
    operator_name: text(120, 1),
    name: text(120, 1).nullable().optional(),
    slug: text(64, 1).nullable().optional(),
    action: text(100, 1),
    object_type: text(100, 1),
    object_id: z.string().max(200).nullable(),
    org_id: Uuid.nullable(),
  }), MAX_ADMIN_PAGE),
  next_cursor: Uuid.nullable(),
});

export const adminAudit = defineAdminEndpoint({
  ...NO_INPUT,
  id: 'admin.audit',
  method: 'GET',
  path: '/api/admin/v1/audit',
  query: z.strictObject(adminPage),
  response: AuditResponse,
  summary: 'Operator activity, newest first, without snapshots',
});

export const adminEndpoints = [adminHealth, adminAudit, adminRegions, adminCompanies, adminCompanyLimits, adminSignups, adminFlagsList, adminFlagsOfCompany, adminFlagSet, adminFlagClear] as const;
