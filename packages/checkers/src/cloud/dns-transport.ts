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

// c-ares, a resolver object per query: no shared cache and sockets between customers, no hosts file, no search domains.
export const nodeDnsTransport: DnsTransport = {
  query: async ({ name, type, server, timeoutMs, signal }) => {
    const resolver = new Resolver({ timeout: Math.max(50, Math.floor(timeoutMs / 3)), tries: 3 });
    if (server !== null) {
      resolver.setServers([`${server.address.includes(':') ? `[${server.address}]` : server.address}:${server.port}`]);
    }
    const cancel = (): void => resolver.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      // a dot at the end: the name is complete, nothing may be appended to it
      return await ask(resolver, `${name}.`, type);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  },
};
