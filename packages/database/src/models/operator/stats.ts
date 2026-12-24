// The aggregate functions of dozor_stats (migration 0004-25, Q-98), typed: the only way the operator panel reads across companies. Call
// them in a scope of `createOperatorDatabase(...).operator(operatorId, ...)`; any other role is refused by the database (no EXECUTE).
// Arguments are checked here and again by the functions (22023); every count comes back as a safe integer or the call fails, a value that
// cannot be read is never shown as 0. What each number means: the comment of migrations/0004-25-operator-stats.cjs.
import { DbError } from '../../client/errors.ts';

interface QueryScope {
  readonly query: (sql: string, values?: readonly unknown[]) => Promise<Record<string, unknown>[]>;
}

export const STATS_REGIONS = ['all', 'ru', 'eu'] as const;
export type StatsRegion = (typeof STATS_REGIONS)[number];
/** Rows of one page of stats_companies and stats_signup_signals (the functions refuse more). */
export const MAX_STATS_PAGE = 500;
/** The longest first window of a company stats_signup_signals takes here: 30 days. */
export const MAX_FIRST_WINDOW_MS = 30 * 24 * 3_600_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function at(value: unknown): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new DbError('invalid_value');
  return value;
}
function pageSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_STATS_PAGE) throw new DbError('invalid_value');
  return value;
}
function cursor(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw new DbError('invalid_value');
  return value;
}

/** A count of the database (bigint as text, or an integer). Anything else is a fault, never a 0. */
function count(value: unknown): number {
  const n = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new DbError('unknown');
  return n;
}
function countOrNull(value: unknown): number | null {
  return value === null ? null : count(value);
}
function rate(value: unknown): number {
  const n = typeof value === 'string' && /^\d{1,18}(?:\.\d+)?$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new DbError('unknown');
  return n;
}
function textOf(value: unknown, form?: RegExp): string {
  if (typeof value !== 'string' || (form !== undefined && !form.test(value))) throw new DbError('unknown');
  return value;
}
function timeOf(value: unknown): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new DbError('unknown');
  return value;
}
function timeOrNull(value: unknown): Date | null {
  return value === null ? null : timeOf(value);
}
function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new DbError('unknown');
  return value;
}

export interface PlatformTotals {
  readonly companies: number;
  readonly companiesNew: number;
  readonly companiesDeleting: number;
  /** Companies with a member whose session was seen since `activeSince`. */
  readonly companiesActiveMembers: number;
  /** Companies with an audit entry (a change) since `activeSince`. */
  readonly companiesActiveAudit: number;
}

/** stats_totals: one row. Which "active" the panel shows is not decided (Q5): both measures are given. */
export async function statsTotals(scope: QueryScope, input: { readonly newSince: Date; readonly activeSince: Date }): Promise<PlatformTotals> {
  const rows = await scope.query('SELECT * FROM public.stats_totals($1, $2)', [at(input.newSince), at(input.activeSince)]);
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) throw new DbError('unknown');
  return {
    companies: count(row.companies),
    companiesNew: count(row.companies_new),
    companiesDeleting: count(row.companies_deleting),
    companiesActiveMembers: count(row.companies_active_members),
    companiesActiveAudit: count(row.companies_active_audit),
  };
}

export interface CompanyAggregate {
  readonly orgId: string;
  readonly name: string;
  readonly slug: string;
  readonly region: string;
  readonly createdAt: Date;
  /** The company asked for its deletion. */
  readonly deleting: boolean;
  readonly members: number;
  readonly checks: number;
  /** Incidents started since `since`. */
  readonly incidents: number;
  /** Alerts (incident_alerts.count) first seen since `since`. */
  readonly alerts: number;
  /** The last session seen of any member, in any of the member's companies; null without one. */
  readonly lastSeenAt: Date | null;
  readonly lastAuditAt: Date | null;
}

/** stats_companies: one page by id; `after` is the last orgId of the previous page, null for the first. */
export async function statsCompanies(
  scope: QueryScope,
  input: { readonly region: StatsRegion; readonly since: Date; readonly after: string | null; readonly limit: number },
): Promise<CompanyAggregate[]> {
  if (!STATS_REGIONS.some((region) => region === input.region)) throw new DbError('invalid_value');
  const rows = await scope.query('SELECT * FROM public.stats_companies($1, $2, $3, $4)', [
    input.region,
    at(input.since),
    cursor(input.after),
    pageSize(input.limit),
  ]);
  if (rows.length > input.limit) throw new DbError('unknown');
  return rows.map((row) => ({
    orgId: textOf(row.org_id, UUID),
    name: textOf(row.name),
    slug: textOf(row.slug),
    region: textOf(row.region),
    createdAt: timeOf(row.created_at),
    deleting: bool(row.deleting),
    members: count(row.members),
    checks: count(row.checks),
    incidents: count(row.incidents),
    alerts: count(row.alerts),
    lastSeenAt: timeOrNull(row.last_seen_at),
    lastAuditAt: timeOrNull(row.last_audit_at),
  }));
}

export interface CheckLoad {
  readonly region: string;
  readonly checks: number;
  /** Planned runs per minute (locations x environments / interval); pauses are not subtracted. */
  readonly runsPerMinute: number;
}

/** stats_check_load: one row per region that has companies. */
export async function statsCheckLoad(scope: QueryScope): Promise<CheckLoad[]> {
  const rows = await scope.query('SELECT * FROM public.stats_check_load()');
  return rows.map((row) => ({ region: textOf(row.region), checks: count(row.checks), runsPerMinute: rate(row.runs_per_minute) }));
}

export const DELIVERY_CHANNELS = ['email', 'push', 'telegram', 'webhook', 'other'] as const;
export interface DeliveryCount {
  readonly channel: (typeof DELIVERY_CHANNELS)[number];
  readonly status: string;
  readonly deliveries: number;
}

/** stats_deliveries: deliveries of alerts made since `since`, per channel and status. */
export async function statsDeliveries(scope: QueryScope, input: { readonly since: Date }): Promise<DeliveryCount[]> {
  const rows = await scope.query('SELECT * FROM public.stats_deliveries($1)', [at(input.since)]);
  return rows.map((row) => {
    const channel = DELIVERY_CHANNELS.find((known) => known === row.channel);
    if (channel === undefined) throw new DbError('unknown');
    return { channel, status: textOf(row.status), deliveries: count(row.deliveries) };
  });
}

export interface OutboxBacklog {
  readonly kind: string;
  readonly pending: number;
  /** Pending and due before `lateBefore`. */
  readonly late: number;
}

/** stats_outbox: the pending outbox rows per kind (realtime left out). */
export async function statsOutbox(scope: QueryScope, input: { readonly lateBefore: Date }): Promise<OutboxBacklog[]> {
  const rows = await scope.query('SELECT * FROM public.stats_outbox($1)', [at(input.lateBefore)]);
  return rows.map((row) => ({ kind: textOf(row.kind), pending: count(row.pending), late: count(row.late) }));
}

export interface HealthCounts {
  readonly agents: number;
  readonly agentsOnline: number;
  /** check_due rows due before `lateBefore`: the scheduler is behind. */
  readonly checksDueLate: number;
}

/** stats_health: the database part of Q4. */
export async function statsHealth(scope: QueryScope, input: { readonly lateBefore: Date }): Promise<HealthCounts> {
  const rows = await scope.query('SELECT * FROM public.stats_health($1)', [at(input.lateBefore)]);
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) throw new DbError('unknown');
  return { agents: count(row.agents), agentsOnline: count(row.agents_online), checksDueLate: count(row.checks_due_late) };
}

export interface SignupSignalCounts {
  readonly orgId: string;
  readonly createdAt: Date;
  readonly hasAddress: boolean;
  /** Companies created from the same address key since `since`, this one included; null when the address is not known. */
  readonly companiesFromAddress: number | null;
  /** Checks of the company (still existing) created within `firstWindowMs` of the company. */
  readonly checksInFirstWindow: number;
}

/**
 * stats_signup_signals: the counts flagSignup (apps/api/src/modules/admin/abuse.ts) needs, for companies created since `since`, one page by
 * id. The thresholds and the window are not decided (BUSINESS_LOGIC 12): the caller gives them. Port scans are not in the database.
 */
export async function statsSignupSignals(
  scope: QueryScope,
  input: { readonly since: Date; readonly firstWindowMs: number; readonly after: string | null; readonly limit: number },
): Promise<SignupSignalCounts[]> {
  const window = input.firstWindowMs;
  if (!Number.isSafeInteger(window) || window < 1 || window > MAX_FIRST_WINDOW_MS) throw new DbError('invalid_value');
  const rows = await scope.query("SELECT * FROM public.stats_signup_signals($1, $2::bigint * interval '1 millisecond', $3, $4)", [
    at(input.since),
    window,
    cursor(input.after),
    pageSize(input.limit),
  ]);
  if (rows.length > input.limit) throw new DbError('unknown');
  return rows.map((row) => {
    const hasAddress = bool(row.has_address);
    const companiesFromAddress = countOrNull(row.companies_from_address);
    // A known address counts at least its own company; an unknown one counts nothing. Anything else is a fault of the function.
    if (hasAddress ? companiesFromAddress === null || companiesFromAddress < 1 : companiesFromAddress !== null) throw new DbError('unknown');
    return {
      orgId: textOf(row.org_id, UUID),
      createdAt: timeOf(row.created_at),
      hasAddress,
      companiesFromAddress,
      checksInFirstWindow: count(row.checks_in_first_window),
    };
  });
}
