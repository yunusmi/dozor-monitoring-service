// Numbers and open choices of the scheduled sends (T-328): the daily digest, the shift reminder and the SLO burn alerts. What the spec
// fixes is named as such (BUSINESS_LOGIC 5, 6, 8); everything else is a bound of this process or an INTERIM reading of an open question,
// and the open ones are policies the composition passes explicitly (no job has a default for them), see README.md.
import { DEFAULT_BURN_RULES, type BurnRule } from '@dozor/core/slo';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

// ---- the company walk (every job) ----

/** One pass of a job every tick over at most WALK_ORGS companies; the next tick goes on after the last company it reached. */
export const WALK_TICK_MS = 60_000;
export const WALK_ORGS = 100;
/** A tick stops starting new companies after this long (the rest in the next tick), so a big batch never runs into the next tick. */
export const WALK_BUDGET_MS = 30_000;

// ---- the digest (BUSINESS_LOGIC 6, G3) ----

/** Service types of the three sections that count services (DATA_MODEL services.type). */
export type ServiceType = 'http' | 'postgres' | 'redis' | 'rabbitmq' | 'kafka' | 'server' | 'cron' | 'k8s';
export const SERVICE_TYPES: readonly ServiceType[] = ['http', 'postgres', 'redis', 'rabbitmq', 'kafka', 'server', 'cron', 'k8s'];

export interface DigestPolicy {
  /**
   * INTERIM (open, not in the spec): a digest whose slot passed longer ago than this (the worker was down at the send time) is not
   * sent that day. The reading follows the outbox rule of BUSINESS_LOGIC 6 (messages older than 60 min are expired, so a volley of
   * stale messages never arrives after a downtime).
   */
  readonly maxLateMs: number;
  /**
   * INTERIM (open, not in the spec): which service types each section counts. The spec names the sections only ("сервисы,
   * инфраструктура, ресурсы, SSL"); a type in no list is counted nowhere, a type in two lists twice.
   */
  readonly sectionTypes: Readonly<Record<'services' | 'infrastructure' | 'resources', readonly ServiceType[]>>;
}

export const INTERIM_DIGEST_POLICY: DigestPolicy = Object.freeze({
  maxLateMs: 60 * MINUTE_MS,
  sectionTypes: Object.freeze({
    services: Object.freeze<ServiceType[]>(['http', 'cron']),
    infrastructure: Object.freeze<ServiceType[]>(['postgres', 'redis', 'rabbitmq', 'kafka', 'k8s']),
    resources: Object.freeze<ServiceType[]>(['server']),
  }),
});

/** Environments in one digest (the rest is counted in `moreEnvs`). */
export const DIGEST_MAX_ENVS = 20;
/** Names listed per section and environment (down services, certificates that need attention); the rest is counted only. */
export const DIGEST_MAX_NAMES = 5;
/** SSL checks × environments read for one digest. */
export const DIGEST_MAX_SSL_PAIRS = 500;
/** The newest SSL result older than this is no answer ("no data"): an SSL check runs at most every 24 h (checks.interval_s). */
export const DIGEST_SSL_LOOKBACK_MS = 48 * HOUR_MS;
/** SLO burn warnings in one digest. */
export const DIGEST_MAX_SLO_WARNINGS = 20;

// ---- the shift reminder (BUSINESS_LOGIC 5: "напоминание за 24 ч до начала смены") ----

/** Schedules of one company looked at per pass. */
export const REMINDER_MAX_SCHEDULES = 200;
/** Reminders written for one company per pass (the rest in the next pass: each is once only). */
export const REMINDER_MAX_PER_PASS = 500;

// ---- SLO burn alerts (BUSINESS_LOGIC 8) ----

/** The rules of the spec: x14 over 1 h and x6 over 6 h are critical alerts of their own, x1 over 3 days is a warning in the digest. */
export const BURN_RULES: readonly BurnRule[] = DEFAULT_BURN_RULES;
export const CRITICAL_BURN_RULES: readonly BurnRule[] = BURN_RULES.filter((r) => r.severity === 'critical');
export const WARNING_BURN_RULES: readonly BurnRule[] = BURN_RULES.filter((r) => r.severity === 'warning');

/** Who gets a critical burn alert: the channels routed to the event `critical` (routes), or the owners and admins of the company. */
export const BURN_AUDIENCES = ['critical_route', 'admins'] as const;
export type BurnAudience = (typeof BURN_AUDIENCES)[number];

export interface BurnPolicy {
  /**
   * INTERIM (open, not in the spec): the recipients of a critical burn alert. An SLO has no environment and no escalation policy,
   * so "the on-call person" is not defined for it; the reading is the company route of the event `critical`.
   */
  readonly audience: BurnAudience;
  /**
   * INTERIM Q-37 (open): a window with fewer events never fires (core evaluateBurnAlerts has no default). 10 is what the web assumes
   * (T-081, MIN_BURN_EVENTS), so the page and the alert agree.
   */
  readonly minEvents: number;
}

export const INTERIM_BURN_POLICY: BurnPolicy = Object.freeze({ audience: 'critical_route', minEvents: 10 });

/** SLOs of one company evaluated per pass (the checks of one SLI are bounded by the contract, 100). */
export const BURN_MAX_SLOS = 200;
