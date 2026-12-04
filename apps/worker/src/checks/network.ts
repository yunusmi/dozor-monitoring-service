// Which address a data or infrastructure check (postgres, redis, rabbitmq, kafka, k8s, node) may connect to from the cloud. The HTTP,
// SSL, DNS and TCP checkers apply the same policy themselves (ProbeEnv).
//
// Names are resolved by c-ares (the transport of the cloud checkers): no hosts file and no search domains of the machine, so a short
// name never becomes a name of the cloud's own network. Every answer must pass the policy; with `hideForbiddenNames` a name that
// points at a forbidden address looks exactly like a name that does not exist.
import { createNetworkPolicy, type DnsTransport, NetworkPolicy, nodeDnsTransport, parseIp } from '@dozor/checkers/cloud';
import type { NetworkProfile } from './rules.ts';

export type DialReason = 'not_found' | 'resolver_broken' | 'denied';
export type GateDecision = { readonly ok: true; readonly address: string } | { readonly ok: false; readonly reason: DialReason };

/** c-ares answers that mean: this name has no such record. Everything else is a resolver that did not answer. */
const NOT_FOUND: ReadonlySet<string> = new Set(['ENOTFOUND', 'ENODATA', 'NOTFOUND', 'NODATA', 'ENONAME']);
const MAX_ADDRESSES = 64;
const RESOLVE_TIMEOUT_MS = 5_000;

const codeOf = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : '';

export class CloudGate {
  readonly policy: NetworkPolicy;
  readonly #hide: boolean;
  readonly #dns: DnsTransport;

  constructor(profile: NetworkProfile, dns: DnsTransport = nodeDnsTransport) {
    this.policy = createNetworkPolicy(profile.policy);
    this.#hide = profile.hideForbiddenNames;
    this.#dns = dns;
  }

  /** An allowed address of `host`, or the reason there is none. Never throws. */
  async decide(host: string, port: number, signal: AbortSignal): Promise<GateDecision> {
    if (!NetworkPolicy.allowsPort(this.policy, port)) return { ok: false, reason: 'denied' };
    const bare = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const literal = parseIp(bare);
    if (literal !== null) {
      return NetworkPolicy.allowsAddress(this.policy, literal) ? { ok: true, address: literal.text } : { ok: false, reason: 'denied' };
    }
    const answers = await Promise.all(
      (['A', 'AAAA'] as const).map((type) =>
        this.#dns.query({ name: bare, type, server: null, timeoutMs: RESOLVE_TIMEOUT_MS, signal }).then(
          (texts) => ({ ok: true as const, texts }),
          (error: unknown) => ({ ok: false as const, code: codeOf(error) }),
        ),
      ),
    );
    const texts = answers.flatMap((answer) => (answer.ok ? answer.texts : [])).slice(0, MAX_ADDRESSES);
    if (texts.length === 0) {
      const broken = answers.some((answer) => !answer.ok && !NOT_FOUND.has(answer.code));
      return { ok: false, reason: broken ? 'resolver_broken' : 'not_found' };
    }
    // Every address of the answer must be allowed: a name that also points inside would let the target choose where we connect.
    const addresses = texts.map((text) => parseIp(text));
    if (addresses.some((ip) => ip === null || !NetworkPolicy.allowsAddress(this.policy, ip))) {
      return { ok: false, reason: this.#hide ? 'not_found' : 'denied' };
    }
    const first = addresses[0];
    return first === null || first === undefined ? { ok: false, reason: 'not_found' } : { ok: true, address: first.text };
  }
}
