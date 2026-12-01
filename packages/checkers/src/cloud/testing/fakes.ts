// Local servers and fakes: the tests need no internet and no names of the machine.
import { getEventListeners } from 'node:events';
import { type Server, type Socket, createServer } from 'node:net';
import { type Clock, systemClock } from '../clock.ts';
import { type Dialer, type DialTarget, nodeDialer } from '../dialer.ts';
import type { DnsQuery, DnsTransport } from '../dns-transport.ts';
import { type NetworkPolicySpec, createNetworkPolicy } from '../policy.ts';
import type { HttpCheckOptions } from '../http.ts';
import type { ProbeEnv } from '../types.ts';

export const PUBLIC: NetworkPolicySpec = { addresses: { kind: 'public_only' }, denyCidrs: [], ports: 'any' };
export const LOCAL: NetworkPolicySpec = { addresses: { kind: 'allow_list', cidrs: ['127.0.0.0/8', '::1/128'] }, denyCidrs: [], ports: 'any' };

export const HTTP_OPTIONS: HttpCheckOptions = {
  timeoutMs: 3000,
  rules: { statusForms: 'single', looseTextEquality: false, jsonPathWithoutEquals: 'reject', maxMsBound: 'inclusive' },
  redirects: { mode: 'none' },
  body: { maxBytes: 64 * 1024, maxDecodedBytes: 128 * 1024, onExceeded: 'truncate' },
  previewMaxChars: 1000,
  latencyEnds: 'body',
  userAgent: 'DozorTest/1',
  maxHeaderChars: 8192,
  minTlsVersion: 'TLSv1.2',
  // the form of the address only: the tests use plain http and addresses
  url: { via: 'agent', allowUnderscoreHosts: true },
};

// A public address the fake dialer leads to a local server.
export const WWW = '93.184.215.14';
export const OTHER = '151.101.1.140';

export class CodeError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`${code} with details nobody may see: 10.1.2.3`);
    this.code = code;
  }
}

type Answer = readonly string[] | string;

// `A name` -> answers, or a code to reject with. A list of answers is used up one by one (rebinding); the last one stays.
export class FakeDns implements DnsTransport {
  readonly queries: DnsQuery[] = [];
  readonly #zone: Map<string, Answer[]>;
  constructor(zone: Readonly<Record<string, Answer | { readonly sequence: readonly Answer[] }>>) {
    this.#zone = new Map(
      Object.entries(zone).map(([key, value]) => [key, typeof value === 'object' && 'sequence' in value ? [...value.sequence] : [value]]),
    );
  }

  readonly query = (query: DnsQuery): Promise<readonly string[]> => {
    this.queries.push(query);
    const list = this.#zone.get(`${query.type} ${query.name}`);
    const answer = list === undefined ? 'ENOTFOUND' : list.length > 1 ? list.shift() : list[0];
    return typeof answer === 'object' ? Promise.resolve(answer) : Promise.reject(new CodeError(answer ?? 'ENOTFOUND'));
  };

  count(type: string, name: string): number {
    return this.queries.filter((q) => q.type === type && q.name === name).length;
  }
}

// Leads a checked address to a local port. Everything else is recorded and refused: no test may reach the network.
export class MapDialer implements Dialer {
  readonly dialled: string[] = [];
  readonly sockets: Socket[] = [];
  readonly #map: Readonly<Record<string, number>>;
  constructor(map: Readonly<Record<string, number>>) {
    this.#map = map;
  }

  readonly dial = async (target: DialTarget): Promise<Socket> => {
    const key = `${target.address}:${target.port}`;
    this.dialled.push(key);
    const port = this.#map[key];
    if (port === undefined) throw new CodeError('ECONNREFUSED');
    const socket = await nodeDialer.dial({ address: '127.0.0.1', family: 4, port, signal: target.signal });
    this.sockets.push(socket);
    return socket;
  };
}

export class ManualClock implements Clock {
  now = 1_000_000;
  epoch = Date.UTC(2026, 11, 1);
  readonly #timers = new Set<{ readonly at: number; readonly fn: () => void }>();
  readonly epochMs = (): number => this.epoch;
  readonly monotonicMs = (): number => this.now;
  readonly startTimer = (ms: number, fn: () => void): (() => void) => {
    const timer = { at: this.now + ms, fn };
    this.#timers.add(timer);
    return () => void this.#timers.delete(timer);
  };

  advance(ms: number): void {
    this.now += ms;
    for (const timer of [...this.#timers]) {
      if (timer.at <= this.now && this.#timers.delete(timer)) timer.fn();
    }
  }

  get pendingTimers(): number {
    return this.#timers.size;
  }
}

export function makeEnv(overrides: Partial<ProbeEnv> = {}): ProbeEnv {
  return {
    clock: systemClock,
    dns: new FakeDns({}),
    dialer: nodeDialer,
    policy: createNetworkPolicy(PUBLIC),
    families: [4, 6],
    hideForbiddenNames: false,
    trust: { kind: 'system' },
    ...overrides,
  };
}

// Counts the listeners that are still attached to a signal.
export function countedSignal(): { readonly signal: AbortSignal; readonly attached: () => number } {
  const { signal } = new AbortController();
  return { signal, attached: () => getEventListeners(signal, 'abort').length };
}

const running: { readonly server: Server; readonly sockets: Set<Socket> }[] = [];

// Starts any net.Server (also http, https, tls) on a free local port; stopServers() ends all of them.
export function listen(server: Server, host = '127.0.0.1'): Promise<number> {
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined); // the checker hangs up whenever it has seen enough
    socket.on('close', () => sockets.delete(socket));
  });
  running.push({ server, sockets });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (address === null || typeof address === 'string') reject(new Error('no port'));
      else resolve(address.port);
    });
  });
}

export const listenRaw = (onConnection: (socket: Socket) => void): Promise<number> => listen(createServer(onConnection));

export const openConnections = (): number => running.reduce((sum, { sockets }) => sum + sockets.size, 0);

export async function stopServers(): Promise<void> {
  await Promise.all(
    running.splice(0).map(
      ({ server, sockets }) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          for (const socket of sockets) socket.destroy();
        }),
    ),
  );
}

export async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const until = performance.now() + 3000;
  while (!condition()) {
    if (performance.now() > until) throw new Error(`timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
