// The scope janitor and migration 0003-95 against the slot database (DOZOR_IT_SLOT, e.g. t177): the strip after 31 days (database clock)
// with its audit rows, the window edge, idempotency, the row limit, two companies, the lock order against a request (no 40P01), the
// env-refs trigger that refuses an archived environment, and the scope of invites and tokens that only narrows.
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DbError, uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, DATABASE, type System, systemDatabase } from '../integration/support.ts';
import type { Logger } from '../logger.ts';
import { silentLogger } from '../logger.ts';
import { AUDIT_ACTION, ScopeJanitor, STRIP_AFTER_MS } from './scopes.ts';

let app: App;
let system: System;
const GRACE_S = STRIP_AFTER_MS / 1000;

interface World {
  readonly orgId: string;
  readonly live: string;
  /** Archived 31 days and a minute ago (database clock): stripped. */
  readonly old: string;
  /** Archived a minute less than 31 days ago (past the restore window, inside the extra day): stays. */
  readonly edge: string;
  readonly users: { readonly wide: string; readonly onlyOld: string; readonly all: string };
  readonly tokens: { readonly listed: string; readonly all: string };
  readonly invite: string;
}

async function person(): Promise<string> {
  const userId = uuidv7();
  await app.user(userId, ({ query }) =>
    query('INSERT INTO users (id, email, locale, timezone, name) VALUES ($1, $2, $3, $4, $5)', [userId, `${randomUUID().slice(0, 8)}@example.invalid`, 'ru', 'Europe/Moscow', 'Hidden']),
  );
  return userId;
}

async function member(orgId: string, userId: string, role: string, scope: string[] | null): Promise<void> {
  await app.tenant(orgId, { userId }, ({ query }) =>
    query('INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, $3, $4, $5)', [orgId, userId, role, scope === null ? 'all' : 'list', scope ?? []]),
  );
}

const token = (orgId: string, scope: string[] | null): Promise<string> =>
  app.tenant(orgId, async ({ query }) => {
    const id = uuidv7();
    await query(`INSERT INTO api_tokens (org_id, id, name, token_hash, mask, scopes, scope_kind, env_scope) VALUES ($1, $2, 'CI', $3, 'm', '{deploys:write}', $4, $5)`, [
      orgId,
      id,
      randomBytes(32),
      scope === null ? 'all' : 'list',
      scope ?? [],
    ]);
    return id;
  });

/** Archives `envId` `agoS` seconds before now() of the database; null restores it. */
const archive = (orgId: string, envId: string, agoS: number | null): Promise<unknown> =>
  app.tenant(orgId, ({ query }) =>
    agoS === null
      ? query('UPDATE environments SET archived_at = NULL WHERE id = $1', [envId])
      : query('UPDATE environments SET archived_at = now() - make_interval(secs => $2) WHERE id = $1', [envId, agoS]),
  );

async function world(): Promise<World> {
  const orgId = uuidv7();
  const [live, old, edge] = [uuidv7(), uuidv7(), uuidv7()];
  const owner = await person();
  await app.tenant(orgId, { userId: owner }, async ({ query }) => {
    await query('INSERT INTO orgs (id, name, slug, region, timezone) VALUES ($1, $2, $3, $4, $5)', [orgId, 'Janitor IT', `it-${randomUUID().slice(0, 8)}`, 'eu', 'Europe/Berlin']);
    await query('INSERT INTO environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, $3, $4, true), ($1, $5, $6, $7, false), ($1, $8, $9, $10, false)', [
      orgId,
      live,
      'Production',
      'production',
      old,
      'Old',
      'old',
      edge,
      'Edge',
      'edge',
    ]);
    await query(`INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'owner', 'all', '{}')`, [orgId, owner]);
  });
  const users = { wide: await person(), onlyOld: await person(), all: await person() };
  await member(orgId, users.wide, 'engineer', [live, old, edge]);
  await member(orgId, users.onlyOld, 'viewer', [old]);
  await member(orgId, users.all, 'admin', null);
  const tokens = { listed: await token(orgId, [old, live]), all: await token(orgId, null) };
  const invite = await app.tenant(orgId, async ({ query }) => {
    const id = uuidv7();
    await query(`INSERT INTO invites (org_id, id, email, role, scope_kind, env_scope, token_hash, expires_at) VALUES ($1, $2, 'x@example.invalid', 'viewer', 'list', $3, $4, now())`, [
      orgId,
      id,
      [edge, old],
      randomBytes(32),
    ]);
    return id;
  });
  // Archived only now: the scopes named them while they were live.
  await archive(orgId, old, GRACE_S + 60);
  await archive(orgId, edge, GRACE_S - 60);
  return { orgId, live, old, edge, users, tokens, invite };
}

const scopes = (w: World): Promise<Record<string, { kind: string; ids: string[] }>> =>
  app.tenant(w.orgId, async ({ query }) => {
    const out: Record<string, { kind: string; ids: string[] }> = {};
    for (const row of await query('SELECT user_id::text AS k, scope_kind, env_scope FROM memberships UNION ALL SELECT id::text, scope_kind, env_scope FROM api_tokens UNION ALL SELECT id::text, scope_kind, env_scope FROM invites')) {
      out[String(row['k'])] = { kind: String(row['scope_kind']), ids: (row['env_scope'] as string[]).slice().sort() };
    }
    return out;
  });

const audits = (w: World): Promise<Record<string, unknown>[]> =>
  app.tenant(w.orgId, ({ query }) => query('SELECT actor_type, actor_id, action, object_type, object_id, env_id, diff, source FROM audit_log WHERE action = $1 ORDER BY object_type, object_id', [AUDIT_ACTION]));

async function state(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'ok';
  } catch (error) {
    if (error instanceof DbError) return `${error.sqlState ?? '?'} ${error.constraint ?? ''}`.trim();
    throw error;
  }
}

const sorted = (ids: string[]): string[] => ids.slice().sort();
const janitor = (rowsPerStatement = 500, logger: Logger = silentLogger): ScopeJanitor => new ScopeJanitor({ system, app, logger, rowsPerStatement, companiesPerRun: 10_000 });

// The sql guard of the database client refuses pg_* relations: a plain connection of the app role (pg of the database package) counts the
// backends of this run (application_name worker-it) that wait for a lock.
interface PgClient {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: { n: number }[] }>;
  end(): Promise<void>;
}
async function waitForLockWaits(count: number): Promise<void> {
  const load = createRequire(join(import.meta.dirname, '..', '..', '..', '..', 'packages', 'database', 'package.json'));
  const { Client } = load('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/${DATABASE}` });
  await client.connect();
  try {
    const until = Date.now() + 15_000;
    for (;;) {
      const { rows } = await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = 'worker-it'");
      if ((rows[0]?.n ?? 0) >= count) return;
      if (Date.now() > until) throw new Error(`fewer than ${String(count)} backends waited for a lock`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await client.end();
  }
}

function latch(): { opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

afterAll(async () => {
  await app.close();
  await system.close();
});

describe('migration 0003-95', () => {
  it('the env-refs trigger: an archived environment cannot be added to any scope or agent; an id already there stays; restored it can', async () => {
    const w = await world();
    const add = (sql: string, values: unknown[]): Promise<string> => state(() => app.tenant(w.orgId, ({ query }) => query(sql, values)));
    expect(await add('UPDATE memberships SET env_scope = env_scope || $2::uuid WHERE user_id = $1', [w.users.onlyOld, w.edge])).toBe('23503 memberships_env_refs');
    expect(await add(`INSERT INTO api_tokens (org_id, id, name, token_hash, mask, scopes, scope_kind, env_scope) VALUES ($1, $2, 'x', $3, 'm', '{deploys:write}', 'list', $4)`, [w.orgId, uuidv7(), randomBytes(32), [w.live, w.old]])).toBe('23503 api_tokens_env_refs');
    expect(await add(`INSERT INTO invites (org_id, id, email, role, scope_kind, env_scope, token_hash, expires_at) VALUES ($1, $2, 'y@example.invalid', 'viewer', 'list', $3, $4, now())`, [w.orgId, uuidv7(), [w.old], randomBytes(32)])).toBe('23503 invites_env_refs');
    expect(await add(`INSERT INTO agents (org_id, id, name, token_hash, env_ids) VALUES ($1, $2, 'a', $3, $4)`, [w.orgId, uuidv7(), randomBytes(32), [w.edge]])).toBe('23503 agents_env_refs');
    // Other edits of a row that keeps an archived id, and a live id added next to it, still pass.
    expect(await add(`UPDATE memberships SET role = 'engineer' WHERE user_id = $1`, [w.users.onlyOld])).toBe('ok');
    expect(await add('UPDATE memberships SET env_scope = env_scope || $2::uuid WHERE user_id = $1', [w.users.onlyOld, w.live])).toBe('ok');
    await archive(w.orgId, w.edge, null);
    expect(await add('UPDATE memberships SET env_scope = env_scope || $2::uuid WHERE user_id = $1', [w.users.onlyOld, w.edge])).toBe('ok');
  });

  it('dozor_app may only narrow the env_scope of invites and API tokens, and never change their scope_kind', async () => {
    const w = await world();
    const run = (sql: string, values: unknown[]): Promise<string> => state(() => app.tenant(w.orgId, ({ query }) => query(sql, values)));
    // Widening, also by a live environment, and replacing are refused whoever asks.
    expect(await run('UPDATE api_tokens SET env_scope = env_scope || $2::uuid WHERE id = $1', [w.tokens.listed, w.edge])).toBe('23514 api_tokens_env_scope_narrow');
    expect(await run('UPDATE invites SET env_scope = $2 WHERE id = $1', [w.invite, [w.live]])).toBe('23514 invites_env_scope_narrow');
    expect(await run(`UPDATE invites SET env_scope = $2 WHERE id = $1`, [w.invite, [w.edge, w.old, w.live]])).toBe('23514 invites_env_scope_narrow');
    // A scope of every environment stays so.
    expect(await run('UPDATE api_tokens SET env_scope = $2 WHERE id = $1', [w.tokens.all, [w.live]])).toMatch(/^23514/);
    // Narrowing passes, down to nothing.
    expect(await run('UPDATE api_tokens SET env_scope = $2 WHERE id = $1', [w.tokens.listed, [w.live]])).toBe('ok');
    expect(await run('UPDATE invites SET env_scope = $2 WHERE id = $1', [w.invite, [w.edge]])).toBe('ok');
    expect(await run(`UPDATE invites SET env_scope = '{}' WHERE id = $1`, [w.invite])).toBe('ok');
    expect(await run(`UPDATE api_tokens SET scope_kind = 'all', env_scope = '{}' WHERE id = $1`, [w.tokens.listed])).toBe('42501');
    expect(await run(`UPDATE invites SET scope_kind = 'all' WHERE id = $1`, [w.invite])).toBe('42501');
    // Members are changed by the API both ways (no narrow rule there).
    expect(await run('UPDATE memberships SET env_scope = env_scope || $2::uuid WHERE user_id = $1', [w.users.onlyOld, w.live])).toBe('ok');
  });
});

describe('the scope janitor', () => {
  it('strips ids archived more than 31 days ago (database clock), keeps those inside the grace, audits each row, and is idempotent', async () => {
    const w = await world();
    const other = await world();
    const before = await scopes(w);
    const first = await janitor().run();
    expect(first.failed).toBe(0);
    const after = await scopes(w);
    expect(after[w.users.wide]).toEqual({ kind: 'list', ids: sorted([w.live, w.edge]) });
    // Named only an archived environment: an empty list, which grants nothing; never every environment.
    expect(after[w.users.onlyOld]).toEqual({ kind: 'list', ids: [] });
    expect(after[w.users.all]).toEqual({ kind: 'all', ids: [] });
    expect(after[w.tokens.listed]).toEqual({ kind: 'list', ids: [w.live] });
    expect(after[w.tokens.all]).toEqual({ kind: 'all', ids: [] });
    expect(after[w.invite]).toEqual({ kind: 'list', ids: [w.edge] });
    // The other company had its own environments stripped, nothing of this one.
    expect((await scopes(other))[other.users.wide]).toEqual({ kind: 'list', ids: sorted([other.live, other.edge]) });

    const entries = await audits(w);
    expect(entries.map((e) => `${String(e['object_type'])} ${String(e['object_id'])}`).sort()).toEqual(
      [`api_token ${w.tokens.listed}`, `invite ${w.invite}`, `member ${w.users.onlyOld}`, `member ${w.users.wide}`].sort(),
    );
    for (const entry of entries) expect(entry).toMatchObject({ actor_type: 'system', actor_id: null, action: AUDIT_ACTION, env_id: null, source: 'system' });
    const diff = entries.find((e) => e['object_id'] === w.users.wide)?.['diff'] as { before: { env_scope: string[] }; after: { env_scope: string[] } };
    expect(sorted(diff.before.env_scope)).toEqual(before[w.users.wide]?.ids);
    expect(sorted(diff.after.env_scope)).toEqual(sorted([w.live, w.edge]));

    // A second run (or a second worker after the first): nothing changes, no new audit row.
    expect(await janitor().run()).toMatchObject({ failed: 0 });
    expect(await scopes(w)).toEqual(after);
    expect(await audits(w)).toHaveLength(4);

    // Once the edge environment passes the window (a second over 31 days) it leaves the scopes too.
    await archive(w.orgId, w.edge, GRACE_S + 1);
    await janitor().run();
    const later = await scopes(w);
    expect(later[w.users.wide]).toEqual({ kind: 'list', ids: [w.live] });
    expect(later[w.invite]).toEqual({ kind: 'list', ids: [] });
    expect(await audits(w)).toHaveLength(6);
  });

  it('a restored environment is never stripped', async () => {
    const w = await world();
    await archive(w.orgId, w.old, null);
    await janitor().run();
    expect((await scopes(w))[w.users.onlyOld]).toEqual({ kind: 'list', ids: [w.old] });
  });

  it('a bounded statement: with one row per statement the company is finished over several runs', async () => {
    const w = await world();
    const j = janitor(1);
    for (let run = 0; run < 50; run += 1) {
      const s = await scopes(w);
      if (s[w.users.wide]?.ids.includes(w.old) !== true && s[w.users.onlyOld]?.ids.length === 0 && s[w.tokens.listed]?.ids.length === 1 && s[w.invite]?.ids.length === 1) break;
      const report = await j.run();
      expect(report.memberships + report.apiTokens + report.invites).toBeLessThanOrEqual(3);
      expect(report.failed).toBe(0);
    }
    const done = await scopes(w);
    expect(done[w.users.wide]).toEqual({ kind: 'list', ids: sorted([w.live, w.edge]) });
    expect(done[w.users.onlyOld]).toEqual({ kind: 'list', ids: [] });
    expect(done[w.tokens.listed]).toEqual({ kind: 'list', ids: [w.live] });
    expect(done[w.invite]).toEqual({ kind: 'list', ids: [w.edge] });
  });

  it('lock order against a request (membership FOR SHARE, then the company row): no 40P01, the held row is stripped on the next pass', async () => {
    const w = await world();
    const failures: string[] = [];
    const logger: Logger = {
      info: () => undefined,
      warn: () => undefined,
      error: (_event, error) => failures.push(error instanceof DbError ? (error.sqlState ?? '?') : 'other'),
    };
    const blocked = latch();
    const holding = latch();
    // Holds the company row, so that the janitor queues for it BEFORE the request does (the order of the waiters is the order of the queue).
    const blocker = app.tenant(w.orgId, async ({ query }) => {
      await query('SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [w.orgId]);
      holding.open();
      await blocked.opened;
    });
    await holding.opened;
    const run = janitor(500, logger).run();
    await waitForLockWaits(1);
    // The request: its member row FOR SHARE (the pipeline of every non-GET), then the company row (a handler) behind the janitor.
    const shared = latch();
    const request = state(() =>
      app.tenant(w.orgId, async ({ query }) => {
        await query('SELECT user_id FROM memberships WHERE user_id = $1 FOR SHARE', [w.users.wide]);
        shared.open();
        await query('SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [w.orgId]);
      }),
    );
    await shared.opened;
    await waitForLockWaits(2);
    blocked.open();
    await blocker;
    // Without SKIP LOCKED the janitor waits for the member row while the request waits for the company row: a deadlock (40P01).
    const report = await run;
    expect(await request).toBe('ok');
    expect(failures).toEqual([]);
    expect(report.failed).toBe(0);
    const once = await scopes(w);
    // The held row was skipped; the others were stripped.
    expect(once[w.users.wide]?.ids).toContain(w.old);
    expect(once[w.users.onlyOld]).toEqual({ kind: 'list', ids: [] });
    expect(once[w.tokens.listed]).toEqual({ kind: 'list', ids: [w.live] });
    await janitor().run();
    expect((await scopes(w))[w.users.wide]).toEqual({ kind: 'list', ids: sorted([w.live, w.edge]) });
  });
});
