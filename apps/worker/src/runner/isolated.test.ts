// The isolated runner: real check threads (child.ts) against a loopback server, and the meaning of every way a thread can end.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import type { Prepared, PreparedTask } from '../checks/load.ts';
import { CLOUD_NETWORK, type NetworkProfile } from '../checks/rules.ts';
import type { CheckTask } from '../checks/task.ts';
import { IsolatedRunner, KILL_GRACE_MS } from './isolated.ts';
import { PoolClosedError, type PoolOutcome, ThreadPool } from './pool.ts';
import { type CheckerStateStore, memoryStateStore } from './state-store.ts';

const ORG = '00000000-0000-7000-8000-000000000001';
const CHECK = '00000000-0000-7000-8000-000000000002';
const ENV = '00000000-0000-7000-8000-000000000003';
const job: RunJob = {
  v: 1,
  key: `${ORG}/${CHECK}/${ENV}/fra/1000`,
  orgId: ORG,
  checkId: CHECK,
  envId: ENV,
  location: 'fra',
  kind: 'http',
  slotAt: 1000,
  expiresAt: 31_000,
  timeoutMs: 5000,
};
const never = new AbortController().signal;

const LOOPBACK: NetworkProfile = {
  policy: { addresses: { kind: 'allow_list', cidrs: ['127.0.0.1/32'] }, denyCidrs: [], ports: 'any' },
  urlVia: 'agent',
  hideForbiddenNames: false,
  dnsResolver: '127.0.0.1',
};

const loaderOf = (task: PreparedTask): { prepare: () => Promise<Prepared> } => ({ prepare: () => Promise.resolve<Prepared>({ kind: 'task', task }) });

const httpTask = (port: number, secret: string): PreparedTask => ({
  kind: 'http',
  config: { method: 'GET', path: '/health', headers: [{ k: 'Authorization', secret: 'api-token', prefix: 'Bearer ' }], expect: { status: 200 } },
  baseUrl: `http://127.0.0.1:${port}`,
  secrets: { 'api-token': secret },
  timeoutMs: 3000,
  intervalS: 30,
});

let server: Server;
let port = 0;
const seen: IncomingHttpHeaders[] = [];
let pool: ThreadPool;

beforeAll(async () => {
  server = createServer((request, response) => {
    seen.push(request.headers);
    response.statusCode = request.headers.authorization === 'Bearer s3cret' ? 200 : 401;
    response.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  pool = new ThreadPool({
    entry: new URL('./child.ts', import.meta.url),
    execArgv: ['--disable-warning=ExperimentalWarning', '--experimental-strip-types'],
    size: 2,
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
  });
});

afterAll(async () => {
  await pool.close();
  await new Promise((resolve) => server.close(resolve));
});

describe('IsolatedRunner in real check threads', () => {
  it('runs an HTTP check with the secret in its header and reads the result', async () => {
    const runner = new IsolatedRunner({ loader: loaderOf(httpTask(port, 's3cret')), pool, logger: silentLogger, network: LOOPBACK });
    const result = await runner.run(job, never);
    expect(result).toMatchObject({ outcome: 'ok', status: 200, error: null, payload: { kind: 'http', outcome: 'ok' } });
    expect(seen.at(-1)?.authorization).toBe('Bearer s3cret');
    // nothing of the secret is stored with the result
    expect(JSON.stringify(result)).not.toContain('s3cret');
  }, 60_000);

  it('a wrong answer of the target is a failure of the target', async () => {
    const runner = new IsolatedRunner({ loader: loaderOf(httpTask(port, 'other')), pool, logger: silentLogger, network: LOOPBACK });
    const result = await runner.run(job, never);
    expect(result).toMatchObject({ outcome: 'fail', status: 401, payload: { subject: 'target' } });
    expect(JSON.stringify(result)).not.toContain('other');
  }, 60_000);

  it('applies the header rule of the API: a secret with a line break is not sent (no_data, configuration)', async () => {
    const before = seen.length;
    const runner = new IsolatedRunner({ loader: loaderOf(httpTask(port, 's3cret\n')), pool, logger: silentLogger, network: LOOPBACK });
    const result = await runner.run(job, never);
    expect(result).toMatchObject({ outcome: 'no_data', payload: { code: 'config_invalid', subject: 'configuration', judges_target: false } });
    expect(result.error).toContain('secret_unusable_in_header');
    expect(seen.length).toBe(before);
  }, 60_000);

  it('the cloud network refuses a private address: no_data of the policy, nothing is dialled', async () => {
    const before = seen.length;
    const task: PreparedTask = { kind: 'tcp', config: { host: '127.0.0.1', port }, baseUrl: null, secrets: {}, timeoutMs: 2000, intervalS: 30 };
    const runner = new IsolatedRunner({ loader: loaderOf(task), pool, logger: silentLogger, network: CLOUD_NETWORK });
    const result = await runner.run({ ...job, kind: 'tcp' }, never);
    expect(result).toMatchObject({ outcome: 'no_data', payload: { code: 'address_forbidden', subject: 'policy' } });
    expect(seen.length).toBe(before);
  }, 60_000);

  it('the data checkers use the same gate: a private address is refused before any connection', async () => {
    const task: PreparedTask = {
      kind: 'redis',
      config: { host: '127.0.0.1', port, tls: false, reject_unauthorized: true },
      baseUrl: null,
      secrets: {},
      timeoutMs: 2000,
      intervalS: 30,
    };
    const runner = new IsolatedRunner({ loader: loaderOf(task), pool, logger: silentLogger, network: CLOUD_NETWORK });
    const result = await runner.run({ ...job, kind: 'redis' }, never);
    expect(result.outcome).toBe('no_data');
    expect(result.payload).toMatchObject({ kind: 'redis', judges_target: false });
  }, 60_000);

  it('an HTTP check without an address of its environment is a configuration problem', async () => {
    const runner = new IsolatedRunner({ loader: loaderOf({ ...httpTask(port, 's3cret'), baseUrl: null }), pool, logger: silentLogger, network: LOOPBACK });
    await expect(runner.run(job, never)).resolves.toMatchObject({ outcome: 'no_data', error: 'base_url_missing' });
  }, 60_000);
});

describe('IsolatedRunner: how a thread ends', () => {
  const task: PreparedTask = { kind: 'tcp', config: { host: 'example.com', port: 443 }, baseUrl: null, secrets: {}, timeoutMs: 1000, intervalS: 30 };
  const fakePool = (outcome: PoolOutcome | Error) => {
    const tasks: CheckTask[] = [];
    const limits: number[] = [];
    return {
      tasks,
      limits,
      pool: {
        run: (sent: unknown, limitMs: number): Promise<PoolOutcome> => {
          tasks.push(sent as CheckTask);
          limits.push(limitMs);
          return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
        },
        close: () => Promise.resolve(),
      },
    };
  };
  const runWith = async (outcome: PoolOutcome | Error) => {
    const fake = fakePool(outcome);
    const runner = new IsolatedRunner({ loader: loaderOf(task), pool: fake.pool, logger: silentLogger });
    return { result: await runner.run({ ...job, kind: 'tcp' }, never), ...fake };
  };

  it('a hard limit of the timeout plus the grace, and the cloud network by default', async () => {
    const { limits, tasks } = await runWith({ kind: 'done', value: { result: { outcome: 'ok', latencyMs: 1, status: null, error: null, payload: null }, state: null } });
    expect(limits).toEqual([1000 + KILL_GRACE_MS]);
    expect(tasks[0]?.network).toEqual(CLOUD_NETWORK);
  });

  it('the limit is the shorter of the timeout of the check now and that of the job', async () => {
    const fake = fakePool({ kind: 'killed' });
    const runner = new IsolatedRunner({ loader: loaderOf({ ...task, timeoutMs: 9000 }), pool: fake.pool, logger: silentLogger });
    await runner.run({ ...job, kind: 'tcp', timeoutMs: 3000 }, never);
    expect(fake.limits).toEqual([3000 + KILL_GRACE_MS]);
    expect(fake.tasks[0]?.timeoutMs).toBe(3000);
  });

  it('logs an internal error of a checker and a state too large to keep', async () => {
    const warnings: [string, unknown][] = [];
    const logger = { ...silentLogger, warn: (event: string, fields?: unknown) => warnings.push([event, fields]) };
    const internal = { outcome: 'no_data', latencyMs: null, status: null, error: 'internal_error', payload: { code: 'internal_error' } };
    const pool = { run: () => Promise.resolve<PoolOutcome>({ kind: 'done', value: { result: internal, state: { big: 'x'.repeat(70_000) } } }), close: () => Promise.resolve() };
    await new IsolatedRunner({ loader: loaderOf(task), pool, logger }).run({ ...job, kind: 'tcp' }, never);
    expect(warnings).toEqual([
      ['runner.state_dropped', { checkId: CHECK, kind: 'tcp', reason: 'size' }],
      ['runner.internal_error', { checkId: CHECK, kind: 'tcp' }],
    ]);
  });

  it('killed at the limit: no_data check_stuck', async () => {
    const { result } = await runWith({ kind: 'killed' });
    expect(result).toMatchObject({ outcome: 'no_data', error: `check_stuck (limit_ms=${1000 + KILL_GRACE_MS})`, payload: { code: 'check_stuck', judges_target: false } });
  });

  it('out of memory: no_data check_memory_limit', async () => {
    const { result } = await runWith({ kind: 'crashed', reason: 'memory' });
    expect(result).toMatchObject({ outcome: 'no_data', error: 'check_memory_limit', payload: { subject: 'own_limit' } });
  });

  it('crashed: no_data check_crashed with the reason', async () => {
    const { result } = await runWith({ kind: 'crashed', reason: 'exit' });
    expect(result).toMatchObject({ outcome: 'no_data', error: 'check_crashed (reason=exit)' });
  });

  it('a malformed answer of a thread is not stored as it came', async () => {
    const { result } = await runWith({ kind: 'done', value: { result: { outcome: 'great' }, state: null } });
    expect(result).toMatchObject({ outcome: 'no_data', error: 'internal_error (reason=answer)' });
  });

  it('a closed pool or an abort is a throw: the consumer retries the job', async () => {
    await expect(runWith(new PoolClosedError())).rejects.toBeInstanceOf(PoolClosedError);
  });

  it('keeps the state of a run for the next run of the same check, environment and location', async () => {
    const tasks: CheckTask[] = [];
    let n = 0;
    const pool = {
      run: (sent: unknown) => {
        tasks.push(sent as CheckTask);
        n += 1;
        return Promise.resolve({ kind: 'done' as const, value: { result: { outcome: 'ok', latencyMs: 1, status: null, error: null, payload: null }, state: n === 1 ? { seen: 1 } : null } });
      },
      close: () => Promise.resolve(),
    };
    const runner = new IsolatedRunner({ loader: loaderOf(task), pool, logger: silentLogger });
    await runner.run(job, never);
    await runner.run(job, never);
    await runner.run({ ...job, location: 'hel' }, never);
    expect(tasks.map((t) => t.previous)).toEqual([null, { seen: 1 }, null]);
  });

  // a pool whose n-th run (from 1) leaves the state `states[n - 1]`, recording the tasks it gets
  const statePool = (states: readonly unknown[]) => {
    const tasks: CheckTask[] = [];
    return {
      tasks,
      run: (sent: unknown) => {
        tasks.push(sent as CheckTask);
        const state = states[tasks.length - 1] ?? null;
        return Promise.resolve({ kind: 'done' as const, value: { result: { outcome: 'ok', latencyMs: 1, status: null, error: null, payload: null }, state } });
      },
      close: () => Promise.resolve(),
    };
  };

  it('asks the store with the key of the job and the kind of the check, and keeps the state with the slot of the job', async () => {
    const calls: unknown[] = [];
    const states: CheckerStateStore = {
      get: (key, kind) => {
        calls.push(['get', { ...key }, kind]);
        return Promise.resolve({ from: 'store' });
      },
      put: (key, write) => {
        calls.push(['put', { ...key }, write]);
        return Promise.resolve();
      },
    };
    const pool = statePool([{ seen: 1 }]);
    const runner = new IsolatedRunner({ loader: loaderOf(task), pool, logger: silentLogger, states });
    await runner.run({ ...job, kind: 'tcp', slotAt: 7000 }, never);
    expect(pool.tasks[0]?.previous).toEqual({ from: 'store' });
    const key = { ...job, kind: 'tcp', slotAt: 7000 };
    expect(calls).toEqual([
      ['get', key, 'tcp'],
      ['put', key, { kind: 'tcp', slotAt: 7000, state: { seen: 1 } }],
    ]);
  });

  it('two workers of a location sharing the store hand the state over to each other, newest slot first', async () => {
    const states = memoryStateStore({ logger: silentLogger });
    const poolA = statePool([{ run: 1 }, { run: 3 }]);
    const poolB = statePool([{ run: 2 }]);
    const a = new IsolatedRunner({ loader: loaderOf(task), pool: poolA, logger: silentLogger, states });
    const b = new IsolatedRunner({ loader: loaderOf(task), pool: poolB, logger: silentLogger, states });
    await a.run({ ...job, slotAt: 1000 }, never);
    await b.run({ ...job, slotAt: 31_000 }, never);
    // a slow run of an older slot on A finishes last: it does not replace the state of B
    await a.run({ ...job, slotAt: 1000 }, never);
    expect(poolB.tasks[0]?.previous).toEqual({ run: 1 });
    expect(poolA.tasks[1]?.previous).toEqual({ run: 2 });
    await expect(states.get(job, 'tcp')).resolves.toEqual({ run: 2 });
  });

  it('a result decided by the loader does not start a thread', async () => {
    const fake = fakePool({ kind: 'killed' });
    const decided: Prepared = { kind: 'result', result: { outcome: 'no_data', latencyMs: null, status: null, error: 'secret_missing', payload: null } };
    const runner = new IsolatedRunner({ loader: { prepare: () => Promise.resolve(decided) }, pool: fake.pool, logger: silentLogger });
    await expect(runner.run(job, never)).resolves.toBe(decided.result);
    expect(fake.tasks).toHaveLength(0);
  });
});
