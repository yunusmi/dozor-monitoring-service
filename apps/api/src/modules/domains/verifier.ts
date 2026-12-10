// Looks for the proof of a domain: the TXT record or the file of challenge.ts. Both ways go out from the API server to a name the
// customer typed, so both are SSRF-safe:
// - DNS: a TXT query of a public name (special-use names are refused before, name.ts) through the PUBLIC resolvers of the cloud
//   (CLOUD_PROBE_RESOLVERS, never the resolver of the API machine: T-203, T-355); nothing is connected to, and the answer is only
//   compared, never returned.
// - file: the HTTP checker of @dozor/checkers with a public-only address policy on port 443, https only, no redirects. Every address
//   the name resolves to is checked before a connection; a name that resolves to a private, loopback, link-local or metadata address
//   looks exactly like a name that does not exist (`hideForbiddenNames`), so the answer never tells which internal names exist.
//   The name is resolved through the same public resolvers; Dozor's own addresses (CLOUD_PROBE_DENY_CIDRS) are refused too.
// The outcome is one of three words: no error text, address, status or body of the target reaches the caller or the log.
import {
  cloudDnsTransport,
  createNetworkPolicy,
  type Dialer,
  type DnsTransport,
  type HttpCheckOptions,
  type HttpCheckResult,
  MAX_HEADER_CHARS,
  nodeDialer,
  nodeDnsTransport,
  type ProbeEnv,
  runHttpCheck,
  systemClock,
  withCloudDenyList,
} from '@dozor/checkers/cloud';
import { cloudProbeSettings } from '../checks/probe.ts';
import { expectedValue, FILE_PATH, TXT_PREFIX } from './challenge.ts';

/** `verified`: the proof is there. `not_found`: the name answered, the proof is not there. `unreachable`: no usable answer. */
export type VerifyOutcome = 'verified' | 'not_found' | 'unreachable';

export interface VerifyRequest {
  readonly domain: string;
  readonly method: 'dns' | 'file';
  readonly challenge: string;
}

export interface DomainVerifier {
  /** `signal`: aborted when the caps of the probe end it (app/probe-steps.ts); the look-up must stop then. */
  verify(request: VerifyRequest, signal?: AbortSignal): Promise<VerifyOutcome>;
}

/** Injection token of the DomainVerifier (tests give their own). */
export const DOMAIN_VERIFIER = Symbol('dozor.domains.verifier');

export interface ProbeSettings {
  /** The whole look-up (resolution, connection, TLS, body) in milliseconds; the request waits for it. */
  readonly timeoutMs: number;
  /** Addresses never connected to although public, e.g. the public addresses of Dozor itself (operator setting, Q-24 open). */
  readonly denyCidrs: readonly string[];
  readonly dns: DnsTransport;
  readonly dialer: Dialer;
  /** Certificate authorities of the file look-up: the system ones in the running API, a test root in tests. */
  readonly trust: ProbeEnv['trust'];
}

/** At most this many TXT records are compared, each at most this long: a zone cannot make the server compare without end. */
const MAX_TXT_RECORDS = 64;
const MAX_TXT_CHARS = 4096;
/** The file is small: the value and a line break. Anything larger is not a proof. */
const MAX_FILE_BYTES = 1024;

/** DNS codes of a name that answered without the record (c-ares). Anything else (time-out, refused, server failure) is unreachable. */
const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA']);

const FILE_OPTIONS: Omit<HttpCheckOptions, 'timeoutMs'> = {
  rules: { statusForms: 'single', looseTextEquality: false, jsonPathWithoutEquals: 'reject', maxMsBound: 'inclusive' },
  // A redirect may lead to another host: only the domain itself may serve its proof.
  redirects: { mode: 'none' },
  body: { maxBytes: MAX_FILE_BYTES, maxDecodedBytes: MAX_FILE_BYTES, onExceeded: 'fail' },
  previewMaxChars: MAX_FILE_BYTES,
  latencyEnds: 'body',
  userAgent: 'Dozor-Domain-Verification',
  maxHeaderChars: MAX_HEADER_CHARS,
  minTlsVersion: 'TLSv1.2',
  // https only, no IP literals, no `_` in names: the form of a cloud address.
  url: { via: 'cloud' },
};

const codeOf = (error: unknown): string | null => {
  const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  return typeof code === 'string' ? code : null;
};

/** The TXT answer against the expected value: an exact record, surrounding spaces ignored. */
export function txtMatches(records: readonly unknown[], challenge: string): boolean {
  if (!Array.isArray(records)) return false;
  const expected = expectedValue(challenge);
  return records.slice(0, MAX_TXT_RECORDS).some((record) => typeof record === 'string' && record.length <= MAX_TXT_CHARS && record.trim() === expected);
}

/** The result of the HTTP checker against the expected file: 200 and exactly the value (a final line break allowed), read whole. */
export function fileOutcome(result: HttpCheckResult, challenge: string): VerifyOutcome {
  if (result.kind !== 'response') return 'unreachable';
  if (!result.ok || result.status !== 200 || result.body.state !== 'complete') return 'not_found';
  return result.body.preview.trim() === expectedValue(challenge) ? 'verified' : 'not_found';
}

export class ProbeDomainVerifier implements DomainVerifier {
  readonly #settings: ProbeSettings;
  readonly #env: ProbeEnv;

  constructor(settings: ProbeSettings) {
    if (!Number.isInteger(settings.timeoutMs) || settings.timeoutMs < 100 || settings.timeoutMs > 30_000) {
      throw new RangeError('timeoutMs must be an integer between 100 and 30000');
    }
    this.#settings = settings;
    this.#env = Object.freeze<ProbeEnv>({
      clock: systemClock,
      dns: settings.dns,
      dialer: settings.dialer,
      // Public addresses only, port 443 only: the API server never reaches its own network on behalf of a customer.
      policy: createNetworkPolicy({ addresses: { kind: 'public_only' }, denyCidrs: [...settings.denyCidrs], ports: [443] }),
      families: [4, 6],
      hideForbiddenNames: true,
      trust: settings.trust,
    });
  }

  async verify(request: VerifyRequest, signal?: AbortSignal): Promise<VerifyOutcome> {
    return request.method === 'dns' ? this.#dns(request, signal) : this.#file(request, signal);
  }

  async #dns(request: VerifyRequest, outer: AbortSignal | undefined): Promise<VerifyOutcome> {
    const own = AbortSignal.timeout(this.#settings.timeoutMs);
    const signal = outer === undefined ? own : AbortSignal.any([own, outer]);
    let records: readonly string[];
    try {
      records = await this.#settings.dns.query({ name: `${TXT_PREFIX}.${request.domain}`, type: 'TXT', server: null, timeoutMs: this.#settings.timeoutMs, signal });
    } catch (error) {
      const code = codeOf(error);
      // A failure of the look-up is an answer for the customer, not a fault of the server: nothing of it is logged or shown.
      return code !== null && NO_RECORD.has(code) ? 'not_found' : 'unreachable';
    }
    return txtMatches(records, request.challenge) ? 'verified' : 'not_found';
  }

  async #file(request: VerifyRequest, signal: AbortSignal | undefined): Promise<VerifyOutcome> {
    const result = await runHttpCheck(
      this.#env,
      { baseUrl: `https://${request.domain}`, method: 'GET', path: FILE_PATH, headers: [], expect: { status: 200 } },
      { ...FILE_OPTIONS, timeoutMs: this.#settings.timeoutMs, ...(signal === undefined ? {} : { signal }) },
    );
    return fileOutcome(result, request.challenge);
  }
}

/**
 * The settings of the running API's look-up: `settings` with the cloud probe settings of `env` (cloudProbeSettings of checks/probe.ts,
 * which refuses NODE_ENV=production without CLOUD_PROBE_DENY_CIDRS): names go to the public resolvers over `direct`, never to the
 * resolver of the machine, and Dozor's own addresses join the deny list. Real sockets, the system CAs.
 */
export function productionProbeSettings(
  settings: Pick<ProbeSettings, 'timeoutMs' | 'denyCidrs'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
  direct: DnsTransport = nodeDnsTransport,
): ProbeSettings {
  const cloud = cloudProbeSettings(env);
  return { timeoutMs: settings.timeoutMs, denyCidrs: withCloudDenyList(settings.denyCidrs, cloud), dns: cloudDnsTransport(cloud, direct), dialer: nodeDialer, trust: { kind: 'system' } };
}

/** The verifier of the running API (productionProbeSettings of the process environment). */
export function productionVerifier(settings: Pick<ProbeSettings, 'timeoutMs' | 'denyCidrs'>): DomainVerifier {
  return new ProbeDomainVerifier(productionProbeSettings(settings));
}
