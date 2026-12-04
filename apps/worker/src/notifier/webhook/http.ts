// One POST to a URL a tenant typed, SSRF-safe with the address policy of @dozor/checkers (as the domain verifier of the API does):
//  - the scheme is one of the allowed ones (production: https only), no credentials in the URL, the port must pass the policy;
//  - an IP literal must pass the policy; a name is resolved through the DnsTransport of the checkers (c-ares, no hosts file) and EVERY
//    answer must pass (one forbidden address refuses the name: an attacker could otherwise retry until the forbidden one is picked);
//  - the connection goes to the checked address itself, never to the name again (no second resolution), TLS still checks the name;
//  - redirects are never followed; the answer is read only for its status and a bounded part of the body, which is thrown away.
// Nothing of the target (address, body, error text) reaches the result: a status, or a reason code.
import http from 'node:http';
import https from 'node:https';
import { type DnsTransport, NetworkPolicy, parseHost, parseIp } from '@dozor/checkers/cloud';

export interface WebhookHttpSettings {
  readonly dns: DnsTransport;
  /** createNetworkPolicy of the checkers; production: `public_only`, the deny list of the operator, the allowed ports. */
  readonly policy: NetworkPolicy;
  readonly families: readonly (4 | 6)[];
  /** Production: ['https:']. Plain http only where the owner allows it (open question, no default). */
  readonly schemes: readonly ('https:' | 'http:')[];
  readonly timeoutMs: number;
  /** Extra trusted authorities (tests); absent: the system ones. */
  readonly ca?: readonly string[];
}

export type HttpOutcome =
  | { readonly kind: 'response'; readonly status: number; readonly retryAfterMs: number | null }
  | { readonly kind: 'refused'; readonly reason: 'url_invalid' | 'scheme_forbidden' | 'credentials_in_url' | 'host_invalid' | 'port_forbidden' | 'address_forbidden' }
  | { readonly kind: 'network'; readonly reason: string };

const MAX_READ_BYTES = 4096;
const MAX_RETRY_AFTER_MS = 3_600_000;

/** Retry-After as seconds or an HTTP date; null when absent or unreadable. Bounded to one hour. */
export function retryAfterMs(value: string | undefined, nowMs: number): number | null {
  if (value === undefined) return null;
  const text = value.trim();
  let ms: number;
  if (/^\d{1,10}$/.test(text)) ms = Number(text) * 1000;
  else {
    const at = Date.parse(text);
    if (!Number.isFinite(at)) return null;
    ms = Math.max(0, at - nowMs);
  }
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

function codeOf(error: unknown): string {
  if (error instanceof Error) {
    const code: unknown = Reflect.get(error, 'code');
    return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : error.name;
  }
  return 'unknown';
}

type Resolved = { readonly ok: true; readonly address: string; readonly family: 4 | 6 } | { readonly ok: false; readonly outcome: HttpOutcome };

async function resolve(settings: WebhookHttpSettings, name: string, signal: AbortSignal): Promise<Resolved> {
  const answers: { address: string; family: 4 | 6 }[] = [];
  let lastError = 'dns_failed';
  for (const family of settings.families) {
    try {
      const texts = await settings.dns.query({ name, type: family === 4 ? 'A' : 'AAAA', server: null, timeoutMs: settings.timeoutMs, signal });
      for (const text of texts.slice(0, 64)) {
        const ip = parseIp(text);
        if (ip === null || !NetworkPolicy.allowsAddress(settings.policy, ip)) return { ok: false, outcome: { kind: 'refused', reason: 'address_forbidden' } };
        answers.push({ address: ip.text, family: ip.family });
      }
    } catch (error) {
      lastError = `dns.${codeOf(error)}`;
    }
  }
  const first = answers[0];
  return first === undefined ? { ok: false, outcome: { kind: 'network', reason: lastError } } : { ok: true, ...first };
}

export async function postJson(
  settings: WebhookHttpSettings,
  target: string,
  headers: Readonly<Record<string, string>>,
  body: string,
  signal: AbortSignal,
): Promise<HttpOutcome> {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return { kind: 'refused', reason: 'url_invalid' };
  }
  const scheme = settings.schemes.find((allowed) => allowed === url.protocol);
  if (scheme === undefined) return { kind: 'refused', reason: 'scheme_forbidden' };
  if (url.username !== '' || url.password !== '') return { kind: 'refused', reason: 'credentials_in_url' };
  const host = parseHost(url.hostname);
  if (host === null) return { kind: 'refused', reason: 'host_invalid' };
  const port = url.port === '' ? (scheme === 'https:' ? 443 : 80) : Number(url.port);
  if (!NetworkPolicy.allowsPort(settings.policy, port)) return { kind: 'refused', reason: 'port_forbidden' };
  const stop = AbortSignal.any([signal, AbortSignal.timeout(settings.timeoutMs)]);
  let address: string;
  let family: 4 | 6;
  if (host.kind === 'ip') {
    if (!NetworkPolicy.allowsAddress(settings.policy, host.ip) || !settings.families.includes(host.ip.family)) {
      return { kind: 'refused', reason: 'address_forbidden' };
    }
    ({ text: address, family } = host.ip);
  } else {
    const resolved = await resolve(settings, host.name, stop);
    if (!resolved.ok) return resolved.outcome;
    ({ address, family } = resolved);
  }
  const options: https.RequestOptions = {
    host: address,
    family,
    port,
    method: 'POST',
    path: `${url.pathname}${url.search}`,
    headers: { ...headers, host: url.host, 'content-length': String(Buffer.byteLength(body, 'utf8')), connection: 'close' },
    agent: false,
    signal: stop,
    // the address is checked; a second resolution would connect to something unchecked
    lookup: (_name, _options, callback) => callback(Object.assign(new Error('second resolution'), { code: 'ERR_SECOND_RESOLUTION' }), '', 0),
    ...(scheme === 'https:'
      ? { servername: host.kind === 'name' ? host.name : '', minVersion: 'TLSv1.2' as const, ...(settings.ca === undefined ? {} : { ca: [...settings.ca] }) }
      : {}),
  };
  return new Promise<HttpOutcome>((done) => {
    const request = (scheme === 'https:' ? https : http).request(options, (response) => {
      let read = 0;
      const finish = (): void =>
        done({ kind: 'response', status: response.statusCode ?? 0, retryAfterMs: retryAfterMs(firstHeader(response.headers['retry-after']), Date.now()) });
      response.on('data', (chunk: Buffer) => {
        read += chunk.length;
        if (read > MAX_READ_BYTES) {
          response.destroy();
          finish();
        }
      });
      response.on('end', finish);
      response.on('error', finish);
      // aborted mid-body (the timeout): what was read is enough, the status is known
      response.on('close', finish);
    });
    request.on('error', (error: Error) => done({ kind: 'network', reason: stop.aborted ? 'timeout' : codeOf(error) }));
    request.end(body);
  });
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
