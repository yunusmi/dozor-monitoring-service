import { Resolver } from 'node:dns/promises';

export const DNS_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT'] as const;
export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number];

export interface DnsServer {
  // always an address that has passed the policy, never a name
  readonly address: string;
  readonly port: number;
}

export interface DnsQuery {
  readonly name: string;
  readonly type: DnsRecordType;
  // null: the resolvers of the machine
  readonly server: DnsServer | null;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface DnsTransport {
  // Rejects with an error that has a c-ares `code`. MX answers are "10 mail.example.org", TXT chunks are joined.
  readonly query: (query: DnsQuery) => Promise<readonly string[]>;
}

async function ask(resolver: Resolver, name: string, type: DnsRecordType): Promise<string[]> {
  switch (type) {
    case 'A':
      return resolver.resolve4(name);
    case 'AAAA':
      return resolver.resolve6(name);
    case 'CNAME':
      return resolver.resolveCname(name);
    case 'NS':
      return resolver.resolveNs(name);
    case 'MX':
      return (await resolver.resolveMx(name)).map((mx) => `${mx.priority} ${mx.exchange}`);
    case 'TXT':
      return (await resolver.resolveTxt(name)).map((chunks) => chunks.join(''));
  }
}

/** Tries of c-ares per query. c-ares doubles the wait of each retry, so the tries take 1 + 2 + 4 = 7 times the first wait. */
export const DNS_TRIES = 3;
const TRY_WAITS = 7;
const MIN_TRY_MS = 50;

const timeoutError = (): Error => Object.assign(new Error('DNS query timed out'), { code: 'ETIMEOUT' });

/**
 * The first wait of c-ares for a query of `timeoutMs`: the tries with their doubling fit into the time of the query (a silent server
 * does not hold a query beyond it, so the next resolver of a list still has its share), at least MIN_TRY_MS.
 */
export const firstTryMs = (timeoutMs: number): number => Math.max(MIN_TRY_MS, Math.floor(timeoutMs / TRY_WAITS));

// c-ares, a resolver object per query: no shared cache and sockets between customers, no hosts file, no search domains. A query
// ends at its `timeoutMs` whatever c-ares does (ETIMEOUT), and at once when `signal` aborts (ECANCELLED).
export const nodeDnsTransport: DnsTransport = {
  query: async ({ name, type, server, timeoutMs, signal }) => {
    // `>= 1` is false for NaN too: a malformed time asks nobody
    if (!(timeoutMs >= 1)) throw timeoutError();
    if (signal.aborted) throw Object.assign(new Error('DNS query cancelled'), { code: 'ECANCELLED' });
    const resolver = new Resolver({ timeout: firstTryMs(timeoutMs), tries: DNS_TRIES });
    if (server !== null) {
      resolver.setServers([`${server.address.includes(':') ? `[${server.address}]` : server.address}:${server.port}`]);
    }
    const cancel = (): void => resolver.cancel();
    let late = false;
    const deadline = setTimeout(() => {
      late = true;
      resolver.cancel();
    }, timeoutMs);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      // a dot at the end: the name is complete, nothing may be appended to it
      return await ask(resolver, `${name}.`, type);
    } catch (error) {
      // cancelled by the deadline, not by the caller: a time-out, which lets a list of resolvers ask the next one
      if (late && !signal.aborted) throw timeoutError();
      throw error;
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener('abort', cancel);
    }
  },
};
