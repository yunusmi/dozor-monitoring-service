// THE ONE PLACE where the operator panel meets the operator API (T-198, `@dozor/contracts/admin`; T-207 wired the panel to it).
// The wire answers stay `unknown` at the seam on purpose: `normalize.ts` reads them defensively, so a malformed answer shows as unknown
// or as an error, never as healthy or as "0". The names of the wire (snake_case) are the contract's; the panel types below are what the
// screens show (a count we cannot read is null, shown as a dash).
//
// The contract is imported for its TYPES only: a value import would put zod and the whole common module into the panel bundle. Each
// constant below is checked against the contract at compile time (`satisfies`) and pinned to its runtime value by contract.test.ts.
import type {
  CompanyState as ContractCompanyState,
  HealthState as ContractHealthState,
  SignupFlag as ContractSignupFlag,
  adminCompanies,
  adminCompanyLimits,
  adminFlagClear,
  adminFlagSet,
  adminFlagsList,
  adminHealth,
  adminRegions,
  adminSignups,
  adminAudit,
} from '@dozor/contracts/admin';
import type { Region as ContractRegion } from '@dozor/contracts/common';

/** The routes the panel reads and changes (paths of the contract; `{org}` and `{flag}` are filled in by http.ts). */
export const ADMIN_ROUTES = {
  limits: '/api/admin/v1/companies/{org}/limits',
  health: '/api/admin/v1/health',
  regions: '/api/admin/v1/regions',
  companies: '/api/admin/v1/companies',
  audit: '/api/admin/v1/audit',
  signups: '/api/admin/v1/signups',
  abuseFlags: '/api/admin/v1/abuse-flags',
  flagSet: '/api/admin/v1/companies/{org}/flags/{flag}',
  flagClear: '/api/admin/v1/companies/{org}/flags/{flag}',
} as const satisfies {
  readonly limits: (typeof adminCompanyLimits)['path'];
  readonly regions: (typeof adminRegions)['path'];
  readonly health: (typeof adminHealth)['path'];
  readonly companies: (typeof adminCompanies)['path'];
  readonly audit: (typeof adminAudit)['path'];
  readonly signups: (typeof adminSignups)['path'];
  readonly abuseFlags: (typeof adminFlagsList)['path'];
  readonly flagSet: (typeof adminFlagSet)['path'];
  readonly flagClear: (typeof adminFlagClear)['path'];
};

/** The page size the panel asks for (the server's default); the server refuses more than MAX_PAGE (MAX_ADMIN_PAGE). */
export const PAGE_SIZE = 100;
export const MAX_PAGE = 500;

// ---- health (Q4) -------------------------------------------------------------------------------------------------------------
export const HEALTH_STATES = ['ok', 'degraded', 'down', 'unknown'] as const satisfies readonly ContractHealthState[];
export type HealthState = ContractHealthState;
/** Part names and codes are `[a-z0-9_]{1,40}` (HealthKey of the contract); at most MAX_PROBES parts (MAX_HEALTH_COMPONENTS). */
export const PROBE_KEY = /^[a-z0-9_]{1,40}$/;
export const MAX_PROBES = 50;

export interface ComponentHealth {
  readonly name: string;
  readonly state: HealthState;
  /** A fixed code for anything but `ok`; never a message, host or address. */
  readonly code: string | null;
}

export interface HealthSnapshot {
  readonly state: HealthState;
  readonly components: readonly ComponentHealth[];
  /** Parts the API cannot see: neither ok nor failing. */
  readonly unmonitored: readonly string[];
  /** When the server judged it; null when the answer carried no readable time. */
  readonly checkedAt: Date | null;
}

// ---- companies (Q5) ----------------------------------------------------------------------------------------------------------
export const SIGNUP_FLAGS = ['many_companies_same_address', 'check_burst', 'port_scan', 'signals_invalid'] as const satisfies readonly ContractSignupFlag[];
export type SignupFlag = ContractSignupFlag;

export const REGIONS = ['ru', 'eu'] as const satisfies readonly ContractRegion[];
export type Region = ContractRegion;
/** `all` is the server's own filter value (`?region=all`). */
export const REGION_FILTERS = ['all', ...REGIONS] as const;
export type RegionFilter = (typeof REGION_FILTERS)[number];

/** States of the Q5 status column as the server judges them (COMPANY_STATES of the contract). */
export const SERVER_COMPANY_STATES = ['active', 'noisy_alerts', 'inactive'] as const satisfies readonly ContractCompanyState[];
/** ...and `unknown`, a value this panel cannot read. */
export const COMPANY_STATES = [...SERVER_COMPANY_STATES, 'unknown'] as const;
export type CompanyState = (typeof COMPANY_STATES)[number];

/** Aggregates only. A count we cannot read is null (shown as a dash), never 0. */
export interface CompanySummary {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly inactiveDays: number | null;
  readonly region: Region | null;
  /** The company asked for its deletion; null when not readable. */
  readonly deleting: boolean | null;
  readonly members: number | null;
  readonly checks: number | null;
  /** Incidents within `windowDays` of the answer. */
  readonly incidents: number | null;
  /** Alerts within `windowDays` of the answer. */
  readonly alerts: number | null;
  readonly state: CompanyState;
  readonly flags: readonly SignupFlag[];
}

export interface DeliveryCount {
  readonly channel: string;
  readonly status: string;
  readonly deliveries: number;
}

export interface RegionLoad {
  readonly region: string;
  readonly checks: number;
  readonly runsPerMinute: number;
}

export interface RegionProbe {
  readonly name: string;
  readonly state: HealthState;
  readonly lastSeenAt: Date | null;
  readonly version: string | null;
  readonly checksRunning: number | null;
  readonly queueLagMs: number | null;
}

export interface RegionStatus extends RegionLoad {
  readonly probes: readonly RegionProbe[] | null;
}

export interface PlatformTotals {
  readonly companies: number | null;
  readonly companiesNew: number | null;
  readonly newDays: number | null;
  readonly companiesDeleting: number | null;
  /** Both measures of "active" are given by the server; which one Q5 shows is an open product question, so the panel shows both. */
  readonly activeBySessions: number | null;
  readonly activeByChanges: number | null;
  readonly activeDays: number | null;
  /** null when the list cannot be read as a whole (a partial sum would understate). */
  readonly deliveries: readonly DeliveryCount[] | null;
  readonly deliveriesHours: number | null;
  readonly load: readonly RegionLoad[] | null;
}

export interface CompaniesPage {
  readonly totals: PlatformTotals;
  readonly companies: readonly CompanySummary[];
  /** Pass as `cursor` for the next page; null when this page is the last. */
  readonly nextCursor: string | null;
  /** The window of `incidents`, `alerts` and the state; null when not readable. */
  readonly windowDays: number | null;
}

// ---- sign-ups and abuse flags (BUSINESS_LOGIC 12) ----------------------------------------------------------------------------
export interface SignupSignal {
  readonly name: string | null;
  readonly slug: string | null;
  readonly orgId: string;
  readonly createdAt: Date | null;
  readonly addressKnown: boolean | null;
  readonly companiesFromAddress: number | null;
  readonly checksInFirstWindow: number | null;
  /** Not counted by this installation yet: null, never read as clean. */
  readonly refusedTargets: number | null;
  /** The flags the server computed by the thresholds (a mark for the operator, not stored); only these can be marked. */
  readonly flags: readonly SignupFlag[];
  /** The list of flags could not be read in full: shown as a warning, never as clean, and never offered as an action. */
  readonly flagsUnreadable: boolean;
}

export interface SignupThresholds {
  readonly companiesPerAddress: number | null;
  readonly checksInFirstWindow: number | null;
  readonly refusedTargets: number | null;
  readonly firstWindowHours: number | null;
  readonly lookbackDays: number | null;
}

export interface SignupsPage {
  readonly items: readonly SignupSignal[];
  readonly nextCursor: string | null;
  readonly thresholds: SignupThresholds;
}

export interface StoredFlag {
  readonly name: string | null;
  readonly slug: string | null;
  readonly orgId: string;
  readonly flag: SignupFlag;
  readonly createdAt: Date | null;
}

/** The open flags of one answer at most (MAX_OPEN_FLAGS of the contract). */
export const MAX_OPEN_FLAGS = 500;

export interface OpenFlags {
  readonly items: readonly StoredFlag[];
  /** More open flags exist than are listed. */
  readonly truncated: boolean;
}

// ---- the API seam ------------------------------------------------------------------------------------------------------------
export type AdminApiErrorCode =
  | 'unauthenticated'
  | 'not_found'
  | 'unavailable'
  | 'invalid_response'
  | 'invalid_request'
  /** 409 `invalid_state`: final (e.g. a flag another operator cleared cannot be reopened). */
  | 'invalid_state'
  /** 409 `conflict` or any other 409: the state changed meanwhile; may be repeated after a fresh read. */
  | 'conflict'
  | 'rate_limited';

export class AdminApiError extends Error {
  constructor(readonly code: AdminApiErrorCode) {
    super(code);
    this.name = 'AdminApiError';
  }
}

export interface AdminRequest {
  /** The operator credential, held in memory by the session; sent only as a Bearer header. */
  readonly credential: string;
  readonly signal?: AbortSignal | undefined;
}

export interface PageQuery {
  readonly cursor?: string | null | undefined;
  readonly limit?: number | undefined;
}

export interface FlagTarget {
  readonly org: string;
  readonly flag: SignupFlag;
}

export interface AdminApi {
  /** GET /api/admin/v1/health; raw answer. */
  health(request: AdminRequest): Promise<unknown>;
  limits(request: AdminRequest, org: string): Promise<unknown>;
  regions(request: AdminRequest): Promise<unknown>;
  /** GET /api/admin/v1/companies?region=&cursor=&limit=; raw answer. */
  companies(request: AdminRequest, query: PageQuery & { readonly region: RegionFilter }): Promise<unknown>;
  /** GET /api/admin/v1/signups?cursor=&limit=; raw answer. */
  audit(request: AdminRequest, query: PageQuery): Promise<unknown>;
  signups(request: AdminRequest, query: PageQuery): Promise<unknown>;
  /** GET /api/admin/v1/abuse-flags; raw answer. */
  abuseFlags(request: AdminRequest): Promise<unknown>;
  /** PUT /api/admin/v1/companies/{org}/flags/{flag}: opens a flag (audited by the server). */
  setFlag(request: AdminRequest, target: FlagTarget): Promise<unknown>;
  /** DELETE /api/admin/v1/companies/{org}/flags/{flag}: clears an open flag (audited by the server). */
  clearFlag(request: AdminRequest, target: FlagTarget): Promise<void>;
}
