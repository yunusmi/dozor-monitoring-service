// THE ONE PLACE of the numbers of the operator API (T-198): the windows of the Q5 columns and KPIs, the thresholds of the company states
// and of suspicious sign-ups (BUSINESS_LOGIC 12), and the lateness the Q4 health reads. Every route takes them from the policy the module
// was made with (`adminModule(policy)`), nothing has a default of its own elsewhere, and the policy is checked when the API starts.
// The windows come from the mockups (Q5: "Инцид./30д", "+86 за месяц", "Активных за 7 дней", "Алертов за сутки", "неактивна 30 дн").
// The thresholds are NOT in the spec: SHIPPED_ADMIN_POLICY gives interim values (marked OPEN below), to be decided by the owner.

export interface CompanyPolicy {
  /** Days of the `incidents` and `alerts` columns of a company and of its "noisy" state (Q5 "Инцид./30д"). */
  readonly windowDays: number;
  /** Days of `companies_new` (Q5 "+86 за месяц"). */
  readonly newDays: number;
  /** Days of the two "active" measures (Q5 "Активных за 7 дней"). */
  readonly activeDays: number;
  /** A company with no member session and no change for this many days is `inactive` (Q5 "неактивна 30 дн"). */
  readonly inactiveDays: number;
  /** OPEN: alerts within `windowDays` from which a company is `noisy_alerts` (Q5 "шумные алерты"; the spec names no number). */
  readonly noisyAlerts: number;
  /** Hours of the deliveries of the KPI "Алертов за сутки". */
  readonly deliveriesHours: number;
}

export interface SignupPolicy {
  /** OPEN: companies created from one address key (IPv4, IPv6 /64) within `lookbackDays` that flag them all. */
  readonly companiesPerAddress: number;
  /** OPEN: checks a company made within its first window that flag it ("сотни проверок сразу"). */
  readonly checksInFirstWindow: number;
  /** OPEN: refused targets that flag a port scan. Refusals are not counted yet: no company gets `port_scan` from a read. */
  readonly refusedTargets: number;
  /** OPEN: the first window of a company, in ms (1 .. 30 days, MAX_FIRST_WINDOW_MS of the database). */
  readonly firstWindowMs: number;
  /** Days of sign-ups the signals route looks at (1 .. 90: addresses are deleted after 90 days). */
  readonly lookbackDays: number;
}

export interface HealthPolicy {
  /** A check run due longer ago than this counts as late (the scheduler is behind). */
  readonly checksLateMs: number;
  /** A pending outbox row due longer ago than this counts as late (a queue is behind). */
  readonly outboxLateMs: number;
}

export interface AdminPolicy {
  readonly companies: CompanyPolicy;
  readonly signup: SignupPolicy;
  readonly health: HealthPolicy;
}

const DAY_MS = 86_400_000;
/** As MAX_FIRST_WINDOW_MS of @dozor/database (stats_signup_signals refuses longer). */
const MAX_FIRST_WINDOW_MS = 30 * DAY_MS;
/** Sign-up addresses are kept 90 days (SIGNUP_ADDRESS_DAYS): a longer look-back would read unknown addresses as unique ones. */
const MAX_LOOKBACK_DAYS = 90;

/**
 * INTERIM values (T-198), each OPEN one to be confirmed by the owner (report of T-198). The windows follow the Q5 mockup; the
 * thresholds are placeholders: 500 alerts in 30 days is noisy, 5 companies from one address or 100 checks in the first hour are
 * suspicious, 20 refused targets would be a port scan (not counted yet).
 */
export const SHIPPED_ADMIN_POLICY: AdminPolicy = Object.freeze({
  companies: Object.freeze({ windowDays: 30, newDays: 30, activeDays: 7, inactiveDays: 30, noisyAlerts: 500, deliveriesHours: 24 }),
  signup: Object.freeze({ companiesPerAddress: 5, checksInFirstWindow: 100, refusedTargets: 20, firstWindowMs: 3_600_000, lookbackDays: 30 }),
  health: Object.freeze({ checksLateMs: 60_000, outboxLateMs: 300_000 }),
});

function whole(where: string, value: unknown, min: number, max: number): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`admin policy: ${where} must be a whole number from ${String(min)} to ${String(max)}`);
  }
}

/** Refuses a policy with a missing, fractional, non-finite or out-of-range number (the API does not start). Returns a frozen copy. */
export function checkAdminPolicy(policy: AdminPolicy): AdminPolicy {
  const { companies: c, signup: s, health: h } = policy;
  whole('companies.windowDays', c.windowDays, 1, 366);
  whole('companies.newDays', c.newDays, 1, 366);
  whole('companies.activeDays', c.activeDays, 1, 366);
  whole('companies.inactiveDays', c.inactiveDays, 1, 3_660);
  whole('companies.noisyAlerts', c.noisyAlerts, 1, 1_000_000_000);
  whole('companies.deliveriesHours', c.deliveriesHours, 1, 24 * 31);
  whole('signup.companiesPerAddress', s.companiesPerAddress, 2, 1_000_000);
  whole('signup.checksInFirstWindow', s.checksInFirstWindow, 1, 1_000_000_000);
  whole('signup.refusedTargets', s.refusedTargets, 1, 1_000_000_000);
  whole('signup.firstWindowMs', s.firstWindowMs, 60_000, MAX_FIRST_WINDOW_MS);
  whole('signup.lookbackDays', s.lookbackDays, 1, MAX_LOOKBACK_DAYS);
  whole('health.checksLateMs', h.checksLateMs, 1_000, DAY_MS);
  whole('health.outboxLateMs', h.outboxLateMs, 1_000, DAY_MS);
  return Object.freeze({ companies: Object.freeze({ ...c }), signup: Object.freeze({ ...s }), health: Object.freeze({ ...h }) });
}

export const daysAgo = (now: Date, days: number): Date => new Date(now.getTime() - days * DAY_MS);
