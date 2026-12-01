import { type CheckError, type Issue, type ThresholdLevel, type Thresholds, evaluateSsl } from '@dozor/core/checks';
import { X509Certificate } from 'node:crypto';
import type { Socket } from 'node:net';
import type { DetailedPeerCertificate, SecureVersion, TLSSocket } from 'node:tls';
import { Deadline, isTimeout } from './clock.ts';
import { assertEnv, connectGuarded, emptyPhases, handshake, identityError, roundPhases, trustIssues } from './connect.ts';
import { NetworkError, RefusedError, configRefusal, outcomeOf, refusal } from './errors.ts';
import { parseHost } from './host.ts';
import { isPort } from './policy.ts';
import { cleanText } from './redact.ts';
import type { Cancelled, Failure, Phases, ProbeEnv, Refusal } from './types.ts';

// checks.config of kind=ssl; the thresholds are passed as a two-level pair (Q-08, Q-25).
export interface SslCheckConfig {
  readonly host: string;
  readonly port: number;
  readonly thresholds: Thresholds;
}

export const SSL_ISSUES = [
  'expired',
  'not_yet_valid',
  'dates_unreadable',
  'chain_too_long',
  'self_signed',
  'untrusted',
  'host_mismatch',
  'tls_version_old',
] as const;
export type SslIssueKind = (typeof SSL_ISSUES)[number];

// A certificate that is out of its dates or cannot be read fails in any case; the rest is the caller's decision.
export type OptionalSslIssue = Exclude<SslIssueKind, 'expired' | 'not_yet_valid' | 'dates_unreadable' | 'chain_too_long'>;

// Open product questions, no defaults.
export interface SslCheckOptions {
  readonly timeoutMs: number;
  // whose dates decide: the server's own certificate or every certificate of the chain
  readonly datesOf: 'leaf' | 'chain';
  readonly failOn: readonly OptionalSslIssue[];
  // older versions are reported as tls_version_old
  readonly minTlsVersion: 'TLSv1.2' | 'TLSv1.3';
  readonly signal?: AbortSignal | undefined;
}

export interface SslIssue {
  readonly kind: SslIssueKind;
  // position in the chain (0: the server's certificate); null: the whole connection
  readonly certificate: number | null;
  // the OpenSSL code of `untrusted`
  readonly code: string | null;
}

export interface SslCertificate {
  readonly subject: string;
  readonly issuer: string;
  readonly altNames: readonly string[];
  // epoch milliseconds; null: unreadable
  readonly validFromMs: number | null;
  readonly validToMs: number | null;
  readonly daysLeft: number | null;
  readonly level: ThresholdLevel;
  readonly fingerprint256: string;
  readonly selfSigned: boolean;
}

export interface SslReport {
  readonly kind: 'certificate';
  readonly ok: boolean;
  readonly error: CheckError | null;
  // the worst of the thresholds over the certificates in scope; issues do not change it
  readonly level: ThresholdLevel;
  // the smallest over the certificates in scope
  readonly daysLeft: number | null;
  readonly hostMatches: boolean;
  readonly trusted: boolean;
  readonly tlsVersion: string | null;
  readonly issues: readonly SslIssue[];
  readonly chain: readonly SslCertificate[];
  readonly latencyMs: number;
  readonly phases: Phases;
}

export type SslCheckResult = SslReport | Failure | Refusal | Cancelled;

export const MAX_CHAIN = 10;
const MAX_ALT_NAMES = 100;
const MAX_NAME = 256;

const ALWAYS_FAILS: ReadonlySet<SslIssueKind> = new Set<SslIssueKind>(['expired', 'not_yet_valid', 'dates_unreadable', 'chain_too_long']);
const OPTIONAL: ReadonlySet<unknown> = new Set<SslIssueKind>(SSL_ISSUES.filter((kind) => !ALWAYS_FAILS.has(kind)));
const SELF_SIGNED: ReadonlySet<string> = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN']);
const DATE_CODES: ReadonlySet<string> = new Set(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID']);
const VERSIONS: readonly string[] = ['TLSv1', 'TLSv1.1', 'TLSv1.2', 'TLSv1.3'];
const LEVELS: readonly ThresholdLevel[] = ['ok', 'warning', 'critical', 'no_data'];

const epochOf = (date: Date): number | null => (Number.isFinite(date.getTime()) ? date.getTime() : null);

// "CN=R11\nO=Let's Encrypt" -> "CN=R11, O=Let's Encrypt"
const nameOf = (text: string | undefined): string => cleanText((text ?? '').slice(0, MAX_NAME * 4).replaceAll('\n', ', '), MAX_NAME);

function unquoted(text: string): string {
  if (!text.startsWith('"')) return text;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'string' ? value : text;
  } catch (error) {
    if (error instanceof SyntaxError) return text; // shown as it is written
    throw error;
  }
}

function altNamesOf(x509: X509Certificate): readonly string[] {
  // OpenSSL text: names with special characters are JSON strings, DNS:"a, b"
  const list = [...(x509.subjectAltName ?? '').slice(0, 64 * 1024).matchAll(/([A-Za-z ]{1,40}):("(?:[^"\\]|\\[\s\S])*"|[^,]*)(?:, |$)/g)].map(
    ([, kind, value]) => ((kind === 'DNS' || kind === 'IP Address') && value !== undefined ? unquoted(value) : `${kind ?? ''}:${unquoted(value ?? '')}`),
  );
  return list.slice(0, MAX_ALT_NAMES).map((text) => cleanText(text, MAX_NAME)).filter((text) => text !== '');
}

function describe(x509: X509Certificate, nowMs: number, thresholds: Thresholds): SslCertificate {
  const validFromMs = epochOf(x509.validFromDate);
  const validToMs = epochOf(x509.validToDate);
  const evaluation = validToMs === null ? null : evaluateSsl(validToMs, nowMs, thresholds);
  return {
    subject: nameOf(x509.subject),
    issuer: nameOf(x509.issuer),
    altNames: altNamesOf(x509),
    validFromMs,
    validToMs,
    daysLeft: evaluation?.daysLeft ?? null,
    level: evaluation?.level ?? 'no_data',
    fingerprint256: x509.fingerprint256,
    selfSigned: x509.checkIssued(x509),
  };
}

function chainOf(leaf: DetailedPeerCertificate): { readonly certificates: readonly X509Certificate[]; readonly tooLong: boolean } {
  const certificates: X509Certificate[] = [];
  let current: DetailedPeerCertificate | undefined = leaf;
  // the root points to itself; an incomplete chain just ends
  while (current?.raw !== undefined) {
    if (certificates.length === MAX_CHAIN) return { certificates, tooLong: true };
    certificates.push(new X509Certificate(current.raw));
    const next: DetailedPeerCertificate | undefined = current.issuerCertificate;
    current = next === current || next?.fingerprint256 === current.fingerprint256 ? undefined : next;
  }
  return { certificates, tooLong: false };
}

// `authorizationError` is typed as Error, the runtime value is a code.
function authorizationCode(tls: TLSSocket): string | null {
  const value: unknown = tls.authorizationError;
  const code: unknown = value instanceof Error && 'code' in value ? value.code : value;
  if (tls.authorized) return null;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : 'UNKNOWN';
}

function dateIssues(certificate: SslCertificate, index: number, nowMs: number): readonly SslIssue[] {
  const { validFromMs, validToMs } = certificate;
  const issue = (kind: SslIssueKind): SslIssue => ({ kind, certificate: index, code: null });
  if (validFromMs === null || validToMs === null) return [issue('dates_unreadable')];
  // RFC 5280: both ends of the validity period are inclusive, the resolution is one second
  return [...(nowMs < validFromMs ? [issue('not_yet_valid')] : []), ...(nowMs >= validToMs + 1000 ? [issue('expired')] : [])];
}

export function validateSslCheck(config: SslCheckConfig, options: SslCheckOptions): readonly Issue[] {
  const issues: Issue[] = [];
  const invalid = (what: string): void => void issues.push({ key: `checks.config.${what}_invalid`, params: {} });
  if (parseHost(config.host) === null) invalid('host');
  if (!isPort(config.port)) invalid('port');
  if (typeof config.thresholds !== 'object' || config.thresholds === null) invalid('thresholds');
  if (!isTimeout(options.timeoutMs)) invalid('timeout');
  if (options.datesOf !== 'leaf' && options.datesOf !== 'chain') invalid('dates_of');
  if (!Array.isArray(options.failOn) || !options.failOn.every((kind) => OPTIONAL.has(kind))) invalid('fail_on');
  if (options.minTlsVersion !== 'TLSv1.2' && options.minTlsVersion !== 'TLSv1.3') invalid('tls_version');
  return issues;
}

export async function runSslCheck(env: ProbeEnv, config: SslCheckConfig, options: SslCheckOptions): Promise<SslCheckResult> {
  assertEnv(env);
  const host = parseHost(config.host);
  if (host === null) return refusal(new RefusedError('host_invalid'));
  const issues = [...validateSslCheck(config, options), ...trustIssues(env.trust)];
  if (issues.length > 0) return refusal(configRefusal(issues));

  const phases = emptyPhases();
  const deadline = new Deadline(env.clock, options.timeoutMs, options.signal);
  let socket: Socket | null = null;
  try {
    socket = await connectGuarded(env, host, config.port, deadline, phases);
    // nothing is sent over this connection, so old protocols and weak keys are accepted in order to be reported
    const oldest: SecureVersion = 'TLSv1';
    const tls = await handshake(env, socket, { host, minVersion: oldest, ciphers: 'DEFAULT@SECLEVEL=0', mode: 'inspect' }, deadline, phases);
    socket = tls;
    deadline.assertRunning();
    const latencyMs = Math.round(deadline.elapsedMs);
    const nowMs = env.clock.epochMs();

    const leaf = tls.getPeerCertificate(true);
    const { certificates, tooLong } = chainOf(leaf);
    if (certificates.length === 0) throw new NetworkError('ERR_NO_CERTIFICATE');
    const chain = certificates.map((x509) => describe(x509, nowMs, config.thresholds));
    const inScope = options.datesOf === 'leaf' ? chain.slice(0, 1) : chain;

    const issues: SslIssue[] = inScope.flatMap((certificate, index) => dateIssues(certificate, index, nowMs));
    const whole = (kind: SslIssueKind, code: string | null = null): void => void issues.push({ kind, certificate: null, code });
    if (tooLong && options.datesOf === 'chain') whole('chain_too_long');
    const code = authorizationCode(tls);
    // OpenSSL names one problem only: an expired self-signed certificate comes as "expired"
    const selfSigned = code !== null && (SELF_SIGNED.has(code) || (DATE_CODES.has(code) && chain[0]?.selfSigned === true));
    if (selfSigned) whole('self_signed', code);
    // an expired certificate in scope has been reported with its position already
    else if (code !== null && !(DATE_CODES.has(code) && issues.length > 0)) whole('untrusted', code);
    const hostMatches = identityError(host, leaf) === undefined;
    if (!hostMatches) whole('host_mismatch');
    const tlsVersion = tls.getProtocol();
    if (VERSIONS.indexOf(tlsVersion ?? '') < VERSIONS.indexOf(options.minTlsVersion)) whole('tls_version_old');

    const level = inScope.reduce<ThresholdLevel>((worst, c) => (LEVELS.indexOf(c.level) > LEVELS.indexOf(worst) ? c.level : worst), 'ok');
    const days = inScope.map((c) => c.daysLeft).filter((d) => d !== null);
    const daysLeft = days.length === inScope.length ? Math.min(...days) : null;
    const failing = issues.find(({ kind }) => ALWAYS_FAILS.has(kind)) ?? issues.find(({ kind }) => options.failOn.some((k) => k === kind));
    const error: CheckError | null =
      failing !== undefined
        ? { key: `checks.ssl.${failing.kind}`, text: failing.code, params: { certificate: failing.certificate, code: failing.code } }
        : level !== 'ok'
          ? { key: `checks.ssl.${level}`, text: null, params: { daysLeft } }
          : null;
    return {
      kind: 'certificate',
      ok: error === null,
      error,
      level,
      daysLeft,
      hostMatches,
      trusted: code === null,
      tlsVersion,
      issues,
      chain,
      latencyMs,
      phases: roundPhases(phases),
    };
  } catch (error) {
    return outcomeOf(error, deadline, options.timeoutMs, roundPhases(phases));
  } finally {
    socket?.destroy();
    deadline.dispose();
  }
}
