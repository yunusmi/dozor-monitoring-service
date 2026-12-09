// K4 as data: what a person learns about the certificate of an SSL check from what the API serves. Pure functions, no React.
//
// What the API serves, one place to change:
//  - the check: `config.host`, `config.port`, `config.warn_days`, `config.crit_days` (contract);
//  - the recent raw results of `GET /checks/{id}/results?env=&limit=` (contract): `location`, `outcome` and `error`. The worker
//    stores `error.text ?? error.key` (apps/worker/src/checks/result.ts), and the SSL checker (packages/checkers/src/cloud/ssl.ts)
//    leaves the text empty for most of its problems, so the error is the BARE KEY: `checks.ssl.warning` / `checks.ssl.critical`
//    (close to the end; the days are params, not in the text), `checks.ssl.expired`, `not_yet_valid`, `dates_unreadable`,
//    `chain_too_long`, `host_mismatch`, `tls_version_old`. `self_signed` and `untrusted` carry the OpenSSL code as the text instead
//    (`DEPTH_ZERO_SELF_SIGNED_CERT`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE`). A failure before any certificate (a refused connection, a
//    timeout, a name that does not resolve) is `ECONNREFUSED`, `timeout 5000 ms` and the like: it is not about the certificate;
//  - T-350: each raw point of an SSL check carries `cert` (contract `CertificateReading`): issuer, `valid_to`, `days_left` (counted by
//    the API when the page is read, not by this client), `san` and `tls` of the server's certificate that result saw, or null (a
//    failure before the handshake, no_data, details that cannot be read). The worker does not store the names yet: `san` is null
//    until it does. K4 shows the certificate of the NEWEST point that carries one (`newestCert`) beside the decisive result.
// A test run answers the days left only inside an assertion name (`days_left 75`), read by `daysFromTest`.
import { evaluateThreshold } from '@dozor/core/checks';
import type { RawResult, ServedCert } from './contract';

export type CertLevel = 'ok' | 'warning' | 'critical';

/** A raw result of a check in one environment, as the contract reads it. */
export type LatestResult = RawResult;

export interface Thresholds {
  readonly warnDays: number;
  readonly critDays: number;
}

/** What the SSL checker found wrong with the certificate itself (`SSL_ISSUES` of packages/checkers/src/cloud/ssl.ts). */
export const CERT_PROBLEMS = ['expired', 'not_yet_valid', 'dates_unreadable', 'chain_too_long', 'self_signed', 'untrusted', 'host_mismatch', 'tls_version_old'] as const;
export type CertProblem = (typeof CERT_PROBLEMS)[number];

/**
 * How one result stands. `level` `failed` is a failed check whose words are in `problem` (a certificate problem) or, when `problem`
 * is null, in `detail` (a failure that is not about the certificate, shown as data).
 */
export interface ResultReading {
  readonly level: CertLevel | 'failed';
  readonly problem: CertProblem | null;
  /** The OpenSSL code of self_signed / untrusted, or the text of a failure that is not about the certificate; data, never translated. */
  readonly detail: string | null;
}

/** A served certificate with the time of the result that saw it. */
export interface SeenCert extends ServedCert {
  readonly at: string;
}

/** What the recent results of one check in one environment say (K4): the decisive result and the newest certificate. */
export interface Latest {
  readonly result: LatestResult | null;
  readonly cert: SeenCert | null;
}

export const NOTHING_LATEST: Latest = { result: null, cert: null };

export type CertView =
  /**
   * From a served certificate: everything K4 shows. `level` is the worst of the days (by the thresholds of the check) and of the
   * decisive result; `problem` is the decisive result when it says something worse than the days.
   */
  | {
      readonly source: 'cert';
      readonly issuer: string | null;
      readonly expiresAt: string;
      readonly daysLeft: number;
      readonly san: readonly string[] | null;
      readonly tls: string | null;
      readonly at: string;
      readonly level: CertLevel | 'failed';
      readonly problem: ResultReading | null;
      /** The time of the result `problem` comes from (it may be newer than the certificate's `at`); null without a problem. */
      readonly problemAt: string | null;
    }
  /** From the results only: how the certificate stands, and the time of the result that says so. */
  | ({ readonly source: 'result'; readonly at: string } & ResultReading)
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

const KEY_PREFIX = 'checks.ssl.';
/** A message key of the checkers (`checks.ssl.ocsp`, `checks.net.config_invalid`), not a text a person reads. */
const MESSAGE_KEY = /^checks\.[a-z_.]+$/;
/** A certificate out of its dates is critical whatever the thresholds (it fails in any case, ALWAYS_FAILS of the checker). */
const CRITICAL_PROBLEMS: ReadonlySet<CertProblem> = new Set<CertProblem>(['expired', 'not_yet_valid']);
const PROBLEMS: ReadonlySet<string> = new Set<string>(CERT_PROBLEMS);
const isProblemKey = (kind: string): kind is CertProblem => PROBLEMS.has(kind);

/** OpenSSL codes of a self-signed certificate (SELF_SIGNED of the checker). */
const SELF_SIGNED_CODES: ReadonlySet<string> = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN']);
/**
 * OpenSSL verification codes the checker reports as `untrusted`: every code Node's `authorizationError` can carry (its X509 error
 * table, `UNSPECIFIED` for the rest) and the checker's own `UNKNOWN` for one it cannot read (ssl.ts `authorizationCode`). The checker
 * passes any upper-case code through, but a failure before the handshake is an upper-case code too (`ECONNREFUSED`, `ERR_...`), so the
 * shape alone cannot tell them apart: the list is explicit, and a code missing from it reads as a failure, never as healthy.
 */
const UNTRUSTED_CODES: ReadonlySet<string> = new Set([
  'UNKNOWN', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_CRL', 'UNABLE_TO_DECRYPT_CERT_SIGNATURE', 'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY', 'CERT_SIGNATURE_FAILURE', 'CRL_SIGNATURE_FAILURE', 'CERT_NOT_YET_VALID', 'CERT_HAS_EXPIRED',
  'CRL_NOT_YET_VALID', 'CRL_HAS_EXPIRED', 'ERROR_IN_CERT_NOT_BEFORE_FIELD', 'ERROR_IN_CERT_NOT_AFTER_FIELD', 'ERROR_IN_CRL_LAST_UPDATE_FIELD',
  'ERROR_IN_CRL_NEXT_UPDATE_FIELD', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_CHAIN_TOO_LONG',
  'CERT_REVOKED', 'INVALID_CA', 'PATH_LENGTH_EXCEEDED', 'INVALID_PURPOSE', 'CERT_UNTRUSTED', 'CERT_REJECTED', 'HOSTNAME_MISMATCH',
  'OUT_OF_MEM', 'UNSPECIFIED',
]);

/** How one result stands. `no_data` (the probe produced nothing) says nothing about the certificate: null. */
export function readResult(result: LatestResult): ResultReading | null {
  if (result.outcome === 'ok') return { level: 'ok', problem: null, detail: null };
  if (result.outcome === 'no_data') return null;
  const text = result.error?.trim() ?? '';
  if (text.startsWith(KEY_PREFIX)) {
    const kind = text.slice(KEY_PREFIX.length);
    if (kind === 'warning' || kind === 'critical') return { level: kind, problem: null, detail: null };
    // the level `no_data`: the dates could not be judged
    if (kind === 'no_data') return { level: 'failed', problem: 'dates_unreadable', detail: null };
    if (isProblemKey(kind)) return { level: CRITICAL_PROBLEMS.has(kind) ? 'critical' : 'failed', problem: kind, detail: null };
  }
  // a key this client has no words for (a newer checker, `checks.net.*`): a failure without a detail, never the raw key
  if (MESSAGE_KEY.test(text)) return { level: 'failed', problem: null, detail: null };
  if (SELF_SIGNED_CODES.has(text)) return { level: 'failed', problem: 'self_signed', detail: text };
  if (UNTRUSTED_CODES.has(text)) return { level: 'failed', problem: 'untrusted', detail: text };
  // anything else is a failure before or beside the certificate: its text is shown as data, never as a certificate verdict
  return { level: 'failed', problem: null, detail: text === '' ? null : text };
}

const RANK: Readonly<Record<ResultReading['level'], number>> = { ok: 0, warning: 1, failed: 2, critical: 3 };

/**
 * The decisive result among recent ones (newest first): per location the newest result that says something (`no_data` says nothing,
 * so an agent that went offline does not hide what it last saw), then the worst of the locations (the newer one of equals). Only the
 * check's current `locations` (its run_from) count. null when none of them says anything.
 */
export function decisiveResult(points: readonly LatestResult[], locations: readonly string[]): LatestResult | null {
  const current = new Set(locations);
  const perLocation = new Map<string, { point: LatestResult; reading: ResultReading }>();
  for (const point of points) {
    // a location the check no longer runs from (a removed region or agent) says nothing about it now
    if (!current.has(point.location) || perLocation.has(point.location)) continue;
    const reading = readResult(point);
    if (reading !== null) perLocation.set(point.location, { point, reading });
  }
  let best: { point: LatestResult; reading: ResultReading } | null = null;
  for (const candidate of perLocation.values()) {
    if (best === null) best = candidate;
    else {
      const diff = RANK[candidate.reading.level] - RANK[best.reading.level];
      if (diff > 0 || (diff === 0 && Date.parse(candidate.point.time) > Date.parse(best.point.time))) best = candidate;
    }
  }
  return best?.point ?? null;
}

/**
 * The certificate of the newest result of a current location that carries one (results newest first; the time decides, not the
 * order). null when none does: an older certificate is never taken from a location the check no longer runs from.
 */
export function newestCert(points: readonly LatestResult[], locations: readonly string[]): SeenCert | null {
  const current = new Set(locations);
  let best: { cert: ServedCert; at: string; ms: number } | null = null;
  for (const point of points) {
    if (point.cert === null || !current.has(point.location)) continue;
    const ms = Date.parse(point.time);
    if (Number.isNaN(ms)) continue;
    if (best === null || ms > best.ms) best = { cert: point.cert, at: point.time, ms };
  }
  return best === null ? null : { ...best.cert, at: best.at };
}

/** The decisive result and the newest certificate of one page of recent results. */
export const latestOf = (points: readonly LatestResult[], locations: readonly string[]): Latest => ({
  result: decisiveResult(points, locations),
  cert: newestCert(points, locations),
});

/**
 * What K4 shows for one SSL check. A served certificate wins: its days (the API counted them) give a level by the thresholds of the
 * check (core, strict "less than"), the decisive result another; the worse one is shown, and the result's words when it is the worse.
 * Without a certificate the decisive result speaks; otherwise nothing. Nothing is ever shown as valid without a reading.
 */
export function certView(cert: SeenCert | null, thresholds: Thresholds | null, latest: LatestResult | null): CertView {
  const reading = latest === null ? null : readResult(latest);
  if (cert !== null) {
    const days = levelOfDays(cert.daysLeft, thresholds);
    const worse = reading !== null && (days === null || RANK[reading.level] > RANK[days]);
    const level = worse ? reading.level : days;
    if (level !== null) {
      return {
        source: 'cert',
        issuer: cert.issuer,
        expiresAt: cert.validTo,
        daysLeft: cert.daysLeft,
        san: cert.san,
        tls: cert.tls,
        at: cert.at,
        level,
        // the words of the result when it says more than the days do: a failure, a problem of the certificate itself, or a level the
        // days of the server's certificate do not explain (another certificate of the chain, thresholds changed since the run)
        problem: worse && reading.level !== 'ok' ? reading : null,
        problemAt: worse && reading.level !== 'ok' && latest !== null ? latest.time : null,
      };
    }
  }
  if (latest !== null && reading !== null) return { source: 'result', at: latest.time, ...reading };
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
