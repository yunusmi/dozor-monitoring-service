// The look-up of a domain's proof for the re-verification (T-277): the same proof as the API's domains module (apps/api/src/modules/
// domains challenge.ts and verifier.ts, which the worker cannot import): a TXT record `_dozor-verification.<domain>` or the file
// `https://<domain>/.well-known/dozor-verification.txt`, both `dozor-verification=<challenge>`. Both ways go out to a name a customer
// typed, so both are SSRF-safe in the same way: DNS only asks and compares; the file goes through the HTTP checker of @dozor/checkers
// with a public-only policy, port 443, https, no redirects, a 1 KiB body and `hideForbiddenNames`.
//
// The difference to the API is what counts as gone. The API answers a person who just asked; this look decides whether a company loses
// a confirmation it holds, so it fails closed toward keeping it: only an answer that really says "the proof is not there" is
// `not_found`. For DNS that is NXDOMAIN or NODATA (ENOTFOUND, ENODATA) or an answer without the value; every other DNS error (SERVFAIL,
// time-out, refused, a malformed answer) is `unreachable`. For the file it is an answer of the domain's server with a status that is
// not a server failure, or (review of T-277) a host that no longer exists: when the HTTP check got no answer, a separate look-up of
// the host's A and AAAA records through the same injectable resolver (only asked, never connected to, so outside the connect policy)
// that says NXDOMAIN, or NODATA for both, is `not_found`. Any address at all, any other DNS error, an aborted look, a refused
// connection, a time-out or a TLS failure is `unreachable`. OPEN (Q-24): a host that now resolves only to denied addresses (private,
// or Dozor's own, e.g. a CNAME to the Dozor pages host) stays `unreachable`, so its file confirmation is never released.
// Every name is resolved through the public resolvers of the deployment (CLOUD_PROBE_RESOLVERS, T-355), never the resolver of the
// worker machine, and the deny list holds Dozor's own addresses (CLOUD_PROBE_DENY_CIDRS, merged in config.ts).
// The outcome is one of three words: no error text, address, status or body of the target reaches the caller or the log.
import {
  cloudDnsTransport,
  type CloudProbeSettings,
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
} from '@dozor/checkers/cloud';

/** `verified`: the proof is there. `not_found`: the name answered, the proof is not there. `unreachable`: no usable answer. */
export type ProofOutcome = 'verified' | 'not_found' | 'unreachable';

export interface ProofRequest {
  readonly domain: string;
  readonly method: 'dns' | 'file';
  readonly challenge: string;
}

export interface ProofProbe {
  /** `signal`: aborted when the sweep stops; the look-up must end then. Never throws for an answer of the target. */
  look(request: ProofRequest, signal?: AbortSignal): Promise<ProofOutcome>;
}

/** The record and file of the API (domains/challenge.ts). Changing one is a change of the product, made in both places. */
export const TXT_PREFIX = '_dozor-verification';
export const VALUE_PREFIX = 'dozor-verification=';
export const FILE_PATH = '/.well-known/dozor-verification.txt';
export const expectedValue = (challenge: string): string => `${VALUE_PREFIX}${challenge}`;

/** At most this many TXT records are compared, each at most this long (as the API). */
export const MAX_TXT_RECORDS = 64;
export const MAX_TXT_CHARS = 4096;
/** The file is the value and a line break. Anything larger is not a proof. */
const MAX_FILE_BYTES = 1024;

/** DNS codes of a name that answered without the record (c-ares). Anything else is no usable answer. */
const NO_RECORD: ReadonlySet<string> = new Set(['ENOTFOUND', 'ENODATA']);

/** Statuses of a server that did not answer the question: the proof may well be there. */
const transientStatus = (status: number): boolean => status >= 500 || status === 408 || status === 429;

export interface ProofProbeSettings {
  /** The whole look-up in milliseconds (100..30000). */
  readonly timeoutMs: number;
  /** Addresses never connected to although public, e.g. the public addresses of Dozor itself (operator setting, Q-24 open). */
  readonly denyCidrs: readonly string[];
  readonly dns: DnsTransport;
  readonly dialer: Dialer;
  /** Certificate authorities of the file look-up: the system ones in the running worker, a test root in tests. */
  readonly trust: ProbeEnv['trust'];
}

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
  url: { via: 'cloud' },
};

const codeOf = (error: unknown): string | null => {
  const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  return typeof code === 'string' ? code : null;
};

/** The TXT answer against the expected value: an exact record, surrounding spaces ignored. A malformed answer is no answer. */
export function txtOutcome(records: unknown, challenge: string): ProofOutcome {
  if (!Array.isArray(records)) return 'unreachable';
  const expected = expectedValue(challenge);
  const found = records.slice(0, MAX_TXT_RECORDS).some((record: unknown) => typeof record === 'string' && record.length <= MAX_TXT_CHARS && record.trim() === expected);
  return found ? 'verified' : 'not_found';
}

/** The result of the HTTP checker against the expected file: 200 and exactly the value (a final line break allowed), read whole. */
export function fileOutcome(result: HttpCheckResult, challenge: string): ProofOutcome {
  if (result.kind !== 'response') return 'unreachable';
  if (!Number.isInteger(result.status) || transientStatus(result.status)) return 'unreachable';
  if (result.status !== 200 || result.body.state !== 'complete') return 'not_found';
  return result.body.preview.trim() === expectedValue(challenge) ? 'verified' : 'not_found';
}

export class DomainProofProbe implements ProofProbe {
  readonly #settings: ProofProbeSettings;
  readonly #env: ProbeEnv;

  constructor(settings: ProofProbeSettings) {
    if (!Number.isInteger(settings.timeoutMs) || settings.timeoutMs < 100 || settings.timeoutMs > 30_000) {
      throw new RangeError('domain proof probe: timeoutMs must be an integer between 100 and 30000');
    }
    this.#settings = settings;
    this.#env = Object.freeze<ProbeEnv>({
      clock: systemClock,
      dns: settings.dns,
      dialer: settings.dialer,
      // Public addresses only, port 443 only: the worker never reaches its own network on behalf of a customer.
      policy: createNetworkPolicy({ addresses: { kind: 'public_only' }, denyCidrs: [...settings.denyCidrs], ports: [443] }),
      families: [4, 6],
      hideForbiddenNames: true,
      trust: settings.trust,
    });
  }

  async look(request: ProofRequest, signal?: AbortSignal): Promise<ProofOutcome> {
    if (request.method === 'dns') return this.#dns(request, signal);
    if (request.method === 'file') return this.#file(request, signal);
    return 'unreachable';
  }

  async #dns(request: ProofRequest, outer: AbortSignal | undefined): Promise<ProofOutcome> {
    const own = AbortSignal.timeout(this.#settings.timeoutMs);
    const signal = outer === undefined ? own : AbortSignal.any([own, outer]);
    let records: unknown;
    try {
      records = await this.#settings.dns.query({ name: `${TXT_PREFIX}.${request.domain}`, type: 'TXT', server: null, timeoutMs: this.#settings.timeoutMs, signal });
    } catch (error) {
      // An aborted look (time-out, stop) is no answer even if the transport reports it with a "not found" code.
      if (signal.aborted) return 'unreachable';
      const code = codeOf(error);
      return code !== null && NO_RECORD.has(code) ? 'not_found' : 'unreachable';
    }
    return txtOutcome(records, request.challenge);
  }

  async #file(request: ProofRequest, signal: AbortSignal | undefined): Promise<ProofOutcome> {
    const result = await runHttpCheck(
      this.#env,
      { baseUrl: `https://${request.domain}`, method: 'GET', path: FILE_PATH, headers: [], expect: { status: 200 } },
      { ...FILE_OPTIONS, timeoutMs: this.#settings.timeoutMs, ...(signal === undefined ? {} : { signal }) },
    );
    const outcome = fileOutcome(result, request.challenge);
    if (result.kind === 'response' || outcome !== 'unreachable') return outcome;
    return this.#hostGone(request.domain, signal);
  }

  /** `not_found` when the host itself definitely does not exist (NXDOMAIN, or NODATA for both A and AAAA); else `unreachable`. */
  async #hostGone(host: string, outer: AbortSignal | undefined): Promise<ProofOutcome> {
    if (outer?.aborted === true) return 'unreachable';
    const own = AbortSignal.timeout(this.#settings.timeoutMs);
    const signal = outer === undefined ? own : AbortSignal.any([own, outer]);
    const ask = async (type: 'A' | 'AAAA'): Promise<'nxdomain' | 'nodata' | 'other'> => {
      try {
        const records: unknown = await this.#settings.dns.query({ name: host, type, server: null, timeoutMs: this.#settings.timeoutMs, signal });
        return Array.isArray(records) && records.length === 0 ? 'nodata' : 'other';
      } catch (error) {
        const code = codeOf(error);
        return code === 'ENOTFOUND' ? 'nxdomain' : code === 'ENODATA' ? 'nodata' : 'other';
      }
    };
    const a = await ask('A');
    if (signal.aborted) return 'unreachable';
    if (a === 'nxdomain') return 'not_found';
    if (a !== 'nodata') return 'unreachable';
    const aaaa = await ask('AAAA');
    if (signal.aborted) return 'unreachable';
    return aaaa === 'nxdomain' || aaaa === 'nodata' ? 'not_found' : 'unreachable';
  }
}

export interface ProductionProofSettings {
  readonly timeoutMs?: number;
  /** DomainReverifyConfig.denyCidrs (CLOUD_PROBE_DENY_CIDRS already in it). */
  readonly denyCidrs: readonly string[];
  /** The public resolvers every name is resolved through (WorkerConfig.cloudProbe). */
  readonly resolvers: CloudProbeSettings['resolvers'];
  /** What the resolvers are asked over (default c-ares); tests give a fake. */
  readonly direct?: DnsTransport;
  /** Default real sockets; tests give a fake. */
  readonly dialer?: Dialer;
}

/** The settings of the probe of the running worker: the public resolvers, real sockets, the system CAs; time-out as the API's (5 s). */
export function productionProofSettings(settings: ProductionProofSettings): ProofProbeSettings {
  return {
    timeoutMs: settings.timeoutMs ?? 5_000,
    denyCidrs: settings.denyCidrs,
    dns: cloudDnsTransport(settings, settings.direct ?? nodeDnsTransport),
    dialer: settings.dialer ?? nodeDialer,
    trust: { kind: 'system' },
  };
}

/** The probe of the running worker (productionProofSettings). */
export function productionProofProbe(settings: ProductionProofSettings): ProofProbe {
  return new DomainProofProbe(productionProofSettings(settings));
}
