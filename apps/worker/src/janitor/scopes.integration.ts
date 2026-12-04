// The scope janitor and migration 0003-04 against the slot database (DOZOR_IT_SLOT, e.g. t177): the strip after 30 days with its audit
// rows, the boundary, idempotency, the row limit, two companies, and the env-refs trigger that refuses an archived environment.
import { randomBytes, randomUUID } from 'node:crypto';
import { DbError, uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, type System, systemDatabase } from '../integration/support.ts';
import { silentLogger } from '../logger.ts';
import { AUDIT_ACTION, RESTORE_MS, ScopeJanitor } from './scopes.ts';

let app: App;
let system: System;
/** The clock of the janitor; archive times are set relative to it. */
const T = Math.floor((Date.now() - 60_000) / 1000) * 1000;

interface World {
  readonly orgId: string;
  readonly live: string;
  /** Archived 30 days and 1 ms before T: stripped at T. */
  readonly old: string;
  /** Archived exactly 30 days before T: still restorable at T, stripped at T + 1 ms. */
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

const archive = (orgId: string, envId: string, at: number | null): Promise<unknown> =>
  app.tenant(orgId, ({ query }) => query('UPDATE environments SET archived_at = $2 WHERE id = $1', [envId, at === null ? null : new Date(at)]));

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
  await archive(orgId, old, T - RESTORE_MS - 1);
  await archive(orgId, edge, T - RESTORE_MS);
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
const janitor = (now: number, rowsPerStatement = 500): ScopeJanitor => new ScopeJanitor({ system, app, logger: silentLogger, now: () => now, rowsPerStatement, companiesPerRun: 10_000 });

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

afterAll(async () => {
  await app.close();
  await system.close();
});

describe('migration 0003-04: the env-refs trigger refuses an archived environment', () => {
  it('cannot be added to any scope or agent; an id that is already there stays; restored it can be added again', async () => {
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

  it('dozor_app may now write env_scope of invites and API tokens (the janitor), not their scope_kind', async () => {
    const w = await world();
    const run = (sql: string, values: unknown[]): Promise<string> => state(() => app.tenant(w.orgId, ({ query }) => query(sql, values)));
    expect(await run('UPDATE api_tokens SET env_scope = $2 WHERE id = $1', [w.tokens.listed, [w.live]])).toBe('ok');
    expect(await run('UPDATE invites SET env_scope = $2 WHERE id = $1', [w.invite, [w.edge]])).toBe('ok');
    expect(await run(`UPDATE api_tokens SET scope_kind = 'all', env_scope = '{}' WHERE id = $1`, [w.tokens.listed])).toBe('42501');
    expect(await run(`UPDATE invites SET scope_kind = 'all' WHERE id = $1`, [w.invite])).toBe('42501');
  });
});

describe('the scope janitor', () => {
  it('strips ids archived more than 30 days ago, keeps the one archived exactly 30 days ago, audits each row, and is idempotent', async () => {
    const w = await world();
    const other = await world();
    const before = await scopes(w);
    const first = await janitor(T).run();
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
    expect(entries.map((e) => [e['object_type'], e['object_id']])).toEqual(
      [
        ['api_token', w.tokens.listed],
        ['invite', w.invite],
        ['member', w.users.onlyOld],
        ['member', w.users.wide],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1]))),
    );
    for (const entry of entries) expect(entry).toMatchObject({ actor_type: 'system', actor_id: null, action: AUDIT_ACTION, env_id: null, source: 'api' });
    const diff = entries.find((e) => e['object_id'] === w.users.wide)?.['diff'] as { before: { env_scope: string[] }; after: { env_scope: string[] } };
    expect(sorted(diff.before.env_scope)).toEqual(before[w.users.wide]?.ids);
    expect(sorted(diff.after.env_scope)).toEqual(sorted([w.live, w.edge]));

    // A second run (or a second worker after the first): nothing changes, no new audit row.
    expect(await janitor(T).run()).toMatchObject({ failed: 0 });
    expect(await scopes(w)).toEqual(after);
    expect(await audits(w)).toHaveLength(4);

    // One millisecond later the edge environment can no longer be restored and leaves the scopes too.
    await janitor(T + 1).run();
    const later = await scopes(w);
    expect(later[w.users.wide]).toEqual({ kind: 'list', ids: [w.live] });
    expect(later[w.invite]).toEqual({ kind: 'list', ids: [] });
    expect(await audits(w)).toHaveLength(6);
  });

  it('a restored environment is never stripped', async () => {
    const w = await world();
    await archive(w.orgId, w.old, null);
    await janitor(T).run();
    expect((await scopes(w))[w.users.onlyOld]).toEqual({ kind: 'list', ids: [w.old] });
  });

  it('a bounded statement: with one row per statement the company is finished over several runs', async () => {
    const w = await world();
    const j = janitor(T, 1);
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
});
