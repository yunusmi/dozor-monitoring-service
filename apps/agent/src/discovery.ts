// Discovery, only with the consent of the customer (DOZOR_DISCOVERY=consent and the networks in DOZOR_DISCOVERY_CIDRS).
//
// What it does: for every IPv4 address of the named networks that the network policy of the agent also allows, it opens a
// TCP connection to each of the standard ports below and closes it as soon as it is established. It sends no byte and reads
// none: it learns only that something accepts connections on that port. The list of open host:port pairs with the kind the
// port usually means goes to Dozor as discover.result; the customer decides what becomes a check. Without the consent nothing
// is scanned and nothing is sent.
import { connect } from 'node:net';
import { NetworkPolicy, parseCidr, parseIp } from '@dozor/checkers/cloud';
import type { DiscoveredItem } from '@dozor/contracts/agent-protocol';
import type { z } from 'zod';

export type Discovered = z.infer<typeof DiscoveredItem>;

/** The standard ports and the kind of service each usually is. */
export const DISCOVERY_PORTS: readonly { readonly port: number; readonly kind: Discovered['kind'] }[] = Object.freeze([
  { port: 5432, kind: 'postgres' },
  { port: 6379, kind: 'redis' },
  { port: 5672, kind: 'rabbitmq' },
  { port: 15672, kind: 'rabbitmq' },
  { port: 9092, kind: 'kafka' },
  { port: 6443, kind: 'k8s' },
  { port: 9100, kind: 'server' },
  { port: 80, kind: 'http' },
  { port: 443, kind: 'http' },
  { port: 8080, kind: 'http' },
]);

/** The contract takes at most 1000 items. */
export const MAX_DISCOVERED = 1000;

export type Probe = (address: string, port: number, timeoutMs: number, signal: AbortSignal) => Promise<boolean>;

/** Connects and closes at once; nothing is written, nothing is read. */
export const tcpProbe: Probe = (address, port, timeoutMs, signal) =>
  new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const socket = connect({ host: address, port, autoSelectFamily: false });
    let done = false;
    const finish = (open: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(open);
    };
    const onAbort = (): void => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    // no data is expected and none is read
    socket.pause();
  });

export interface DiscoveryOptions {
  readonly cidrs: readonly string[];
  readonly policy: NetworkPolicy;
  readonly signal: AbortSignal;
  readonly ports?: readonly { readonly port: number; readonly kind: Discovered['kind'] }[];
  readonly probe?: Probe;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
}

/** The IPv4 host addresses of a network (without network and broadcast address when there are such). */
export function* hostsOf(cidrText: string): Generator<string> {
  const cidr = parseCidr(cidrText);
  if (cidr === null || cidr.family !== 4) return;
  const size = 2 ** (32 - cidr.prefix);
  const base = Number(cidr.value);
  const [first, last] = size > 2 ? [1, size - 2] : [0, size - 1];
  for (let i = first; i <= last; i += 1) {
    const n = base + i;
    yield `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
  }
}

export async function discover(options: DiscoveryOptions): Promise<readonly Discovered[]> {
  const ports = options.ports ?? DISCOVERY_PORTS;
  const probe = options.probe ?? tcpProbe;
  const timeoutMs = options.timeoutMs ?? 1000;
  const found: Discovered[] = [];
  const jobs: { address: string; port: number; kind: Discovered['kind'] }[] = [];
  for (const cidr of options.cidrs) {
    for (const address of hostsOf(cidr)) {
      const ip = parseIp(address);
      // consent covers the networks; the policy of the agent still decides every address
      if (ip === null || !NetworkPolicy.allowsAddress(options.policy, ip)) continue;
      for (const { port, kind } of ports) if (NetworkPolicy.allowsPort(options.policy, port)) jobs.push({ address, port, kind });
    }
  }
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length && !options.signal.aborted && found.length < MAX_DISCOVERED) {
      const job = jobs[next];
      next += 1;
      if (job === undefined) return;
      if (await probe(job.address, job.port, timeoutMs, options.signal)) found.push({ kind: job.kind, host: job.address, port: job.port });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 32) }, worker));
  return found.slice(0, MAX_DISCOVERED).sort((a, b) => (a.host === b.host ? a.port - b.port : a.host < b.host ? -1 : 1));
}
