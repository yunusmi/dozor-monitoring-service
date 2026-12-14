// Database tests of telegram_chat_problems (T-300, migration 0004-05), the X8 banner «Telegram не принимает сообщения»: the statements of
// the worker's sender (notifier/telegram state.ts) under dozor_app, the constraints of a row, one row per channel, the channel of the own
// company only, the cascade with the channel and what dozor_app and dozor_system may do. Catalog, isolation and model tests cover the table
// through area.ts.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../../client/uuid.ts';
import { type App, appDatabase, asContext, type Company, connect, createCompany, stateOf } from '../../client/integration/support.ts';
import { TELEGRAM_CHAT_PROBLEMS } from './values.ts';

let db: App;
let a: Company;
let b: Company;
let app: pg.Client;
let system: pg.Client;

beforeAll(async () => {
  db = appDatabase();
  a = await createCompany(db);
  b = await createCompany(db);
  app = await connect('dozor_app');
  system = await connect('dozor_system');
  // createCompany adds the rows of the area fixture (one banner): these tests start from a company without one.
  for (const company of [a, b]) await db.tenant(company.orgId, ({ query }) => query('DELETE FROM telegram_chat_problems'));
});
afterAll(async () => {
  await app.end();
  await system.end();
  await db.close();
});

const inOrg = <T>(client: pg.Client, orgId: string, fn: () => Promise<T>): Promise<T> => asContext(client, { 'app.org_id': orgId }, fn);

/** A telegram channel of the company, in the transaction of the caller. */
async function channel(client: pg.Client, company: Company): Promise<string> {
  const id = uuidv7();
  await client.query(`INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'telegram', 'Ops', $3)`, [
    company.orgId,
    id,
    JSON.stringify({ chat_id: '-100200300', bot_token: { secret: 'telegram-bot-token' } }),
  ]);
  return id;
}

// The statements of SQL_CHAT_PROBLEMS (apps/worker notifier/telegram/state.ts), word for word.
async function mark(client: pg.Client, orgId: string, channelId: string, problem: string): Promise<void> {
  await client.query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
  const found = await client.query('SELECT id FROM notification_channels WHERE org_id = $1 AND id = $2 FOR KEY SHARE', [orgId, channelId]);
  if (found.rows.length === 0) return;
  await client.query(
    `INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, $3, now(), now())
     ON CONFLICT (org_id, channel_id) DO UPDATE SET problem = EXCLUDED.problem, last_seen_at = EXCLUDED.last_seen_at,
       since = CASE WHEN telegram_chat_problems.problem = EXCLUDED.problem THEN telegram_chat_problems.since ELSE EXCLUDED.since END`,
    [orgId, channelId, problem],
  );
}
const clear = (client: pg.Client, orgId: string, channelId: string): Promise<unknown> =>
  client.query('DELETE FROM telegram_chat_problems WHERE org_id = $1 AND channel_id = $2', [orgId, channelId]);

interface Banner {
  readonly problem: string;
  readonly since: Date;
  readonly last_seen_at: Date;
}
const rowsOf = async (client: pg.Client, channelId: string): Promise<Banner[]> =>
  (await client.query<Banner>('SELECT problem, since, last_seen_at FROM telegram_chat_problems WHERE channel_id = $1', [channelId])).rows;

/** The banner of `channelId`, committed in a transaction of its own (now() differs between two of them). */
const committed = async (company: Company, fn: (client: pg.Client, channelId: string) => Promise<unknown>, channelId: string): Promise<void> => {
  await app.query('BEGIN');
  try {
    await app.query("SELECT set_config('app.org_id', $1, true)", [company.orgId]);
    await fn(app, channelId);
    await app.query('COMMIT');
  } catch (error) {
    await app.query('ROLLBACK');
    throw error;
  }
};

describe('the statements of the sender', () => {
  it('mark writes one row; the same problem again keeps `since` and moves `last_seen_at`; another problem starts `since` again; clear deletes it', async () => {
    const id = await db.tenant(a.orgId, async ({ query }) => {
      const made = uuidv7();
      await query(`INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'telegram', 'Ops', $3)`, [
        a.orgId,
        made,
        JSON.stringify({ chat_id: '-100200300' }),
      ]);
      return made;
    });
    try {
      await committed(a, (client, channelId) => mark(client, a.orgId, channelId, 'bot_removed'), id);
      const [first] = await inOrg(app, a.orgId, () => rowsOf(app, id));
      expect(first?.problem).toBe('bot_removed');
      expect(first?.since.getTime()).toBe(first?.last_seen_at.getTime());
      // an hour back, so that the next marks are later whatever the clock resolution
      const aged = (): Promise<unknown> =>
        db.tenant(a.orgId, ({ query }) =>
          query("UPDATE telegram_chat_problems SET since = since - interval '1 hour', last_seen_at = last_seen_at - interval '1 hour' WHERE channel_id = $1", [id]),
        );
      await aged();
      const [old] = await inOrg(app, a.orgId, () => rowsOf(app, id));

      await committed(a, (client, channelId) => mark(client, a.orgId, channelId, 'bot_removed'), id);
      const again = await inOrg(app, a.orgId, () => rowsOf(app, id));
      expect(again).toHaveLength(1);
      expect(again[0]?.since.getTime()).toBe(old?.since.getTime());
      expect(again[0]?.last_seen_at.getTime()).toBeGreaterThan(old?.last_seen_at.getTime() ?? Number.POSITIVE_INFINITY);

      await aged();
      const [older] = await inOrg(app, a.orgId, () => rowsOf(app, id));
      await committed(a, (client, channelId) => mark(client, a.orgId, channelId, 'no_rights'), id);
      const other = await inOrg(app, a.orgId, () => rowsOf(app, id));
      expect(other.map((row) => row.problem)).toEqual(['no_rights']);
      expect(other[0]?.since.getTime()).toBeGreaterThan(older?.last_seen_at.getTime() ?? Number.POSITIVE_INFINITY);
      expect(other[0]?.since.getTime()).toBe(other[0]?.last_seen_at.getTime());

      await committed(a, (client, channelId) => clear(client, a.orgId, channelId), id);
      expect(await inOrg(app, a.orgId, () => rowsOf(app, id))).toEqual([]);
    } finally {
      await db.tenant(a.orgId, ({ query }) => query('DELETE FROM notification_channels WHERE id = $1', [id]));
    }
  });

  it('mark of a channel that is gone (or of another company) writes nothing and fails nothing', async () => {
    await inOrg(app, a.orgId, async () => {
      const gone = uuidv7();
      expect(await stateOf(() => mark(app, a.orgId, gone, 'chat_not_found'))).toBeNull();
      expect(await rowsOf(app, gone)).toEqual([]);
    });
    const ofB = await db.tenant(b.orgId, async ({ query }) => {
      const made = uuidv7();
      await query(`INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'telegram', 'B', $3)`, [
        b.orgId,
        made,
        JSON.stringify({ chat_id: '-1' }),
      ]);
      return made;
    });
    try {
      // the channel of B, named under the company A: RLS hides it, so the sender's lock finds nothing and nothing is written
      await inOrg(app, a.orgId, async () => {
        expect(await stateOf(() => mark(app, a.orgId, ofB, 'bot_removed'))).toBeNull();
      });
      expect(await db.tenant(b.orgId, ({ query }) => query('SELECT 1 FROM telegram_chat_problems WHERE channel_id = $1', [ofB]))).toEqual([]);
    } finally {
      await db.tenant(b.orgId, ({ query }) => query('DELETE FROM notification_channels WHERE id = $1', [ofB]));
    }
  });
});

describe('a row', () => {
  it('takes exactly the problems of the sender and the API', async () => {
    expect(TELEGRAM_CHAT_PROBLEMS).toEqual(['bot_removed', 'no_rights', 'chat_not_found', 'topic_not_found', 'chat_migrated', 'bot_token_invalid']);
    for (const problem of [...TELEGRAM_CHAT_PROBLEMS, 'other', '', 'BOT_REMOVED']) {
      const state = await inOrg(app, a.orgId, async () => {
        const id = await channel(app, a);
        return stateOf(() =>
          app.query('INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, $3, now(), now())', [a.orgId, id, problem]),
        );
      });
      expect([problem, state]).toEqual([problem, TELEGRAM_CHAT_PROBLEMS.some((known) => known === problem) ? null : '23514']);
    }
  });

  it('the last refusal is never before the start of the problem; both are required', async () => {
    const insert = (since: string, seen: string): Promise<string | null> =>
      inOrg(app, a.orgId, async () => {
        const id = await channel(app, a);
        return stateOf(() =>
          app.query(`INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, 'no_rights', ${since}, ${seen})`, [
            a.orgId,
            id,
          ]),
        );
      });
    expect(await insert('now()', 'now()')).toBeNull();
    expect(await insert("now() - interval '1 minute'", 'now()')).toBeNull();
    expect(await insert('now()', "now() - interval '1 millisecond'")).toBe('23514');
    expect(await insert('NULL', 'now()')).toBe('23502');
    expect(await insert('now()', 'NULL')).toBe('23502');
  });

  it('is one per channel: a second plain insert is a unique violation', async () => {
    await inOrg(app, a.orgId, async () => {
      const id = await channel(app, a);
      const insert = () =>
        app.query(`INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, 'bot_removed', now(), now())`, [a.orgId, id]);
      expect(await stateOf(insert)).toBeNull();
      expect(await stateOf(insert)).toBe('23505');
    });
  });

  it('names a channel of its own company: another company\'s channel is a foreign key violation, its rows are not seen', async () => {
    const ofA = await db.tenant(a.orgId, async ({ query }) => {
      const made = uuidv7();
      await query(`INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'telegram', 'A', $3)`, [
        a.orgId,
        made,
        JSON.stringify({ chat_id: '-2' }),
      ]);
      await query(`INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, 'chat_migrated', now(), now())`, [a.orgId, made]);
      return made;
    });
    try {
      await inOrg(app, b.orgId, async () => {
        const state = await stateOf(() =>
          app.query(`INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, 'bot_removed', now(), now())`, [b.orgId, ofA]),
        );
        expect(state).toBe('23503');
      });
      // under B: the row of A is not there, not even to delete
      await inOrg(app, b.orgId, async () => {
        expect(await rowsOf(app, ofA)).toEqual([]);
        expect((await app.query('DELETE FROM telegram_chat_problems WHERE channel_id = $1', [ofA])).rowCount).toBe(0);
      });
      // and a row cannot be written for another company under B's setting
      await inOrg(app, b.orgId, async () => {
        const state = await stateOf(() =>
          app.query(`INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, 'bot_removed', now(), now())`, [a.orgId, ofA]),
        );
        expect(state).toBe('42501');
      });
      expect(await inOrg(app, a.orgId, () => rowsOf(app, ofA))).toHaveLength(1);
      // no setting: nothing
      expect((await app.query('SELECT 1 FROM telegram_chat_problems')).rows).toEqual([]);
    } finally {
      await db.tenant(a.orgId, ({ query }) => query('DELETE FROM notification_channels WHERE id = $1', [ofA]));
    }
  });

  it('goes with its channel', async () => {
    await inOrg(app, a.orgId, async () => {
      const id = await channel(app, a);
      await mark(app, a.orgId, id, 'topic_not_found');
      expect(await rowsOf(app, id)).toHaveLength(1);
      await app.query('DELETE FROM notification_channels WHERE id = $1', [id]);
      expect(await rowsOf(app, id)).toEqual([]);
    });
  });

  it('dozor_app changes the problem and its times, never the keys; dozor_system has no right at all', async () => {
    // each statement in a transaction of its own: a refused one aborts the transaction
    const after = (sql: string, values: (id: string) => unknown[]): Promise<string | null> =>
      inOrg(app, a.orgId, async () => {
        const id = await channel(app, a);
        await mark(app, a.orgId, id, 'bot_token_invalid');
        return stateOf(() => app.query(sql, values(id)));
      });
    expect(await after("UPDATE telegram_chat_problems SET problem = 'no_rights', since = now(), last_seen_at = now() WHERE channel_id = $1", (id) => [id])).toBeNull();
    expect(await after('UPDATE telegram_chat_problems SET channel_id = $2 WHERE channel_id = $1', (id) => [id, uuidv7()])).toBe('42501');
    expect(await after('UPDATE telegram_chat_problems SET org_id = $2 WHERE channel_id = $1', (id) => [id, b.orgId])).toBe('42501');
    expect(await after('DELETE FROM telegram_chat_problems WHERE channel_id = $1', (id) => [id])).toBeNull();
    expect(await stateOf(() => system.query('SELECT 1 FROM telegram_chat_problems LIMIT 1'))).toBe('42501');
  });
});
