// THE ONE PLACE where the operator panel's idea of the operator API lives (T-087).
// The routes do not exist yet (T-198; apps/api/src/modules/admin has rules only). Every shape and path below is derived from
// operator.ts / abuse.ts / health.ts of T-086 and from the Q4/Q5 mockups, and is an ASSUMPTION until T-198 lands. To switch to the
// real API implement `AdminApi` over fetch (Authorization: Bearer <credential>) and pass it to <App api={...}>; nothing else changes.
// The wire answers are `unknown` on purpose: `normalize.ts` reads them defensively, so a malformed answer shows as unknown or as
// an error, never as healthy.

/** ASSUMED endpoints (not in API.md). Listed in the report of T-087. */
export const ASSUMED_ENDPOINTS = {
  /** GET: the HealthSnapshot of health.ts (`{ state, components: [{ name, state, code }] }`). */
  health: '/api/admin/v1/health',
  /** GET ?region=ru|eu: aggregates per company and platform totals; never check details (cross-company read rule, T-197). */
  companies: '/api/admin/v1/companies',
} as const;

// ---- health (mirrors health.ts) ----------------------------------------------------------------------------------------------
export const HEALTH_STATES = ['ok', 'degraded', 'down', 'unknown'] as const;
export type HealthState = (typeof HEALTH_STATES)[number];
/** Probe names and codes are `[a-z0-9_]{1,40}`; at most 50 probes (MAX_PROBES). */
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
}

// ---- companies (Q5; flags mirror abuse.ts) -----------------------------------------------------------------------------------
export const SIGNUP_FLAGS = ['many_companies_same_address', 'check_burst', 'port_scan', 'signals_invalid'] as const;
export type SignupFlag = (typeof SIGNUP_FLAGS)[number];

/** ASSUMED: the mockup has two regions (РФ · Москва, EU · Франкфурт). */
export const REGIONS = ['ru', 'eu'] as const;
export type Region = (typeof REGIONS)[number];
export type RegionFilter = 'all' | Region;

/** ASSUMED states of the Q5 status column: "активна", "шумные алерты", "неактивна 30 дн"; `unknown` is a value we cannot read. */
export const COMPANY_STATES = ['active', 'noisy_alerts', 'inactive_30d', 'unknown'] as const;
export type CompanyState = (typeof COMPANY_STATES)[number];

/** Aggregates only. A count we cannot read is null (shown as a dash), never 0. */
export interface CompanySummary {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly members: number | null;
  readonly region: Region | null;
  readonly checks: number | null;
  readonly incidents30d: number | null;
  readonly state: CompanyState;
  readonly flags: readonly SignupFlag[];
}

export interface PlatformTotals {
  readonly companies: number | null;
  readonly activeCompanies7d: number | null;
  readonly alerts24h: number | null;
  readonly checksPerMinute: number | null;
}

export interface CompaniesOverview {
  readonly totals: PlatformTotals;
  readonly companies: readonly CompanySummary[];
  /** More rows came than the panel shows (MAX_COMPANY_ROWS). */
  readonly truncated: boolean;
}

// ---- the API seam ------------------------------------------------------------------------------------------------------------
export type AdminApiErrorCode = 'unauthenticated' | 'not_found' | 'unavailable' | 'invalid_response';

export class AdminApiError extends Error {
  constructor(readonly code: AdminApiErrorCode) {
    super(code);
    this.name = 'AdminApiError';
  }
}

export interface AdminRequest {
  /** The operator credential, held in memory by the session; sent only as a Bearer header by a real implementation. */
  readonly credential: string;
  readonly signal: AbortSignal;
}

export interface AdminApi {
  /** Raw answer; see ASSUMED_ENDPOINTS.health. */
  health(request: AdminRequest): Promise<unknown>;
  /** Raw answer; see ASSUMED_ENDPOINTS.companies. */
  companies(request: AdminRequest, query: { readonly region: RegionFilter }): Promise<unknown>;
}
