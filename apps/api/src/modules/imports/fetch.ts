// One GET to a running system whose URL a person typed (Grafana, Prometheus, PagerDuty), SSRF-safe with the policy of the cloud checks:
//  - the scheme is one of FETCH_SCHEMES (production: https only, the token never travels in clear), no credentials in the URL;
//  - the host is resolved ONCE by `guardedAddress` of the checks module (the same DNS, network policy and deny list as POST
//    /checks/test): an IP literal is judged as an address, every DNS answer must pass, one forbidden answer refuses the name;
//  - the connection goes to that checked address (a second resolution is refused), TLS still verifies the name;
//  - redirects are never followed; the body is read up to a byte limit, identity encoding only; the request has its own time-out and
//    stops with the signal of the probe.
// A refused address, a name that does not exist and a connection that fails give the SAME failure (`unreachable`), so the answer says
// nothing about the internal network. Nothing of the token, the body or a network error text reaches a failure or a log.
import http from 'node:http';
import https from 'node:https';
import { parseHost, parseIp } from '@dozor/checkers/cloud';
import { guardedAddress, type ProbeTools } from '../checks/probe.ts';

export type FetchScheme = 'https:' | 'http:';

export interface FetchSettings {
  /** DNS, policy and address families of the cloud checks (checks/probe.ts cloudProbeTools); tests pass fakes. */
  readonly tools: ProbeTools;
  readonly schemes: readonly FetchScheme[];
  readonly requestTimeoutMs: number;
  readonly maxBytes: number;
  /** Extra trusted authorities (tests); absent: the system ones. */
  readonly ca?: readonly string[];
}

/** PRODUCT PARAMETER: only https. A token (Grafana service account, PagerDuty key) must never travel in clear. */
export const FETCH_SCHEMES: readonly FetchScheme[] = Object.freeze(['https:']);

export type FetchFailure = 'url' | 'scheme' | 'unreachable' | 'timeout' | 'redirect' | 'refused_token' | 'status' | 'too_large' | 'encoding';

export class FetchError extends Error {
  override readonly name = 'FetchError';
  readonly failure: FetchFailure;
  /** The HTTP status for `status`, `refused_token` and `redirect`. */
  readonly status: number | null;

  constructor(failure: FetchFailure, status: number | null = null) {
    super(`fetch failed: ${failure}`);
    this.failure = failure;
    this.status = status;
  }
}

export interface FetchRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * Whether the source has answered (sent the status line of an answer) in one of the requests of a URL import. A time-out after that
 * is a slow source, not a silent address: the address passed the policy and answered, so telling it apart reveals nothing of the
 * network (T-319, a PagerDuty account read in many requests).
 */
export class FetchProgress {
  #answered = false;

  get answered(): boolean {
    return this.#answered;
  }

  markAnswered(): void {
    this.#answered = true;
  }
}

/** The URL as it will be fetched, or a FetchError; no request is made. */
export function checkedUrl(text: string, schemes: readonly FetchScheme[]): { readonly url: URL; readonly scheme: FetchScheme; readonly port: number } {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new FetchError('url');
  }
  const scheme = schemes.find((allowed) => allowed === url.protocol);
  if (scheme === undefined) throw new FetchError('scheme');
  if (url.username !== '' || url.password !== '' || url.hostname === '') throw new FetchError('url');
  const port = url.port === '' ? (scheme === 'https:' ? 443 : 80) : Number(url.port);
  return { url, scheme, port };
}

const isAbort = (signal: AbortSignal): boolean => signal.aborted;

/** The body of a 2xx answer as text; `progress` is marked when the source answers at all. Throws FetchError only. */
export async function fetchText(settings: FetchSettings, request: FetchRequest, signal: AbortSignal, progress?: FetchProgress): Promise<string> {
  const { url, scheme, port } = checkedUrl(request.url, settings.schemes);
  const stop = AbortSignal.any([signal, AbortSignal.timeout(settings.requestTimeoutMs)]);
  const host = parseHost(url.hostname.replace(/^\[(.*)\]$/, '$1'));
  if (host === null) throw new FetchError('unreachable');
  let address: string;
  try {
    address = await guardedAddress(settings.tools, url.hostname, port, settings.requestTimeoutMs, stop);
  } catch {
    // Refused, unknown or not answering: one failure for all (see the top of this file).
    throw new FetchError(isAbort(stop) ? 'timeout' : 'unreachable');
  }
  const ip = parseIp(address);
  if (ip === null) throw new FetchError('unreachable');
  const options: https.RequestOptions = {
    host: ip.text,
    family: ip.family,
    port,
    method: 'GET',
    path: `${url.pathname}${url.search}`,
    headers: { ...request.headers, host: url.host, 'accept-encoding': 'identity', connection: 'close', 'user-agent': 'Dozor-Import' },
    agent: false,
    signal: stop,
    // the address is checked; a second resolution would connect to something unchecked
    lookup: (_name, _options, callback) => callback(Object.assign(new Error('second resolution'), { code: 'ERR_SECOND_RESOLUTION' }), '', 0),
    ...(scheme === 'https:'
      ? { servername: host.kind === 'name' ? host.name : '', minVersion: 'TLSv1.2' as const, ...(settings.ca === undefined ? {} : { ca: [...settings.ca] }) }
      : {}),
  };
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const fail = (failure: FetchFailure, status: number | null = null): void => {
      if (settled) return;
      settled = true;
      reject(new FetchError(failure, status));
    };
    const req = (scheme === 'https:' ? https : http).request(options, (response) => {
      progress?.markAnswered();
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        response.destroy();
        fail('redirect', status);
        return;
      }
      if (status === 401 || status === 403) {
        response.destroy();
        fail('refused_token', status);
        return;
      }
      if (status < 200 || status >= 300) {
        response.destroy();
        fail('status', status);
        return;
      }
      const encoding = response.headers['content-encoding'];
      if (encoding !== undefined && encoding.toLowerCase() !== 'identity') {
        response.destroy();
        fail('encoding');
        return;
      }
      const chunks: Buffer[] = [];
      let read = 0;
      response.on('data', (chunk: Buffer) => {
        read += chunk.length;
        if (read > settings.maxBytes) {
          response.destroy();
          fail('too_large');
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (settled) return;
        settled = true;
        resolve(new TextDecoder('utf-8').decode(Buffer.concat(chunks)));
      });
      response.on('error', () => fail(isAbort(stop) ? 'timeout' : 'unreachable'));
      response.on('close', () => fail(isAbort(stop) ? 'timeout' : 'unreachable'));
    });
    req.on('error', () => fail(isAbort(stop) ? 'timeout' : 'unreachable'));
    req.end();
  });
}
