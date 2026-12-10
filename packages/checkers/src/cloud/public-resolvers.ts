// Where the cloud resolves a name a customer gave (T-203, shared since T-355): through PUBLIC resolvers the operator lists, never the
// resolver of the machine (it knows internal names, answers split horizon, and its timing tells which internal names exist), and
// never to Dozor's own addresses (the deny list). One implementation for every place a user-given name is resolved from the cloud:
// test runs and URL imports of the API, channel tests, the domains verifier, the cloud checks of the worker, the worker's domain proof
// probe and webhook deliveries.
//
// The operator settings, read from the environment (the same names in the API and the worker):
//  - CLOUD_PROBE_DENY_CIDRS: networks Dozor itself must never be asked to reach although they are public (its own public addresses,
//    its load balancers, a NAT64 prefix of its network), comma separated CIDRs, at most MAX_DENY_CIDRS. REQUIRED when
//    NODE_ENV=production (cloudProbeSettings refuses to start without it); elsewhere empty.
//  - CLOUD_PROBE_RESOLVERS: the public resolvers (`ip`, `ip:port`, `[ipv6]:port`; a bare IPv6 address means port 53), comma
//    separated, at most MAX_PROBE_RESOLVERS, tried in order. Each must be an address the cloud policy allows (public, outside
//    CLOUD_PROBE_DENY_CIDRS): a resolver of Dozor's own network would answer its internal names. Unset or empty:
//    DEFAULT_PROBE_RESOLVERS, never the resolver of the machine.
// A malformed value is a CloudProbeSettingsError; its message names the variable, never the value.
import { type DnsServer, type DnsTransport, nodeDnsTransport } from './dns-transport.ts';
import { parseCidr, parseIp } from './ip.ts';
import { createNetworkPolicy, NetworkPolicy } from './policy.ts';

type Env = Readonly<Record<string, string | undefined>>;

export const CLOUD_PROBE_ENV = { denyCidrs: 'CLOUD_PROBE_DENY_CIDRS', resolvers: 'CLOUD_PROBE_RESOLVERS' } as const;

/** The public resolvers used when CLOUD_PROBE_RESOLVERS is not set: the operator of the default resolver of DNS checks (1.1.1.1). */
export const DEFAULT_PROBE_RESOLVERS: readonly DnsServer[] = Object.freeze([
  Object.freeze({ address: '1.1.1.1', port: 53 }),
  Object.freeze({ address: '1.0.0.1', port: 53 }),
]);
export const MAX_PROBE_RESOLVERS = 4;
export const MAX_DENY_CIDRS = 256;
const MAX_SETTING_CHARS = 16_384;

/** A setting of the cloud probe that cannot be used. The message names the variable and the rule, never the value. */
export class CloudProbeSettingsError extends Error {
  override readonly name = 'CloudProbeSettingsError';
  readonly variable: string;

  constructor(variable: string, rule: string, message = `${variable}: ${rule}`) {
    super(message);
    this.variable = variable;
  }
}

export interface CloudProbeSettings {
  /** CLOUD_PROBE_DENY_CIDRS, without repeats. */
  readonly denyCidrs: readonly string[];
  /** CLOUD_PROBE_RESOLVERS, each one allowed by the cloud policy with `denyCidrs`, without repeats; never empty. */
  readonly resolvers: readonly DnsServer[];
}

const listOf = (name: string, value: string | undefined, max: number): string[] => {
  if (value === undefined || value.trim() === '') return [];
  if (value.length > MAX_SETTING_CHARS) throw new CloudProbeSettingsError(name, 'the value is too long');
  const items = value.split(',').map((item) => item.trim());
  if (items.some((item) => item === '')) throw new CloudProbeSettingsError(name, 'an empty item in the list');
  if (items.length > max) throw new CloudProbeSettingsError(name, `more than ${String(max)} items`);
  return items;
};

/** The policy of the cloud: public addresses only, never `denyCidrs`, any port (callers narrow the ports themselves). */
export const cloudPolicySpec = (denyCidrs: readonly string[]): { readonly addresses: { readonly kind: 'public_only' }; readonly denyCidrs: string[]; readonly ports: 'any' } => ({
  addresses: { kind: 'public_only' },
  denyCidrs: [...denyCidrs],
  ports: 'any',
});

/** CLOUD_PROBE_DENY_CIDRS of `env` as a list the network policy accepts (the production requirement is cloudProbeSettings'). */
export function denyCidrsFrom(env: Env): readonly string[] {
  const name = CLOUD_PROBE_ENV.denyCidrs;
  const cidrs = listOf(name, env[name], MAX_DENY_CIDRS);
  if (cidrs.some((cidr) => parseCidr(cidr) === null)) throw new CloudProbeSettingsError(name, 'not a CIDR (address/prefix)');
  // A second line: the policy parses the list again.
  try {
    createNetworkPolicy(cloudPolicySpec(cidrs));
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new CloudProbeSettingsError(name, 'the network policy refuses this value');
  }
  return Object.freeze([...new Set(cidrs)]);
}

const PORT = /^[0-9]{1,5}$/;

function resolverOf(name: string, text: string): DnsServer {
  const bracketed = /^\[([^\]]+)\](?::([^:]+))?$/.exec(text);
  const v4 = /^([^:]+):([^:]+)$/.exec(text);
  const [address, portText] = bracketed !== null ? [bracketed[1], bracketed[2]] : v4 !== null ? [v4[1], v4[2]] : [text, undefined];
  const ip = address === undefined ? null : parseIp(address);
  // `[1.2.3.4]` is not a spelling of an IPv4 address; a bare IPv6 address carries no port
  if (ip === null || (bracketed !== null && ip.family === 4)) throw new CloudProbeSettingsError(name, 'not an IP address with an optional port');
  if (portText === undefined) return Object.freeze({ address: ip.text, port: 53 });
  const port = PORT.test(portText) ? Number(portText) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new CloudProbeSettingsError(name, 'a port is 1-65535');
  return Object.freeze({ address: ip.text, port });
}

/** CLOUD_PROBE_RESOLVERS of `env`, each one judged by the cloud policy with `denyCidrs`; DEFAULT_PROBE_RESOLVERS when unset or empty. */
export function resolversFrom(env: Env, denyCidrs: readonly string[]): readonly DnsServer[] {
  const name = CLOUD_PROBE_ENV.resolvers;
  const items = listOf(name, env[name], MAX_PROBE_RESOLVERS);
  const policy = createNetworkPolicy(cloudPolicySpec(denyCidrs));
  const servers = items.length === 0 ? DEFAULT_PROBE_RESOLVERS : items.map((item) => resolverOf(name, item));
  for (const server of servers) {
    const ip = parseIp(server.address);
    if (ip === null || !NetworkPolicy.allowsAddress(policy, ip)) {
      throw new CloudProbeSettingsError(name, `a resolver must be a public address outside ${CLOUD_PROBE_ENV.denyCidrs} (not one of Dozor's own network)`);
    }
  }
  const unique = new Map(servers.map((server) => [`${server.address}|${String(server.port)}`, server] as const));
  return Object.freeze([...unique.values()]);
}

/** The settings of `env`; NODE_ENV=production without CLOUD_PROBE_DENY_CIDRS is refused (fail closed: the process does not start). */
export function cloudProbeSettings(env: Env): CloudProbeSettings {
  const denyCidrs = denyCidrsFrom(env);
  if (denyCidrs.length === 0 && env['NODE_ENV'] === 'production') {
    const name = CLOUD_PROBE_ENV.denyCidrs;
    const rule = 'required in production';
    throw new CloudProbeSettingsError(name, rule, `${name} is ${rule}: the public and load-balancer addresses of Dozor itself must be refused to everything a customer names`);
  }
  return Object.freeze({ denyCidrs, resolvers: resolversFrom(env, denyCidrs) });
}

/** Answers that end a query: another resolver would say the same, or the run is over. Anything else tries the next resolver. */
const FINAL_DNS_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'ENODATA', 'ECANCELLED', 'EBADNAME']);

const codeOf = (error: Error): string | null => {
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
};

const timedOut = (): Error => Object.assign(new Error('DNS query timed out'), { code: 'ETIMEOUT' });

/**
 * A DNS transport that never asks the resolver of the machine: a query that names no server (the addresses of a host to dial, also
 * after a redirect, a TXT proof, a resolver of a DNS check given by name) goes to `servers`, in order, within the time of the query.
 * The next one is asked only when one fails (timeout, refusal, SERVFAIL), never after a "no such name". Each attempt gets its share
 * of what is left (the rest divided by the resolvers not yet asked), so a silent resolver leaves time for the next one; a resolver
 * that fails fast leaves the rest of its share to the others. A query that names its server (a DNS check with a resolver address,
 * already judged by the policy in the checker) goes to that server unchanged.
 */
export function publicResolverTransport(
  servers: readonly DnsServer[],
  direct: DnsTransport = nodeDnsTransport,
  now: () => number = () => performance.now(),
): DnsTransport {
  if (servers.length === 0 || servers.length > MAX_PROBE_RESOLVERS) {
    throw new RangeError(`a public resolver transport needs 1 to ${String(MAX_PROBE_RESOLVERS)} resolvers`);
  }
  const list = Object.freeze(servers.map((server) => Object.freeze({ address: server.address, port: server.port })));
  return Object.freeze<DnsTransport>({
    query: async (query) => {
      if (query.server !== null) return direct.query(query);
      const started = now();
      let last: Error = timedOut();
      for (const [index, server] of list.entries()) {
        const left = Math.floor(query.timeoutMs - (now() - started));
        // `>= 1` is false for NaN too: a spent or malformed time asks nobody
        if (query.signal.aborted || !(left >= 1)) break;
        const timeoutMs = Math.max(1, Math.floor(left / (list.length - index)));
        try {
          return await direct.query({ ...query, server, timeoutMs });
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          const code = codeOf(error);
          if (query.signal.aborted || (code !== null && FINAL_DNS_CODES.has(code))) throw error;
          last = error;
        }
      }
      throw last;
    },
  });
}

/** The transport of `settings` (cloudProbeSettings): the public resolvers over c-ares (`direct`, tests give a fake). */
export const cloudDnsTransport = (settings: Pick<CloudProbeSettings, 'resolvers'>, direct: DnsTransport = nodeDnsTransport): DnsTransport =>
  publicResolverTransport(settings.resolvers, direct);

/** `extra` and the deny list of `settings` together, without repeats: a place with a deny list of its own adds Dozor's own addresses. */
export const withCloudDenyList = (extra: readonly string[], settings: Pick<CloudProbeSettings, 'denyCidrs'>): readonly string[] =>
  Object.freeze([...new Set([...extra, ...settings.denyCidrs])]);
