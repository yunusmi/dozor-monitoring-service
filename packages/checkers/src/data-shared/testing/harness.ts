// Test code: raw servers, child processes and small helpers shared by the tests of the three checkers.
import { execFile } from 'node:child_process';
import { createServer, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';

export interface RawServer {
  readonly port: number;
  readonly connections: () => number;
  readonly open: () => number;
  // Bytes received from all clients so far.
  readonly received: () => Buffer;
  close(): Promise<void>;
}

export async function rawServer(handle: (socket: Socket) => void): Promise<RawServer> {
  const sockets = new Set<Socket>();
  const chunks: Buffer[] = [];
  let connections = 0;
  // allowHalfOpen: a peer that only ends its half does not count as closed, so a client that does not destroy is seen
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    handle(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    port: address.port,
    connections: () => connections,
    open: () => sockets.size,
    received: () => Buffer.concat(chunks),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// A port nobody listens on.
export async function closedPort(): Promise<number> {
  const server = await rawServer(() => undefined);
  await server.close();
  return server.port;
}

export async function settled(done: () => boolean): Promise<void> {
  for (let i = 0; i < 150 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
}

// Timers and sockets of this process right now. A checker that returned must not have left any of its own.
export function activeResources(): Record<string, number> {
  const out: Record<string, number> = { Timeout: 0, TCPSocketWrap: 0, TLSWrap: 0, TCPConnectWrap: 0 };
  for (const name of process.getActiveResourcesInfo()) if (name in out) out[name] = (out[name] ?? 0) + 1;
  return out;
}

export interface ChildOutcome {
  readonly killed: boolean;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

// Runs a TypeScript file in a process of its own. The deadline is enforced from outside, so that a synchronous loop in the child
// cannot hide. The child gets an empty environment plus `env` (Windows needs SystemRoot for sockets).
export function runChild(file: URL, args: readonly string[], deadlineMs: number, env: Readonly<Record<string, string>> = {}): Promise<ChildOutcome> {
  return new Promise((resolve) => {
    const base = process.env['SystemRoot'] === undefined ? {} : { SystemRoot: process.env['SystemRoot'] };
    execFile(
      process.execPath,
      ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', fileURLToPath(file), ...args],
      { timeout: deadlineMs, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024, env: { ...base, ...env } },
      (error, stdout, stderr) => {
        resolve({ killed: error?.killed === true, code: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout, stderr });
      },
    );
  });
}

export interface HostileReport {
  readonly cases: number;
  readonly codes: Readonly<Record<string, number>>;
  readonly passed: readonly string[];
  readonly maxLagMs: number;
  readonly slowestMs: number;
  readonly leaked: number;
  readonly rssGrowthMiB: number;
  readonly resources: readonly string[];
}

function asReport(value: unknown): HostileReport {
  const read = (key: string): unknown => (typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined);
  const number = (key: string): number => {
    const found = read(key);
    if (typeof found !== 'number') throw new Error(`hostile report: no ${key}`);
    return found;
  };
  const strings = (key: string): string[] => {
    const found = read(key);
    if (!Array.isArray(found)) throw new Error(`hostile report: no ${key}`);
    return found.map(String);
  };
  const codes = read('codes');
  if (typeof codes !== 'object' || codes === null) throw new Error('hostile report: no codes');
  return {
    cases: number('cases'),
    codes: Object.fromEntries(Object.entries(codes).map(([code, count]) => [code, Number(count)])),
    passed: strings('passed'),
    maxLagMs: number('maxLagMs'),
    slowestMs: number('slowestMs'),
    leaked: number('leaked'),
    rssGrowthMiB: number('rssGrowthMiB'),
    resources: strings('resources'),
  };
}

// The outcome of the fuzz of one checker. Fails with the name of the case when the child died, hung or was killed.
export async function runHostile(checker: 'postgres' | 'redis' | 'rabbitmq', seed: number, deadlineMs: number): Promise<HostileReport> {
  const outcome = await runChild(new URL('./hostile-child.ts', import.meta.url), [checker, String(seed)], deadlineMs);
  const lines = outcome.stdout.split('\n');
  const result = lines.find((line) => line.startsWith('RESULT '));
  if (result === undefined || outcome.code !== 0) {
    const last = lines.filter((line) => line.startsWith('CASE ')).at(-1) ?? 'none';
    const fatal = lines.find((line) => line.startsWith('FATAL ')) ?? '';
    throw new Error(`hostile ${checker}, seed ${seed}: ${outcome.killed ? 'killed at the deadline' : `exit ${String(outcome.code)}`}; last ${last}; ${fatal} ${outcome.stderr.slice(0, 500)}`);
  }
  return asReport(JSON.parse(result.slice('RESULT '.length)));
}
