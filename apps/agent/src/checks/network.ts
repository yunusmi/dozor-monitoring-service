// Which address a check may connect to, and why not. The policy is the customer's own list of networks (DOZOR_ALLOW_CIDRS,
// DOZOR_DENY_CIDRS) as a NetworkPolicy of @dozor/checkers; names are resolved by the resolver of the machine, which knows the
// hosts file and the search domains of the customer's network.
//
// Every decision carries a reason (T-018, T-072 N2): not_found (the name does not exist), resolver_broken (the resolver gave no
// answer), denied (the policy refuses the port or every address). The checkers only see an address, a refusal or a failure;
// the reason is recorded for the result.
import { lookup } from 'node:dns/promises';
import { createNetworkPolicy, NetworkPolicy, parseIp } from '@dozor/checkers/cloud';

export type DialReason = 'not_found' | 'resolver_broken' | 'denied';
export type AgentDialDecision = { readonly ok: true; readonly address: string } | { readonly ok: false; readonly reason: DialReason };

/** Resolves a name to addresses; rejects with an error that has a `code` (getaddrinfo). */
export type Resolve = (host: string, signal: AbortSignal) => Promise<readonly string[]>;

/** getaddrinfo answers that mean: this name does not exist. Everything else is a resolver that did not answer. */
const NOT_FOUND: ReadonlySet<string> = new Set(['ENOTFOUND', 'ENODATA', 'EAI_NONAME', 'EAI_NODATA']);

const MAX_ADDRESSES = 64;

export const systemResolve: Resolve = async (host, signal) => {
  const answer = lookup(host, { all: true, verbatim: true });
  // getaddrinfo cannot be cancelled; the run stops waiting for it
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(Object.assign(new Error('aborted'), { code: 'ECANCELLED' }));
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ECANCELLED' })), { once: true });
  });
  answer.catch(() => undefined);
  aborted.catch(() => undefined);
  const found = await Promise.race([answer, aborted]);
  return found.slice(0, MAX_ADDRESSES).map((entry) => entry.address);
};

export function agentPolicy(allowCidrs: readonly string[], denyCidrs: readonly string[]): NetworkPolicy {
  return createNetworkPolicy({ addresses: { kind: 'allow_list', cidrs: [...allowCidrs] }, denyCidrs: [...denyCidrs], ports: 'any' });
}

const codeOf = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : '';

export class AddressGate {
  constructor(
    readonly policy: NetworkPolicy,
    private readonly resolve: Resolve = systemResolve,
  ) {}

  /** An allowed address of `host`, or the reason there is none. Never throws. */
  async decide(host: string, port: number, signal: AbortSignal): Promise<AgentDialDecision> {
    if (!NetworkPolicy.allowsPort(this.policy, port)) return { ok: false, reason: 'denied' };
    const bare = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const literal = parseIp(bare);
    if (literal !== null) return NetworkPolicy.allowsAddress(this.policy, literal) ? { ok: true, address: literal.text } : { ok: false, reason: 'denied' };
    let addresses: readonly string[];
    try {
      addresses = await this.resolve(bare, signal);
    } catch (error) {
      return { ok: false, reason: NOT_FOUND.has(codeOf(error)) ? 'not_found' : 'resolver_broken' };
    }
    if (addresses.length === 0) return { ok: false, reason: 'not_found' };
    // The first allowed address in the order of the resolver. Others of the answer (an IPv6 address outside the listed
    // networks, say) do not refuse the name: the customer named the networks, and only those are ever connected to.
    for (const text of addresses) {
      const ip = parseIp(text);
      if (ip !== null && NetworkPolicy.allowsAddress(this.policy, ip)) return { ok: true, address: ip.text };
    }
    return { ok: false, reason: 'denied' };
  }
}
