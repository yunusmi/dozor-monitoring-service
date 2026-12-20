// What a scope sends to the server (T-255): BEGIN with the context in one round trip, the check of the context with COMMIT in a second,
// then DISCARD ALL, which the caller does not wait for, but which the next user of the connection always does. Every message the
// driver sends is counted, so a scope that pays more round trips again fails here.
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { defineCoreModels } from '../../models/core/index.ts';
import { createAppDatabase } from '../database.ts';
import { DbError, type Scope } from '../index.ts';
import { Lease } from '../lease.ts';
import { type App, appDatabase, type Company, createCompany, failure, options, raw, type System, systemDatabase } from './support.ts';

const visible = async (scope: Pick<Scope<unknown>, 'query'>): Promise<unknown[]> =>
  (await scope.query('SELECT DISTINCT org_id FROM services ORDER BY 1')).map((row) => row.org_id);
const pidOf = async (scope: Pick<Scope<unknown>, 'transaction'>): Promise<unknown> => (await raw(scope, 'SELECT pg_backend_pid() AS pid'))[0]?.pid;
const NOBODY = 'nobody@example.invalid';

let a: Company;
let b: Company;
let one: App;
let system: System;

beforeAll(async () => {
  const setup = appDatabase({ poolMax: 2 });
  try {
    a = await createCompany(setup);
    b = await createCompany(setup);
  } finally {
    await setup.close();
  }
  one = appDatabase({ poolMax: 1 });
  system = systemDatabase({ poolMax: 1 });
  // The first connection of a pool asks for types: not a message of a scope.
  await one.lookup('email', NOBODY, () => Promise.resolve());
  await system.system(() => Promise.resolve());
});
afterAll(async () => {
  await one.close();
  await system.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** A name for each message the driver sends: the two queries of the scope by their form, every other one as it is. */
function kind(config: unknown): string {
  const text: unknown = typeof config === 'string' ? config : typeof config === 'object' && config !== null ? Reflect.get(config, 'text') : undefined;
  if (typeof text !== 'string') return '?';
  if (text.startsWith('BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE; SELECT pg_catalog.set_config(') && text.split(';').length === 2) return 'BEGIN+context';
  if (text.startsWith('SELECT (CASE WHEN pg_catalog.current_setting(') && text.endsWith('; COMMIT') && text.split(';').length === 2) return 'check+COMMIT';
  return text;
}

/** Every message sent through the driver from now on, and when DISCARD ALL has answered. */
function recordMessages(): { readonly sent: string[]; readonly discarded: () => number } {
  const sent: string[] = [];
  let discarded = 0;
  const original: unknown = Reflect.get(pg.Client.prototype, 'query');
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]): never {
    const name = kind(args[0]);
    sent.push(name);
    const answer: unknown = Reflect.apply(original as (...a: unknown[]) => unknown, this, args);
    if (name === 'DISCARD ALL' && answer instanceof Promise) {
      answer.then(
        () => (discarded += 1),
        () => (discarded += 1),
      );
    }
    return answer as never;
  });
  return { sent, discarded: () => discarded };
}

/** Until DISCARD ALL of the last scope has answered (the caller does not wait for it). */
async function settled(record: { readonly discarded: () => number }, count: number): Promise<void> {
  await vi.waitFor(() => expect(record.discarded()).toBe(count), { timeout: 5_000, interval: 10 });
}

describe('round trips of a scope', () => {
  it('a scope without statements sends three messages: BEGIN with the context, the check with COMMIT, DISCARD ALL', async () => {
    const record = recordMessages();
    await one.tenant(a.orgId, () => Promise.resolve());
    await settled(record, 1);
    expect(record.sent).toEqual(['BEGIN+context', 'check+COMMIT', 'DISCARD ALL']);
  });

  it('every kind of scope costs the same, and each statement of the caller one more', async () => {
    const record = recordMessages();
    const statements = (scope: Pick<Scope<unknown>, 'query'>) => async (): Promise<void> => {
      await scope.query('SELECT 1 AS x');
      await scope.query('SELECT 2 AS x');
    };
    await one.tenant(a.orgId, (scope) => statements(scope)());
    await settled(record, 1);
    await one.tenant(a.orgId, { userId: a.owner.userId }, (scope) => statements(scope)());
    await settled(record, 2);
    await one.user(a.owner.userId, (scope) => statements(scope)());
    await settled(record, 3);
    await one.lookup('hash', a.agentHash, (scope) => statements(scope)());
    await settled(record, 4);
    await system.system((scope) => statements(scope)());
    await settled(record, 5);
    const scope = ['BEGIN+context', 'SELECT 1 AS x', 'SELECT 2 AS x', 'check+COMMIT', 'DISCARD ALL'];
    expect(record.sent).toEqual([...scope, ...scope, ...scope, ...scope, ...scope]);
  });

  it('a model call is one message as well', async () => {
    const record = recordMessages();
    await one.tenant(a.orgId, ({ models, transaction }) => models.Service.findAll({ transaction, limit: 1 }));
    await settled(record, 1);
    expect(record.sent).toHaveLength(4);
    expect([record.sent[0], record.sent[2], record.sent[3]]).toEqual(['BEGIN+context', 'check+COMMIT', 'DISCARD ALL']);
  });

  it('a failed scope: BEGIN with the context, ROLLBACK, DISCARD ALL', async () => {
    const record = recordMessages();
    await failure(() => one.tenant(a.orgId, () => Promise.reject(new Error('mine'))));
    await settled(record, 1);
    expect(record.sent).toEqual(['BEGIN+context', 'ROLLBACK', 'DISCARD ALL']);
    record.sent.length = 0;
    expect(await failure(() => one.tenant(a.orgId, (scope) => scope.query('SELECT 1 / 0')))).toMatchObject({ code: 'invalid_value' });
    await settled(record, 2);
    expect(record.sent).toEqual(['BEGIN+context', 'SELECT 1 / 0', 'ROLLBACK', 'DISCARD ALL']);
  });

  it('a wrong role ends after the first message, the callback never runs', async () => {
    const wrong = createAppDatabase(options('dozor_system'), defineCoreModels);
    try {
      await failure(() => wrong.tenant(a.orgId, () => Promise.resolve()));
      const record = recordMessages();
      let called = false;
      const error = await failure(() =>
        wrong.tenant(a.orgId, () => {
          called = true;
          return Promise.resolve();
        }),
      );
      expect(error).toMatchObject({ code: 'wrong_role' });
      expect(called).toBe(false);
      await settled(record, 1);
      expect(record.sent).toEqual(['BEGIN+context', 'ROLLBACK', 'DISCARD ALL']);
    } finally {
      await wrong.close();
    }
  });
});

describe('DISCARD ALL without waiting', () => {
  /** DISCARD ALL waits for `gate`, then does `then` (the real one by default). */
  function holdDiscard(then: (lease: Lease, run: (sql: string) => ReturnType<Lease['internal']>) => ReturnType<Lease['internal']> = (_, run) => run('DISCARD ALL')): {
    readonly events: string[];
    readonly release: () => void;
  } {
    const events: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original: unknown = Reflect.get(Lease.prototype, 'internal');
    vi.spyOn(Lease.prototype, 'internal').mockImplementation(async function (this: Lease, ...args) {
      const run = (sql: string): ReturnType<Lease['internal']> => Reflect.apply(original as () => unknown, this, [sql]) as ReturnType<Lease['internal']>;
      if (args[0] !== 'DISCARD ALL') return Reflect.apply(original as () => unknown, this, args) as Awaited<ReturnType<Lease['internal']>>;
      events.push('DISCARD asked');
      await gate;
      try {
        return await then(this, run);
      } finally {
        events.push('DISCARD answered');
      }
    });
    return { events, release };
  }

  /** The second scope on the only connection: when it runs, its connection, what it sees and what the session kept. */
  const second = (events: string[]) =>
    one.tenant(b.orgId, async (scope) => {
      events.push('second runs');
      const [row] = await raw(scope, `SELECT pg_backend_pid() AS pid, coalesce(current_setting('app.planted', true), '') AS planted`);
      return { pid: row?.pid, planted: row?.planted, visible: await visible(scope) };
    });
  const firstScope = async (events: string[]): Promise<unknown> => {
    const pid = await one.tenant(a.orgId, async (scope) => {
      // Left on the session on purpose: only DISCARD ALL removes it.
      await raw(scope, `SELECT set_config('app.planted', 'from-a', false)`);
      expect(await visible(scope)).toEqual([a.orgId]);
      return pidOf(scope);
    });
    events.push('first returned');
    return pid;
  };
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  it('the result comes back before DISCARD ALL has answered; the next scope on the connection runs only after it', async () => {
    const { events, release } = holdDiscard();
    const pid = await firstScope(events);
    expect(events).toEqual(['DISCARD asked', 'first returned']);
    const next = second(events);
    await wait(300);
    // The connection is still taken: the second scope waits for it.
    expect(events).toEqual(['DISCARD asked', 'first returned']);
    release();
    const seen = await next;
    // (Then the DISCARD ALL of the second scope.)
    expect(events.slice(0, 4)).toEqual(['DISCARD asked', 'first returned', 'DISCARD answered', 'second runs']);
    // The same connection, emptied.
    expect(seen).toEqual({ pid, planted: '', visible: [b.orgId] });
  });

  it('a DISCARD ALL that fails: the connection is closed, the next scope gets another one, never the old session', async () => {
    const { events, release } = holdDiscard(() => Promise.reject(new DbError('connection')));
    const pid = await firstScope(events);
    const next = second(events);
    await wait(300);
    expect(events).toEqual(['DISCARD asked', 'first returned']);
    release();
    const seen = await next;
    expect(events.slice(0, 4)).toEqual(['DISCARD asked', 'first returned', 'DISCARD answered', 'second runs']);
    expect(seen.pid).not.toBe(pid);
    expect(seen).toMatchObject({ planted: '', visible: [b.orgId] });
  });

  it('a DISCARD ALL answered by another command: the session was not emptied, the connection is closed', async () => {
    // What answers is a real statement that empties nothing.
    const { events, release } = holdDiscard((_, run) => run('SELECT 1'));
    const pid = await firstScope(events);
    release();
    const seen = await second(events);
    expect(seen.pid).not.toBe(pid);
    expect(seen).toMatchObject({ planted: '', visible: [b.orgId] });
  });

  it('a DISCARD ALL after a rollback is not waited for either, and is waited for by the next user', async () => {
    const { events, release } = holdDiscard();
    let pid: unknown;
    await failure(() =>
      one.tenant(a.orgId, async (scope) => {
        await raw(scope, `SELECT set_config('app.planted', 'from-a', false)`);
        pid = await pidOf(scope);
        throw new Error('mine');
      }),
    );
    events.push('first returned');
    const next = second(events);
    await wait(300);
    expect(events).toEqual(['DISCARD asked', 'first returned']);
    release();
    expect(await next).toEqual({ pid, planted: '', visible: [b.orgId] });
  });

  it('close() waits for the connections on their way back', async () => {
    const own = appDatabase({ poolMax: 1 });
    const { events, release } = holdDiscard();
    await own.tenant(a.orgId, () => Promise.resolve());
    let closed = false;
    const closing = own.close().then(() => {
      closed = true;
    });
    await wait(300);
    expect(closed).toBe(false);
    release();
    await closing;
    expect(events).toEqual(['DISCARD asked', 'DISCARD answered']);
  });
});

describe('values of the context are only values', () => {
  /** What the scope set, read back in the scope. */
  const settings = (scope: Pick<Scope<unknown>, 'transaction'>) =>
    raw(
      scope,
      `SELECT current_setting('app.org_id', true) AS org, current_setting('app.user_id', true) AS "user",
              current_setting('app.lookup_email', true) AS email, current_setting('app.lookup_hash', true) AS hash,
              current_setting('app.lookup_identity', true) AS identity, current_setting('app.lookup_public', true) AS public`,
    );
  const none = { org: '', user: '', email: '', hash: '', identity: '', public: '' };
  const HOSTILE = [
    "o'brien@example.com",
    `x'); SELECT set_config('app.org_id', '${'0190a000-0000-7000-8000-00000000000c'}', true); --@example.com`,
    'a\\b@example.com',
    "a\\'; COMMIT; --@example.com",
    "E'\\x27'@example.com",
    '$$; ROLLBACK; $$',
    '"quoted"@example.com',
    "'||current_user||'",
    '/* */ -- x',
    ';',
    '%_\u007f',
    'ünïcödé-€-😀@example.com',
  ];

  it('a hostile address, slug or subject is set exactly, sees nothing and is committed', async () => {
    for (const value of [...HOSTILE, 'a'.repeat(254)]) {
      expect(await one.lookup('email', value, async (scope) => ({ set: (await settings(scope))[0], visible: await visible(scope) }))).toEqual({
        set: { ...none, email: value },
        visible: [],
      });
    }
    for (const value of HOSTILE) {
      expect((await one.lookup('public', value, settings))[0]).toEqual({ ...none, public: value });
      expect((await one.lookup('identity', { provider: 'github', subject: value }, settings))[0]).toEqual({ ...none, identity: `github:${value}` });
    }
  });

  it('a hostile value cannot reach the company of another scope', async () => {
    const value = `x', true), set_config('app.org_id', '${b.orgId}', true), set_config('app.lookup_public', '`;
    const seen = await one.lookup('public', value, async (scope) => ({ set: (await settings(scope))[0], visible: await visible(scope) }));
    expect(seen).toEqual({ set: { ...none, public: value }, visible: [] });
    // And the next user of the connection, a company, sees only itself.
    expect(await one.tenant(a.orgId, visible)).toEqual([a.orgId]);
  });

  it('a value that cannot be written is refused before any message is sent', async () => {
    const record = recordMessages();
    for (const value of ['a\u0000b@x', 'a\ud800@x', '\u001f']) {
      expect(await failure(() => one.lookup('email', value, visible))).toMatchObject({ code: 'invalid_context' });
      expect(await failure(() => one.lookup('public', value, visible))).toMatchObject({ code: 'invalid_context' });
    }
    expect(record.sent).toEqual([]);
  });
});
