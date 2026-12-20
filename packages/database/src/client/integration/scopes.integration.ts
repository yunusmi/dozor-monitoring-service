// The tenant helper with the real pool: what leaks to the next user of the same connection, between parallel calls, after a failure.
import { Model, Sequelize, Transaction } from 'sequelize';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { CONTEXT_SETTINGS, DbError, DatabaseConfigError, type Scope } from '../index.ts';
import { defineCoreModels } from '../../models/core/index.ts';
import { createAppDatabase, createSystemDatabase } from '../database.ts';
import { Lease } from '../lease.ts';
import { type App, appDatabase, type Company, createCompany, failure, leaseOf, MAIN, options, raw, systemDatabase, withClient } from './support.ts';

const code = async (work: () => Promise<unknown>): Promise<string> => {
  const error = await failure(work);
  if (error instanceof DbError || error instanceof DatabaseConfigError) return error.code;
  throw error;
};
const visible = async (scope: Pick<Scope<unknown>, 'query'>): Promise<unknown[]> =>
  (await scope.query('SELECT DISTINCT org_id FROM services ORDER BY 1')).map((row) => row.org_id);
const pidOf = async (scope: Pick<Scope<unknown>, 'transaction'>): Promise<unknown> => (await raw(scope, 'SELECT pg_backend_pid() AS pid'))[0]?.pid;
/**
 * A slow statement that writes nothing and ends by itself, longer than the short timeouts here. It goes past the filter (which refuses
 * pg_sleep): what is tested is the scope around it. A statement of the filter that could run long would also write.
 */
const slow = (scope: Pick<Scope<unknown>, 'transaction'>, seconds = 5): Promise<unknown> => raw(scope, 'SELECT pg_sleep($1)', [seconds]);
/** What a caller can do with the connection of the transaction. */
const throughHandle = (scope: Pick<Scope<unknown>, 'transaction'>, sql: string): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const handle: unknown = Reflect.get(scope.transaction, 'connection');
    const query: unknown = Reflect.get(handle as object, 'query');
    if (typeof query !== 'function') throw new Error('no handle');
    Reflect.apply(query, handle, [sql, (error: Error | null, result: unknown) => (error === null ? resolve(result) : reject(error))]);
  });
/** What a connection shows when nobody has set anything: a lookup scope whose value matches nothing. */
const NOBODY = 'nobody@example.invalid';

let a: Company;
let b: Company;
let one: App;
let many: App;

beforeAll(async () => {
  one = appDatabase({ poolMax: 1 });
  many = appDatabase({ poolMax: 4 });
  a = await createCompany(many);
  b = await createCompany(many);
});
afterAll(async () => {
  await one.close();
  await many.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** The next user of the only connection of the pool: a scope without a company, a company without rows, then B. */
async function nextUserSeesNothingOfA(): Promise<void> {
  await one.lookup('email', NOBODY, async (scope) => expect(await visible(scope)).toEqual([]));
  await one.tenant('0190a000-0000-7000-8000-000000000000', async (scope) => expect(await visible(scope)).toEqual([]));
  await one.tenant(b.orgId, async (scope) => expect(await visible(scope)).toEqual([b.orgId]));
}

describe('the next user of the same connection', () => {
  it('sees nothing after a commit', async () => {
    const first = await one.tenant(a.orgId, async (scope) => {
      expect(await visible(scope)).toEqual([a.orgId]);
      return pidOf(scope);
    });
    // Really the same connection, otherwise the test proves nothing.
    expect(await one.lookup('email', NOBODY, pidOf)).toBe(first);
    await nextUserSeesNothingOfA();
  });

  it('sees nothing after an error of the callback, and nothing was written', async () => {
    const first = await one.tenant(a.orgId, pidOf);
    const mine = new Error('mine');
    const name = `lost-${Date.now()}`;
    const error = await failure(() =>
      one.tenant(a.orgId, async (scope) => {
        await scope.query(`INSERT INTO services (org_id, id, name, type) VALUES ($1, gen_random_uuid(), $2, 'http')`, [a.orgId, name]);
        throw mine;
      }),
    );
    expect(error).toBe(mine);
    expect(await one.lookup('email', NOBODY, pidOf)).toBe(first);
    await nextUserSeesNothingOfA();
    await one.tenant(a.orgId, async (scope) => expect(await scope.query('SELECT 1 FROM services WHERE name = $1', [name])).toEqual([]));
  });

  it('sees nothing after an error of the database, also when the callback swallowed it', async () => {
    expect(await code(() => one.tenant(a.orgId, (scope) => scope.query('SELECT 1 / 0')))).toBe('invalid_value');
    await nextUserSeesNothingOfA();
    // Postgres answers COMMIT of an aborted transaction with ROLLBACK and no error: the scope must not report success.
    const swallowed = code(() =>
      one.tenant(a.orgId, async (scope) => {
        await scope.query('SELECT 1 / 0').catch(() => undefined);
        return 'done';
      }),
    );
    expect(await swallowed).toBe('aborted_transaction');
    await nextUserSeesNothingOfA();
  });

  it('sees nothing after a timeout while a statement runs', async () => {
    const started = Date.now();
    expect(await code(() => one.tenant(a.orgId, { timeoutMs: 300 }, (scope) => slow(scope)))).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(4_000);
    await nextUserSeesNothingOfA();
  });

  it('sees nothing after a timeout of a callback that does not finish, which can do nothing more', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late: Promise<unknown> = Promise.resolve();
    const timedOut = code(() =>
      one.tenant(a.orgId, { timeoutMs: 200 }, async (scope) => {
        late = gate.then(async () => ({
          raw: await failure(() => scope.query('SELECT 1')),
          model: await failure(() => scope.models.Service.findAll({ transaction: scope.transaction })),
          driver: await failure(() => throughHandle(scope, 'SELECT 1')),
        }));
        await gate;
      }),
    );
    expect(await timedOut).toBe('timeout');
    await nextUserSeesNothingOfA();
    // The old callback wakes up while another company uses the pool.
    await one.tenant(b.orgId, async (scope) => {
      release();
      const results = await late;
      expect(results).toMatchObject({ raw: { code: 'scope_closed' }, driver: { dozorCode: 'scope_closed' } });
      expect(results).toHaveProperty('model');
      expect(await visible(scope)).toEqual([b.orgId]);
    });
  });

  it('sees nothing after a cancelled callback, before, during and while waiting for the connection', async () => {
    expect(await code(() => one.tenant(a.orgId, { signal: AbortSignal.abort() }, pidOf))).toBe('cancelled');
    const during = new AbortController();
    const running = code(() =>
      one.tenant(a.orgId, { signal: during.signal }, async (scope) => {
        during.abort();
        return slow(scope);
      }),
    );
    expect(await running).toBe('cancelled');
    await nextUserSeesNothingOfA();
    const waiting = new AbortController();
    let called = false;
    await one.tenant(b.orgId, async (scope) => {
      const second = code(() =>
        one.tenant(a.orgId, { signal: waiting.signal }, async (other) => {
          called = true;
          return visible(other);
        }),
      );
      waiting.abort();
      expect(await visible(scope)).toEqual([b.orgId]);
      void second.then((result) => expect(result).toBe('cancelled'));
    });
    await nextUserSeesNothingOfA();
    expect(called).toBe(false);
  });

  it('sees nothing after the connection was killed', async () => {
    const pid = await one.tenant(a.orgId, pidOf);
    await withClient('dozor_app', (other) => other.query('SELECT pg_terminate_backend($1)', [pid]));
    // Either the pool has noticed, or this scope reports it. Never data of A.
    await one.tenant(b.orgId, visible).catch((error: unknown) => expect(error).toBeInstanceOf(DbError));
    await nextUserSeesNothingOfA();
  });

  it('a statement started after the callback returned is refused and never committed', async () => {
    const name = `late-${Date.now()}`;
    let late: Promise<unknown> = Promise.resolve();
    await one.tenant(a.orgId, (scope) => {
      // A timer of the callback, after it returned: it would run between the check of the context and COMMIT.
      setImmediate(() => {
        late = scope.query(`INSERT INTO services (org_id, id, name, type) VALUES ($1, gen_random_uuid(), $2, 'http')`, [a.orgId, name]);
        // Handled at once, looked at below.
        late.catch(() => undefined);
      });
      return Promise.resolve('done');
    });
    expect(await failure(() => late)).toMatchObject({ code: 'scope_closed' });
    await one.tenant(a.orgId, async (scope) => expect(await scope.query('SELECT 1 FROM services WHERE name = $1', [name])).toEqual([]));
    await nextUserSeesNothingOfA();
  });

  it('sees nothing when the scope before it left an un-awaited statement', async () => {
    const result = code(() =>
      one.tenant(a.orgId, (scope) => {
        void raw(scope, 'SELECT pg_sleep(0.2)').catch(() => undefined);
        return Promise.resolve('too early');
      }),
    );
    expect(await result).toBe('scope_closed');
    await nextUserSeesNothingOfA();
  });
});

describe('the connection itself after a scope', () => {
  /** The physical connection of the pool, taken past every rule of the client: what a query outside a scope would see. */
  async function onRawConnection(): Promise<{ settings: unknown; rows: number }> {
    const manager: unknown = one.models.Service.sequelize?.connectionManager;
    const pool: unknown = Reflect.get(manager as object, 'pool');
    const call = (name: string, ...args: unknown[]): unknown => Reflect.apply(Reflect.get(pool as object, name) as (...a: unknown[]) => unknown, pool, args);
    const client = (await call('acquire')) as pg.Client;
    try {
      const names = CONTEXT_SETTINGS.map((name) => `coalesce(current_setting('${name}', true), '')`).join(` || `);
      const settings = (await client.query<{ s: string }>(`SELECT ${names} AS s`)).rows[0]?.s;
      let rows = 0;
      for (const table of ['services', 'agents', 'users', 'orgs']) rows += (await client.query(`SELECT 1 FROM ${table}`)).rowCount ?? 0;
      return { settings, rows };
    } finally {
      call('release', client);
    }
  }
  const clean = { settings: '', rows: 0 };

  it('has no setting and shows nothing after a commit', async () => {
    const pid = await one.tenant(a.orgId, { userId: a.owner.userId }, pidOf);
    expect(await onRawConnection()).toEqual(clean);
    expect(await one.lookup('email', NOBODY, pidOf)).toBe(pid);
    expect(await onRawConnection()).toEqual(clean);
    await one.lookup('hash', a.agentHash, (scope) => scope.query('SELECT 1 FROM agents'));
    expect(await onRawConnection()).toEqual(clean);
    await one.user(a.owner.userId, pidOf);
    expect(await onRawConnection()).toEqual(clean);
  });

  it('has no setting and shows nothing after a rollback, an error, a timeout and a cancellation', async () => {
    await failure(() => one.tenant(a.orgId, () => Promise.reject(new Error('x'))));
    expect(await onRawConnection()).toEqual(clean);
    await failure(() => one.tenant(a.orgId, ({ query }) => query('SELECT 1 / 0')));
    expect(await onRawConnection()).toEqual(clean);
    await failure(() => one.tenant(a.orgId, { timeoutMs: 100 }, (scope) => slow(scope)));
    expect(await onRawConnection()).toEqual(clean);
    const abort = new AbortController();
    const cancelled = failure(() => one.tenant(a.orgId, { signal: abort.signal }, (scope) => slow(scope)));
    setTimeout(() => {
      abort.abort();
    }, 50);
    await cancelled;
    expect(await onRawConnection()).toEqual(clean);
  });

  /** What survives on a session, seen on the physical connection. */
  async function leftOnSession(): Promise<Record<string, unknown>> {
    const manager: unknown = one.models.Service.sequelize?.connectionManager;
    const pool: unknown = Reflect.get(manager as object, 'pool');
    const call = (name: string, ...args: unknown[]): unknown => Reflect.apply(Reflect.get(pool as object, name) as (...a: unknown[]) => unknown, pool, args);
    const client = (await call('acquire')) as pg.Client;
    try {
      const one = async (sql: string): Promise<unknown> => (await client.query<{ v: unknown }>(sql)).rows[0]?.v;
      return {
        pid: await one('SELECT pg_backend_pid() AS v'),
        locks: await one(`SELECT count(*)::int AS v FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'`),
        setting: await one(`SELECT current_setting('statement_timeout') || current_setting('search_path') || current_setting('TimeZone') || coalesce(current_setting('app.planted', true), '') AS v`),
        temp: await one(`SELECT count(*)::int AS v FROM pg_class WHERE relname = 'planted_temp' AND pg_table_is_visible(oid)`),
        prepared: await one('SELECT count(*)::int AS v FROM pg_prepared_statements'),
        cursors: await one(`SELECT count(*)::int AS v FROM pg_cursors WHERE name = 'planted_cursor'`),
        listen: await one('SELECT count(*)::int AS v FROM pg_listening_channels()'),
        sequence: await client.query('SELECT lastval()').then(
          () => 'cached',
          (error: unknown): unknown => Reflect.get(error as object, 'code'),
        ),
      };
    } finally {
      call('release', client);
    }
  }
  const emptySession = { locks: 0, setting: '30spublic,pg_tempUTC', temp: 0, prepared: 0, cursors: 0, listen: 0, sequence: '55000' };
  const planted: [string, string[]][] = [
    ['an advisory lock', ['SELECT pg_advisory_lock(7022001)', 'SELECT pg_advisory_lock_shared(1, 2)']],
    ['settings', ["SET statement_timeout = '1h'", 'SET search_path = pg_catalog', "SET TIME ZONE 'Asia/Tokyo'", "SELECT set_config('app.planted', 'x', false)"]],
    ['a temporary table', ['CREATE TEMP TABLE planted_temp (id int)']],
    ['a prepared statement', ['PREPARE planted AS SELECT 1']],
    ['a cursor', ['DECLARE planted_cursor CURSOR WITH HOLD FOR SELECT 1']],
    ['LISTEN', ['LISTEN planted']],
    ['the value of a sequence', ["SELECT nextval('public.planted_seq')"]],
  ];

  it.each(planted)('keeps nothing of %s, after a commit and after a rollback', async (_name, statements) => {
    // The app has no TEMPORARY right and there is no sequence: both are granted for this test only, in the slot database.
    await withClient('dozor_owner', async (owner) => {
      await owner.query(`GRANT TEMPORARY ON DATABASE ${MAIN} TO dozor_app`);
      await owner.query('CREATE SEQUENCE public.planted_seq; GRANT USAGE ON SEQUENCE public.planted_seq TO dozor_app');
      try {
        for (const end of ['commit', 'rollback']) {
          let pid: unknown;
          const work = one.tenant(a.orgId, async (scope) => {
            pid = await pidOf(scope);
            for (const statement of statements) await raw(scope, statement);
            if (end === 'rollback') throw new Error('rollback');
          });
          await work.catch((error: unknown) => expect(String(error)).toMatch(/rollback/));
          const { pid: after, ...left } = await leftOnSession();
          // The same connection, emptied: a closed one would prove nothing about the cleaning.
          expect(after).toBe(pid);
          expect(left).toEqual(emptySession);
        }
      } finally {
        await owner.query(`REVOKE TEMPORARY ON DATABASE ${MAIN} FROM dozor_app; DROP SEQUENCE public.planted_seq`);
      }
    });
    // Nobody is blocked: the lock of the migrations is free.
    await withClient('dozor_owner', async (owner) => expect((await owner.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(7022001) AS ok')).rows[0]?.ok).toBe(true));
  });

  it('is closed when it cannot be emptied, and the outcome of the scope stays', async () => {
    const original: unknown = Reflect.get(Lease.prototype, 'internal');
    const spy = vi.spyOn(Lease.prototype, 'internal').mockImplementation(function (this: Lease, ...args) {
      if (args[0] === 'DISCARD ALL') return Promise.reject(new DbError('unknown'));
      return Reflect.apply(original as () => unknown, this, args) as ReturnType<Lease['internal']>;
    });
    const first = await one.tenant(a.orgId, pidOf);
    spy.mockRestore();
    expect(await one.tenant(a.orgId, pidOf)).not.toBe(first);
  });

  /** Whether the backend still runs a statement, seen by another session of the same role. */
  const active = (pid: unknown): Promise<unknown> =>
    withClient('dozor_app', async (other) => (await other.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1 AND state = 'active'`, [pid])).rows[0]?.n);

  it.each([
    ['a cancellation', () => ({ signal: AbortSignal.timeout(200) })],
    ['a timeout of the client before the one of the server', () => ({ timeoutMs: 300 })],
    ['an un-awaited statement', () => ({})],
  ] as const)('after %s the statement ends on the server at once, not when it would end by itself', async (name, scopeOptions) => {
    let pid: unknown = null;
    const started = Date.now();
    await failure(() =>
      one.tenant(a.orgId, scopeOptions(), async (scope) => {
        pid = await pidOf(scope);
        // Longer than every bound of the test: only a cancel request ends it in time. The server bound of the timeout case is set higher.
        if (name.startsWith('a timeout')) await raw(scope, `SELECT set_config('statement_timeout', '60s', true)`);
        const running = slow(scope, 60);
        if (name === 'an un-awaited statement') {
          void running.catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 200));
          return;
        }
        await running;
      }),
    );
    expect(pid).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
    let still: unknown = 1;
    for (let i = 0; i < 20 && still !== 0; i += 1) {
      still = await active(pid);
      if (still !== 0) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(still).toBe(0);
  });

  it('a cancel request never reaches the next user of the pool', async () => {
    for (let i = 0; i < 5; i += 1) {
      await failure(() => one.tenant(a.orgId, { signal: AbortSignal.timeout(50) }, (scope) => slow(scope)));
      // At once the next scope, with a statement of its own: it is not cancelled.
      await one.tenant(b.orgId, async (scope) => {
        expect(await slow(scope, 0.3)).toEqual([{ pg_sleep: '' }]);
        expect(await visible(scope)).toEqual([b.orgId]);
      });
    }
  });

  it('is not reused after a cancellation, even when nothing runs any more', async () => {
    // A cancellation, not a timeout: the server ends an idle transaction after the same time, which would hide a reused connection.
    let first: unknown = null;
    const abort = new AbortController();
    await failure(() =>
      one.tenant(a.orgId, { signal: abort.signal }, async (scope) => {
        first = await pidOf(scope);
        abort.abort();
        await new Promise((resolve) => setTimeout(resolve, 200));
      }),
    );
    expect(first).not.toBeNull();
    expect(await one.tenant(b.orgId, pidOf)).not.toBe(first);
  });

  it('is not reused after a timeout while a statement runs', async () => {
    let first: unknown = null;
    await failure(() =>
      one.tenant(a.orgId, { timeoutMs: 400 }, async (scope) => {
        first = await pidOf(scope);
        // Many short statements: never idle, and none of them reaches the statement timeout of the server.
        for (;;) await raw(scope, 'SELECT pg_sleep(0.05)');
      }),
    );
    expect(first).not.toBeNull();
    expect(await one.tenant(b.orgId, pidOf)).not.toBe(first);
  });

  /** The check of the context with COMMIT (scope-sql.ts commitSql), one query. */
  const isCommit = (sql: unknown): boolean => typeof sql === 'string' && sql.startsWith('SELECT (CASE WHEN ') && sql.endsWith('; COMMIT');

  it('takes no statement of the caller while the check and COMMIT are on their way', async () => {
    const original: unknown = Reflect.get(Lease.prototype, 'batch');
    const during: unknown[] = [];
    let attempt: () => Promise<unknown> = () => Promise.resolve();
    vi.spyOn(Lease.prototype, 'batch').mockImplementation(async function (this: Lease, ...args) {
      if (isCommit(args[0])) during.push(await failure(attempt));
      return Reflect.apply(original as () => unknown, this, args) as Awaited<ReturnType<Lease['batch']>>;
    });
    await one.tenant(a.orgId, (scope) => {
      attempt = () => scope.query('SELECT 1');
      return Promise.resolve();
    });
    expect(during).toEqual([expect.objectContaining({ code: 'scope_closed' })]);
  });

  it('an aborted transaction fails at the check, COMMIT never runs, nothing is written', async () => {
    const name = `aborted-${Date.now()}`;
    const original: unknown = Reflect.get(Lease.prototype, 'batch');
    vi.spyOn(Lease.prototype, 'batch').mockImplementation(async function (this: Lease, ...args) {
      // Past the callback, which saw no error: the transaction is aborted only now.
      if (isCommit(args[0])) await this.internal('SELECT 1 / 0').catch(() => undefined);
      return Reflect.apply(original as () => unknown, this, args) as Awaited<ReturnType<Lease['batch']>>;
    });
    const result = code(() =>
      one.tenant(a.orgId, (scope) => scope.query(`INSERT INTO services (org_id, id, name, type) VALUES ($1, gen_random_uuid(), $2, 'http')`, [a.orgId, name])),
    );
    expect(await result).toBe('aborted_transaction');
    vi.restoreAllMocks();
    await one.tenant(a.orgId, async (scope) => expect(await scope.query('SELECT 1 FROM services WHERE name = $1', [name])).toEqual([]));
    await nextUserSeesNothingOfA();
  });

  it('a COMMIT that the server answers with ROLLBACK is a failure, whatever was verified before', async () => {
    const name = `rolled-back-${Date.now()}`;
    const original: unknown = Reflect.get(Lease.prototype, 'batch');
    vi.spyOn(Lease.prototype, 'batch').mockImplementation(function (this: Lease, ...args) {
      // A check that passes, and an end that the server answers with ROLLBACK (as it answers COMMIT of an aborted transaction).
      const sql = isCommit(args[0]) ? 'SELECT 1 AS verified; ROLLBACK' : args[0];
      return Reflect.apply(original as () => unknown, this, [sql, ...args.slice(1)]) as ReturnType<Lease['batch']>;
    });
    const result = code(() =>
      one.tenant(a.orgId, (scope) => scope.query(`INSERT INTO services (org_id, id, name, type) VALUES ($1, gen_random_uuid(), $2, 'http')`, [a.orgId, name])),
    );
    expect(await result).toBe('aborted_transaction');
    vi.restoreAllMocks();
    await one.tenant(a.orgId, async (scope) => expect(await scope.query('SELECT 1 FROM services WHERE name = $1', [name])).toEqual([]));
  });
});

describe('parallel and nested calls', () => {
  it('two companies at the same time never mix, on few connections', async () => {
    const jobs = Array.from({ length: 60 }, (_, i) => {
      const { orgId } = i % 2 === 0 ? a : b;
      return many.tenant(orgId, async (scope) => {
        const seen: unknown[] = [];
        for (let n = 0; n < 4; n += 1) {
          seen.push(...(await visible(scope)));
          seen.push(...(await scope.models.Service.findAll({ transaction: scope.transaction, limit: 1 })).map((row) => row.orgId));
          await new Promise((resolve) => setImmediate(resolve));
        }
        expect(new Set(seen)).toEqual(new Set([orgId]));
        return seen.length;
      });
    });
    const counts = await Promise.all(jobs);
    expect(counts).toEqual(Array.from({ length: 60 }, () => 8));
  });

  it('parallel statements inside one scope stay in it', async () => {
    await many.tenant(a.orgId, async (scope) => {
      const pids = await Promise.all(Array.from({ length: 10 }, () => pidOf(scope)));
      expect(new Set(pids).size).toBe(1);
    });
  });

  it('a nested call for another company has its own transaction and cannot see the outer one', async () => {
    await many.tenant(a.orgId, async (outer) => {
      await many.tenant(b.orgId, async (inner) => {
        expect(await pidOf(inner)).not.toBe(await pidOf(outer));
        expect(inner.transaction).not.toBe(outer.transaction);
        expect(await visible(inner)).toEqual([b.orgId]);
        expect(await visible(outer)).toEqual([a.orgId]);
        expect(await visible(inner)).toEqual([b.orgId]);
      });
      expect(await visible(outer)).toEqual([a.orgId]);
    });
  });

  it('a nested call on an exhausted pool is a timeout, never the connection of the outer scope', async () => {
    const tiny = appDatabase({ poolMax: 1, acquireTimeoutMs: 500 });
    try {
      await tiny.tenant(a.orgId, async (outer) => {
        expect(await code(() => tiny.tenant(b.orgId, visible))).toBe('timeout');
        expect(await visible(outer)).toEqual([a.orgId]);
      });
      await tiny.tenant(b.orgId, async (scope) => expect(await visible(scope)).toEqual([b.orgId]));
    } finally {
      await tiny.close();
    }
  });

  it('the rollback of the inner call does not touch the outer one, and the other way round', async () => {
    const name = `outer-${Date.now()}`;
    await many.tenant(a.orgId, async (outer) => {
      await outer.models.Service.create({ orgId: a.orgId, name, type: 'http' }, { transaction: outer.transaction });
      await failure(() => many.tenant(b.orgId, (inner) => inner.query('SELECT 1 / 0')));
    });
    await many.tenant(a.orgId, async (scope) => {
      expect(await scope.models.Service.count({ where: { name }, transaction: scope.transaction })).toBe(1);
    });
  });
});

describe('no way around the helper', () => {
  it('a model call without the transaction is refused, also inside a scope', async () => {
    expect(await code(() => many.models.Service.findAll())).toBe('outside_scope');
    await many.tenant(a.orgId, async (scope) => {
      expect(await code(() => scope.models.Service.findAll())).toBe('outside_scope');
      expect(await code(() => scope.models.Service.create({ orgId: a.orgId, name: 'x', type: 'http' }))).toBe('outside_scope');
      expect(await code(() => scope.models.Service.destroy({ where: {} }))).toBe('outside_scope');
      expect(await code(() => scope.models.Service.update({ name: 'x' }, { where: {} }))).toBe('outside_scope');
    });
  });

  it('the Sequelize instance behind a model gives no connection, no transaction and no schema change', async () => {
    const instance = many.models.Service.sequelize;
    if (!(instance instanceof Sequelize)) throw new Error('no instance');
    expect(await code(() => instance.query('SELECT 1'))).toBe('outside_scope');
    expect(await code(() => instance.transaction())).toBe('outside_scope');
    expect(await code(() => instance.transaction(() => Promise.resolve(1)))).toBe('outside_scope');
    expect(await code(() => instance.authenticate())).toBe('outside_scope');
    expect(await code(() => instance.sync())).toBe('outside_scope');
    expect(await code(() => instance.sync({ force: true }))).toBe('outside_scope');
    expect(await code(() => instance.drop())).toBe('outside_scope');
    expect(await code(() => instance.truncate())).toBe('outside_scope');
    expect(await code(() => instance.connectionManager.getConnection({ type: 'write' }))).toBe('outside_scope');
    for (const model of Object.values(instance.models)) {
      expect(await code(() => model.sync())).toBe('outside_scope');
      expect(await code(() => model.drop())).toBe('outside_scope');
      expect(await code(() => model.truncate())).toBe('outside_scope');
    }
  });

  it('a transaction that is not of a scope is refused', async () => {
    const instance = many.models.Service.sequelize;
    if (!(instance instanceof Sequelize)) throw new Error('no instance');
    const forged = new Transaction(instance, {});
    Object.assign(forged, { connection: { query: () => undefined } });
    expect(await code(() => many.models.Service.findAll({ transaction: forged }))).toBe('outside_scope');
  });

  it('the transaction of a finished scope is refused', async () => {
    const kept = await many.tenant(a.orgId, (scope) => Promise.resolve(scope));
    await expect(kept.models.Service.findAll({ transaction: kept.transaction })).rejects.toThrow(/commit has been called|scope_closed/);
    expect(await code(() => kept.query('SELECT 1'))).toBe('scope_closed');
    expect(await code(() => kept.savepoint(() => Promise.resolve(1)))).toBe('scope_closed');
    expect(await failure(() => throughHandle(kept, 'SELECT 1'))).toMatchObject({ dozorCode: 'scope_closed' });
  });

  it('nothing kept from a finished scope can touch the next user of the connection', async () => {
    const kept = await one.tenant(a.orgId, async (scope) => {
      await raw(scope, 'SELECT 1');
      return scope;
    });
    const lease = leaseOf(kept);
    await one.tenant(b.orgId, async (scope) => {
      expect(await code(() => kept.savepoint(() => Promise.resolve(1)))).toBe('scope_closed');
      expect(await code(() => kept.query('SELECT 1'))).toBe('scope_closed');
      expect(await code(() => lease.internal('ROLLBACK'))).toBe('scope_closed');
      expect(await visible(scope)).toEqual([b.orgId]);
    });
  });

  it('the transaction of one scope inside another one stays in its own company', async () => {
    await many.tenant(a.orgId, async (outer) => {
      await many.tenant(b.orgId, async (inner) => {
        const rows = await inner.models.Service.findAll({ transaction: outer.transaction });
        expect(new Set(rows.map((row) => row.orgId))).toEqual(new Set([a.orgId]));
      });
    });
  });

  it('the callback cannot commit, roll back or reach the driver', async () => {
    await many.tenant(a.orgId, async (scope) => {
      expect(await code(async () => scope.transaction.commit())).toBe('forbidden_statement');
      expect(await code(async () => scope.transaction.rollback())).toBe('forbidden_statement');
      expect(await code(async () => Promise.resolve(scope.transaction.afterCommit(() => undefined)))).toBe('forbidden_statement');
      const connection: unknown = Reflect.get(scope.transaction, 'connection');
      expect(Object.keys(connection as object)).toEqual(['uuid', 'query']);
      expect(await visible(scope)).toEqual([a.orgId]);
    });
  });

  it('CLS and a global transaction are not used; a process that switches CLS on is refused', async () => {
    const cls = new Map<string, unknown>();
    const namespace = {
      bind: () => undefined,
      run: (fn: (context: unknown) => void) => {
        fn(cls);
      },
      get: (key: string) => cls.get(key),
      set: (key: string, value: unknown) => cls.set(key, value),
    };
    Sequelize.useCLS(namespace);
    try {
      expect(await code(() => many.tenant(a.orgId, visible))).toBe('cls_enabled');
      expect(() => createAppDatabase(options('dozor_app'), defineCoreModels)).toThrow(DatabaseConfigError);
      expect(cls.size).toBe(0);
    } finally {
      Reflect.deleteProperty(Sequelize, '_cls');
    }
    await many.tenant(a.orgId, async (scope) => expect(await visible(scope)).toEqual([a.orgId]));
  });

  it('wrong context values are refused before any connection is used', async () => {
    for (const value of ['', ' ', 'x', `${a.orgId}' OR '1'='1`, `${a.orgId}\n`, a.orgId.slice(1), `{${a.orgId}}`, '%']) {
      expect(await code(() => many.tenant(value, visible))).toBe('invalid_context');
      expect(await code(() => many.user(value, visible))).toBe('invalid_context');
      expect(await code(() => many.tenant(a.orgId, { userId: value }, visible))).toBe('invalid_context');
    }
    for (const value of [undefined, null, 0, {}, [a.orgId]]) {
      expect(await code(() => Reflect.apply(many.tenant, many, [value, visible]) as Promise<unknown>)).toBe('invalid_context');
      expect(await code(() => Reflect.apply(many.user, many, [value, visible]) as Promise<unknown>)).toBe('invalid_context');
    }
    // `userId: undefined` is "no account", null and others are a mistake.
    expect(await code(() => Reflect.apply(many.tenant, many, [a.orgId, { userId: null }, visible]) as Promise<unknown>)).toBe('invalid_context');
    expect(await code(() => many.lookup('hash', Buffer.alloc(31), visible))).toBe('invalid_context');
    expect(await code(() => many.lookup('hash', Buffer.alloc(0), visible))).toBe('invalid_context');
    expect(await code(() => many.lookup('email', '', visible))).toBe('invalid_context');
    expect(await code(() => many.lookup('email', 'a'.repeat(255), visible))).toBe('invalid_context');
    expect(await code(() => many.lookup('email', 'a\u0000@b', visible))).toBe('invalid_context');
    expect(await code(() => Reflect.apply(many.lookup, many, ['identity', { provider: 'x', subject: '1' }, visible]) as Promise<unknown>)).toBe('invalid_context');
    expect(await code(() => Reflect.apply(many.lookup, many, ['nothing', 'x', visible]) as Promise<unknown>)).toBe('invalid_context');
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 30_001]) {
      expect(await code(() => many.tenant(a.orgId, { timeoutMs }, visible))).toBe('invalid_timeout');
    }
  });

  it('an id in capital letters is the same company', async () => {
    await many.tenant(a.orgId.toUpperCase(), async (scope) => expect(await visible(scope)).toEqual([a.orgId]));
  });
});

describe('a raw query cannot leave the context', () => {
  const statements = [
    ['set_config', `SELECT set_config('app.org_id', $1, true)`],
    ['set_config as a name', `SELECT "set_config"('app.org_id', $1, true)`],
    ['set_config in capitals', `SELECT pg_catalog.SET_CONFIG('app.org_id', $1, false)`],
    ['set_config in a condition', `SELECT * FROM services WHERE set_config('app.org_id', $1, true) IS NOT NULL`],
    ['set_config with comments', `SELECT /* */ set_config/**/('app.org_id', $1, true)`],
    ['unicode escapes', `SELECT U&"set\\005fconfig"('app.org_id', $1, true)`],
    ['SQL given as text', `SELECT query_to_xml('select set_config(''app.org_id'', ''x'', true)', true, true, '')`],
    ['SQL given as text to the text search', `SELECT * FROM ts_stat('SELECT to_tsvector(set_config(''app.org_id'', ''x'', true))')`],
    ['SET', `SET LOCAL app.org_id = '0190a000-0000-7000-8000-000000000000'`],
    ['SET SESSION', `SET SESSION app.org_id = '0190a000-0000-7000-8000-000000000000'`],
    ['RESET', 'RESET app.org_id'],
    ['RESET ALL', 'RESET ALL'],
    ['DISCARD', 'DISCARD ALL'],
    ['COMMIT', 'COMMIT'],
    ['COMMIT after a comment', '/* x */ -- y\nCOMMIT'],
    ['ROLLBACK', 'ROLLBACK'],
    ['END', 'END'],
    ['ABORT', 'ABORT'],
    ['BEGIN', 'BEGIN'],
    ['a foreign savepoint', 'SAVEPOINT x'],
    ['SET ROLE', 'SET ROLE dozor_owner'],
    ['DO', `DO $$ BEGIN PERFORM set_config('app.org_id', 'x', true); END $$`],
    ['PREPARE', 'PREPARE p AS SELECT 1'],
    ['EXECUTE', 'EXECUTE p'],
    ['COPY', 'COPY services TO STDOUT'],
    ['LISTEN', 'LISTEN x'],
    ['TRUNCATE', 'TRUNCATE services'],
    ['two statements', 'SELECT 1; SELECT 2'],
    ['two statements, the second is COMMIT', 'SELECT 1; COMMIT'],
    ['a hidden second statement', `SELECT 'a'';' ; COMMIT`],
    ['other queries', 'SELECT * FROM pg_stat_activity'],
    ['large objects', 'SELECT lo_create(0)'],
    ['a session advisory lock', 'SELECT pg_advisory_lock(7022001)'],
    ['a shared advisory lock', 'SELECT pg_advisory_lock_shared(1)'],
    ['an advisory lock of the transaction', 'SELECT pg_advisory_xact_lock(7022001)'],
    ['an advisory lock without waiting', 'SELECT pg_try_advisory_lock(7022001)'],
    ['an advisory lock with a qualified name', 'SELECT pg_catalog.pg_advisory_lock(7022001)'],
    ['an advisory lock with a quoted name', 'SELECT "pg_catalog" . "pg_advisory_lock" (7022001)'],
    ['an advisory lock in a condition', 'SELECT 1 FROM services WHERE pg_try_advisory_xact_lock(1)'],
    ['giving all advisory locks back', 'SELECT pg_advisory_unlock_all()'],
    ['pg_sleep', 'SELECT pg_sleep(1)'],
    ['pg_sleep as a table', 'SELECT * FROM pg_sleep_for(1)'],
    ['a sequence', `SELECT nextval('s')`],
    ['setseed', 'SELECT setseed(0.5)'],
    ['random', 'SELECT random()'],
    ['a snapshot', 'SELECT pg_export_snapshot()'],
    ['a backend', 'SELECT pg_backend_pid()'],
    ['the settings', 'SELECT current_setting($1)'],
    ['the locks of others', 'SELECT * FROM pg_locks'],
    ['the statistics', 'SELECT * FROM "pg_stats"'],
    ['the catalog', 'SELECT * FROM pg_catalog.pg_class'],
    ['information_schema', 'SELECT * FROM information_schema.tables'],
    ['a function of Timescale', `SELECT show_chunks('x')`],
    ['a job of Timescale', `SELECT add_job('x', '1h')`],
    ['an estimate over all companies', `SELECT approximate_row_count('services')`],
    ['a function nobody has listed', 'SELECT some_new_function(1)'],
    ['nothing', ''],
    ['only a comment', '-- x'],
    ['an open literal', `SELECT 'x`],
  ] as const;

  it.each(statements)('refused: %s', async (_name, sql) => {
    const values = sql.includes('$1') ? [b.orgId] : [];
    await one.tenant(a.orgId, async (scope) => {
      expect(await code(() => scope.query(sql, values))).toBe('forbidden_statement');
      // The same through Sequelize.
      const instance = scope.models.Service.sequelize;
      if (instance instanceof Sequelize && sql !== '') {
        const error = await failure(() => instance.query(sql, { transaction: scope.transaction, bind: values }));
        expect(String(error)).toMatch(/forbidden_statement/);
      }
      expect(await visible(scope)).toEqual([a.orgId]);
    });
    await nextUserSeesNothingOfA();
  });

  it('the server itself refuses two statements in one message', async () => {
    await one.tenant(a.orgId, async (scope) => {
      expect(await failure(() => leaseOf(scope).internal('SELECT 1; SELECT 2'))).toMatchObject({ sqlState: '42601' });
    }).catch((error: unknown) => {
      expect(error).toMatchObject({ code: 'aborted_transaction' });
    });
    await nextUserSeesNothingOfA();
  });

  it('a context that changed all the same is never committed', async () => {
    const name = `stolen-${Date.now()}`;
    const result = code(() =>
      one.tenant(a.orgId, async (scope) => {
        await raw(scope, `SELECT set_config('app.org_id', $1, true)`, [b.orgId]);
        await scope.query(`INSERT INTO services (org_id, id, name, type) VALUES ($1, gen_random_uuid(), $2, 'http')`, [b.orgId, name]);
      }),
    );
    expect(await result).toBe('context_changed');
    await one.tenant(b.orgId, async (scope) => expect(await scope.query('SELECT 1 FROM services WHERE name = $1', [name])).toEqual([]));
    await nextUserSeesNothingOfA();
  });

  // The check runs on the server, in the query of COMMIT (T-255): every setting is part of it, and a missing one (NULL) fails it too.
  it.each(CONTEXT_SETTINGS)('a change of %s alone is never committed, also back to empty or to another case', async (setting) => {
    const ours = setting === 'app.org_id' ? a.orgId : '';
    for (const value of [setting === 'app.org_id' ? b.orgId : 'x', ...(ours === '' ? [] : ['', ours.toUpperCase(), ` ${ours}`])]) {
      const name = `changed-${Date.now()}`;
      const result = code(() =>
        one.tenant(a.orgId, async (scope) => {
          await scope.query(`INSERT INTO services (org_id, id, name, type) VALUES ($1, gen_random_uuid(), $2, 'http')`, [a.orgId, name]);
          await raw(scope, `SELECT set_config('${setting}', $1, true)`, [value]);
        }),
      );
      expect(await result).toBe('context_changed');
      await one.tenant(a.orgId, async (scope) => expect(await scope.query('SELECT 1 FROM services WHERE name = $1', [name])).toEqual([]));
    }
    // Changed and set back before the end: the context at COMMIT is the one of the scope.
    const name = `restored-${Date.now()}`;
    await one.tenant(a.orgId, async (scope) => {
      await raw(scope, `SELECT set_config('${setting}', 'x', true)`);
      await raw(scope, `SELECT set_config('${setting}', $1, true)`, [ours]);
      await scope.query(`INSERT INTO services (org_id, id, name, type) VALUES ($1, gen_random_uuid(), $2, 'http')`, [a.orgId, name]);
    });
    await one.tenant(a.orgId, async (scope) => expect(await scope.query('SELECT 1 FROM services WHERE name = $1', [name])).toHaveLength(1));
    await nextUserSeesNothingOfA();
  });

  it('a role changed inside the scope is never committed', async () => {
    // dozor_app cannot become another role; the role of the check is replaced by one it is not, as a changed role would look.
    const original: unknown = Reflect.get(Lease.prototype, 'batch');
    vi.spyOn(Lease.prototype, 'batch').mockImplementation(function (this: Lease, ...args) {
      const sql = args[0];
      const replaced =
        typeof sql === 'string' && sql.endsWith('; COMMIT')
          ? sql.replace(`current_user::text = pg_catalog.convert_from(pg_catalog.decode('${Buffer.from('dozor_app').toString('hex')}'`, `current_user::text = pg_catalog.convert_from(pg_catalog.decode('${Buffer.from('dozor_system').toString('hex')}'`)
          : sql;
      return Reflect.apply(original as () => unknown, this, [replaced, ...args.slice(1)]) as ReturnType<Lease['batch']>;
    });
    const name = `role-${Date.now()}`;
    const result = code(() =>
      one.tenant(a.orgId, (scope) => scope.query(`INSERT INTO services (org_id, id, name, type) VALUES ($1, gen_random_uuid(), $2, 'http')`, [a.orgId, name])),
    );
    expect(await result).toBe('context_changed');
    vi.restoreAllMocks();
    await one.tenant(a.orgId, async (scope) => expect(await scope.query('SELECT 1 FROM services WHERE name = $1', [name])).toEqual([]));
  });

  it('a session-level setting left behind is overwritten by the next scope', async () => {
    const tiny = appDatabase({ poolMax: 1 });
    try {
      await tiny.tenant(a.orgId, async (scope) => {
        for (const [setting, value] of [['app.org_id', a.orgId], ['app.lookup_hash', a.agentHash.toString('hex')]]) {
          await raw(scope, `SELECT set_config('${String(setting)}', $1, false)`, [value]);
          // The local value goes back to the expected one, the session-level one stays.
          await raw(scope, `SELECT set_config('${String(setting)}', $1, true)`, [setting === 'app.org_id' ? value : '']);
        }
      });
      await tiny.lookup('email', NOBODY, async (scope) => expect(await visible(scope)).toEqual([]));
      await tiny.user(b.owner.userId, async (scope) => {
        expect(await visible(scope)).toEqual([]);
        expect(await scope.query('SELECT 1 FROM agents')).toEqual([]);
      });
    } finally {
      await tiny.close();
    }
  });

  it('a value that looks like a statement is only a value', async () => {
    const name = `x'; SELECT set_config('app.org_id', '${b.orgId}', true); --`;
    await one.tenant(a.orgId, async ({ models, transaction, query }) => {
      const created = await models.Service.create({ orgId: a.orgId, name, type: 'http' }, { transaction });
      expect((await models.Service.findOne({ where: { name }, transaction }))?.id).toBe(created.id);
      expect(await query('SELECT 1 FROM services WHERE name = $1', [name])).toHaveLength(1);
      await created.destroy({ transaction });
    });
    await nextUserSeesNothingOfA();
  });
});

describe('savepoints', () => {
  it('a failed part is undone, the context and the rest stay', async () => {
    await one.tenant(a.orgId, async (scope) => {
      const t = { transaction: scope.transaction };
      const name = `sp-${Date.now()}`;
      await scope.models.Service.create({ orgId: a.orgId, name, type: 'http' }, t);
      const error = await failure(() => scope.savepoint(() => scope.models.Service.create({ orgId: a.orgId, name, type: 'http' }, t)));
      expect(error).toMatchObject({ name: 'DbError', code: 'unique_violation', constraint: 'services_name_key' });
      expect(await visible(scope)).toEqual([a.orgId]);
      expect(await scope.models.Service.count({ where: { name }, ...t })).toBe(1);
      expect(await scope.savepoint(() => Promise.resolve('kept'))).toBe('kept');
    });
    await nextUserSeesNothingOfA();
  });

  it('a nested transaction of Sequelize is a savepoint of the same scope', async () => {
    await one.tenant(a.orgId, async (scope) => {
      const instance = scope.models.Service.sequelize;
      if (!(instance instanceof Sequelize)) throw new Error('no instance');
      await instance.transaction({ transaction: scope.transaction }, async (nested) => {
        expect(new Set((await scope.models.Service.findAll({ transaction: nested })).map((r) => r.orgId))).toEqual(new Set([a.orgId]));
      });
      expect(await visible(scope)).toEqual([a.orgId]);
    });
    await nextUserSeesNothingOfA();
  });
});

describe('roles', () => {
  it('the app client refuses any other role, above all one that bypasses RLS', async () => {
    for (const role of ['dozor_owner', 'dozor_system'] as const) {
      const wrong = createAppDatabase(options(role), defineCoreModels);
      try {
        let called = false;
        const run = wrong.tenant(a.orgId, () => {
          called = true;
          return Promise.resolve(1);
        });
        expect(await code(() => run)).toBe('wrong_role');
        expect(called).toBe(false);
      } finally {
        await wrong.close();
      }
    }
  });

  it('the system client refuses the app role and works with its own', async () => {
    const wrong = createSystemDatabase(options('dozor_app'), defineCoreModels);
    try {
      expect(await code(() => wrong.system(() => Promise.resolve(1)))).toBe('wrong_role');
    } finally {
      await wrong.close();
    }
    const system = systemDatabase();
    try {
      const rows = await system.system(({ models, transaction }) =>
        models.Check.findAll({ attributes: ['orgId', 'id', 'kind'], where: { orgId: [a.orgId, b.orgId] }, transaction }),
      );
      expect(new Set(rows.map((row) => row.orgId))).toEqual(new Set([a.orgId, b.orgId]));
      expect(await code(() => system.system(({ models, transaction }) => models.Check.findAll({ transaction })))).toBe('permission_denied');
      expect(await code(() => system.system(({ query }) => query('SELECT 1 FROM users')))).toBe('permission_denied');
    } finally {
      await system.close();
    }
  });

  it('two clients in one process have their own model classes', async () => {
    const system = systemDatabase();
    try {
      expect(system.models.Service).not.toBe(many.models.Service);
      expect(Object.getPrototypeOf(many.models.Service)).toBe(Model);
      expect(many.models.Service.sequelize).not.toBe(system.models.Service.sequelize);
    } finally {
      await system.close();
    }
  });
});

describe('logging', () => {
  it('nothing is printed, whatever happens', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    await many.tenant(a.orgId, visible);
    await failure(() => many.tenant(a.orgId, ({ query }) => query('SELECT $1::uuid', ['secret-value'])));
    await failure(() => many.tenant(a.orgId, { timeoutMs: 100 }, (scope) => slow(scope)));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(out).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
  });
});
