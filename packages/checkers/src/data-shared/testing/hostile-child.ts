// Test code, entry point of a child process: `node --experimental-strip-types hostile-child.ts <checker> <seed> [filter]`.
// Runs every hostile case against the real checker over loopback sockets and reports one JSON line at the end. The parent
// kills the process when it does not finish in time (a synchronous loop), so the name of a case is printed before it starts.
import { createServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { runPostgres } from '../../postgres/index.ts';
import { runRabbit } from '../../rabbitmq/index.ts';
import { runRedis } from '../../redis/index.ts';
import { HOSTILE_PASSWORD, postgresCases, rabbitCases, redisCases, type HostileCase, type Reply } from './hostile-cases.ts';
import { POSTGRES_OPTIONS, RABBIT_OPTIONS, REDIS_OPTIONS } from './options.ts';

const [, , checker = '', seedText = '', filter = ''] = process.argv;
const seed = Number(seedText);
const CASE_TIMEOUT_MS = 2000;
// A server that has sent something bad and hears nothing more ends the connection, so that a stalled client does not wait. The
// client lives in the same process: after a pause for the sockets, a fixed number of rounds through the thread pool (SCRAM is
// computed there) and the event loop lets it finish whatever it still has to do, however slow the machine is.
const IDLE_MS = 25;
const IDLE_ROUNDS = 16;

async function letClientFinish(): Promise<void> {
  for (let round = 0; round < IDLE_ROUNDS; round += 1) {
    // four jobs for the four threads: they end after the jobs that were queued before them
    await Promise.all(Array.from({ length: 4 }, () => globalThis.crypto.subtle.digest('SHA-256', Buffer.alloc(1))));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

function fatal(kind: string, reason: unknown): void {
  say(`FATAL ${kind}: ${reason instanceof Error ? (reason.stack ?? reason.message) : 'not an error'}`);
  process.exit(3);
}
process.on('uncaughtException', (error) => fatal('uncaughtException', error));
process.on('unhandledRejection', (reason) => fatal('unhandledRejection', reason));

let current: HostileCase | null = null;
let replies: readonly Reply[] = [];
let step = 0;
const open = new Set<Socket>();

function serve(socket: Socket): void {
  open.add(socket);
  socket.on('close', () => open.delete(socket));
  socket.on('error', () => undefined);
  socket.setNoDelay(true);
  let idle: NodeJS.Timeout | undefined;
  socket.on('close', () => clearTimeout(idle));
  socket.on('data', (received: Buffer) => {
    clearTimeout(idle);
    const active = current;
    if (active === null) return;
    const scriptedReply = replies[step];
    const reply = typeof scriptedReply === 'function' ? scriptedReply(received) : scriptedReply;
    step += 1;
    if (reply === undefined) {
      if (active.ending === 'close') socket.end();
      return;
    }
    const last = step >= replies.length;
    if (last && active.ending === 'drip') {
      for (let i = 0; i < reply.length; i += 1) socket.write(reply.subarray(i, i + 1));
      socket.end();
      return;
    }
    socket.write(reply);
    if (active.ending === 'close') {
      if (last) socket.end();
      else {
        const asked = step;
        idle = setTimeout(() => {
          void letClientFinish().then(() => {
            // still the same case, and the client has not said anything in the meantime
            if (current === active && step === asked) socket.end();
          });
        }, IDLE_MS);
      }
    }
  });
}

const server = createServer({ allowHalfOpen: false }, serve);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address: AddressInfo | string | null = server.address();
if (address === null || typeof address === 'string') throw new Error('no port');
const port = address.port;

const base = { dial: () => Promise.resolve({ ok: true as const, address: '127.0.0.1' }), clock: { now: () => Date.now() }, timeoutMs: CASE_TIMEOUT_MS };

async function runOne(item: HostileCase): Promise<{ ok: boolean; code: string }> {
  if (checker === 'postgres') {
    const r = await runPostgres({ host: '127.0.0.1', port, db: 'app', user: 'dozor', password: { secret: 'pg' }, ssl: false, reject_unauthorized: true }, { password: HOSTILE_PASSWORD }, { ...POSTGRES_OPTIONS, ...base });
    return { ok: r.ok, code: r.error?.code ?? 'ok' };
  }
  if (checker === 'redis') {
    const r = await runRedis({ host: '127.0.0.1', port, tls: false, ...(item.password ? { password: { secret: 'r' } } : {}) }, { password: HOSTILE_PASSWORD }, { ...REDIS_OPTIONS, ...base });
    return { ok: r.ok, code: r.error?.code ?? 'ok' };
  }
  const r = await runRabbit(
    { mgmt_url: `http://127.0.0.1:${port}`, auth: { secret: 'mq' }, vhost: '/', queues: '*', max_ready: 1000, no_consumers_s: 120 },
    { auth: { username: 'monitor', password: HOSTILE_PASSWORD } },
    { ...RABBIT_OPTIONS, ...base },
  );
  return { ok: r.ok, code: r.error?.code ?? 'ok' };
}

const all = checker === 'postgres' ? postgresCases(seed) : checker === 'redis' ? redisCases(seed) : rabbitCases(seed);
const cases = all.filter((c) => c.name.includes(filter));

let maxLagMs = 0;
let lastTick = performance.now();
const lag = setInterval(() => {
  const now = performance.now();
  maxLagMs = Math.max(maxLagMs, now - lastTick - 10);
  lastTick = now;
}, 10);

const rssBefore = process.memoryUsage().rss;
let rssPeak = rssBefore;
const codes: Record<string, number> = {};
const passed: string[] = [];
let slowestMs = 0;
let leaked = 0;
for (const item of cases) {
  current = item;
  replies = item.replies();
  step = 0;
  say(`CASE ${item.name}`);
  const started = performance.now();
  const result = await runOne(item);
  slowestMs = Math.max(slowestMs, performance.now() - started);
  rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
  codes[result.code] = (codes[result.code] ?? 0) + 1;
  if (result.ok) passed.push(item.name);
  // the checker destroyed its socket, so the server side must close by itself
  const until = performance.now() + 1500;
  while (open.size > 0 && performance.now() < until) await new Promise<void>((resolve) => setImmediate(resolve));
  if (open.size > 0) {
    leaked += 1;
    for (const s of open) s.destroy();
  }
}
// late callbacks of the drivers get a chance to misbehave before the verdict
await new Promise<void>((resolve) => setTimeout(resolve, 300));
clearInterval(lag);
await new Promise<void>((resolve) => server.close(() => resolve()));
say(`RESULT ${JSON.stringify({ cases: cases.length, codes, passed, maxLagMs: Math.round(maxLagMs), slowestMs: Math.round(slowestMs), leaked, rssGrowthMiB: Math.round((rssPeak - rssBefore) / 1048576), resources: process.getActiveResourcesInfo() })}`);
