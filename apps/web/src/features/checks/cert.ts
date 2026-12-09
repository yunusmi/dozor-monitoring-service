// K4 as data: what a person learns about the certificate of an SSL check from what the API serves. Pure functions, no React.
//
// What the API serves (T-348), one place to change:
//  - the check: `config.host`, `config.port`, `config.warn_days`, `config.crit_days` (contract);
//  - the newest raw result of `GET /checks/{id}/results?env=&limit=1` (contract): `outcome` and `error`. The worker writes the error
//    of an SSL check that only came close to its end as the bare key `checks.ssl.warning` or `checks.ssl.critical` (its params, the
//    days left, are not rendered into the text); any other failure is a text a person reads (an untrusted chain, an expired one...);
//  - ASSUMED, not served: a list row may carry `cert: {issuer, expires_at}` (features/services/source.ts, assumption 4). Only with it
//    are the issuer, the expiry date and the days left known.
// GAP (not served by the API, so never shown as if known): the issuer, the expiry date and the days left of a certificate. The worker
// keeps them in the result payload (`details.chain[].issuer`, `valid_to`, `days_left`), which no endpoint returns; SAN and TLS
// version likewise. A test run answers the days left only inside an assertion name (`days_left 75`), read by `daysFromTest`.
import { evaluateSsl, evaluateThreshold } from '@dozor/core/checks';
import type { CertReading } from '../services/source';
import type { RawResult } from './contract';

export type CertLevel = 'ok' | 'warning' | 'critical';

/** The newest raw result of a check in one environment, as the contract reads it. */
export type LatestResult = RawResult;

export interface Thresholds {
  readonly warnDays: number;
  readonly critDays: number;
}

export type CertView =
  /** From the (assumed) `cert` of a list row: everything K4 shows. */
  | { readonly source: 'cert'; readonly issuer: string | null; readonly expiresAt: string; readonly daysLeft: number; readonly level: CertLevel }
  /** From the newest result: only how it stands; `failed` is a failure that is not about the days (the text says what). */
  | { readonly source: 'result'; readonly level: CertLevel | 'failed'; readonly at: string; readonly error: string | null }
  /** Nothing known: never shown as valid. */
  | { readonly source: 'none' };

const NONE: CertView = { source: 'none' };

/** The thresholds of a saved SSL check, or null when the config does not carry readable ones (then no level is computed). */
export function thresholdsOf(config: Readonly<Record<string, unknown>>): Thresholds | null {
  const warn = config['warn_days'];
  const crit = config['crit_days'];
  const ok = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
  return ok(warn) && ok(crit) ? { warnDays: warn, critDays: crit } : null;
}

/** The error keys of the worker for a certificate that is close to its end (checkers/cloud/ssl.ts: `checks.ssl.${level}`). */
const LEVEL_KEYS: Readonly<Record<string, CertLevel>> = { 'checks.ssl.warning': 'warning', 'checks.ssl.critical': 'critical' };

/** How the newest result stands. `no_data` (the probe produced nothing) says nothing about the certificate: null. */
export function levelOfResult(result: LatestResult): CertLevel | 'failed' | null {
  if (result.outcome === 'ok') return 'ok';
  if (result.outcome === 'no_data') return null;
  const key = result.error?.trim() ?? '';
  return LEVEL_KEYS[key] ?? 'failed';
}

/**
 * What K4 shows for one SSL check. A `cert` reading with readable thresholds wins (core decides the level, BUSINESS_LOGIC 3);
 * otherwise the newest result; otherwise nothing. An unreadable date is no reading, never a healthy certificate.
 */
export function certView(cert: CertReading | null, thresholds: Thresholds | null, latest: LatestResult | null, nowMs: number): CertView {
  if (cert !== null && thresholds !== null) {
    const evaluation = evaluateSsl(Date.parse(cert.expiresAt), nowMs, { warning: thresholds.warnDays, critical: thresholds.critDays });
    if (evaluation.level !== 'no_data' && Number.isFinite(evaluation.daysLeft)) {
      return { source: 'cert', issuer: cert.issuer, expiresAt: cert.expiresAt, daysLeft: evaluation.daysLeft, level: evaluation.level };
    }
  }
  if (latest !== null) {
    const level = levelOfResult(latest);
    if (level !== null) return { source: 'result', level, at: latest.time, error: level === 'failed' ? latest.error : null };
  }
  return NONE;
}

/** Healthy is grey and quiet: only a certificate close to its end, or a failure, is a problem. */
export const isProblem = (view: CertView): boolean => view.source !== 'none' && view.level !== 'ok';

/**
 * The bar of the mockup K4: the share of a 90-day certificate life that is left (75 days -> 83%, 9 -> 10%, 210 -> 100%). An expired
 * certificate is an empty bar. Rounded to a whole percent.
 */
export const BAR_DAYS = 90;
export function barPercent(daysLeft: number): number {
  if (!Number.isFinite(daysLeft) || daysLeft <= 0) return 0;
  return Math.min(100, Math.round((daysLeft / BAR_DAYS) * 100));
}

/** The assertion of an SSL test run that carries the days left (apps/api checks/probe.ts: `days_left 75`, or `days_left unknown`). */
const DAYS_ASSERTION = /^days_left (-?\d{1,6})$/;

/** The days left from the assertions of a test run, or null when they are not there or not a number. */
export function daysFromTest(assertions: readonly { readonly name: string }[]): number | null {
  for (const a of assertions) {
    const match = DAYS_ASSERTION.exec(a.name);
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return null;
}

/** The level of a number of days by the thresholds of the form (core: strict "less than"), or null when they cannot be read. */
export function levelOfDays(daysLeft: number, thresholds: Thresholds | null): CertLevel | null {
  if (thresholds === null) return null;
  const level = evaluateThreshold('ssl_days', daysLeft, { warning: thresholds.warnDays, critical: thresholds.critDays });
  return level === 'no_data' ? null : level;
}
